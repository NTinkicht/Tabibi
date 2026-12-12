import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../../scripts/db/lib';
import { QueueConflictError, QueueService } from '@/modules/queue';
import {
  QueueJoinRefusedError,
  QueueJoinService,
  type QueueJoinRequest,
} from '@/modules/queue/join';
import { SessionService } from '@/modules/session';

// TAB-P1-02 (#1177): a patient's virtual join against staff call, check-in,
// session close and session cancellation on PostgreSQL.
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 12 });
const joins = new QueueJoinService(pool);
const queue = new QueueService(pool);
const sessions = new SessionService(pool);

let clinicId = '';
let receptionist = '';
let seq = 0;
const key = () => `qjr-${++seq}`;
const scope = () => ({ clinicId, actorUserId: receptionist });

beforeAll(async () => migrate());
beforeEach(async () => {
  await pool.query(`TRUNCATE queue_join_receipts, audit_events, appointments,
    queue_command_receipts, session_command_receipts, queue_entries,
    patient_operational_records, patient_dependents, consultation_sessions,
    doctor_clinics, doctor_profiles, clinic_memberships, clinics, users CASCADE`);
  clinicId = randomUUID();
  receptionist = randomUUID();
  await pool.query(
    `INSERT INTO users (id, auth_subject, display_name) VALUES ($1, $2, 'Reception')`,
    [receptionist, `qjr-reception-${receptionist}`],
  );
  await pool.query(
    `INSERT INTO clinics (id, tenant_key, name, status, virtual_queue_join_enabled)
     VALUES ($1, $2, 'C', 'active', true)`,
    [clinicId, `qjr-${clinicId}`],
  );
  await pool.query(
    `INSERT INTO clinic_memberships (clinic_id, user_id, role) VALUES ($1, $2, 'receptionist')`,
    [clinicId, receptionist],
  );
});
afterAll(async () => {
  // Leave no audit rows behind: migration-chain validates a probe constraint
  // against every audit_events row.
  await pool.query('TRUNCATE audit_events, clinics, users CASCADE');
  await pool.end();
});

async function session(status = 'open') {
  const doctorUserId = randomUUID();
  const doctorId = randomUUID();
  const sessionId = randomUUID();
  await pool.query(
    `INSERT INTO users (id, auth_subject, display_name) VALUES ($1, $2, 'Dr')`,
    [doctorUserId, `qjr-doctor-${doctorUserId}`],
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
    [sessionId, clinicId, doctorId, status],
  );
  return sessionId;
}

