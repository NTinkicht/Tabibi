import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../../scripts/db/lib';
import { QueueService } from '@/modules/queue';
import {
  QueueJoinRefusedError,
  QueueJoinService,
  type QueueJoinRequest,
} from '@/modules/queue/join';
import {
  QueueJoinWithdrawalConflictError,
  QueueJoinWithdrawalNotFoundError,
  QueueJoinWithdrawalService,
} from '@/modules/queue/join-withdrawal';

// TAB-P1-02 slice 3 (#1179): the patient withdraws their own virtual entry.
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 8 });
const joins = new QueueJoinService(pool);
const withdrawals = new QueueJoinWithdrawalService(pool);
const queue = new QueueService(pool);

let clinicId = '';
let sessionId = '';
let receptionist = '';
let seq = 0;

beforeAll(async () => migrate());
beforeEach(async () => {
  await pool.query(`TRUNCATE queue_join_receipts, audit_events, appointments,
    queue_command_receipts, session_command_receipts, queue_entries,
    patient_operational_records, patient_dependents, consultation_sessions,
    doctor_clinics, doctor_profiles, clinic_memberships, clinics, users CASCADE`);
  clinicId = randomUUID();
  sessionId = randomUUID();
  receptionist = randomUUID();
  const doctorUserId = randomUUID();
  const doctorId = randomUUID();
  await pool.query(
    `INSERT INTO users (id, auth_subject, display_name) VALUES ($1, $2, 'Reception'), ($3, $4, 'Dr')`,
    [
      receptionist,
      `qjw-r-${receptionist}`,
      doctorUserId,
      `qjw-d-${doctorUserId}`,
    ],
  );
  await pool.query(
    `INSERT INTO clinics (id, tenant_key, name, status, virtual_queue_join_enabled)
     VALUES ($1, $2, 'C', 'active', true)`,
    [clinicId, `qjw-${clinicId}`],
  );
  await pool.query(
    `INSERT INTO clinic_memberships (clinic_id, user_id, role) VALUES ($1, $2, 'receptionist')`,
    [clinicId, receptionist],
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
     VALUES ($1, $2, $3, '2099-03-01', '2099-03-01T08:00:00Z', '2099-03-01T09:00:00Z', 'open')`,
    [sessionId, clinicId, doctorId],
  );
});
afterAll(async () => {
  await pool.query('TRUNCATE audit_events, clinics, users CASCADE');
  await pool.end();
});

async function account(name = 'Amina') {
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
  over: Partial<QueueJoinRequest> = {},
): QueueJoinRequest {
  return {
    accountUserId: a.id,
    accountDisplayName: a.name,
    sessionId,
    dependentId: null,
    preferredLocale: 'fr',
    idempotencyKey: `qjw-${++seq}`,
    correlationId: 'qjw-corr',
    ...over,
  };
}

const stateOf = async (entryId: string) =>
  (
    await pool.query<{ state: string }>(
      'SELECT state FROM queue_entries WHERE id = $1',
      [entryId],
    )
  ).rows[0]!.state;

const audits = async (entryId: string) =>
  (
    await pool.query<{ metadata: Record<string, unknown> }>(
      `SELECT metadata FROM audit_events
        WHERE entity_id = $1 AND action = 'patient_virtual_queue_withdrawn'`,
      [entryId],
    )
  ).rows;

describe('QueueJoinWithdrawalService', () => {
  it('withdraws a waiting entry, audits once, bumps the order version and frees the slot', async () => {
    const a = await account();
    const { entry } = await joins.join(req(a));
    const before = (
      await pool.query<{ v: string }>(
        'SELECT queue_order_version::text v FROM consultation_sessions WHERE id=$1',
        [sessionId],
      )
    ).rows[0]!.v;

    // Positive control: the second join is refused while the entry is active.
    await expect(joins.join(req(a))).rejects.toBeInstanceOf(
      QueueJoinRefusedError,
    );

    expect(await withdrawals.withdraw(a.id, entry.id, 'c1')).toEqual({
      entryId: entry.id,
      state: 'cancelled',
    });
    expect(await stateOf(entry.id)).toBe('cancelled');
    const after = (
      await pool.query<{ v: string }>(
        'SELECT queue_order_version::text v FROM consultation_sessions WHERE id=$1',
        [sessionId],
      )
    ).rows[0]!.v;
    expect(Number(after)).toBe(Number(before) + 1);
    const rows = await audits(entry.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.metadata).toMatchObject({
      queueFrom: 'waiting',
      queueTo: 'cancelled',
      subjectKind: 'self',
    });
    expect(JSON.stringify(rows[0]!.metadata)).not.toContain('Amina');

    const rejoined = await joins.join(req(a));
    expect(rejoined.entry.id).not.toBe(entry.id);
  });

  it('is idempotent on repeat without a second audit or version bump', async () => {
    const a = await account();
    const { entry } = await joins.join(req(a));
    await withdrawals.withdraw(a.id, entry.id, 'c1');
    expect(await withdrawals.withdraw(a.id, entry.id, 'c2')).toEqual({
      entryId: entry.id,
      state: 'cancelled',
    });
    expect(await audits(entry.id)).toHaveLength(1);
  });

  it("refuses another account's entry as not found and leaves it waiting", async () => {
    const a = await account();
    const b = await account('Other');
    const { entry } = await joins.join(req(a));
    await expect(
      withdrawals.withdraw(b.id, entry.id, 'c'),
    ).rejects.toBeInstanceOf(QueueJoinWithdrawalNotFoundError);
    expect(await stateOf(entry.id)).toBe('waiting');
    // Positive control: the owner can.
    await withdrawals.withdraw(a.id, entry.id, 'c');
    expect(await stateOf(entry.id)).toBe('cancelled');
  });

  it('rejects malformed and unknown identifiers uniformly', async () => {
    const a = await account();
    for (const [owner, id] of [
      [a.id, 'not-a-uuid'],
      ['not-a-uuid', randomUUID()],
      [a.id, randomUUID()],
    ] as const)
      await expect(withdrawals.withdraw(owner, id, 'c')).rejects.toBeInstanceOf(
        QueueJoinWithdrawalNotFoundError,
      );
  });

  it('withdraws an owned dependent entry and hides it once archived or foreign', async () => {
    const a = await account();
    const b = await account('Other');
    const depId = await dependent(a.id);
    const { entry } = await joins.join(req(a, { dependentId: depId }));
    await expect(
      withdrawals.withdraw(b.id, entry.id, 'c'),
    ).rejects.toBeInstanceOf(QueueJoinWithdrawalNotFoundError);
    await pool.query(
      `UPDATE patient_dependents SET status='archived', archived_at=now() WHERE id=$1`,
      [depId],
    );
    await expect(
      withdrawals.withdraw(a.id, entry.id, 'c'),
    ).rejects.toBeInstanceOf(QueueJoinWithdrawalNotFoundError);
    expect(await stateOf(entry.id)).toBe('waiting');
    await pool.query(
      `UPDATE patient_dependents SET status='active', archived_at=NULL WHERE id=$1`,
      [depId],
    );
    await withdrawals.withdraw(a.id, entry.id, 'c');
    expect(await stateOf(entry.id)).toBe('cancelled');
    expect((await audits(entry.id))[0]!.metadata).toMatchObject({
      subjectKind: 'dependent',
    });
  });

  it('refuses a non-virtual entry owned by the same account', async () => {
    const a = await account();
    const { entry } = await joins.join(req(a));
    await pool.query(`UPDATE queue_entries SET source='walk_in' WHERE id=$1`, [
      entry.id,
    ]);
    await expect(
      withdrawals.withdraw(a.id, entry.id, 'c'),
    ).rejects.toBeInstanceOf(QueueJoinWithdrawalNotFoundError);
    expect(await stateOf(entry.id)).toBe('waiting');
  });

  it.each(['check_in', 'call'] as const)(
    'refuses withdrawal once staff have progressed the entry (%s)',
    async (command) => {
      const a = await account();
      const { entry } = await joins.join(req(a));
      const scope = { clinicId, actorUserId: receptionist };
      const run = (c: 'check_in' | 'call') =>
        queue.command(scope, sessionId, entry.id, {
          command: c,
          idempotencyKey: `qjw-cmd-${++seq}`,
          correlationId: 'qjw-cmd',
        });
      await run('check_in');
      if (command === 'call') await run('call');
      await expect(
        withdrawals.withdraw(a.id, entry.id, 'c'),
      ).rejects.toBeInstanceOf(QueueJoinWithdrawalConflictError);
      expect(await stateOf(entry.id)).toBe(
        command === 'call' ? 'called' : 'checked_in',
      );
      expect(await audits(entry.id)).toHaveLength(0);
    },
  );

  it('serializes withdrawal against staff check-in: exactly one wins', async () => {
    const a = await account();
    const { entry } = await joins.join(req(a));
    const scope = { clinicId, actorUserId: receptionist };
    const results = await Promise.allSettled([
      withdrawals.withdraw(a.id, entry.id, 'c'),
      queue.command(scope, sessionId, entry.id, {
        command: 'check_in',
        idempotencyKey: `qjw-race-${++seq}`,
        correlationId: 'qjw-race',
      }),
    ]);
    const final = await stateOf(entry.id);
    expect(['cancelled', 'checked_in']).toContain(final);
    const withdrew = results[0]!.status === 'fulfilled';
    expect(withdrew).toBe(final === 'cancelled');
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });
});
