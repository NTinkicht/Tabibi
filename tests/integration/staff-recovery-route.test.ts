import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../../scripts/db/lib';
import { GET as sessionsGet } from '@/app/api/clinics/[clinicId]/sessions/route';
import { POST as redeemPost } from '@/app/api/staff/recovery/redeem/route';
import { POST as signInPost } from '@/app/api/staff/session/route';
import { setStaffPassword } from '@/modules/identity/staff-credentials';
import { issueStaffPasswordReset } from '@/modules/identity/staff-recovery';
import { closePool } from '@/platform/database/pool';

// TAB-P0-01 slice 2 (#1121): HTTP redemption of a staff password-reset token.
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const ALICE = 'recovery-alice@example.test';
const BOB = 'recovery-bob@example.test';
const OLD = 'correct horse battery';
const NEW = 'a brand new staple pass';
const COOKIE = 'tabibi_staff_session';
const ids = { clinic: randomUUID(), alice: randomUUID(), bob: randomUUID() };

const tokenOf = (res: Response) =>
  /tabibi_staff_session=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')?.[1];
const signIn = (subject: string, password: string) =>
  signInPost(
    new Request('http://localhost/api/staff/session', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://localhost',
      },
      body: JSON.stringify({ subject, password }),
    }),
  );
const login = async (subject = ALICE) =>
  `${COOKIE}=${tokenOf(await signIn(subject, OLD))}`;
const sessionStatus = async (cookie: string) =>
  (
    await sessionsGet(
      new Request(
        `http://localhost/api/clinics/${ids.clinic}/sessions?date=2026-10-24`,
        { headers: { cookie } },
      ),
      { params: Promise.resolve({ clinicId: ids.clinic }) },
    )
  ).status;
