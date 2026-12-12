import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../../scripts/db/lib';
import * as statistics from '@/app/api/clinics/[clinicId]/statistics/route';
import {
  ClinicStatisticsRepository,
  MIN_COHORT_FOR_AVERAGE,
} from '@/modules/clinic-statistics';
import { closePool } from '@/platform/database/pool';
import { createStaffSessionToken } from '@/platform/http/staff-auth';

// TAB-P1-05 verification (#1173): inclusive window edges, the exact
// small-cohort threshold and a cross-clinic read by another clinic's admin.
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const ORIGIN = 'http://localhost';
const id = {
  clinic: randomUUID(),
  other: randomUUID(),
  userDoc: randomUUID(),
  adminHere: randomUUID(),
  adminOther: randomUUID(),
  doc: randomUUID(),
};
let order = 0;

beforeAll(async () => {
  process.env.STAFF_SESSION_SECRET =
    'clinic-statistics-boundaries-test-secret-at-least-32-chars';
  await migrate();
});
beforeEach(async () => {
  order = 0;
  await pool.query(`TRUNCATE audit_events, queue_entries, patient_operational_records,
    consultation_sessions, schedule_templates, doctor_clinics, doctor_profiles,
    staff_sessions, clinic_memberships, clinics, users CASCADE`);
  await pool.query(
    `INSERT INTO users(id,auth_subject,display_name) VALUES
     ($1,'sb-doc','D'),($2,'sb-admin-here','AH'),($3,'sb-admin-other','AO')`,
    [id.userDoc, id.adminHere, id.adminOther],
  );
  await pool.query(
    `INSERT INTO clinics(id,tenant_key,name) VALUES($1,'sb-c','C'),($2,'sb-o','O')`,
    [id.clinic, id.other],
  );
  await pool.query(
    `INSERT INTO clinic_memberships(clinic_id,user_id,role) VALUES
     ($1,$3,'clinic_admin'),($2,$4,'clinic_admin'),($1,$5,'doctor')`,
    [id.clinic, id.other, id.adminHere, id.adminOther, id.userDoc],
  );
  await pool.query(
    `INSERT INTO doctor_profiles(id,user_id,display_name) VALUES($1,$2,'Dr Edge')`,
    [id.doc, id.userDoc],
  );
  await pool.query(
    `INSERT INTO doctor_clinics(clinic_id,doctor_id) VALUES($1,$3),($2,$3)`,
    [id.clinic, id.other, id.doc],
  );
});
afterAll(async () => {
  await pool.end();
  await closePool();
});

async function session(
  clinicId: string,
  serviceDate: string,
  startsAt = `${serviceDate} 09:00Z`,
  lateMinutes?: number,
): Promise<string> {
  const sessionId = randomUUID();
  await pool.query(
    `INSERT INTO consultation_sessions
       (id,clinic_id,doctor_id,service_date,starts_at,ends_at,status,opened_at)
     VALUES($1,$2,$3,$4::date,$5::timestamptz,$5::timestamptz + interval '3 hours','closed',
       CASE WHEN $6::int IS NULL THEN NULL
            ELSE $5::timestamptz + make_interval(mins => $6::int) END)`,
    [sessionId, clinicId, id.doc, serviceDate, startsAt, lateMinutes ?? null],
  );
  return sessionId;
}

async function completed(sessionId: string, seconds: number | null) {
  const patient = randomUUID();
  order += 1;
  await pool.query(
    `INSERT INTO patient_operational_records
       (id,clinic_id,private_display_name,preferred_locale)
     VALUES($1,$2,'Edge patient','fr')`,
    [patient, id.clinic],
  );
  await pool.query(
    `INSERT INTO queue_entries
       (id,clinic_id,session_id,patient_id,state,source,registration_order,
        public_display_label,in_consultation_started_at,completed_at)
     VALUES($1,$2,$3,$4,'completed','walk_in',$5,$6,
       CASE WHEN $7::int IS NULL THEN NULL ELSE '2026-09-10 09:00Z'::timestamptz END,
       CASE WHEN $7::int IS NULL THEN NULL
            ELSE '2026-09-10 09:00Z'::timestamptz + make_interval(secs => $7::int) END)`,
    [
      randomUUID(),
      id.clinic,
      sessionId,
      patient,
      order,
      `SB-${order}`,
      seconds,
    ],
  );
}

const repo = () => new ClinicStatisticsRepository(pool);

