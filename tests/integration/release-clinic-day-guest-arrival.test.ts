import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../../scripts/db/lib';
import { PublicAvailabilitySelectionService } from '@/modules/public-availability-selection';
import { PublicGuestBookingService } from '@/modules/public-guest-booking';
import {
  PublicGuestBookingCheckInRejectedError,
  PublicGuestBookingCheckInService,
} from '@/modules/public-guest-booking-check-in';
import {
  PublicGuestLiveQueueStatusRejectedError,
  PublicGuestLiveQueueStatusService,
} from '@/modules/public-guest-live-queue-status';
import { QueueConflictError, QueueService } from '@/modules/queue';

// TAB-P0-16 slice 3: two clinics each take a guest booking; the guest arrives
// with a bearer capability, staff progress the queue, and the live status
// capability is read during the day and never crosses clinics.

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 8 });
const selectionSecret =
  'day-guest-selection-secret-that-is-deliberately-long-enough';
const now = new Date('2099-05-01T00:00:00.000Z');

beforeAll(async () => migrate());
beforeEach(async () => {
  await pool.query(`TRUNCATE public_guest_check_in_operations, public_guest_booking_receipts,
    guest_credentials, guest_exchange_ids,
    audit_events, queue_reorder_receipts, queue_command_receipts, queue_registration_receipts,
    appointments, appointment_booking_receipts, queue_entries, patient_operational_records,
    session_command_receipts, consultation_sessions, schedule_templates,
    doctor_clinics, doctor_profiles, clinic_memberships, clinics, users CASCADE`);
});
afterAll(async () => pool.end());

type Booking = {
  clinicId: string;
  doctorId: string;
  sessionId: string;
  queueEntryId: string;
  appointmentId: string;
  credentialId: string;
  receptionistId: string;
  bearer: string;
  privateDisplayName: string;
  contactPhone: string;
};

async function createBooking(
  suffix: string,
  existing?: Booking,
): Promise<Booking> {
  let receptionistId = existing?.receptionistId ?? '';
  const clinicId = existing?.clinicId ?? randomUUID();
  const doctorId = existing?.doctorId ?? randomUUID();
  const sessionId = existing?.sessionId ?? randomUUID();
  const startsAt = '2099-05-15T08:00:00.000Z';
  const endsAt = '2099-05-15T09:00:00.000Z';
  const privateDisplayName = `Private Guest ${suffix}`;
  const contactPhone = `+21355503${suffix.padStart(4, '0')}`;

  if (!existing) {
    const doctorUserId = randomUUID();
    receptionistId = randomUUID();
    await pool.query(
      `INSERT INTO users (id, auth_subject, display_name) VALUES ($1,$2,'Reception')`,
      [receptionistId, `day-reception-${receptionistId}`],
    );
    await pool.query(
      `INSERT INTO users (id, auth_subject, display_name) VALUES ($1,$2,'Private Doctor')`,
      [doctorUserId, `wu62-doctor-${doctorUserId}`],
    );
    await pool.query(
      `INSERT INTO clinics (id, tenant_key, name, status) VALUES ($1,$2,'Private Clinic','active')`,
      [clinicId, `wu62-clinic-${clinicId}`],
    );
    await pool.query(
      `INSERT INTO clinic_memberships(clinic_id,user_id,role) VALUES ($1,$2,'receptionist')`,
      [clinicId, receptionistId],
    );
    await pool.query(
      `INSERT INTO doctor_profiles (id, user_id, display_name) VALUES ($1,$2,'Private Doctor')`,
      [doctorId, doctorUserId],
    );
    await pool.query(
      `INSERT INTO doctor_clinics (clinic_id, doctor_id) VALUES ($1,$2)`,
      [clinicId, doctorId],
    );
    await pool.query(
      `INSERT INTO consultation_sessions
      (id, clinic_id, doctor_id, service_date, starts_at, ends_at, status)
      VALUES ($1,$2,$3,'2099-05-15',$4,$5,'planned')`,
      [sessionId, clinicId, doctorId, startsAt, endsAt],
    );
  }

  const selections = new PublicAvailabilitySelectionService(
    pool,
    selectionSecret,
    () => now,
    60_000,
  );
  const selectionReference = await selections.issue({
    clinicId,
    doctorId,
    sessionId,
    startsAt,
    endsAt,
  });
  if (!selectionReference) throw new Error('selection reference not issued');
  const booked = await new PublicGuestBookingService(
    pool,
    selections,
    () => now,
  ).book({
    selectionReference,
    privateDisplayName,
    contactPhone,
    contactEmail: `${suffix}@example.com`,
    preferredLocale: 'fr',
    contactPreference: 'phone',
    idempotencyKey: `wu62-${suffix}`,
    correlationId: `wu62-correlation-${suffix}`,
  });
  const internal = await pool.query<{
    id: string;
    queue_entry_id: string;
    credential_id: string;
  }>(
    `SELECT appointment.id, appointment.queue_entry_id, credential.id AS credential_id
       FROM appointments appointment
       JOIN patient_operational_records patient ON patient.id=appointment.patient_id
       JOIN guest_credentials credential ON credential.queue_entry_id=appointment.queue_entry_id
      WHERE appointment.clinic_id=$1 AND appointment.session_id=$2 AND patient.contact_phone=$3`,
    [clinicId, sessionId, contactPhone],
  );
  const row = internal.rows[0];
  if (!row) throw new Error('booking internals not created');
  return {
    clinicId,
    doctorId,
    sessionId,
    queueEntryId: row.queue_entry_id,
    appointmentId: row.id,
    receptionistId,
    credentialId: row.credential_id,
    bearer: booked.guestBearer,
    privateDisplayName,
    contactPhone,
  };
}

