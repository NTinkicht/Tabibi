import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../../scripts/db/lib';
import {
  QueueJoinRefusedError,
  QueueJoinRejectedError,
  QueueJoinService,
  type QueueJoinRequest,
} from '@/modules/queue/join';

// TAB-P1-02 slice 2: authenticated patient joins a session queue.
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
const service = new QueueJoinService(pool);

beforeAll(async () => migrate());
beforeEach(async () => {
  await pool.query(`TRUNCATE queue_join_receipts, audit_events, appointments,
    queue_entries, patient_operational_records, patient_dependents,
    consultation_sessions, doctor_clinics, doctor_profiles, clinics, users CASCADE`);
});
afterAll(async () => pool.end());

async function seed(
  opts: { enabled?: boolean; capacity?: number | null; status?: string } = {},
) {
  const clinicId = randomUUID();
  const doctorId = randomUUID();
  const doctorUserId = randomUUID();
  const sessionId = randomUUID();
  await pool.query(
    `INSERT INTO users (id, auth_subject, display_name) VALUES ($1, $2, 'Dr')`,
    [doctorUserId, `qj-doctor-${doctorUserId}`],
  );
  await pool.query(
    `INSERT INTO clinics (id, tenant_key, name, status, virtual_queue_join_enabled, virtual_queue_join_capacity)
     VALUES ($1, $2, 'C', 'active', $3, $4)`,
    [clinicId, `qj-${clinicId}`, opts.enabled ?? true, opts.capacity ?? null],
  );
  await pool.query(
    `INSERT INTO doctor_profiles (id, user_id, display_name) VALUES ($1, $2, 'Dr')`,
    [doctorId, doctorUserId],
  );
  await pool.query(
    `INSERT INTO doctor_clinics (clinic_id, doctor_id) VALUES ($1, $2)`,
    [clinicId, doctorId],
  );
  await pool.query(
    `INSERT INTO consultation_sessions
       (id, clinic_id, doctor_id, service_date, starts_at, ends_at, status)
     VALUES ($1, $2, $3, '2099-03-01', '2099-03-01T08:00:00Z', '2099-03-01T09:00:00Z', $4)`,
    [sessionId, clinicId, doctorId, opts.status ?? 'planned'],
  );
  return { clinicId, doctorId, sessionId };
}

async function account(name = 'Amina Patient') {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO users (id, auth_subject, display_name) VALUES ($1, $2, $3)`,
    [id, `patient:${id}`, name],
  );
  return { id, name };
}

async function dependent(owner: string, status = 'active') {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO patient_dependents(id, owner_user_id, display_name, status, archived_at)
     VALUES ($1, $2, 'Child', $3::dependent_status, CASE WHEN $3::text = 'archived' THEN now() END)`,
    [id, owner, status],
  );
  return id;
}

function req(
  a: { id: string; name: string },
  sessionId: string,
  over: Partial<QueueJoinRequest> = {},
): QueueJoinRequest {
  return {
    accountUserId: a.id,
    accountDisplayName: a.name,
    sessionId,
    dependentId: null,
    preferredLocale: 'fr',
    idempotencyKey: 'qj-key-1',
    correlationId: 'corr-1',
    ...over,
  };
}

async function refusal(p: Promise<unknown>) {
  const error = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(QueueJoinRefusedError);
  return (error as QueueJoinRefusedError).refusal;
}

const entryCount = async (sessionId: string) =>
  Number(
    (
      await pool.query<{ n: string }>(
        'SELECT count(*) n FROM queue_entries WHERE session_id=$1',
        [sessionId],
      )
    ).rows[0]!.n,
  );

