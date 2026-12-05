import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../../scripts/db/lib';
import { runRetentionSweep } from '@/modules/maintenance/retention-sweep';
import { QueueService } from '@/modules/queue';
import {
  QUEUE_COMMAND_RECEIPT_RETENTION_MS,
  purgeExpiredQueueReorderReceipts,
} from '@/modules/queue/receipt-retention';

// TAB-P0-15: staff queue reorder receipts embed the patient's display name and are
// only needed for exact retries; receipts past the retention are purged, younger
// ones keep replaying.
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const DAY = 24 * 60 * 60 * 1_000;
const RET = QUEUE_COMMAND_RECEIPT_RETENTION_MS;
const ids = {
  clinic: randomUUID(),
  receptionist: randomUUID(),
  doctorUser: randomUUID(),
  doctor: randomUUID(),
  session: randomUUID(),
};
const scope = { clinicId: ids.clinic, actorUserId: ids.receptionist };
let entry: string;

const receiptKeys = async () =>
  (
    await pool.query<{ idempotency_key: string }>(
      'SELECT idempotency_key FROM queue_reorder_receipts ORDER BY idempotency_key',
    )
  ).rows.map((r) => r.idempotency_key);
const age = (key: string, ms: number) =>
  pool.query(
    `UPDATE queue_reorder_receipts SET created_at = now() - ($2::bigint * interval '1 millisecond')
      WHERE idempotency_key = $1`,
    [key, ms],
  );
let version = 1;
const reorder = async (key: string) => {
  const result = await new QueueService(pool).reorder(
    scope,
    ids.session,
    entry,
    {
      targetPosition: 1,
      expectedVersion: version,
      idempotencyKey: key,
      reason: 'Operational accommodation',
      correlationId: `corr-${key}`,
    },
  );
  version = result.queueOrderVersion;
  return result;
};

beforeAll(async () => {
  await migrate();
});
beforeEach(async () => {
  await pool.query(`TRUNCATE audit_events, notification_outbox, queue_command_receipts,
    queue_registration_receipts, queue_entries, patient_operational_records,
    session_command_receipts, consultation_sessions, doctor_clinics, doctor_profiles,
    clinic_memberships, clinics, users CASCADE`);
  await pool.query(
    `INSERT INTO users(id,auth_subject,display_name) VALUES
     ($1,'qcr-reception','Reception'),($2,'qcr-doctor','Doctor')`,
    [ids.receptionist, ids.doctorUser],
  );
  await pool.query(
    `INSERT INTO clinics(id,tenant_key,name) VALUES($1,'qcr-clinic','Clinic')`,
    [ids.clinic],
  );
  await pool.query(
    `INSERT INTO clinic_memberships(clinic_id,user_id,role) VALUES($1,$2,'receptionist')`,
    [ids.clinic, ids.receptionist],
  );
  await pool.query(
    `INSERT INTO doctor_profiles(id,user_id,display_name) VALUES($1,$2,'Doctor')`,
    [ids.doctor, ids.doctorUser],
  );
  await pool.query(
    `INSERT INTO doctor_clinics(clinic_id,doctor_id) VALUES($1,$2)`,
    [ids.clinic, ids.doctor],
  );
  await pool.query(
    `INSERT INTO consultation_sessions(id,clinic_id,doctor_id,service_date,starts_at,ends_at,status)
     VALUES($1,$2,$3,CURRENT_DATE,CURRENT_DATE+time '09:00',CURRENT_DATE+time '12:00','open')`,
    [ids.session, ids.clinic, ids.doctor],
  );
  const registered = await new QueueService(pool).registerWalkIn(
    scope,
    ids.session,
    {
      privateDisplayName: 'Retention Patient',
      preferredLocale: 'fr',
      idempotencyKey: 'register-0',
      correlationId: 'register-0',
    },
  );
  entry = registered.entry.id;
  await new QueueService(pool).command(scope, ids.session, entry, {
    command: 'check_in',
    idempotencyKey: 'check-in-0',
    correlationId: 'check-in-0',
  });
});
afterAll(async () => {
  await pool.end();
});

describe('queue reorder receipt retention', () => {
  beforeEach(() => {
    version = 1;
  });

  it('stores the patient name in the receipt, then purges it once past the retention', async () => {
    await reorder('old');
    const stored = await pool.query<{
      response: { entry: { privateDisplayName: string } };
    }>(
      `SELECT response FROM queue_reorder_receipts WHERE idempotency_key='old'`,
    );
    expect(stored.rows[0]!.response.entry.privateDisplayName).toBe(
      'Retention Patient',
    );
    await age('old', RET + 1_000);
    expect(await purgeExpiredQueueReorderReceipts(pool, new Date())).toBe(1);
    expect(await receiptKeys()).toEqual([]);
    const audit = await pool.query(
      `SELECT 1 FROM audit_events WHERE action='queue_entry.reordered'`,
    );
    expect(audit.rowCount).toBe(1);
  });

  it('keeps a younger receipt and still replays it exactly', async () => {
    const first = await reorder('young');
    await age('young', RET - DAY);
    expect(await purgeExpiredQueueReorderReceipts(pool, new Date())).toBe(0);
    expect(await receiptKeys()).toEqual(['young']);
    version = 1;
    expect(await reorder('young')).toEqual(first);
  });

  it('deletes at most one bounded batch of 500 per call', async () => {
    await reorder('seed');
    await pool.query(
      `INSERT INTO queue_reorder_receipts
         (clinic_id,actor_user_id,idempotency_key,request_fingerprint,session_id,queue_entry_id,response,created_at)
       SELECT clinic_id,actor_user_id,'bulk-'||g,request_fingerprint,session_id,queue_entry_id,response,
              now() - interval '30 days'
         FROM queue_reorder_receipts, generate_series(1, 502) g`,
    );
    await age('seed', 0);
    expect(await purgeExpiredQueueReorderReceipts(pool, new Date())).toBe(500);
    expect(await purgeExpiredQueueReorderReceipts(pool, new Date())).toBe(2);
    expect(await receiptKeys()).toEqual(['seed']);
  });

  it('skips a receipt locked by a concurrent retry instead of waiting', async () => {
    await reorder('locked');
    await pool.query(
      `INSERT INTO queue_reorder_receipts
         (clinic_id,actor_user_id,idempotency_key,request_fingerprint,session_id,queue_entry_id,response,created_at)
       SELECT clinic_id,actor_user_id,'free',request_fingerprint,session_id,queue_entry_id,response,now()
         FROM queue_reorder_receipts WHERE idempotency_key='locked'`,
    );
    await age('locked', RET + DAY);
    await age('free', RET + DAY);
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(
        `SELECT 1 FROM queue_reorder_receipts WHERE idempotency_key='locked' FOR UPDATE`,
      );
      expect(await purgeExpiredQueueReorderReceipts(pool, new Date())).toBe(1);
      expect(await receiptKeys()).toEqual(['locked']);
      await holder.query('ROLLBACK');
    } finally {
      holder.release();
    }
    expect(await purgeExpiredQueueReorderReceipts(pool, new Date())).toBe(1);
  });

  it('runs inside the retention sweep and reports the deleted count', async () => {
    await reorder('swept');
    await age('swept', RET + DAY);
    const result = await runRetentionSweep(pool, new Date());
    expect(result.failed).toEqual([]);
    expect(result.deleted.queue_reorder_receipt).toBe(1);
    expect(await receiptKeys()).toEqual([]);
  });
});