function redeem(
  body: unknown,
  origin: string | null = 'http://localhost',
  extra: Record<string, string> = {},
) {
  const headers = new Headers({ 'content-type': 'application/json', ...extra });
  if (origin !== null) headers.set('origin', origin);
  return redeemPost(
    new Request('http://localhost/api/staff/recovery/redeem', {
      method: 'POST',
      headers,
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  );
}
const issue = async (subject = ALICE) =>
  (
    (await issueStaffPasswordReset(pool, subject, {
      label: 'test-operator',
    })) as { token: string }
  ).token;
const hashes = async () =>
  (
    await pool.query(
      'SELECT password_hash FROM staff_credentials ORDER BY created_at',
    )
  ).rows.map((r) => (r.password_hash as Buffer).toString('hex'));
const usedCount = async () =>
  Number(
    (
      await pool.query(
        'SELECT count(*) AS n FROM staff_password_reset_tokens WHERE used_at IS NOT NULL',
      )
    ).rows[0].n,
  );

beforeAll(async () => {
  process.env.STAFF_SESSION_SECRET =
    'staff-recovery-route-secret-at-least-32-chars';
  await migrate();
});
beforeEach(async () => {
  await pool.query(
    `TRUNCATE staff_credentials, clinic_memberships, clinics, users,
       staff_sign_in_rate_limit_buckets CASCADE`,
  );
  await pool.query(
    `INSERT INTO users(id,auth_subject,display_name) VALUES ($1,$2,'Alice'),($3,$4,'Bob')`,
    [ids.alice, ALICE, ids.bob, BOB],
  );
  await pool.query(
    `INSERT INTO clinics(id,tenant_key,name) VALUES($1,'recovery-clinic','Clinic')`,
    [ids.clinic],
  );
  await pool.query(
    `INSERT INTO clinic_memberships(clinic_id,user_id,role) VALUES($1,$2,'receptionist'),($1,$3,'receptionist')`,
    [ids.clinic, ids.alice, ids.bob],
  );
  await setStaffPassword(pool, ids.alice, OLD);
  await setStaffPassword(pool, ids.bob, OLD);
});
afterAll(async () => {
  await pool.end();
  await closePool();
});

describe('POST /api/staff/recovery/redeem', () => {
  it('replaces the password, revokes every session, issues no cookie, spares other accounts', async () => {
    const a = await login();
    const b = await login();
    const other = await login(BOB);
    const otherBefore = (await hashes())[1];
    const res = await redeem({ token: await issue(), newPassword: NEW });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'changed' });
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(await sessionStatus(a)).toBe(401);
    expect(await sessionStatus(b)).toBe(401);
    expect(await sessionStatus(other)).toBe(200);
    expect((await signIn(ALICE, NEW)).status).toBe(200);
    expect((await signIn(ALICE, OLD)).status).toBe(401);
    expect((await hashes())[1]).toBe(otherBefore);
  });

  it('is single use: replaying a redeemed token is the generic 400', async () => {
    const token = await issue();
    expect((await redeem({ token, newPassword: NEW })).status).toBe(200);
    const before = await hashes();
    const res = await redeem({ token, newPassword: 'another fresh staple' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_token' });
    expect(await hashes()).toEqual(before);
  });

  it('answers malformed, unknown, superseded and expired tokens identically', async () => {
    const stale = await issue();
    const fresh = await issue();
    const expired = (await issueStaffPasswordReset(
      pool,
      BOB,
      { label: 'test-operator' },
      1,
    )) as {
      token: string;
    };
    await new Promise((r) => setTimeout(r, 1200));
    const before = await hashes();
    const bodies: unknown[] = [];
    for (const token of ['short', 'A'.repeat(43), stale, expired.token]) {
      const res = await redeem({ token, newPassword: NEW });
      expect(res.status).toBe(400);
      bodies.push(await res.json());
    }
    expect(new Set(bodies.map((b) => JSON.stringify(b))).size).toBe(1);
    expect(bodies[0]).toEqual({ error: 'invalid_token' });
    expect(await hashes()).toEqual(before);
    expect((await redeem({ token: fresh, newPassword: NEW })).status).toBe(200);
  });

  it('reports a policy failure without consuming the token', async () => {
    const token = await issue();
    const before = await hashes();
    const res = await redeem({ token, newPassword: 'short' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'password_policy',
      code: 'too_short',
    });
    expect(await hashes()).toEqual(before);
    expect(await usedCount()).toBe(0);
    expect((await redeem({ token, newPassword: NEW })).status).toBe(200);
  });

  it('refuses a cross-origin or originless request before touching the token', async () => {
    const token = await issue();
    const before = await hashes();
    for (const origin of ['http://evil.example', null]) {
      const res = await redeem({ token, newPassword: NEW }, origin);
      expect(res.status).toBe(403);
    }
    expect(await hashes()).toEqual(before);
    expect(await usedCount()).toBe(0);
  });

  it('refuses unknown fields, non-JSON and oversized bodies without consuming the token', async () => {
    const token = await issue();
    const before = await hashes();
    for (const body of [
      { token, newPassword: NEW, extra: 1 },
      { token },
      '{not json',
      JSON.stringify({ token, newPassword: 'x'.repeat(5000) }),
    ]) {
      expect((await redeem(body)).status).toBe(400);
    }
    expect(await hashes()).toEqual(before);
    expect(await usedCount()).toBe(0);
  });

  it('rate limits repeated guesses of one token with 429 and Retry-After', async () => {
    const token = 'B'.repeat(43);
    const statuses: number[] = [];
    let last: Response | undefined;
    for (let i = 0; i < 6; i += 1) {
      last = await redeem({ token, newPassword: NEW });
      statuses.push(last.status);
    }
    expect(statuses).toEqual([400, 400, 400, 400, 400, 429]);
    expect(last?.headers.get('retry-after')).not.toBeNull();
  });

  it('writes no per-token bucket row once the ingress budget is exhausted', async () => {
    const buckets = async () =>
      Number(
        (
          await pool.query(
            'SELECT count(*) AS n FROM staff_sign_in_rate_limit_buckets',
          )
        ).rows[0].n,
      );
    // Spend the shared ingress budget (600 per window, #972) directly, then
    // show that the next request is refused before any per-token row.
    await pool.query(
      `INSERT INTO staff_sign_in_rate_limit_buckets
         (bucket_key, window_started_at, request_count, updated_at)
       VALUES ('staff-recovery-redeem:ingress', now(), 599, now())`,
    );
    expect(
      (await redeem({ token: 'C'.repeat(43), newPassword: NEW })).status,
    ).toBe(400);
    expect(
      (await redeem({ token: 'D'.repeat(43), newPassword: NEW })).status,
    ).toBe(429);
    const before = await buckets();
    const res = await redeem({ token: 'Z'.repeat(43), newPassword: NEW });
    expect(res.status).toBe(429);
    expect(await buckets()).toBe(before);
  });

  it('one client spending junk tokens does not block a valid redeem (#972)', async () => {
    const token = await issue();
    for (let i = 0; i < 100; i += 1) {
      const junk = i.toString(36).padStart(43, 'J');
      expect((await redeem({ token: junk, newPassword: NEW })).status).toBe(
        400,
      );
    }
    const res = await redeem({ token, newPassword: NEW });
    expect(res.status).toBe(200);
  });
});
