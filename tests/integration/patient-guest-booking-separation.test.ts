import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../../scripts/db/lib';
import {
  GET as meGet,
  POST as signInPost,
} from '@/app/api/patient/session/route';
import { POST as guestBookingRoute } from '@/app/api/public/bookings/route';
import { registerPatientAccount } from '@/modules/identity/patient-credentials';
import { PublicAvailabilitySelectionService } from '@/modules/public-availability-selection';
import { closePool, getPool } from '@/platform/database/pool';

// TAB-P1-01 "guest-without-account unchanged": a patient account must not
// alter the public guest booking route. A live patient cookie sent along is
// ignored (no account link, no cookie change, same public shape), and a
// guest without any account books as before.
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const selectionSecret = 'p1-01-guest-separation-selection-secret-long-enough';
const EMAIL = 'guest.separation@example.test';
const PASSWORD = 'correct horse battery';

beforeAll(async () => {
  process.env.STAFF_SESSION_SECRET =
    'patient-guest-separation-secret-at-least-32-chars';
  await migrate();
});
beforeEach(async () => {
  process.env.PUBLIC_AVAILABILITY_SELECTION_SECRET = selectionSecret;
  await pool.query(`TRUNCATE staff_sign_in_rate_limit_buckets, public_guest_booking_receipts, guest_credentials, guest_exchange_ids,
    audit_events, queue_reorder_receipts, queue_command_receipts, queue_registration_receipts,
    appointments, appointment_booking_receipts, queue_entries, patient_operational_records,
    session_command_receipts, consultation_sessions, schedule_templates, patient_credentials,
    doctor_clinics, doctor_profiles, clinic_memberships, clinics, users CASCADE`);
});
afterAll(async () => {
  await closePool();
  await pool.end();
});

async function seedSession() {
  const clinicId = randomUUID();
  const doctorId = randomUUID();
  const doctorUserId = randomUUID();
  const sessionId = randomUUID();
  const startsAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const endsAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
  await pool.query(
    `INSERT INTO users (id, auth_subject, display_name) VALUES ($1, $2, 'Sep Doctor')`,
    [doctorUserId, `p1-01-sep-doctor-${doctorUserId}`],
  );
  await pool.query(
    `INSERT INTO clinics (id, tenant_key, name, status) VALUES ($1, $2, 'Sep Clinic', 'active')`,
    [clinicId, `p1-01-sep-clinic-${clinicId}`],
  );
  await pool.query(
    `INSERT INTO doctor_profiles (id, user_id, display_name) VALUES ($1, $2, 'Sep Doctor')`,
    [doctorId, doctorUserId],
  );
  await pool.query(
    `INSERT INTO doctor_clinics (clinic_id, doctor_id) VALUES ($1, $2)`,
    [clinicId, doctorId],
  );
  await pool.query(
    `INSERT INTO consultation_sessions
       (id, clinic_id, doctor_id, service_date, starts_at, ends_at, status)
     VALUES ($1, $2, $3, (now() AT TIME ZONE 'utc')::date, $4, $5, 'planned')`,
    [sessionId, clinicId, doctorId, startsAt, endsAt],
  );
  const reference = await new PublicAvailabilitySelectionService(
    pool,
    selectionSecret,
  ).issue({ clinicId, doctorId, sessionId, startsAt, endsAt });
  if (!reference) throw new Error('selection reference not issued');
  return reference;
}

function book(reference: string, headers: Record<string, string> = {}) {
  return guestBookingRoute(
    new Request('http://localhost/api/public/bookings', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': `sep-${randomUUID()}`,
        ...headers,
      },
      body: JSON.stringify({
        selectionReference: reference,
        privateDisplayName: 'Separate Guest',
        contactPhone: '+213555030303',
        preferredLocale: 'fr',
        contactPreference: 'phone',
      }),
    }),
  );
}

const me = (cookie: string) =>
  meGet(
    new Request('http://localhost/api/patient/session', {
      headers: { cookie },
    }),
  );

const PUBLIC_KEYS = [
  'endsAt',
  'guestAccessExpiresAt',
  'guestBearer',
  'queueLabel',
  'serviceDate',
  'startsAt',
].sort();

async function linkedRecords() {
  const result = await pool.query<{ total: string; linked: string }>(
    `SELECT count(*)::text total,
            count(account_user_id)::text linked
       FROM patient_operational_records`,
  );
  return result.rows[0];
}

describe('TAB-P1-01 guest booking stays account-less', () => {
  it('ignores a live patient cookie: no account link, no cookie change, same public shape', async () => {
    const registered = await registerPatientAccount(getPool(), {
      email: EMAIL,
      displayName: 'Separate Patient',
      password: PASSWORD,
    });
    if (!registered.ok) throw new Error('setup failed');
    const signIn = await signInPost(
      new Request('http://localhost/api/patient/session', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost',
        },
        body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
      }),
    );
    const token = /tabibi_patient_session=([^;]+)/.exec(
      signIn.headers.get('set-cookie') ?? '',
    )?.[1];
    expect(token).toBeTruthy();
    const cookie = `tabibi_patient_session=${token}`;
    // Positive control: the cookie really is a live patient session.
    expect((await me(cookie)).status).toBe(200);

    const reference = await seedSession();
    const response = await book(reference, { cookie });

    expect(response.status).toBe(201);
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(Object.keys(await response.json()).sort()).toEqual(PUBLIC_KEYS);
    expect(await linkedRecords()).toEqual({ total: '1', linked: '0' });
    const accountRows = await pool.query(
      `SELECT 1 FROM patient_operational_records WHERE account_user_id = $1`,
      [registered.userId],
    );
    expect(accountRows.rowCount).toBe(0);
    // The guest booking neither revoked nor replaced the patient session.
    expect((await me(cookie)).status).toBe(200);
  });

  it('books a guest without any account and creates no user', async () => {
    const reference = await seedSession();
    const usersBefore = await pool.query(`SELECT count(*)::int n FROM users`);

    const response = await book(reference);

    expect(response.status).toBe(201);
    expect(Object.keys(await response.json()).sort()).toEqual(PUBLIC_KEYS);
    expect(await linkedRecords()).toEqual({ total: '1', linked: '0' });
    const usersAfter = await pool.query(`SELECT count(*)::int n FROM users`);
    expect(usersAfter.rows[0].n).toBe(usersBefore.rows[0].n);
  });
});
