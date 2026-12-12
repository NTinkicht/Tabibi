import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../../scripts/db/lib';
import { GET as visitsGet } from '@/app/api/patient/visits/route';
import { POST as cancelPost } from '@/app/api/patient/visits/[appointmentId]/cancel/route';
import { POST as reschedulePost } from '@/app/api/patient/visits/[appointmentId]/reschedule/route';
import { GET as optionsGet } from '@/app/api/patient/visits/[appointmentId]/reschedule-options/route';
import { GET as listGet } from '@/app/api/patient/saved-doctors/route';
import {
  DELETE as removeDelete,
  PUT as savePut,
} from '@/app/api/patient/saved-doctors/[clinicId]/[doctorId]/route';
import { POST as signInPost } from '@/app/api/patient/session/route';
import { POST as logoutPost } from '@/app/api/patient/session/logout/route';
import { registerPatientAccount } from '@/modules/identity/patient-credentials';
import { closePool, getPool } from '@/platform/database/pool';

// TAB-P1-04 verification gaps: real logout/revocation against the real patient
// routes and database, and DST-straddling instants in visit history. The
// boundary matrix proves revoked rows are refused with a mocked database; this
// proves the same on the real stack with a positive control, and that refusal
// leaves state unchanged.
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 8 });
const SECRET = 'patient-visit-lifecycle-secret-at-least-32-chars';
const PASS = 'correct horse battery';
const A = 'leila.lifecycle@example.test';
const clinic: string = randomUUID();
const doctor: string = randomUUID();
const VISITS = 'http://localhost/api/patient/visits';
const SAVED = 'http://localhost/api/patient/saved-doctors';
const ORIGIN = 'http://localhost';
let accountId = '';

const login = async () => {
  const res = await signInPost(
    new Request('http://localhost/api/patient/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      body: JSON.stringify({ email: A, password: PASS }),
    }),
  );
  return `tabibi_patient_session=${/tabibi_patient_session=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')?.[1]}`;
};
const logout = (cookie: string) =>
  logoutPost(
    new Request('http://localhost/api/patient/session/logout', {
      method: 'POST',
      headers: { origin: ORIGIN, cookie },
    }),
  );
