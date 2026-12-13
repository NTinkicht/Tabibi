import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { QueueDeferService, QueueService } from '@/modules/queue';
import { GuestAccessService } from '@/modules/guest-access';
import {
  GuestStatusService,
  toPublicGuestQueueStatusSnapshot,
} from '@/modules/guest-status';
import { migrate } from '../../scripts/db/lib';

// TAB-P1-09 slice 7: guest status read and privacy after a receptionist defer.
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
const key = () => `qd-${++seq}`;
const queue = () => new QueueService(pool);
const svc = () => new QueueDeferService(pool);

beforeAll(async () => migrate());
beforeEach(async () => {
  await pool.query(`TRUNCATE guest_status_rate_limit_buckets, guest_credentials, guest_exchange_ids,
    appointment_lifecycle_receipts, appointment_booking_receipts,
    appointments, audit_events, queue_command_receipts,
    queue_reorder_receipts, queue_registration_receipts, queue_entries,
    patient_operational_records, session_command_receipts,
    consultation_sessions, schedule_templates, doctor_clinics, doctor_profiles,
    clinic_memberships, clinics, users CASCADE`);
  await pool.query(
    `INSERT INTO users(id,auth_subject,display_name) VALUES
      ($1,'qd-reception','Reception'),($2,'qd-doctor','Doctor'),
      ($3,'qd-doctor-role','Doctor Role'),($4,'qd-outsider','Outsider')`,
    [ids.receptionist, ids.doctorUser, ids.doctorRole, ids.outsider],
  );
  await pool.query(
    `INSERT INTO clinics(id,tenant_key,name,queue_defer_enabled) VALUES
      ($1,'qd-a','QD Clinic',true),($2,'qd-b','QD Other',true)`,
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
    correlationId: 'qd-register',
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
    correlationId: 'qd-cmd',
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
      correlationId: 'qd-defer',
    },
  );
}

const NOW = new Date('2026-09-18T09:30:00Z');
async function bearerFor(entryId: string) {
  const access = new GuestAccessService(pool);
  const target = {
    clinicId: ids.clinic,
    sessionId: ids.session,
    queueEntryId: entryId,
  };
  await pool.query(
    `UPDATE patient_operational_records SET contact_phone='0555000000'
      WHERE id=(SELECT patient_id FROM queue_entries WHERE id=$1)`,
    [entryId],
  );
  const issued = await access.issue(
    target,
    ids.receptionist,
    new Date('2026-09-18T09:00:00Z'),
  );
  return (
    await access.consume(
      issued.exchangeId,
      target,
      new Date('2026-09-18T09:01:00Z'),
    )
  ).bearer;
}
const status = (bearer: string) =>
  new GuestStatusService(pool).getSnapshot(bearer, NOW);
async function activeSnapshot(bearer: string) {
  const snapshot = await status(bearer);
  if (snapshot.terminal) throw new Error('expected a non-terminal snapshot');
  return snapshot;
}

