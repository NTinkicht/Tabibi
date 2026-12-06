import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../../scripts/db/lib';
import {
  GuestAccessRejectedError,
  GuestAccessService,
} from '@/modules/guest-access';
import { GuestNotificationInboxService } from '@/modules/guest-notification-inbox';
import { GuestStatusService } from '@/modules/guest-status';
import { PublicAvailabilitySelectionService } from '@/modules/public-availability-selection';
import { PublicGuestBookingService } from '@/modules/public-guest-booking';
import {
  PublicGuestBookingCheckInRejectedError,
  PublicGuestBookingCheckInService,
} from '@/modules/public-guest-booking-check-in';
import {
  PublicGuestBookingStatusRejectedError,
  PublicGuestBookingStatusService,
} from '@/modules/public-guest-booking-status';

// TAB-P0-08 / SECURITY.md "Class non-interchangeability": both guest credential
// classes share the signed `<id>.<secret>.<sig>` format, so each route must
// refuse a valid credential of the other class presented through its own
// transport. Every refusal has a positive control of the right class on the
// same queue entry, so the refusal is caused by the class alone.

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 8 });
const selectionSecret =
  'p0-08-selection-secret-that-is-deliberately-long-enough';
const now = new Date('2099-02-01T00:00:00.000Z');

beforeAll(async () => migrate());
beforeEach(async () => {
  await pool.query(`TRUNCATE public_guest_booking_receipts, guest_credentials, guest_exchange_ids,
    audit_events, queue_reorder_receipts, queue_command_receipts, queue_registration_receipts,
    appointments, appointment_booking_receipts, queue_entries, patient_operational_records,
    session_command_receipts, consultation_sessions, schedule_templates,
    doctor_clinics, doctor_profiles, clinic_memberships, clinics, users CASCADE`);
});
afterAll(async () => pool.end());

type SeededBooking = {
  clinicId: string;
  doctorId: string;
  sessionId: string;
  queueEntryId: string;
  appointmentId: string;
  bearer: string;
  privateDisplayName: string;
  contactPhone: string;
};

async function createBooking(
  suffix: string,
  preferredLocale: 'ar' | 'fr' = 'fr',
): Promise<SeededBooking> {
  const clinicId = randomUUID();
  const doctorId = randomUUID();
  const doctorUserId = randomUUID();
  const sessionId = randomUUID();
  const startsAt = '2099-03-01T08:00:00.000Z';
  const endsAt = '2099-03-01T09:00:00.000Z';
  const privateDisplayName = `Private Guest ${suffix}`;
  const contactPhone = `+21355501${suffix.padStart(4, '0')}`;

  await pool.query(
    `INSERT INTO users (id, auth_subject, display_name) VALUES ($1, $2, 'Private Doctor')`,
    [doctorUserId, `p008-doctor-${doctorUserId}`],
  );
  await pool.query(
    `INSERT INTO clinics (id, tenant_key, name, status) VALUES ($1, $2, 'Private Clinic', 'active')`,
    [clinicId, `p008-clinic-${clinicId}`],
  );
  await pool.query(
    `INSERT INTO doctor_profiles (id, user_id, display_name) VALUES ($1, $2, 'Private Doctor')`,
    [doctorId, doctorUserId],
  );
  await pool.query(
    `INSERT INTO doctor_clinics (clinic_id, doctor_id) VALUES ($1, $2)`,
    [clinicId, doctorId],
  );
  await pool.query(
    `INSERT INTO consultation_sessions
       (id, clinic_id, doctor_id, service_date, starts_at, ends_at, status)
     VALUES ($1, $2, $3, '2099-03-01', $4, $5, 'planned')`,
    [sessionId, clinicId, doctorId, startsAt, endsAt],
  );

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

  const booking = await new PublicGuestBookingService(
    pool,
    selections,
    () => now,
  ).book({
    selectionReference,
    privateDisplayName,
    contactPhone,
    contactEmail: `${suffix}@example.com`,
    preferredLocale,
    contactPreference: 'phone',
    idempotencyKey: `p008-${suffix}`,
    correlationId: `p008-correlation-${suffix}`,
  });

  const internal = await pool.query<{
    id: string;
    queue_entry_id: string;
  }>(
    `SELECT id, queue_entry_id
       FROM appointments
      WHERE clinic_id=$1 AND session_id=$2`,
    [clinicId, sessionId],
  );
  const row = internal.rows[0];
  if (!row) throw new Error('booking internals not created');

  return {
    clinicId,
    doctorId,
    sessionId,
    queueEntryId: row.queue_entry_id,
    appointmentId: row.id,
    bearer: booking.guestBearer,
    privateDisplayName,
    contactPhone,
  };
}

