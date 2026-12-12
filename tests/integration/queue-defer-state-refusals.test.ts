import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { QueueDeferService, QueueService } from '@/modules/queue';
import { migrate } from '../../scripts/db/lib';

// TAB-P1-09: PostgreSQL state-refusal matrix for receptionist defer.
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const ids = {
  clinic: randomUUID(),
  otherClinic: randomUUID(),
  receptionist: randomUUID(),
  doctorRole: randomUUID(),
  outsider: randomUUID(),
  doctorUser: randomUUID(),
  doctor: randomUUID(),
  session: randomUUID(),
  closed: randomUUID(),
  target: randomUUID(),
};
const scope = { clinicId: ids.clinic, actorUserId: ids.receptionist };
let seq = 0;
const key = () => `qds-${++seq}`;
const queue = () => new QueueService(pool);
const svc = () => new QueueDeferService(pool);

beforeAll(async () => migrate());
beforeEach(async () => {
  await pool.query(`TRUNCATE appointment_lifecycle_receipts, appointment_booking_receipts,
    appointments, audit_events, queue_command_receipts,
    queue_reorder_receipts, queue_registration_receipts, queue_entries,
    patient_operational_records, session_command_receipts,
    consultation_sessions, schedule_templates, doctor_clinics, doctor_profiles,
    clinic_memberships, clinics, users CASCADE`);
  await pool.query(
    `INSERT INTO users(id,auth_subject,display_name) VALUES
      ($1,'qds-reception','Reception'),($2,'qds-doctor','Doctor'),
      ($3,'qds-doctor-role','Doctor Role'),($4,'qds-outsider','Outsider')`,
    [ids.receptionist, ids.doctorUser, ids.doctorRole, ids.outsider],
  );
  await pool.query(
    `INSERT INTO clinics(id,tenant_key,name,queue_defer_enabled) VALUES
      ($1,'qds-a','QD Clinic',true),($2,'qds-b','QD Other',true)`,
    [ids.clinic, ids.otherClinic],
  );
  await pool.query(
    `INSERT INTO clinic_memberships(clinic_id,user_id,role) VALUES
      ($1,$2,'receptionist'),($1,$3,'doctor'),($4,$5,'clinic_admin')`,
    [
      ids.clinic,
      ids.receptionist,
      ids.doctorRole,
      ids.otherClinic,
      ids.outsider,
    ],
  );
  await pool.query(
    `INSERT INTO doctor_profiles(id,user_id,display_name) VALUES($1,$2,'Dr QD')`,
    [ids.doctor, ids.doctorUser],
  );
  await pool.query(
    `INSERT INTO doctor_clinics(clinic_id,doctor_id) VALUES($1,$2)`,
    [ids.clinic, ids.doctor],
  );
  await pool.query(
    `INSERT INTO consultation_sessions
      (id,clinic_id,doctor_id,service_date,starts_at,ends_at,status)
      VALUES
      ($1,$3,$4,'2026-09-18','2026-09-18 09:00Z','2026-09-18 12:00Z','open'),
      ($2,$3,$4,'2026-09-19','2026-09-19 09:00Z','2026-09-19 12:00Z','closed'),
      ($5,$3,$4,'2026-09-20','2026-09-20 09:00Z','2026-09-20 12:00Z','planned')`,
    [ids.session, ids.closed, ids.clinic, ids.doctor, ids.target],
  );
});
afterAll(async () => {
  // Leave no audit rows behind: migration-chain validates a probe constraint
  // against every audit_events row.
  await pool.query('TRUNCATE audit_events, clinics, users CASCADE');
  await pool.end();
});