describe('guest status after a receptionist defer', () => {
  it('moves a deferred checked_in guest behind the cohort and advances the order version', async () => {
    const a = await checkedIn('Alpha Private');
    await checkedIn('Beta Private');
    await checkedIn('Gamma Private');
    const bearer = await bearerFor(a);

    // Positive control: before the defer the guest is at the head.
    const before = await activeSnapshot(bearer);
    expect(before).toMatchObject({
      queueState: 'checked_in',
      patientsAhead: 0,
      positionKind: 'live',
    });

    await defer(a);

    const after = await activeSnapshot(bearer);
    expect(after).toMatchObject({
      queueState: 'checked_in',
      patientsAhead: 2,
      positionKind: 'live',
    });
    expect(after.session.queueOrderVersion).toBeGreaterThan(
      before.session.queueOrderVersion,
    );
    // The credential is untouched: the deferred guest remains eligible.
    const credential = await pool.query<{ revoked_at: Date | null }>(
      'SELECT revoked_at FROM guest_credentials WHERE queue_entry_id=$1',
      [a],
    );
    expect(credential.rows[0]!.revoked_at).toBeNull();
  });

  it('reads a deferred called guest as checked_in with no residual called priority', async () => {
    const a = await checkedIn('Alpha Private');
    const b = await checkedIn('Beta Private');
    await cmd(a, 'call');
    const bearerA = await bearerFor(a);
    const bearerB = await bearerFor(b);

    expect(await activeSnapshot(bearerA)).toMatchObject({
      queueState: 'called',
      patientsAhead: 0,
    });
    expect(await activeSnapshot(bearerB)).toMatchObject({ patientsAhead: 1 });

    await defer(a);

    expect(await activeSnapshot(bearerA)).toMatchObject({
      queueState: 'checked_in',
      patientsAhead: 1,
    });
    expect(await activeSnapshot(bearerB)).toMatchObject({
      queueState: 'checked_in',
      patientsAhead: 0,
    });
  });

  it('keeps the public wire snapshot free of the defer fact, reason and internal ids', async () => {
    const a = await checkedIn('Alpha Private');
    await checkedIn('Beta Private');
    const bearer = await bearerFor(a);
    const reason = 'Patient stepped out secret-reason';
    const publicBefore = toPublicGuestQueueStatusSnapshot(
      await activeSnapshot(bearer),
    );
    await defer(a, { reason });

    const publicAfter = toPublicGuestQueueStatusSnapshot(
      await activeSnapshot(bearer),
    );
    // The wire shape is unchanged by the defer: same allow-listed keys.
    expect(Object.keys(publicAfter).sort()).toEqual(
      Object.keys(publicBefore).sort(),
    );
    const wire = JSON.stringify(publicAfter);
    for (const forbidden of [
      'secret-reason',
      'stepped out',
      'defer',
      'Alpha Private',
      ids.clinic,
      ids.session,
      a,
    ]) {
      expect(wire.toLowerCase()).not.toContain(forbidden.toLowerCase());
    }
    // Control: the defer really happened (the audit row carries the reason).
    const audit = await pool.query(
      `SELECT 1 FROM audit_events WHERE metadata::text LIKE '%secret-reason%'`,
    );
    expect(audit.rowCount).toBeGreaterThan(0);
  });

  // The guest status SSE route emits a change event only when its projection
  // identity (queue state, patients ahead, position kind, delay and queue order
  // versions, ...) differs. At a fixed clock the whole snapshot is a superset of
  // that identity, so comparing snapshots proves when an event can be emitted.
  it('changes a bystander guest stream identity after a committed defer and no guest identity after a refused defer', async () => {
    const a = await checkedIn('Alpha Private');
    const b = await checkedIn('Beta Private');
    const waiting = await walkIn('Waiting Private');
    const bearerA = await bearerFor(a);
    const bearerB = await bearerFor(b);

    const beforeA = await activeSnapshot(bearerA);
    const beforeB = await activeSnapshot(bearerB);
    expect(beforeB).toMatchObject({
      queueState: 'checked_in',
      patientsAhead: 1,
    });

    // Refused for state: a waiting entry cannot be deferred.
    await expect(defer(waiting)).rejects.toThrow(
      'Only checked-in or called entries can be deferred',
    );
    expect(await activeSnapshot(bearerA)).toEqual(beforeA);
    expect(await activeSnapshot(bearerB)).toEqual(beforeB);

    // Positive control: the committed defer of A moves the bystander B.
    await defer(a);
    const afterB = await activeSnapshot(bearerB);
    expect(afterB).toMatchObject({
      queueState: 'checked_in',
      patientsAhead: 0,
    });
    expect(afterB.session.queueOrderVersion).toBe(
      beforeB.session.queueOrderVersion + 1,
    );
    expect(afterB.session.delayVersion).toBe(beforeB.session.delayVersion);
    expect(afterB).not.toEqual(beforeB);
  });
});