describe('clinic statistics window edges', () => {
  it('counts both inclusive edge days by clinic service date and neither adjacent day', async () => {
    await session(id.clinic, '2026-08-31');
    // Clinic-local 1 September that starts before midnight UTC still counts on 09-01.
    await session(id.clinic, '2026-09-01', '2026-08-31 23:30Z');
    await session(id.clinic, '2026-09-30');
    await session(id.clinic, '2026-10-01');
    await session(id.other, '2026-09-15');

    const month = await repo().forWindow({
      clinicId: id.clinic,
      from: '2026-09-01',
      to: '2026-09-30',
    });
    expect(month.totals.sessions).toBe(2);
    expect(month.doctors.map((d) => d.sessions)).toEqual([2]);
    expect(month.delayTrend.map((d) => d.date)).toEqual([
      '2026-09-01',
      '2026-09-30',
    ]);

    const oneDay = await repo().forWindow({
      clinicId: id.clinic,
      from: '2026-09-30',
      to: '2026-09-30',
    });
    expect(oneDay.totals.sessions).toBe(1);
    expect(oneDay.delayTrend.map((d) => d.date)).toEqual(['2026-09-30']);

    // Positive controls: widening by one day on either side (31 days, the cap)
    // picks up that neighbour, and the other clinic's session never appears.
    const before = await repo().forWindow({
      clinicId: id.clinic,
      from: '2026-08-31',
      to: '2026-09-30',
    });
    expect(before.delayTrend.map((d) => d.date)).toEqual([
      '2026-08-31',
      '2026-09-01',
      '2026-09-30',
    ]);
    const after = await repo().forWindow({
      clinicId: id.clinic,
      from: '2026-09-01',
      to: '2026-10-01',
    });
    expect(after.delayTrend.map((d) => d.date)).toEqual([
      '2026-09-01',
      '2026-09-30',
      '2026-10-01',
    ]);
  });
});

describe('clinic statistics small-cohort threshold', () => {
  it('withholds the consultation average below 5 timed completions and shows it at exactly 5', async () => {
    expect(MIN_COHORT_FOR_AVERAGE).toBe(5);
    const s = await session(id.clinic, '2026-09-10');
    for (let i = 0; i < 4; i += 1) await completed(s, 600);
    // Completions without both timestamps are counted but never fill the cohort.
    await completed(s, null);
    await completed(s, null);
    const window = {
      clinicId: id.clinic,
      from: '2026-09-10',
      to: '2026-09-10',
    };

    const four = (await repo().forWindow(window)).doctors[0];
    expect(four.completed).toBe(6);
    expect(four.averageConsultationSeconds).toBeNull();

    await completed(s, 900);
    const five = (await repo().forWindow(window)).doctors[0];
    expect(five.completed).toBe(7);
    expect(five.averageConsultationSeconds).toBe(660);
  });

  it('withholds the start-delay average below 5 opened sessions and shows it at exactly 5', async () => {
    for (const day of ['01', '02', '03', '04'])
      await session(id.clinic, `2026-09-${day}`, undefined, 10);
    // A planned session that never opened does not fill the cohort.
    await session(id.clinic, '2026-09-06');
    const window = {
      clinicId: id.clinic,
      from: '2026-09-01',
      to: '2026-09-30',
    };

    const four = (await repo().forWindow(window)).doctors[0];
    expect(four.openedSessions).toBe(4);
    expect(four.lateStarts).toBe(4);
    expect(four.averageStartDelayMinutes).toBeNull();

    await session(id.clinic, '2026-09-05', undefined, 20);
    const five = (await repo().forWindow(window)).doctors[0];
    expect(five.openedSessions).toBe(5);
    expect(five.averageStartDelayMinutes).toBe(12);
  });
});

describe('GET /statistics cross-clinic', () => {
  async function get(subject: string, clinicId: string) {
    const cookie = `tabibi_staff_session=${await createStaffSessionToken(
      subject,
      new Date(Date.now() + 60_000),
    )}`;
    const res = await statistics.GET(
      new Request(
        `${ORIGIN}/api/clinics/${clinicId}/statistics?from=2026-09-01&to=2026-09-30`,
        { headers: { cookie, origin: ORIGIN } },
      ),
      { params: Promise.resolve({ clinicId }) },
    );
    return { status: res.status, text: await res.text() };
  }

  it("refuses another clinic's admin while the same token reads its own clinic", async () => {
    await session(id.clinic, '2026-09-08', undefined, 10);
    await session(id.other, '2026-09-09', undefined, 5);

    // Positive controls: each admin reads their own clinic, including the shared doctor.
    const here = await get('sb-admin-here', id.clinic);
    expect(here.status).toBe(200);
    expect(here.text).toContain('Dr Edge');
    const own = await get('sb-admin-other', id.other);
    expect(own.status).toBe(200);
    expect(JSON.parse(own.text).delayTrend).toEqual([
      { date: '2026-09-09', sessions: 1, opened: 1, lateStarts: 1 },
    ]);

    // The refusal is the membership check: same valid token, other clinic id.
    const cross = await get('sb-admin-other', id.clinic);
    expect(cross.status).toBe(403);
    expect(cross.text).not.toContain('Dr Edge');
    expect(cross.text).not.toContain('2026-09-08');
    expect(cross.text).not.toContain(id.doc);
  });
});