async function account() {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO users (id, auth_subject, display_name) VALUES ($1, $2, 'Amina')`,
    [id, `patient:${id}`],
  );
  return id;
}

function req(
  accountUserId: string,
  sessionId: string,
  idempotencyKey = 'qjr-join-1',
): QueueJoinRequest {
  return {
    accountUserId,
    accountDisplayName: 'Amina',
    sessionId,
    dependentId: null,
    preferredLocale: 'fr',
    idempotencyKey,
    correlationId: 'qjr-corr',
  };
}

function staff(
  sessionId: string,
  entryId: string,
  command: 'call' | 'check_in',
) {
  return queue.command(scope(), sessionId, entryId, {
    command,
    idempotencyKey: key(),
    correlationId: 'qjr-cmd',
  });
}

function sessionCommand(sessionId: string, command: 'close' | 'cancel') {
  return sessions.command(scope(), sessionId, {
    command,
    reason: command === 'cancel' ? 'doctor unavailable' : undefined,
    idempotencyKey: key(),
    correlationId: 'qjr-session',
  });
}

const entries = async (sessionId: string) =>
  (
    await pool.query<{
      id: string;
      state: string;
      eligibility_order: number | null;
    }>(
      `SELECT id, state, eligibility_order FROM queue_entries WHERE session_id = $1`,
      [sessionId],
    )
  ).rows;

const sessionStatus = async (sessionId: string) =>
  (
    await pool.query<{ status: string }>(
      'SELECT status FROM consultation_sessions WHERE id = $1',
      [sessionId],
    )
  ).rows[0]!.status;

describe('virtual join versus staff operations (TAB-P1-02)', () => {
  it('a joined entry is not callable until staff check it in', async () => {
    const sessionId = await session();
    const joined = await joins.join(req(await account(), sessionId));

    const refused = await staff(sessionId, joined.entry.id, 'call').then(
      () => null,
      (e: unknown) => e,
    );
    expect(refused).toBeInstanceOf(QueueConflictError);
    expect((refused as Error).message).toBe(
      'Cannot apply call to queue entry in waiting',
    );
    expect(await entries(sessionId)).toEqual([
      { id: joined.entry.id, state: 'waiting', eligibility_order: null },
    ]);

    // Positive control: the same entry is callable once checked in.
    await staff(sessionId, joined.entry.id, 'check_in');
    const called = await staff(sessionId, joined.entry.id, 'call');
    expect(called.state).toBe('called');
  });

  it('a join racing session close never lets both succeed', async () => {
    for (let round = 0; round < 6; round++) {
      const sessionId = await session();
      const [join, close] = await Promise.allSettled([
        joins.join(req(await account(), sessionId)),
        sessionCommand(sessionId, 'close'),
      ]);
      const rows = await entries(sessionId);
      if (join.status === 'fulfilled') {
        expect(close.status).toBe('rejected');
        expect(await sessionStatus(sessionId)).toBe('open');
        expect(rows.map((r) => r.state)).toEqual(['waiting']);
      } else {
        expect(close.status).toBe('fulfilled');
        expect(join.reason).toBeInstanceOf(QueueJoinRefusedError);
        expect((join.reason as QueueJoinRefusedError).refusal).toBe(
          'session_not_joinable',
        );
        expect(await sessionStatus(sessionId)).toBe('closed');
        expect(rows).toEqual([]);
      }
    }
  });

  it('positive control: close succeeds on an empty session and then refuses a join', async () => {
    const sessionId = await session();
    await sessionCommand(sessionId, 'close');
    const join = await joins.join(req(await account(), sessionId)).then(
      () => null,
      (e: unknown) => e,
    );
    expect(join).toBeInstanceOf(QueueJoinRefusedError);
    expect((join as QueueJoinRefusedError).refusal).toBe(
      'session_not_joinable',
    );
    expect(await entries(sessionId)).toEqual([]);
  });

  it('a join racing session cancellation never leaves an active entry in a cancelled session', async () => {
    for (let round = 0; round < 6; round++) {
      const sessionId = await session();
      const [join, cancel] = await Promise.allSettled([
        joins.join(req(await account(), sessionId)),
        sessionCommand(sessionId, 'cancel'),
      ]);
      expect(cancel.status).toBe('fulfilled');
      expect(await sessionStatus(sessionId)).toBe('cancelled');
      const rows = await entries(sessionId);
      if (join.status === 'fulfilled') {
        // Joined first: the cancellation cascade cancelled the entry.
        expect(rows.map((r) => r.state)).toEqual(['cancelled']);
      } else {
        expect((join.reason as QueueJoinRefusedError).refusal).toBe(
          'session_not_joinable',
        );
        expect(rows).toEqual([]);
      }
    }
  });

  it('a join retry after staff check-in returns the same entry and creates none', async () => {
    const sessionId = await session();
    const patient = await account();
    const first = await joins.join(req(patient, sessionId, 'qjr-retry'));
    await staff(sessionId, first.entry.id, 'check_in');

    const retry = await joins.join(req(patient, sessionId, 'qjr-retry'));
    expect(retry.entry.id).toBe(first.entry.id);
    const rows = await entries(sessionId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: first.entry.id, state: 'checked_in' });
    expect(rows[0]!.eligibility_order).not.toBeNull();

    // A fresh key is a new request: refused as a duplicate, not a second entry.
    const duplicate = await joins
      .join(req(patient, sessionId, 'qjr-retry-2'))
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect((duplicate as QueueJoinRefusedError).refusal).toBe(
      'duplicate_entry',
    );
    expect(await entries(sessionId)).toHaveLength(1);
  });
});
