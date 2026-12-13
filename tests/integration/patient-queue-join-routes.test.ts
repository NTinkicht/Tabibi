import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../../scripts/db/lib';
import {
  GET as listGet,
  POST as joinPost,
} from '@/app/api/patient/queue-joins/route';
import { POST as withdrawPost } from '@/app/api/patient/queue-joins/[entryId]/withdraw/route';
import { POST as signInPost } from '@/app/api/patient/session/route';
import { registerPatientAccount } from '@/modules/identity/patient-credentials';
import { closePool, getPool } from '@/platform/database/pool';
import { createStaffSessionToken } from '@/platform/http/staff-auth';

// TAB-P1-02 verification: the real route handlers for patient virtual queue
// join, list and withdraw against PostgreSQL (policy, auth, origin, idempotency,
// owner isolation, never a check-in and never an appointment).
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 8 });
const SECRET = 'patient-queue-join-route-secret-at-least-32-chars';
const PASS = 'correct horse battery';
const A = 'leila.join@example.test';
const B = 'karim.join@example.test';
const BASE = 'http://localhost/api/patient/queue-joins';
const clinic: string = randomUUID();
const doctor: string = randomUUID();
const sessionId: string = randomUUID();

const login = async (email: string) => {
  const res = await signInPost(
    new Request('http://localhost/api/patient/session', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://localhost',
      },
      body: JSON.stringify({ email, password: PASS }),
    }),
  );
  return `tabibi_patient_session=${/tabibi_patient_session=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')?.[1]}`;
};
const join = (
  cookie: string | null,
  body: unknown = { sessionId, preferredLocale: 'fr' },
  opts: { origin?: string | null; key?: string | null } = {},
) => {
  const origin = opts.origin === undefined ? 'http://localhost' : opts.origin;
  const key = opts.key === undefined ? 'join-key-1' : opts.key;
  return joinPost(
    new Request(BASE, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(cookie ? { cookie } : {}),
        ...(origin ? { origin } : {}),
        ...(key ? { 'idempotency-key': key } : {}),
      },
      body: JSON.stringify(body),
    }),
  );
};
const list = (cookie: string | null) =>
  listGet(new Request(BASE, { headers: cookie ? { cookie } : {} }));
const withdraw = (
  cookie: string | null,
  id: string,
  origin: string | null = 'http://localhost',
) =>
  withdrawPost(
    new Request(`${BASE}/${id}/withdraw`, {
      method: 'POST',
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(origin ? { origin } : {}),
      },
    }),
    { params: Promise.resolve({ entryId: id }) },
  );
const setPolicy = (enabled: boolean, capacity: number | null = null) =>
  pool.query(
    `UPDATE clinics SET virtual_queue_join_enabled = $2,
            virtual_queue_join_capacity = $3 WHERE id = $1`,
    [clinic, enabled, capacity],
  );
const count = async (table: string) =>
  Number(
    (await pool.query<{ n: string }>(`SELECT count(*) n FROM ${table}`))
      .rows[0]!.n,
  );

