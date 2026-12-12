import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { QueueDeferService, QueueService } from '@/modules/queue';
import { migrate } from '../../scripts/db/lib';

// TAB-P1-09 verification (#1185): defers racing across two clinics. The same
// receptionist works in both clinics and reuses one idempotency key in each,
// while a clinic B admin races for clinic A's entry. Every lock, receipt and
// audit row must stay inside the clinic that issued the command.
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const ids = {
  clinicA: randomUUID(),
  clinicB: randomUUID(),
  shared: randomUUID(),
  adminB: randomUUID(),
  doctorUserA: randomUUID(),
  doctorUserB: randomUUID(),
  doctorA: randomUUID(),
  doctorB: randomUUID(),
  sessionA: randomUUID(),
  sessionB: randomUUID(),
};
const scopeA = { clinicId: ids.clinicA, actorUserId: ids.shared };
const scopeB = { clinicId: ids.clinicB, actorUserId: ids.shared };
const adminB = { clinicId: ids.clinicB, actorUserId: ids.adminB };
type Scope = typeof scopeA;
let seq = 0;
const key = () => `qx-${++seq}`;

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
      ($1,'qx-shared','Shared Reception'),($2,'qx-admin-b','Admin B'),
      ($3,'qx-doctor-a','Doctor A'),($4,'qx-doctor-b','Doctor B')`,
    [ids.shared, ids.adminB, ids.doctorUserA, ids.doctorUserB],
  );
  await pool.query(
    `INSERT INTO clinics(id,tenant_key,name,queue_defer_enabled) VALUES
      ($1,'qx-a','QX Clinic A',true),($2,'qx-b','QX Clinic B',true)`,
    [ids.clinicA, ids.clinicB],
  );
  await pool.query(
    `INSERT INTO clinic_memberships(clinic_id,user_id,role) VALUES
      ($1,$3,'receptionist'),($2,$3,'receptionist'),($2,$4,'clinic_admin')`,
    [ids.clinicA, ids.clinicB, ids.shared, ids.adminB],
  );
  await pool.query(
    `INSERT INTO doctor_profiles(id,user_id,display_name) VALUES
      ($1,$2,'Dr QX A'),($3,$4,'Dr QX B')`,
    [ids.doctorA, ids.doctorUserA, ids.doctorB, ids.doctorUserB],
  );
  await pool.query(
    `INSERT INTO doctor_clinics(clinic_id,doctor_id) VALUES($1,$2),($3,$4)`,
    [ids.clinicA, ids.doctorA, ids.clinicB, ids.doctorB],
  );
  await pool.query(
    `INSERT INTO consultation_sessions
      (id,clinic_id,doctor_id,service_date,starts_at,ends_at,status)
      VALUES
      ($1,$2,$3,'2026-09-18','2026-09-18 09:00Z','2026-09-18 12:00Z','open'),
      ($4,$5,$6,'2026-09-18','2026-09-18 09:00Z','2026-09-18 12:00Z','open')`,
    [
      ids.sessionA,
      ids.clinicA,
      ids.doctorA,
      ids.sessionB,
      ids.clinicB,
      ids.doctorB,
    ],
  );
});
afterAll(async () => {
  // migration-chain validates a probe constraint against every audit row.
  await pool.query('TRUNCATE audit_events, clinics, users CASCADE');
  await pool.end();
});

async function checkedIn(scope: Scope, sessionId: string, name: string) {
  const queue = new QueueService(pool);
  const item = await queue.registerWalkIn(scope, sessionId, {
    privateDisplayName: name,
    preferredLocale: 'fr',
    idempotencyKey: key(),
    correlationId: 'qx-register',
  });
  await queue.command(scope, sessionId, item.entry.id, {
    command: 'check_in',
    reason: 'arrived',
    idempotencyKey: key(),
    correlationId: 'qx-check-in',
  });
  return item.entry.id;
}
function defer(
  scope: Scope,
  sessionId: string,
  entryId: string,
  idempotencyKey: string,
) {
  return new QueueDeferService(pool).defer(scope, sessionId, entryId, {
    reason: 'Patient stepped out',
    idempotencyKey,
    correlationId: 'qx-defer',
  });
}
async function orders(sessionId: string) {
  const rows = await pool.query<{ id: string; o: string; state: string }>(
    `SELECT id, eligibility_order::text o, state FROM queue_entries
      WHERE session_id=$1 ORDER BY eligibility_order`,
    [sessionId],
  );
  return rows.rows.map((r) => [r.id, r.o, r.state]);
}
async function version(sessionId: string) {
  const rows = await pool.query<{ v: string }>(
    'SELECT queue_order_version::text v FROM consultation_sessions WHERE id=$1',
    [sessionId],
  );
  return Number(rows.rows[0]!.v);
}
async function deferAudits() {
  const rows = await pool.query<{ clinic_id: string; entity_id: string }>(
    `SELECT clinic_id, entity_id FROM audit_events
      WHERE action='queue_entry.defer' ORDER BY clinic_id, entity_id`,
  );
  return rows.rows;
}
async function receiptsFor(idempotencyKey: string) {
  const rows = await pool.query<{ clinic_id: string; queue_entry_id: string }>(
    `SELECT clinic_id, queue_entry_id FROM queue_command_receipts
      WHERE idempotency_key=$1 ORDER BY clinic_id`,
    [idempotencyKey],
  );
  return rows.rows;
}

describe('TAB-P1-09 concurrent cross-clinic defer', () => {
  it('keeps concurrent same-key defers in two clinics inside each clinic and refuses the cross-clinic racer', async () => {
    const a1 = await checkedIn(scopeA, ids.sessionA, 'A1');
    const a2 = await checkedIn(scopeA, ids.sessionA, 'A2');
    const b1 = await checkedIn(scopeB, ids.sessionB, 'B1');
    const b2 = await checkedIn(scopeB, ids.sessionB, 'B2');
    const before = {
      a: await version(ids.sessionA),
      b: await version(ids.sessionB),
    };

    const results = await Promise.allSettled([
      defer(scopeA, ids.sessionA, a1, 'qx-shared-key'),
      defer(scopeB, ids.sessionB, b1, 'qx-shared-key'),
      // Clinic B admin addressing clinic A's session and entry.
      defer(adminB, ids.sessionA, a1, 'qx-racer-1'),
      // Clinic B admin addressing clinic A's entry through its own session.
      defer(adminB, ids.sessionB, a1, 'qx-racer-2'),
    ]);

    expect(results[0]).toMatchObject({
      status: 'fulfilled',
      value: { id: a1, state: 'checked_in' },
    });
    expect(results[1]).toMatchObject({
      status: 'fulfilled',
      value: { id: b1, state: 'checked_in' },
    });
    expect(results[2]).toMatchObject({ status: 'rejected' });
    expect(String((results[2] as PromiseRejectedResult).reason)).toContain(
      'Consultation session was not found in this clinic',
    );
    expect(results[3]).toMatchObject({ status: 'rejected' });
    expect(String((results[3] as PromiseRejectedResult).reason)).toContain(
      'Queue entry was not found in this clinic and session',
    );

    // Each clinic's own defer moved only its own entry to its own tail.
    expect(await orders(ids.sessionA)).toEqual([
      [a2, '2', 'checked_in'],
      [a1, '3', 'checked_in'],
    ]);
    expect(await orders(ids.sessionB)).toEqual([
      [b2, '2', 'checked_in'],
      [b1, '3', 'checked_in'],
    ]);
    expect(await version(ids.sessionA)).toBe(before.a + 1);
    expect(await version(ids.sessionB)).toBe(before.b + 1);

    // Receipts and audit rows stay per clinic; the racers left none.
    const expectedA = { clinic_id: ids.clinicA, queue_entry_id: a1 };
    const expectedB = { clinic_id: ids.clinicB, queue_entry_id: b1 };
    expect(await receiptsFor('qx-shared-key')).toEqual(
      [expectedA, expectedB].sort((x, y) =>
        x.clinic_id.localeCompare(y.clinic_id),
      ),
    );
    expect(await receiptsFor('qx-racer-1')).toEqual([]);
    expect(await receiptsFor('qx-racer-2')).toEqual([]);
    expect(await deferAudits()).toEqual(
      [
        { clinic_id: ids.clinicA, entity_id: a1 },
        { clinic_id: ids.clinicB, entity_id: b1 },
      ].sort((x, y) => x.clinic_id.localeCompare(y.clinic_id)),
    );

    // Replaying the shared key in each clinic returns that clinic's own
    // receipt and applies nothing again.
    await expect(
      defer(scopeA, ids.sessionA, a1, 'qx-shared-key'),
    ).resolves.toMatchObject({ id: a1 });
    await expect(
      defer(scopeB, ids.sessionB, b1, 'qx-shared-key'),
    ).resolves.toMatchObject({ id: b1 });
    expect(await version(ids.sessionA)).toBe(before.a + 1);
    expect(await version(ids.sessionB)).toBe(before.b + 1);
  });

  it('positive control: the clinic B admin may defer in its own clinic, so the racer was refused for the cross-clinic scope', async () => {
    await checkedIn(scopeB, ids.sessionB, 'B1');
    const b2 = await checkedIn(scopeB, ids.sessionB, 'B2');
    const a1 = await checkedIn(scopeA, ids.sessionA, 'A1');

    const results = await Promise.allSettled([
      defer(adminB, ids.sessionB, b2, 'qx-control'),
      defer(adminB, ids.sessionA, a1, 'qx-control-racer'),
    ]);
    expect(results[0]).toMatchObject({
      status: 'fulfilled',
      value: { id: b2, state: 'checked_in' },
    });
    expect(results[1]).toMatchObject({ status: 'rejected' });
    expect(await orders(ids.sessionA)).toEqual([[a1, '1', 'checked_in']]);
  });
});
