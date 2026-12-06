import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../../scripts/db/lib';
import { GET as sessionsGet } from '@/app/api/clinics/[clinicId]/sessions/route';
import { POST as passwordPost } from '@/app/api/staff/password/route';
import { POST as signInPost } from '@/app/api/staff/session/route';
import { setStaffPassword } from '@/modules/identity/staff-credentials';
import { closePool } from '@/platform/database/pool';
import {
  revokeOtherStaffSessions,
  StaffAuthenticationError,
} from '@/platform/http/staff-auth';

// TAB-P0-01 (#1117): signed-in staff password change.
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 6 });
const SECRET = 'staff-password-secret-at-least-32-characters';
const ALICE = 'password-alice@example.test';
const BOB = 'password-bob@example.test';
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
const login = async (subject = ALICE, password = OLD) =>
  `${COOKIE}=${tokenOf(await signIn(subject, password))}`;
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
function change(
  cookie: string | null,
  body: unknown,
  origin: string | null = 'http://localhost',
  extra: Record<string, string> = {},
) {
  const headers = new Headers({ 'content-type': 'application/json', ...extra });
  if (origin !== null) headers.set('origin', origin);
  if (cookie) headers.set('cookie', cookie);
  return passwordPost(
    new Request('http://localhost/api/staff/password', {
      method: 'POST',
      headers,
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  );
}
const valid = (over: Record<string, unknown> = {}) => ({
  currentPassword: OLD,
  newPassword: NEW,
  ...over,
});
const hashOf = async () =>
  (
    await pool.query(
      'SELECT password_hash FROM staff_credentials ORDER BY user_id',
    )
  ).rows.map((r) => (r.password_hash as Buffer).toString('hex'));

beforeAll(async () => {
  process.env.STAFF_SESSION_SECRET = SECRET;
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
    `INSERT INTO clinics(id,tenant_key,name) VALUES($1,'password-clinic','Clinic')`,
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

describe('POST /api/staff/password', () => {
  it('changes the password, revokes other sessions, keeps the caller and other users', async () => {
    const current = await login();
    const second = await login();
    const bob = await login(BOB);
    const res = await change(current, valid());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'changed' });
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(await sessionStatus(current)).toBe(200);
    expect(await sessionStatus(second)).toBe(401);
    expect(await sessionStatus(bob)).toBe(200);
    expect((await signIn(ALICE, NEW)).status).toBe(200);
    expect((await signIn(ALICE, OLD)).status).toBe(401);
    expect((await signIn(BOB, OLD)).status).toBe(200);
  });

  it('refuses a wrong current password with one 403 and changes nothing', async () => {
    const cookie = await login();
    const second = await login();
    const before = await hashOf();
    const res = await change(cookie, valid({ currentPassword: 'not the one' }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'current_password_invalid' });
    expect(await hashOf()).toEqual(before);
    expect(await sessionStatus(second)).toBe(200);
    const failed = await pool.query(
      'SELECT failed_attempts FROM staff_credentials WHERE user_id = $1',
      [ids.alice],
    );
    expect(failed.rows[0].failed_attempts).toBe(1);
    expect((await signIn(ALICE, OLD)).status).toBe(200);
  });

  it('counts wrong guesses toward the lockout', async () => {
    const cookie = await login();
    await pool.query(
      'UPDATE staff_credentials SET failed_attempts = 4 WHERE user_id = $1',
      [ids.alice],
    );
    expect(
      (await change(cookie, valid({ currentPassword: 'nope nope nope' })))
        .status,
    ).toBe(403);
    expect((await change(cookie, valid())).status).toBe(403);
    expect((await signIn(ALICE, OLD)).status).toBe(401);
  });

  it('rejects a new password that fails policy and changes nothing', async () => {
    const cookie = await login();
    const second = await login();
    const before = await hashOf();
    const short = await change(cookie, valid({ newPassword: 'short' }));
    expect(short.status).toBe(400);
    expect(await short.json()).toEqual({
      error: 'password_policy',
      code: 'too_short',
    });
    const identity = await change(cookie, valid({ newPassword: ALICE }));
    expect(await identity.json()).toEqual({
      error: 'password_policy',
      code: 'matches_identity',
    });
    expect(await hashOf()).toEqual(before);
    expect(await sessionStatus(second)).toBe(200);
  });

  it('requires a live staff session and rejects other credential classes', async () => {
    expect((await change(null, valid())).status).toBe(401);
    expect((await change(`${COOKIE}=garbage`, valid())).status).toBe(401);
    // A patient-class cookie is not a staff session.
    expect(
      (await change('tabibi_patient_session=abc.def', valid())).status,
    ).toBe(401);
    const cookie = await login();
    const second = await login();
    // Positive control: the same request with a real session works.
    expect((await change(cookie, valid())).status).toBe(200);
    // The revoked session cannot change the password either.
    expect(
      (
        await change(
          second,
          valid({ currentPassword: NEW, newPassword: `${NEW} again` }),
        )
      ).status,
    ).toBe(401);
  });

  it('rejects cross-site, malformed, oversized and unknown-field bodies without changing anything', async () => {
    const cookie = await login();
    const before = await hashOf();
    expect((await change(cookie, valid(), 'http://evil.example')).status).toBe(
      403,
    );
    expect((await change(cookie, valid(), null)).status).toBe(403);
    expect((await change(cookie, '{not json')).status).toBe(400);
    expect((await change(cookie, valid({ extra: 1 }))).status).toBe(400);
    expect((await change(cookie, { currentPassword: OLD })).status).toBe(400);
    expect(
      (await change(cookie, valid({ newPassword: 'x'.repeat(5000) }))).status,
    ).toBe(400);
    expect(await hashOf()).toEqual(before);
    expect((await change(cookie, valid())).status).toBe(200);
  });

  it('budgets attempts per user and answers 429 with retry-after', async () => {
    const cookie = await login();
    const wrong = valid({ currentPassword: 'not the one at all' });
    let limited: Response | undefined;
    for (let i = 0; i < 8 && !limited; i += 1) {
      const res = await change(cookie, wrong);
      if (res.status === 429) limited = res;
    }
    expect(limited?.status).toBe(429);
    expect(limited?.headers.get('retry-after')).toBeTruthy();
    const bob = await login(BOB);
    // Another user's budget is unaffected.
    expect((await change(bob, valid())).status).toBe(200);
  });

  it('sign-in waits on the credential row lock, so it cannot issue a session across a password rotation', async () => {
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(
        `SELECT 1 FROM staff_credentials WHERE user_id = $1 FOR UPDATE`,
        [ids.alice],
      );
      let settled = false;
      const pending = signIn(ALICE, OLD).then((res) => {
        settled = true;
        return res;
      });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(settled).toBe(false);
      await holder.query('COMMIT');
      expect((await pending).status).toBe(200);
    } finally {
      holder.release();
    }
  });

  it('fails closed when the caller token cannot be decoded at revocation time', async () => {
    await expect(
      revokeOtherStaffSessions(
        new Request('http://localhost/x', {
          headers: { cookie: `${COOKIE}=expired.token` },
        }),
      ),
    ).rejects.toBeInstanceOf(StaffAuthenticationError);
  });
});