async function openSession(booking: Booking) {
  await pool.query(
    `UPDATE consultation_sessions SET status='open' WHERE id=$1 AND clinic_id=$2`,
    [booking.sessionId, booking.clinicId],
  );
}

const scopeOf = (booking: Booking) => ({
  clinicId: booking.clinicId,
  actorUserId: booking.receptionistId,
});

async function entryState(booking: Booking) {
  return (
    await pool.query<{ state: string }>(
      `SELECT state::text AS state FROM queue_entries WHERE id=$1`,
      [booking.queueEntryId],
    )
  ).rows[0]!.state;
}

describe('TAB-P0-16 guest arrival and live status in the clinic day', () => {
  it('lets a guest arrive and follow staff progress in its own clinic without touching the other clinic', async () => {
    const a = await createBooking('7001');
    const b = await createBooking('7002');
    await openSession(a);
    await openSession(b);
    const checkIn = new PublicGuestBookingCheckInService(pool, () => now);
    const status = new PublicGuestLiveQueueStatusService(pool, () => now);
    const queue = new QueueService(pool);

    await expect(status.get(a.bearer)).resolves.toMatchObject({
      bookingState: 'confirmed',
      queueState: 'waiting',
    });
    await expect(checkIn.checkIn(a.bearer, 'day-op-a')).resolves.toEqual({
      status: 'checked_in',
      reconciled: false,
    });
    await expect(status.get(a.bearer)).resolves.toMatchObject({
      bookingState: 'checked_in',
      queueState: 'checked_in',
    });

    await queue.command(scopeOf(a), a.sessionId, a.queueEntryId, {
      command: 'call',
      idempotencyKey: 'day-call-a',
      correlationId: 'day-call-a',
    });
    await expect(status.get(a.bearer)).resolves.toMatchObject({
      queueState: 'called',
    });

    // Clinic B never moved: still confirmed and waiting for its own guest.
    expect(await entryState(b)).toBe('waiting');
    await expect(status.get(b.bearer)).resolves.toMatchObject({
      bookingState: 'confirmed',
      queueState: 'waiting',
    });
  });

  it('keeps each guest capability and each clinic staff scope to its own clinic', async () => {
    const a = await createBooking('7101');
    const b = await createBooking('7102');
    await openSession(a);
    await openSession(b);
    const checkIn = new PublicGuestBookingCheckInService(pool, () => now);
    const status = new PublicGuestLiveQueueStatusService(pool, () => now);
    const queue = new QueueService(pool);

    // Positive control: each own staff scope can check in its own entry.
    await queue.command(scopeOf(b), b.sessionId, b.queueEntryId, {
      command: 'check_in',
      idempotencyKey: 'day-own-b',
      correlationId: 'day-own-b',
    });
    expect(await entryState(b)).toBe('checked_in');

    // Cross-clinic staff mutation is refused and changes nothing.
    await expect(
      queue.command(scopeOf(b), a.sessionId, a.queueEntryId, {
        command: 'check_in',
        idempotencyKey: 'day-cross-b',
        correlationId: 'day-cross-b',
      }),
    ).rejects.toBeInstanceOf(QueueConflictError);
    expect(await entryState(a)).toBe('waiting');

    // A garbage bearer is refused by both guest capabilities with no effect.
    await expect(
      status.get(`${a.bearer.slice(0, -4)}AAAA`),
    ).rejects.toBeInstanceOf(PublicGuestLiveQueueStatusRejectedError);
    await expect(
      checkIn.checkIn(`${a.bearer.slice(0, -4)}AAAA`, 'day-op-forged'),
    ).rejects.toBeInstanceOf(PublicGuestBookingCheckInRejectedError);
    expect(await entryState(a)).toBe('waiting');

    // The capability of A reads A only; its payload carries no B identifier.
    const read = await status.get(a.bearer);
    const serialized = JSON.stringify(read);
    for (const forbidden of [
      b.clinicId,
      b.sessionId,
      b.queueEntryId,
      b.privateDisplayName,
      b.contactPhone,
      b.bearer,
    ])
      expect(serialized).not.toContain(forbidden);
    expect(read).toMatchObject({ queueState: 'waiting' });
    await expect(status.get(b.bearer)).resolves.toMatchObject({
      queueState: 'checked_in',
    });
  });
});
