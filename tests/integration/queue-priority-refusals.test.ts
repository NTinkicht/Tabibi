import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../../scripts/db/lib';
import { AuthorizationError } from '@/modules/identity';
import {
  QueueConflictError,
  QueueService,
  QueueValidationError,
} from '@/modules/queue';

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 12 });
const ids = {
  clinic: randomUUID(),
  otherClinic: randomUUID(),
  receptionist: randomUUID(),
  otherReceptionist: randomUUID(),
  doctorUser: randomUUID(),
  doctor: randomUUID(),
  session: randomUUID(),
};
const scope = { clinicId: ids.clinic, actorUserId: ids.receptionist };
let entries: string[] = [];

beforeAll(migrate);
beforeEach(async () => {
  await pool.query(`TRUNCATE audit_events, queue_reorder_receipts, queue_command_receipts,
    queue_registration_receipts, queue_entries, patient_operational_records,
    session_command_receipts, consultation_sessions, schedule_templates,
    doctor_clinics, doctor_profiles, clinic_memberships, clinics, users CASCADE`);
  await pool.query(
    `INSERT INTO users(id,auth_subject,display_name) VALUES
    ($1,'priority-reception','Reception'),($2,'priority-other','Other'),($3,'priority-doctor','Doctor')`,
    [ids.receptionist, ids.otherReceptionist, ids.doctorUser],
  );
  await pool.query(
    `INSERT INTO clinics(id,tenant_key,name) VALUES
    ($1,'priority-clinic','Clinic'),($2,'priority-other-clinic','Other')`,
    [ids.clinic, ids.otherClinic],
  );
  await pool.query(
    `INSERT INTO clinic_memberships(clinic_id,user_id,role) VALUES
    ($1,$3,'receptionist'),($2,$4,'receptionist')`,
    [ids.clinic, ids.otherClinic, ids.receptionist, ids.otherReceptionist],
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
  const queue = new QueueService(pool);
  entries = [];
  for (let index = 0; index < 3; index++) {
    const registered = await queue.registerWalkIn(scope, ids.session, {
      privateDisplayName: `Patient ${index}`,
      preferredLocale: 'ar',
      idempotencyKey: `priority-register-${index}`,
      correlationId: `register-${index}`,
    });
    entries.push(registered.entry.id);
    await queue.command(scope, ids.session, registered.entry.id, {
      command: 'check_in',
      idempotencyKey: `priority-check-in-${index}`,
      correlationId: `check-in-${index}`,
    });
  }
});
afterAll(() => pool.end());

function reorder(
  entryId: string,
  targetPosition: number,
  expectedVersion: number,
  idempotencyKey: string,
) {
  return new QueueService(pool).reorder(scope, ids.session, entryId, {
    targetPosition,
    expectedVersion,
    idempotencyKey,
    reason: 'Operational accommodation',
    correlationId: `corr-${idempotencyKey}`,
  });
}

describe('priority reorder refusals leave no priority state', () => {
  async function snapshot() {
    const state = await pool.query<{
      priority: string[];
      version: string;
      receipts: number;
      audits: number;
    }>(
      `SELECT
         (SELECT COALESCE(array_agg(id::text ORDER BY id),'{}') FROM queue_entries
           WHERE session_id=$1 AND priority_order IS NOT NULL) priority,
         (SELECT queue_order_version FROM consultation_sessions WHERE id=$1) version,
         (SELECT count(*)::int FROM queue_reorder_receipts) receipts,
         (SELECT count(*)::int FROM audit_events WHERE action='queue_entry.reordered') audits`,
      [ids.session],
    );
    return state.rows[0]!;
  }

  async function version() {
    return Number(
      (
        await pool.query<{ v: string }>(
          'SELECT queue_order_version v FROM consultation_sessions WHERE id=$1',
          [ids.session],
        )
      ).rows[0]!.v,
    );
  }

  function reorderWith(
    entryId: string,
    reason: string,
    key: string,
    target = 1,
  ) {
    return version().then((expectedVersion) =>
      new QueueService(pool).reorder(scope, ids.session, entryId, {
        targetPosition: target,
        expectedVersion,
        reason,
        idempotencyKey: key,
        correlationId: `corr-${key}`,
      }),
    );
  }

  it('refuses a missing, blank or oversized reason and writes nothing; a valid reason commits', async () => {
    const before = await snapshot();
    for (const [index, reason] of ['', '   \t', 'x'.repeat(501)].entries())
      await expect(
        reorderWith(entries[0]!, reason, `bad-reason-${index}`),
      ).rejects.toThrow(QueueValidationError);
    await expect(
      reorderWith(entries[0]!, '', 'bad-reason-msg'),
    ).rejects.toThrow(/operational reason between 1 and 500/);
    expect(await snapshot()).toEqual(before);

    const ok = await reorderWith(entries[0]!, 'Medical urgency noted', 'ok');
    expect(ok.orderedEntryIds).toEqual([entries[0]]);
    const after = await snapshot();
    expect(after.receipts).toBe(1);
    expect(after.audits).toBe(1);
  });

  it('refuses called, in-consultation, completed, cancelled and no-show entries; a checked-in entry is the positive control', async () => {
    const queue = new QueueService(pool);
    await pool.query(
      `INSERT INTO clinic_memberships(clinic_id,user_id,role) VALUES($1,$2,'doctor')`,
      [ids.clinic, ids.doctorUser],
    );
    const doctorScope = { clinicId: ids.clinic, actorUserId: ids.doctorUser };
    const run = (
      actor: typeof scope,
      entry: string,
      command:
        | 'call'
        | 'start_consultation'
        | 'complete_consultation'
        | 'cancel'
        | 'no_show',
      key: string,
    ) =>
      queue.command(actor, ids.session, entry, {
        command,
        reason: 'Operational reason',
        cancellationSource: command === 'cancel' ? 'clinic' : undefined,
        idempotencyKey: key,
        correlationId: key,
      });
    const refused = async (entry: string, key: string) => {
      const before = await snapshot();
      await expect(reorderWith(entry, 'Try ineligible', key)).rejects.toThrow(
        /Only waiting or checked-in entries are eligible/,
      );
      expect(await snapshot()).toEqual(before);
    };

    expect((await run(scope, entries[0]!, 'call', 'c0')).state).toBe('called');
    await refused(entries[0]!, 'called');
    expect(
      (await run(doctorScope, entries[0]!, 'start_consultation', 's0')).state,
    ).toBe('in_consultation');
    await refused(entries[0]!, 'in-consultation');
    expect(
      (await run(doctorScope, entries[0]!, 'complete_consultation', 'f0'))
        .state,
    ).toBe('completed');
    await refused(entries[0]!, 'completed');
    expect((await run(scope, entries[1]!, 'cancel', 'x1')).state).toBe(
      'cancelled',
    );
    await refused(entries[1]!, 'cancelled');
    expect((await run(scope, entries[2]!, 'no_show', 'n2')).state).toBe(
      'no_show',
    );
    await refused(entries[2]!, 'no-show');

    const extra = await queue.registerWalkIn(scope, ids.session, {
      privateDisplayName: 'Eligible later',
      preferredLocale: 'fr',
      idempotencyKey: 'extra-reg',
      correlationId: 'extra-reg',
    });
    await queue.command(scope, ids.session, extra.entry.id, {
      command: 'check_in',
      idempotencyKey: 'extra-ci',
      correlationId: 'extra-ci',
    });
    const promoted = await reorderWith(extra.entry.id, 'Eligible', 'control');
    expect(promoted.orderedEntryIds).toEqual([extra.entry.id]);
  });

  it('refuses a closed session, reuse of a key for another request, and replays an exact retry once', async () => {
    const first = await reorderWith(entries[0]!, 'Same reason', 'reuse');
    const expectedVersion = await version();
    const different = new QueueService(pool).reorder(
      scope,
      ids.session,
      entries[1]!,
      {
        targetPosition: 1,
        expectedVersion,
        reason: 'Same reason',
        idempotencyKey: 'reuse',
        correlationId: 'corr-reuse-2',
      },
    );
    await expect(different).rejects.toThrow(
      /already used for a different reorder command/,
    );
    const replay = await new QueueService(pool).reorder(
      scope,
      ids.session,
      entries[0]!,
      {
        targetPosition: 1,
        expectedVersion: expectedVersion - 1,
        reason: 'Same reason',
        idempotencyKey: 'reuse',
        correlationId: 'corr-reuse-3',
      },
    );
    expect(replay).toEqual(first);
    const counts = await snapshot();
    expect(counts.receipts).toBe(1);
    expect(counts.audits).toBe(1);

    await pool.query(
      `UPDATE consultation_sessions SET status='cancelled' WHERE id=$1`,
      [ids.session],
    );
    const before = await snapshot();
    await expect(
      reorderWith(entries[1]!, 'Closed session', 'closed'),
    ).rejects.toThrow(/requires an open or paused session/);
    expect(await snapshot()).toEqual(before);
  });
});
