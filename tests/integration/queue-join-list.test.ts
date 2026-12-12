import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../../scripts/db/lib';
import { QueueService } from '@/modules/queue';
import { QueueJoinService, type QueueJoinRequest } from '@/modules/queue/join';
import { QueueJoinWithdrawalService } from '@/modules/queue/join-withdrawal';
import {
  PatientQueueJoinListService,
  QUEUE_JOIN_LIST_MAX,
} from '@/modules/queue/join-list';

// TAB-P1-02 slice 4 (#1181): the patient lists their own active virtual entries.
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 8 });
const joins = new QueueJoinService(pool);
const withdrawals = new QueueJoinWithdrawalService(pool);
const queue = new QueueService(pool);
const lists = new PatientQueueJoinListService(pool);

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
      `qjl-r-${receptionist}`,
      doctorUserId,
      `qjl-d-${doctorUserId}`,
    ],
  );
  await pool.query(
    `INSERT INTO clinics (id, tenant_key, name, status, virtual_queue_join_enabled)
     VALUES ($1, $2, 'C', 'active', true)`,
    [clinicId, `qjl-${clinicId}`],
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
    idempotencyKey: `qjl-${++seq}`,
    correlationId: 'qjl-corr',
    ...over,
  };
}

const ids = async (owner: string) =>
  (await lists.list(owner)).map((item) => item.entryId).sort();

describe('PatientQueueJoinListService', () => {
  it('lists own self and dependent entries with the exact shape', async () => {
    const a = await account();
    const depId = await dependent(a.id);
    const self = (await joins.join(req(a))).entry;
    const child = (await joins.join(req(a, { dependentId: depId }))).entry;
    const items = await lists.list(a.id);
    expect(items).toHaveLength(2);
    const bySubject = Object.fromEntries(items.map((i) => [i.subjectKind, i]));
    expect(bySubject.self).toStrictEqual({
      entryId: self.id,
      clinicId,
      sessionId,
      serviceDate: '2099-03-01',
      state: 'waiting',
      publicDisplayLabel: self.publicDisplayLabel,
      subjectKind: 'self',
      dependentId: null,
      withdrawable: true,
    });
    expect(bySubject.dependent).toStrictEqual({
      entryId: child.id,
      clinicId,
      sessionId,
      serviceDate: '2099-03-01',
      state: 'waiting',
      publicDisplayLabel: child.publicDisplayLabel,
      subjectKind: 'dependent',
      dependentId: depId,
      withdrawable: true,
    });
  });

  it("never returns another account's entries", async () => {
    const a = await account();
    const b = await account('Other');
    const depB = await dependent(b.id);
    const mine = (await joins.join(req(a))).entry;
    const theirs = (await joins.join(req(b))).entry;
    const theirChild = (await joins.join(req(b, { dependentId: depB }))).entry;
    expect(await ids(a.id)).toEqual([mine.id]);
    expect(await ids(b.id)).toEqual([theirs.id, theirChild.id].sort());
  });

  it("hides an archived dependent's entry and shows it again once active", async () => {
    const a = await account();
    const depId = await dependent(a.id);
    const child = (await joins.join(req(a, { dependentId: depId }))).entry;
    expect(await ids(a.id)).toEqual([child.id]);
    await pool.query(
      `UPDATE patient_dependents SET status='archived', archived_at=now() WHERE id=$1`,
      [depId],
    );
    expect(await ids(a.id)).toEqual([]);
    await pool.query(
      `UPDATE patient_dependents SET status='active', archived_at=NULL WHERE id=$1`,
      [depId],
    );
    expect(await ids(a.id)).toEqual([child.id]);
  });

  it.each(['walk_in', 'appointment'])(
    'excludes a %s entry owned by the same account',
    async (source) => {
      const a = await account();
      const { entry } = await joins.join(req(a));
      expect(await ids(a.id)).toEqual([entry.id]);
      await pool.query(`UPDATE queue_entries SET source=$2 WHERE id=$1`, [
        entry.id,
        source,
      ]);
      expect(await ids(a.id)).toEqual([]);
    },
  );

  it('drops a withdrawn entry and lists the re-join', async () => {
    const a = await account();
    const first = (await joins.join(req(a))).entry;
    await withdrawals.withdraw(a.id, first.id, 'c');
    expect(await ids(a.id)).toEqual([]);
    const second = (await joins.join(req(a))).entry;
    expect(await ids(a.id)).toEqual([second.id]);
  });

  it('keeps staff-progressed entries but marks them not withdrawable, then drops terminal ones', async () => {
    const a = await account();
    const b = await account('Other');
    const { entry } = await joins.join(req(a));
    const other = (await joins.join(req(b))).entry;
    const scope = { clinicId, actorUserId: receptionist };
    const run = (
      entryId: string,
      command:
        | 'check_in'
        | 'call'
        | 'start_consultation'
        | 'complete_consultation'
        | 'no_show',
    ) =>
      queue.command(scope, sessionId, entryId, {
        command,
        idempotencyKey: `qjl-cmd-${++seq}`,
        correlationId: 'qjl-cmd',
        ...(command === 'no_show' ? { reason: 'absent' } : {}),
      });
    await run(entry.id, 'check_in');
    expect(await lists.list(a.id)).toMatchObject([
      { entryId: entry.id, state: 'checked_in', withdrawable: false },
    ]);
    await run(entry.id, 'call');
    expect(await lists.list(a.id)).toMatchObject([
      { entryId: entry.id, state: 'called', withdrawable: false },
    ]);
    await run(entry.id, 'start_consultation');
    expect(await lists.list(a.id)).toMatchObject([
      { entryId: entry.id, state: 'in_consultation', withdrawable: false },
    ]);
    await run(entry.id, 'complete_consultation');
    expect(await ids(a.id)).toEqual([]);

    await run(other.id, 'check_in');
    await run(other.id, 'call');
    expect(await ids(b.id)).toEqual([other.id]);
    await run(other.id, 'no_show');
    expect(await ids(b.id)).toEqual([]);
  });

  it('returns nothing for a malformed owner and is bounded', async () => {
    expect(await lists.list('not-a-uuid')).toEqual([]);
    expect(QUEUE_JOIN_LIST_MAX).toBe(50);
  });
});