/** Mints an exchange-origin status credential for the booked entry. */
async function statusBearerFor(booking: SeededBooking): Promise<string> {
  const actor = randomUUID();
  await pool.query(
    `INSERT INTO users (id, auth_subject, display_name) VALUES ($1, $2, 'Reception')`,
    [actor, `p008-reception-${actor}`],
  );
  await pool.query(
    `INSERT INTO clinic_memberships (clinic_id, user_id, role) VALUES ($1, $2, 'receptionist')`,
    [booking.clinicId, actor],
  );
  const target = {
    clinicId: booking.clinicId,
    sessionId: booking.sessionId,
    queueEntryId: booking.queueEntryId,
  };
  const access = new GuestAccessService(pool);
  const issued = await access.issue(target, actor, now);
  return (await access.consume(issued.exchangeId, target, now)).bearer;
}

async function credentialClasses() {
  const result = await pool.query<{ credential_class: string }>(
    `SELECT credential_class FROM guest_credentials ORDER BY credential_class`,
  );
  return result.rows.map((row) => row.credential_class);
}

describe('TAB-P0-08 guest credential class non-interchangeability (PostgreSQL)', () => {
  it('cookie-only status reads refuse a booking bearer placed in the status cookie', async () => {
    const booking = await createBooking('2001');
    const statusBearer = await statusBearerFor(booking);
    expect(await credentialClasses()).toEqual(['booking', 'status']);
    const status = new GuestStatusService(pool);

    const control = await status.getSnapshot(statusBearer, now);
    expect(control.terminal).toBe(false);
    await expect(
      status.getSnapshot(booking.bearer, now),
    ).rejects.toBeInstanceOf(GuestAccessRejectedError);
  });

  it('the terminal summary path also refuses a booking bearer', async () => {
    const booking = await createBooking('2002');
    const statusBearer = await statusBearerFor(booking);
    await pool.query(
      `UPDATE queue_entries SET state='cancelled', updated_at=$2 WHERE id=$1`,
      [booking.queueEntryId, now],
    );
    const status = new GuestStatusService(pool);

    const control = await status.getSnapshot(statusBearer, now);
    expect(control).toMatchObject({ terminal: true, finalStatus: 'cancelled' });
    await expect(
      status.getSnapshot(booking.bearer, now),
    ).rejects.toBeInstanceOf(GuestAccessRejectedError);
  });

  it('the cookie-only guest inbox refuses a booking bearer', async () => {
    const booking = await createBooking('2003');
    const statusBearer = await statusBearerFor(booking);
    const inbox = new GuestNotificationInboxService(pool);

    await expect(inbox.getSnapshot(statusBearer, 10)).resolves.toBeDefined();
    await expect(inbox.getSnapshot(booking.bearer, 10)).rejects.toBeInstanceOf(
      GuestAccessRejectedError,
    );
  });

  it('the Authorization-only booking status read refuses an exchange-origin status bearer', async () => {
    const booking = await createBooking('2004');
    const statusBearer = await statusBearerFor(booking);
    const service = new PublicGuestBookingStatusService(
      pool,
      undefined,
      () => now,
    );

    await expect(service.get(booking.bearer)).resolves.toBeDefined();
    await expect(service.get(statusBearer)).rejects.toBeInstanceOf(
      PublicGuestBookingStatusRejectedError,
    );
  });

  it('WU65 explicit check-in refuses an exchange-origin status bearer and writes nothing', async () => {
    const booking = await createBooking('2005');
    const statusBearer = await statusBearerFor(booking);
    await pool.query(
      `UPDATE consultation_sessions SET status='open' WHERE id=$1 AND clinic_id=$2`,
      [booking.sessionId, booking.clinicId],
    );
    const service = new PublicGuestBookingCheckInService(pool, () => now);

    await expect(
      service.checkIn(statusBearer, 'p008-op-status'),
    ).rejects.toBeInstanceOf(PublicGuestBookingCheckInRejectedError);
    const untouched = await pool.query<{ state: string }>(
      `SELECT state FROM queue_entries WHERE id=$1`,
      [booking.queueEntryId],
    );
    expect(untouched.rows[0]?.state).toBe('waiting');
    await expect(
      service.checkIn(booking.bearer, 'p008-op-booking'),
    ).resolves.toEqual({ status: 'checked_in', reconciled: false });
  });
});