beforeAll(async () => {
  process.env.STAFF_SESSION_SECRET = SECRET;
  await migrate();
});
beforeEach(async () => {
  await pool.query(
    `TRUNCATE queue_join_receipts, audit_events, appointments, queue_entries,
       patient_operational_records, patient_dependents, consultation_sessions,
       doctor_clinics, doctor_profiles, clinics, patient_credentials, users,
       staff_sign_in_rate_limit_buckets CASCADE`,
  );
  await pool.query(
    `INSERT INTO clinics(id,tenant_key,name) VALUES($1,'qj-a','Clinique Al Amal')`,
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
  await pool.query(
    `INSERT INTO consultation_sessions
       (id,clinic_id,doctor_id,service_date,starts_at,ends_at,status)
     VALUES($1,$2,$3,'2099-03-01','2099-03-01T08:00:00Z','2099-03-01T09:00:00Z','planned')`,
    [sessionId, clinic, doctor],
  );
  for (const [email, name] of [
    [A, 'Leila'],
    [B, 'Karim'],
  ] as const) {
    const result = await registerPatientAccount(getPool(), {
      email,
      displayName: name,
      password: PASS,
    });
    if (!result.ok) throw new Error('registration failed');
  }
});
afterAll(async () => {
  await pool.end();
  await closePool();
});

describe('patient virtual queue join routes', () => {
  it('requires a patient session, same origin, an idempotency key and a strict body', async () => {
    await setPolicy(true);
    const a = await login(A);
    expect((await join(null)).status).toBe(401);
    expect(
      (await join(a, undefined, { origin: 'http://evil.example' })).status,
    ).toBe(403);
    expect((await join(a, undefined, { origin: null })).status).toBe(403);
    expect((await join(a, undefined, { key: null })).status).toBe(400);
    expect(
      (await join(a, { sessionId, preferredLocale: 'fr', clinicId: clinic }))
        .status,
    ).toBe(400);
    expect((await join(a, { sessionId, preferredLocale: 'en' })).status).toBe(
      400,
    );
    expect(await count('queue_entries')).toBe(0);
    // positive control: the same request with every guard satisfied succeeds
    expect((await join(a)).status).toBe(201);
    expect(await count('queue_entries')).toBe(1);
  });

  it('refuses while the clinic policy is disabled and accepts once enabled', async () => {
    const a = await login(A);
    const refused = await join(a);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({
      error: 'join_refused',
      reason: 'policy_disabled',
    });
    expect(await count('queue_entries')).toBe(0);
    await setPolicy(true);
    expect((await join(a)).status).toBe(201);
  });

  it('creates a waiting virtual entry that is not a check-in and not an appointment, and retries idempotently', async () => {
    await setPolicy(true);
    const a = await login(A);
    const first = await join(a);
    expect(first.status).toBe(201);
    const { queueEntry } = await first.json();
    expect(Object.keys(queueEntry).sort()).toEqual([
      'id',
      'publicDisplayLabel',
      'sessionId',
      'state',
      'subjectKind',
    ]);
    expect(queueEntry.state).toBe('waiting');
    expect(queueEntry.subjectKind).toBe('self');
    const row = (
      await pool.query(
        `SELECT state::text, source::text, eligibility_order, priority_order
           FROM queue_entries WHERE id = $1`,
        [queueEntry.id],
      )
    ).rows[0];
    expect(row).toEqual({
      state: 'waiting',
      source: 'virtual',
      eligibility_order: null,
      priority_order: null,
    });
    expect(await count('appointments')).toBe(0);

    const retry = await join(a);
    expect(retry.status).toBe(201);
    expect((await retry.json()).queueEntry.id).toBe(queueEntry.id);
    expect(await count('queue_entries')).toBe(1);
    // same session again under a new key is a duplicate, not a second entry
    const duplicate = await join(a, undefined, { key: 'join-key-2' });
    expect(duplicate.status).toBe(409);
    expect((await duplicate.json()).reason).toBe('duplicate_entry');
    expect(await count('queue_entries')).toBe(1);
  });

  it('refuses a join once the per-session capacity is reached', async () => {
    await setPolicy(true, 1);
    const a = await login(A);
    const b = await login(B);
    expect((await join(a)).status).toBe(201);
    const full = await join(b);
    expect(full.status).toBe(409);
    expect((await full.json()).reason).toBe('capacity_reached');
    expect(await count('queue_entries')).toBe(1);
  });

  it('lists only the signed-in patient own entries', async () => {
    await setPolicy(true);
    const a = await login(A);
    const b = await login(B);
    expect((await list(null)).status).toBe(401);
    const created = (await (await join(a)).json()).queueEntry.id as string;
    await join(b, undefined, { key: 'join-key-b' });

    const own = await (await list(a)).json();
    expect(own.queueJoins).toHaveLength(1);
    expect(own.queueJoins[0]).toMatchObject({
      entryId: created,
      sessionId,
      state: 'waiting',
      subjectKind: 'self',
      withdrawable: true,
    });
    const other = await (await list(b)).json();
    expect(other.queueJoins).toHaveLength(1);
    expect(other.queueJoins[0].entryId).not.toBe(created);
  });

  it('lets only the owner withdraw, same-origin only, and idempotently', async () => {
    await setPolicy(true);
    const a = await login(A);
    const b = await login(B);
    const id = (await (await join(a)).json()).queueEntry.id as string;
    const state = async () =>
      (
        await pool.query(
          `SELECT state::text AS s FROM queue_entries WHERE id=$1`,
          [id],
        )
      ).rows[0].s;

    expect((await withdraw(null, id)).status).toBe(401);
    expect((await withdraw(a, id, 'http://evil.example')).status).toBe(403);
    expect((await withdraw(b, id)).status).toBe(404);
    expect(await state()).toBe('waiting');
    // positive control: the owner succeeds with the same request shape
    const done = await withdraw(a, id);
    expect(done.status).toBe(200);
    expect(await done.json()).toEqual({ entryId: id, state: 'cancelled' });
    expect(await state()).toBe('cancelled');
    expect((await withdraw(a, id)).status).toBe(200);
    expect((await (await list(a)).json()).queueJoins).toHaveLength(0);
  });

  it('refuses wrong-credential cookies (staff token, garbage) on join, list and withdraw with zero writes', async () => {
    await setPolicy(true);
    const a = await login(A);
    const id = (await (await join(a)).json()).queueEntry.id as string;
    await pool.query(
      `INSERT INTO users(id,auth_subject,display_name) VALUES(gen_random_uuid(),'staff.join@example.test','Staff')`,
    );
    const staff = await createStaffSessionToken(
      'staff.join@example.test',
      new Date(Date.now() + 3600_000),
    );
    const bad = [
      'tabibi_patient_session=garbage',
      `tabibi_patient_session=${staff}`,
      `tabibi_staff_session=${staff}`,
    ];
    for (const c of bad) {
      expect((await join(c, undefined, { key: 'wrong-cred' })).status).toBe(
        401,
      );
      expect((await list(c)).status).toBe(401);
      expect((await withdraw(c, id)).status).toBe(401);
    }
    // zero writes: still exactly the owner's one waiting entry
    expect(await count('queue_entries')).toBe(1);
    expect(
      (
        await pool.query(
          `SELECT state::text AS s FROM queue_entries WHERE id=$1`,
          [id],
        )
      ).rows[0].s,
    ).toBe('waiting');
    // positive control: the patient cookie with the very same request shapes succeeds
    expect((await list(a)).status).toBe(200);
    expect((await withdraw(a, id)).status).toBe(200);
  });
});
