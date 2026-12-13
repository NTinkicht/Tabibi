import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../../scripts/db/lib';
import { QueueJoinService, type QueueJoinRequest } from '@/modules/queue/join';
import { QueueJoinWithdrawalService } from '@/modules/queue/join-withdrawal';
import { WaitingRoomService } from '@/modules/waiting-room';

// TAB-P1-02 "anonymous public-label privacy" (#1199): a virtual join is shown
// on the public waiting room only under an anonymous label, never with the
// account or dependent name or any identifier.
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 5 });
const joins = new QueueJoinService(pool);
const withdrawals = new QueueJoinWithdrawalService(pool);
const waitingRoom = new WaitingRoomService(pool);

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
     VALUES ($1, $2, 'Yanis Benali', $3::dependent_status, CASE WHEN $3::text = 'archived' THEN now() END)`,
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
    preferredLocale: 'ar',
    idempotencyKey: `pl-${randomUUID()}`,
    correlationId: 'corr-pl',
    ...over,
  };
}

describe('virtual join on the public waiting room (TAB-P1-02)', () => {
  it('shows self and dependent joins only under anonymous labels with the exact public shape', async () => {
    const { clinicId, sessionId } = await seed({ status: 'open' });
    const a = await account('Amina Haddad');
    const dep = await dependent(a.id);
    const self = await joins.join(req(a, sessionId));
    const child = await joins.join(req(a, sessionId, { dependentId: dep }));

    const snapshot = await waitingRoom.getPublicSnapshot(clinicId, sessionId);
    expect(snapshot.entries).toHaveLength(2);
    for (const entry of snapshot.entries) {
      expect(Object.keys(entry).sort()).toEqual([
        'called',
        'publicDisplayLabel',
        'state',
      ]);
      expect(entry).toMatchObject({ state: 'waiting', called: false });
      expect(entry.publicDisplayLabel).toMatch(/^W-[A-F0-9]{10}$/);
    }
    expect(snapshot.entries.map((e) => e.publicDisplayLabel).sort()).toEqual(
      [self.entry.publicDisplayLabel, child.entry.publicDisplayLabel].sort(),
    );

    // Positive control: the names and identifiers exist in private storage.
    const stored = await pool.query<{
      private_display_name: string;
      patient_id: string;
    }>(
      `SELECT patient.private_display_name, entry.patient_id
         FROM queue_entries entry
         JOIN patient_operational_records patient ON patient.id = entry.patient_id
        WHERE entry.session_id = $1`,
      [sessionId],
    );
    const names = stored.rows.map((row) => row.private_display_name).sort();
    expect(names).toEqual(['Amina Haddad', 'Yanis Benali']);

    const serialized = JSON.stringify(snapshot);
    for (const secret of [
      'Amina',
      'Haddad',
      'Yanis',
      'Benali',
      a.id,
      dep,
      self.entry.id,
      child.entry.id,
      ...stored.rows.map((row) => row.patient_id),
    ])
      expect(serialized).not.toContain(secret);
  });

  it('drops a withdrawn virtual entry from the public waiting room', async () => {
    const { clinicId, sessionId } = await seed({ status: 'open' });
    const a = await account('Amina Haddad');
    const b = await account('Karim Saadi');
    const mine = await joins.join(req(a, sessionId));
    const other = await joins.join(req(b, sessionId));
    const labels = async () =>
      (await waitingRoom.getPublicSnapshot(clinicId, sessionId)).entries.map(
        (e) => e.publicDisplayLabel,
      );
    expect((await labels()).sort()).toEqual(
      [mine.entry.publicDisplayLabel, other.entry.publicDisplayLabel].sort(),
    );

    await withdrawals.withdraw(a.id, mine.entry.id, 'corr-pl-w');
    expect(await labels()).toEqual([other.entry.publicDisplayLabel]);
  });
});