async function walkIn(name: string) {
  const item = await queue().registerWalkIn(scope, ids.session, {
    privateDisplayName: name,
    preferredLocale: 'ar',
    idempotencyKey: key(),
    correlationId: 'qds-register',
  });
  return item.entry.id;
}
async function cmd(
  entryId: string,
  command: Parameters<QueueService['command']>[3]['command'],
) {
  return queue().command(scope, ids.session, entryId, {
    command,
    reason: 'because',
    cancellationSource: command === 'cancel' ? 'clinic' : undefined,
    idempotencyKey: key(),
    correlationId: 'qds-cmd',
  });
}
async function checkedIn(name: string) {
  const id = await walkIn(name);
  await cmd(id, 'check_in');
  return id;
}
function defer(
  entryId: string,
  opts: {
    reason?: string;
    idempotencyKey?: string;
    actor?: string;
    clinic?: string;
    session?: string;
  } = {},
) {
  return svc().defer(
    {
      clinicId: opts.clinic ?? ids.clinic,
      actorUserId: opts.actor ?? ids.receptionist,
    },
    opts.session ?? ids.session,
    entryId,
    {
      reason: opts.reason ?? 'Patient stepped out',
      idempotencyKey: opts.idempotencyKey ?? key(),
      correlationId: 'qds-defer',
    },
  );
}
const row = async (id: string) =>
  (
    await pool.query<{
      state: string;
      eligibility_order: string | null;
      priority_order: string | null;
    }>(
      'SELECT state,eligibility_order,priority_order FROM queue_entries WHERE id=$1',
      [id],
    )
  ).rows[0]!;
const versionOf = async () =>
  Number(
    (
      await pool.query<{ v: string }>(
        'SELECT queue_order_version v FROM consultation_sessions WHERE id=$1',
        [ids.session],
      )
    ).rows[0]!.v,
  );
const epochOf = async () =>
  Number(
    (
      await pool.query<{ v: string }>(
        'SELECT eta_source_epoch v FROM consultation_sessions WHERE id=$1',
        [ids.session],
      )
    ).rows[0]!.v,
  );

async function snapshot() {
  const entries = (
    await pool.query(
      `SELECT id,state,eligibility_order,priority_order FROM queue_entries
        WHERE session_id=$1 ORDER BY id`,
      [ids.session],
    )
  ).rows;
  const audits = Number(
    (
      await pool.query<{ n: string }>(
        `SELECT count(*) n FROM audit_events WHERE action='queue_entry.defer'`,
      )
    ).rows[0]!.n,
  );
  const receipts = Number(
    (
      await pool.query<{ n: string }>(
        `SELECT count(*) n FROM queue_command_receipts`,
      )
    ).rows[0]!.n,
  );
  return {
    entries,
    audits,
    receipts,
    version: await versionOf(),
    epoch: await epochOf(),
  };
}

// Real-PostgreSQL state-refusal matrix (TAB-P1-09 verification record).
describe('queue defer refuses non-deferrable states against PostgreSQL', () => {
  it('positive control: a checked_in entry defers and records one audit row', async () => {
    const a = await checkedIn('A');
    await checkedIn('B');
    const before = await snapshot();
    await expect(defer(a)).resolves.toMatchObject({ state: 'checked_in' });
    const after = await snapshot();
    expect(after.audits).toBe(before.audits + 1);
    expect(after.version).toBe(before.version + 1);
  });

  it.each([
    'waiting',
    'in_consultation',
    'completed',
    'cancelled',
    'no_show',
  ] as const)(
    'refuses %s with the state reason and changes no entry, order, version, receipt or audit',
    async (target) => {
      const a = await walkIn('A');
      if (target === 'in_consultation' || target === 'completed') {
        await cmd(a, 'check_in');
        await cmd(a, 'call');
        await cmd(a, 'start_consultation');
      }
      if (target === 'completed') await cmd(a, 'complete_consultation');
      if (target === 'cancelled') await cmd(a, 'cancel');
      if (target === 'no_show') {
        await cmd(a, 'check_in');
        await cmd(a, 'no_show');
      }
      const other = await checkedIn('Other');
      expect((await row(a)).state).toBe(target);
      const before = await snapshot();
      const otherBefore = await row(other);
      await expect(defer(a)).rejects.toThrow(
        'Only checked-in or called entries can be deferred',
      );
      expect(await snapshot()).toEqual(before);
      expect(await row(other)).toEqual(otherBefore);
    },
  );
});
