import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../../scripts/db/lib';
import {
  GET as listGet,
  POST as joinPost,
} from '@/app/api/patient/queue-joins/route';
import { POST as logoutPost } from '@/app/api/patient/session/logout/route';
import { POST as signInPost } from '@/app/api/patient/session/route';
import { registerPatientAccount } from '@/modules/identity/patient-credentials';
import { closePool, getPool } from '@/platform/database/pool';

// TAB-P1-03 verification: the real queue-join route handlers with a
// dependentId against PostgreSQL (ownership, archived and foreign refusal,
// logout revocation, privacy of the response).
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 8 });
const SECRET = 'patient-queue-join-dep-secret-at-least-32-chars';
const PASS = 'correct horse battery';
const A = 'leila.depjoin@example.test';
const B = 'karim.depjoin@example.test';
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
    `INSERT INTO clinics(id,tenant_key,name) VALUES($1,'qjd-a','Clinique Al Amal')`,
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

const ownerId = async (name: string) =>
  (
    await pool.query<{ id: string }>(
      `SELECT id FROM users WHERE display_name = $1`,
      [name],
    )
  ).rows[0]!.id;
const dependent = async (owner: string, status: 'active' | 'archived') => {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO patient_dependents(id, owner_user_id, display_name, status, archived_at)
     VALUES ($1, $2, 'Yanis Private Child', $3::dependent_status,
             CASE WHEN $3::text = 'archived' THEN now() END)`,
    [id, owner, status],
  );
  return id;
};

describe('patient virtual queue join with a dependent over HTTP', () => {
  it('joins for an owned dependent without exposing its name or the owner', async () => {
    await setPolicy(true);
    const a = await login(A);
    const dep = await dependent(await ownerId('Leila'), 'active');
    const res = await join(a, {
      sessionId,
      dependentId: dep,
      preferredLocale: 'ar',
    });
    expect(res.status).toBe(201);
    const text = await res.text();
    const { queueEntry } = JSON.parse(text);
    expect(queueEntry.subjectKind).toBe('dependent');
    expect(queueEntry.state).toBe('waiting');
    expect(text).not.toContain('Yanis');
    expect(text).not.toContain(dep);
    expect(text).not.toContain(await ownerId('Leila'));
    const row = (
      await pool.query(
        `SELECT dependent_id, source::text AS source FROM queue_entries WHERE id=$1`,
        [queueEntry.id],
      )
    ).rows[0];
    expect(row).toEqual({ dependent_id: dep, source: 'virtual' });
    expect(await count('appointments')).toBe(0);
    // Self and dependent are different subjects: self may still join the same session.
    expect((await join(a, undefined, { key: 'self-1' })).status).toBe(201);
    expect(await count('queue_entries')).toBe(2);
    // Same dependent under a new key is a duplicate.
    const dup = await join(
      a,
      { sessionId, dependentId: dep, preferredLocale: 'ar' },
      { key: 'dep-2' },
    );
    expect(dup.status).toBe(409);
    expect((await dup.json()).reason).toBe('duplicate_entry');
    expect(await count('queue_entries')).toBe(2);
  });

  it('answers foreign, archived, unknown and malformed dependents identically with zero writes', async () => {
    await setPolicy(true);
    const a = await login(A);
    const aId = await ownerId('Leila');
    const bId = await ownerId('Karim');
    const foreign = await dependent(bId, 'active');
    const archived = await dependent(aId, 'archived');
    const refusals: unknown[] = [];
    let n = 0;
    for (const id of [foreign, archived, randomUUID(), 'not-a-uuid']) {
      const res = await join(
        a,
        { sessionId, dependentId: id, preferredLocale: 'fr' },
        { key: `bad-${n++}` },
      );
      refusals.push([res.status, await res.json()]);
    }
    expect(refusals).toEqual(Array(4).fill([400, { error: 'rejected' }]));
    expect(await count('queue_entries')).toBe(0);
    // Positive control: the same request shape for an owned active dependent succeeds.
    const owned = await dependent(aId, 'active');
    expect(
      (
        await join(
          a,
          { sessionId, dependentId: owned, preferredLocale: 'fr' },
          { key: 'ok' },
        )
      ).status,
    ).toBe(201);
    expect(await count('queue_entries')).toBe(1);
  });

  it('refuses a logged-out cookie and lists a dependent entry for its owner only', async () => {
    await setPolicy(true);
    const a = await login(A);
    const b = await login(B);
    const dep = await dependent(await ownerId('Leila'), 'active');
    const body = { sessionId, dependentId: dep, preferredLocale: 'fr' };
    const id = (await (await join(a, body)).json()).queueEntry.id as string;
    const own = (await (await list(a)).json()).queueJoins;
    expect(own).toHaveLength(1);
    expect(own[0]).toMatchObject({ entryId: id, subjectKind: 'dependent' });
    expect((await (await list(b)).json()).queueJoins).toHaveLength(0);

    await logoutPost(
      new Request('http://localhost/api/patient/session/logout', {
        method: 'POST',
        headers: { cookie: a, origin: 'http://localhost' },
      }),
    );
    const before = await count('queue_entries');
    expect((await join(a, body, { key: 'after-logout' })).status).toBe(401);
    expect((await list(a)).status).toBe(401);
    expect(await count('queue_entries')).toBe(before);
  });
});