const ctxId = (id: string) => ({
  params: Promise.resolve({ appointmentId: id }),
});
const ctxDoc = {
  params: Promise.resolve({ clinicId: clinic, doctorId: doctor }),
};
const post = (path: string, cookie: string, body?: unknown) =>
  new Request(path, {
    method: 'POST',
    headers: {
      cookie,
      origin: ORIGIN,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

async function seedSession(startsAt: Date): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO consultation_sessions
       (id,clinic_id,doctor_id,service_date,starts_at,ends_at,status)
     VALUES($1,$2,$3,$4::date,$5,$6,'planned')`,
    [
      id,
      clinic,
      doctor,
      startsAt.toISOString().slice(0, 10),
      startsAt,
      new Date(startsAt.getTime() + 15 * 60_000),
    ],
  );
  return id;
}
/** Seeds one booked appointment for the account at `startsAt`. */
async function seedVisit(startsAt: Date): Promise<string> {
  const sessionId = await seedSession(startsAt);
  const patientId = randomUUID();
  const entryId = randomUUID();
  const appointmentId = randomUUID();
  await pool.query(
    `INSERT INTO patient_operational_records
       (id,clinic_id,account_user_id,private_display_name,preferred_locale)
     VALUES($1,$2,$3,'Private Name','fr')`,
    [patientId, clinic, accountId],
  );
  await pool.query(
    `INSERT INTO queue_entries
       (id,clinic_id,session_id,patient_id,state,source,registration_order,public_display_label)
     VALUES($1,$2,$3,$4,'waiting','appointment',1,$5)`,
    [entryId, clinic, sessionId, patientId, `V-${appointmentId.slice(0, 6)}`],
  );
  await pool.query(
    `INSERT INTO appointments
       (id,clinic_id,doctor_id,session_id,patient_id,queue_entry_id,status,
        scheduled_start_at,scheduled_end_at,preferred_locale)
     VALUES($1,$2,$3,$4,$5,$6,'booked',$7,$8,'fr')`,
    [
      appointmentId,
      clinic,
      doctor,
      sessionId,
      patientId,
      entryId,
      startsAt,
      new Date(startsAt.getTime() + 15 * 60_000),
    ],
  );
  return appointmentId;
}
const snapshot = async () =>
  JSON.stringify([
    (
      await pool.query(
        `SELECT id,status::text,session_id FROM appointments ORDER BY id`,
      )
    ).rows,
    (await pool.query(`SELECT id,state::text FROM queue_entries ORDER BY id`))
      .rows,
    (await pool.query(`SELECT clinic_id,doctor_id FROM patient_saved_doctors`))
      .rows,
    (await pool.query(`SELECT count(*)::int n FROM audit_events`)).rows,
  ]);

beforeAll(async () => {
  process.env.STAFF_SESSION_SECRET = SECRET;
  await migrate();
});
beforeEach(async () => {
  await pool.query(
    `TRUNCATE patient_saved_doctors, appointments, queue_entries, patient_operational_records,
       consultation_sessions, doctor_clinics, doctor_profiles, clinics,
       patient_credentials, users, staff_sign_in_rate_limit_buckets CASCADE`,
  );
  await pool.query(
    `INSERT INTO clinics(id,tenant_key,name) VALUES($1,'vl-a','Clinique Al Amal')`,
    [clinic],
  );
  const doctorUser = randomUUID();
  await pool.query(
    `INSERT INTO users(id,auth_subject,display_name) VALUES($1,$2,'Dr Amine')`,
    [doctorUser, `doc-${doctorUser}`],
  );
  await pool.query(
    `INSERT INTO doctor_profiles(id,user_id,display_name) VALUES($1,$2,'Dr Amine')`,
    [doctor, doctorUser],
  );
  await pool.query(
    `INSERT INTO doctor_clinics(clinic_id,doctor_id) VALUES($1,$2)`,
    [clinic, doctor],
  );
  const result = await registerPatientAccount(getPool(), {
    email: A,
    displayName: 'Leila',
    password: PASS,
  });
  if (!result.ok) throw new Error('registration failed');
  accountId = result.userId;
});
afterAll(async () => {
  await pool.end();
  await closePool();
});

describe('patient visit routes after logout (real stack)', () => {
  it('a logged-out cookie is refused by history, saved doctors, options, reschedule and cancel without changing state', async () => {
    const visit = await seedVisit(new Date(Date.now() + 3 * 86_400_000));
    const target = await seedSession(new Date(Date.now() + 5 * 86_400_000));
    const cookie = await login();

    // Positive control: the same cookie is live and every read succeeds.
    expect(
      (await visitsGet(new Request(VISITS, { headers: { cookie } }))).status,
    ).toBe(200);
    expect(
      (await listGet(new Request(SAVED, { headers: { cookie } }))).status,
    ).toBe(200);
    expect(
      (
        await optionsGet(
          new Request(`${VISITS}/${visit}/reschedule-options`, {
            headers: { cookie },
          }),
          ctxId(visit),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await savePut(
          new Request(`${SAVED}/${clinic}/${doctor}`, {
            method: 'PUT',
            headers: { cookie, origin: ORIGIN },
          }),
          ctxDoc,
        )
      ).status,
    ).toBeLessThan(300);

    expect((await logout(cookie)).status).toBeLessThan(300);
    const before = await snapshot();

    const refused = [
      await visitsGet(new Request(VISITS, { headers: { cookie } })),
      await listGet(new Request(SAVED, { headers: { cookie } })),
      await optionsGet(
        new Request(`${VISITS}/${visit}/reschedule-options`, {
          headers: { cookie },
        }),
        ctxId(visit),
      ),
      await savePut(
        new Request(`${SAVED}/${clinic}/${doctor}`, {
          method: 'PUT',
          headers: { cookie, origin: ORIGIN },
        }),
        ctxDoc,
      ),
      await removeDelete(
        new Request(`${SAVED}/${clinic}/${doctor}`, {
          method: 'DELETE',
          headers: { cookie, origin: ORIGIN },
        }),
        ctxDoc,
      ),
      await reschedulePost(
        post(`${VISITS}/${visit}/reschedule`, cookie, {
          targetSessionId: target,
        }),
        ctxId(visit),
      ),
      await cancelPost(post(`${VISITS}/${visit}/cancel`, cookie), ctxId(visit)),
    ];
    expect(refused.map((r) => r.status)).toEqual(Array(7).fill(401));
    for (const r of refused) {
      expect(await r.text()).not.toContain('Private Name');
    }
    expect(await snapshot()).toBe(before);
  });

  it('logout revokes only the presented session: a second live session still reads history', async () => {
    await seedVisit(new Date(Date.now() - 2 * 86_400_000));
    const first = await login();
    const second = await login();
    const secondLive = (
      await visitsGet(new Request(VISITS, { headers: { cookie: second } }))
    ).status;
    expect(secondLive).toBe(200);
    await logout(second);
    expect(
      (await visitsGet(new Request(VISITS, { headers: { cookie: second } })))
        .status,
    ).toBe(401);
    expect(
      (await visitsGet(new Request(VISITS, { headers: { cookie: first } })))
        .status,
    ).toBe(200);
  });
});

describe('patient visit history instants across a DST change', () => {
  // Europe/Paris springs forward at 2027-03-28T01:00:00Z (02:00 -> 03:00 local),
  // so 00:30Z, 01:00Z and 01:30Z are 01:30, 03:00 and 03:30 local with no 02:xx
  // wall-clock time. The route works in UTC instants: exact values, instant order
  // and keyset pagination must not depend on any local-time rendering.
  it('returns exact UTC instants in instant order and paginates across the gap with no loss or repeat', async () => {
    const instants = [
      '2027-03-28T00:30:00.000Z',
      '2027-03-28T01:00:00.000Z',
      '2027-03-28T01:30:00.000Z',
    ];
    const ids = new Map<string, string>();
    for (const at of instants) ids.set(at, await seedVisit(new Date(at)));
    const cookie = await login();

    const all = await (
      await visitsGet(new Request(VISITS, { headers: { cookie } }))
    ).json();
    expect(
      all.visits.map((v: { scheduledStartAt: string }) => v.scheduledStartAt),
    ).toEqual([...instants].reverse());

    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 5; i += 1) {
      const query: string = `?limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const page = await (
        await visitsGet(
          new Request(`${VISITS}${query}`, { headers: { cookie } }),
        )
      ).json();
      seen.push(
        ...page.visits.map((v: { appointmentId: string }) => v.appointmentId),
      );
      cursor = page.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toEqual([...instants].reverse().map((at) => ids.get(at)));
  });
});