describe('QueueJoinService', () => {
  it('creates one waiting virtual entry that is not a check-in or appointment', async () => {
    const s = await seed();
    const a = await account();
    const result = await service.join(req(a, s.sessionId));
    expect(Object.keys(result.entry).sort()).toEqual([
      'id',
      'publicDisplayLabel',
      'sessionId',
      'state',
      'subjectKind',
    ]);
    expect(result.entry.state).toBe('waiting');
    expect(result.entry.subjectKind).toBe('self');
    const row = (
      await pool.query(
        `SELECT source, state, eligibility_order, priority_order, dependent_id
           FROM queue_entries WHERE id=$1`,
        [result.entry.id],
      )
    ).rows[0];
    expect(row).toMatchObject({
      source: 'virtual',
      state: 'waiting',
      eligibility_order: null,
      priority_order: null,
      dependent_id: null,
    });
    expect((await pool.query('SELECT 1 FROM appointments')).rowCount).toBe(0);
    const audit = await pool.query(
      `SELECT metadata FROM audit_events WHERE action='virtual_queue_joined'`,
    );
    expect(audit.rowCount).toBe(1);
    expect(JSON.stringify(audit.rows[0])).not.toContain('Amina');
  });

  it('is idempotent on the key and rejects a key reused for another request', async () => {
    const s = await seed();
    const other = await seed();
    const a = await account();
    const first = await service.join(req(a, s.sessionId));
    const retry = await service.join(req(a, s.sessionId));
    expect(retry.entry.id).toBe(first.entry.id);
    expect(await entryCount(s.sessionId)).toBe(1);
    await expect(service.join(req(a, other.sessionId))).rejects.toBeInstanceOf(
      QueueJoinRejectedError,
    );
    expect(await entryCount(other.sessionId)).toBe(0);
  });

  it('refuses when the clinic policy is off (enabled clinic is the positive control)', async () => {
    const off = await seed({ enabled: false });
    const on = await seed();
    const a = await account();
    expect(await refusal(service.join(req(a, off.sessionId)))).toBe(
      'policy_disabled',
    );
    expect(await entryCount(off.sessionId)).toBe(0);
    await service.join(req(a, on.sessionId, { idempotencyKey: 'k2' }));
    expect(await entryCount(on.sessionId)).toBe(1);
  });

  it('refuses a closed or cancelled session but joins a planned one', async () => {
    const cancelled = await seed({ status: 'cancelled' });
    const closed = await seed({ status: 'closed' });
    const a = await account();
    expect(await refusal(service.join(req(a, cancelled.sessionId)))).toBe(
      'session_not_joinable',
    );
    expect(
      await refusal(
        service.join(req(a, closed.sessionId, { idempotencyKey: 'k2' })),
      ),
    ).toBe('session_not_joinable');
    const planned = await seed();
    await service.join(req(a, planned.sessionId, { idempotencyKey: 'k3' }));
  });

  it('refuses a duplicate for the same person and allows re-joining after cancellation', async () => {
    const s = await seed();
    const a = await account();
    const first = await service.join(req(a, s.sessionId));
    expect(
      await refusal(
        service.join(req(a, s.sessionId, { idempotencyKey: 'k2' })),
      ),
    ).toBe('duplicate_entry');
    await pool.query(`UPDATE queue_entries SET state='cancelled' WHERE id=$1`, [
      first.entry.id,
    ]);
    const again = await service.join(
      req(a, s.sessionId, { idempotencyKey: 'k3' }),
    );
    expect(again.entry.id).not.toBe(first.entry.id);
  });

  it('joins for an owned dependent, refuses a duplicate dependent, and keeps self separate', async () => {
    const s = await seed();
    const a = await account();
    const child = await dependent(a.id);
    const forChild = await service.join(
      req(a, s.sessionId, { dependentId: child, idempotencyKey: 'k-child' }),
    );
    expect(forChild.entry.subjectKind).toBe('dependent');
    expect(
      await refusal(
        service.join(
          req(a, s.sessionId, { dependentId: child, idempotencyKey: 'k-c2' }),
        ),
      ),
    ).toBe('duplicate_entry');
    const forSelf = await service.join(
      req(a, s.sessionId, { idempotencyKey: 'k-self' }),
    );
    expect(forSelf.entry.subjectKind).toBe('self');
    expect(await entryCount(s.sessionId)).toBe(2);
  });

  it("rejects another account's dependent and an archived dependent", async () => {
    const s = await seed();
    const a = await account();
    const b = await account('Other');
    const foreign = await dependent(b.id);
    const archived = await dependent(a.id, 'archived');
    const owned = await dependent(a.id);
    await expect(
      service.join(req(a, s.sessionId, { dependentId: foreign })),
    ).rejects.toBeInstanceOf(QueueJoinRejectedError);
    await expect(
      service.join(
        req(a, s.sessionId, { dependentId: archived, idempotencyKey: 'k2' }),
      ),
    ).rejects.toBeInstanceOf(QueueJoinRejectedError);
    expect(await entryCount(s.sessionId)).toBe(0);
    // positive control: the same shape succeeds for an owned active dependent
    await service.join(
      req(a, s.sessionId, { dependentId: owned, idempotencyKey: 'k3' }),
    );
    expect(await entryCount(s.sessionId)).toBe(1);
  });

  it('rejects an unknown session and malformed identifiers uniformly', async () => {
    const a = await account();
    await expect(service.join(req(a, randomUUID()))).rejects.toBeInstanceOf(
      QueueJoinRejectedError,
    );
    await expect(
      service.join(req(a, 'not-a-uuid', { idempotencyKey: 'k2' })),
    ).rejects.toBeInstanceOf(QueueJoinRejectedError);
  });

  it('enforces capacity under concurrent joins: exactly the allowed number succeed', async () => {
    const s = await seed({ capacity: 3 });
    const accounts = await Promise.all(
      Array.from({ length: 8 }, (_, i) => account(`P${i}`)),
    );
    const outcomes = await Promise.allSettled(
      accounts.map((a) => service.join(req(a, s.sessionId))),
    );
    const ok = outcomes.filter((o) => o.status === 'fulfilled').length;
    const refused = outcomes.filter(
      (o) =>
        o.status === 'rejected' &&
        o.reason instanceof QueueJoinRefusedError &&
        o.reason.refusal === 'capacity_reached',
    ).length;
    expect(ok).toBe(3);
    expect(refused).toBe(5);
    expect(await entryCount(s.sessionId)).toBe(3);
  });

  it('the DB refuses two active entries for one dependent in a session', async () => {
    const s = await seed();
    const a = await account();
    const child = await dependent(a.id);
    const first = await service.join(
      req(a, s.sessionId, { dependentId: child }),
    );
    await expect(
      pool.query(
        `INSERT INTO queue_entries (id, clinic_id, session_id, patient_id, dependent_id, state, source, registration_order)
         SELECT $1, clinic_id, session_id, patient_id, dependent_id, 'waiting', 'virtual', 99
           FROM queue_entries WHERE id=$2`,
        [randomUUID(), first.entry.id],
      ),
    ).rejects.toMatchObject({
      constraint: 'queue_entries_session_dependent_active_uq',
    });
  });
});

describe('departed doctor (TAB-P1-02)', () => {
  it('rejects a join once the doctor has departed the clinic; joins before departure', async () => {
    const s = await seed();
    const a = await account();
    const b = await account('Second');
    await service.join(req(a, s.sessionId));
    await pool.query(
      `UPDATE doctor_clinics SET departed_at = now() WHERE clinic_id=$1`,
      [s.clinicId],
    );
    await expect(
      service.join(req(b, s.sessionId, { idempotencyKey: 'k-after' })),
    ).rejects.toBeInstanceOf(QueueJoinRejectedError);
    expect(await entryCount(s.sessionId)).toBe(1);
  });
});
