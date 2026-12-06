import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../../scripts/db/lib';
import {
  PasswordPolicyError,
  setStaffPassword,
  verifyStaffPassword,
} from '@/modules/identity/staff-credentials';
import {
  issueStaffPasswordReset,
  redeemStaffPasswordReset,
} from '@/modules/identity/staff-recovery';

// TAB-P0-01 / TAB-P1-07 (#1119): staff password recovery token service.
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 6 });
const NAME = 'nadia.reception@clinic.test';
const OTHER = 'omar.doctor@clinic.test';
const OLD = 'correct horse battery';
const NEW = 'a brand new staple pass';
const OPERATOR = { label: 'support-operator', hostUser: 'ops' };

const count = async (sql: string) => Number((await pool.query(sql)).rows[0].n);
const userId = async (subject: string) =>
  (await pool.query('SELECT id FROM users WHERE auth_subject = $1', [subject]))
    .rows[0].id as string;
const addSession = async (id: string) =>
  pool.query(
    `INSERT INTO staff_sessions (verifier, user_id, expires_at)
     VALUES ($1, $2, now() + interval '1 hour')`,
    [randomBytes(32), id],
  );
const liveSessions = (id: string) =>
  count(
    `SELECT count(*) AS n FROM staff_sessions WHERE user_id = '${id}' AND revoked_at IS NULL`,
  );
const issue = async (subject = NAME, ttl?: number) => {
  const issued = await issueStaffPasswordReset(pool, subject, OPERATOR, ttl);
  expect(issued).not.toBeNull();
  return (issued as { token: string }).token;
};

beforeAll(migrate);
beforeEach(async () => {
  await pool.query('TRUNCATE staff_credentials, users CASCADE');
  for (const subject of [NAME, OTHER]) {
    const id = (
      await pool.query(
        `INSERT INTO users (id, auth_subject, display_name)
         VALUES (gen_random_uuid(), $1, 'Staff') RETURNING id`,
        [subject],
      )
    ).rows[0].id as string;
    await setStaffPassword(pool, id, OLD);
  }
});
afterAll(async () => {
  await pool.end();
});

describe('issueStaffPasswordReset', () => {
  it('stores only the verifier and the operator, with a bounded expiry', async () => {
    const token = await issue(` ${NAME} `);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    const rows = (
      await pool.query(
        `SELECT verifier, issued_by, host_user, expires_at - created_at AS ttl
           FROM staff_password_reset_tokens`,
      )
    ).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].verifier.length).toBe(32);
    expect(rows[0].verifier.toString('base64url')).not.toBe(token);
    expect(rows[0].issued_by).toBe('support-operator');
    expect(rows[0].host_user).toBe('ops');
    expect(rows[0].ttl.minutes).toBe(30);
  });

  it('returns null and stores nothing for unknown and credential-less users', async () => {
    await pool.query(
      `INSERT INTO users (id, auth_subject, display_name)
       VALUES (gen_random_uuid(), 'no-credential@clinic.test', 'N')`,
    );
    for (const subject of [
      'nobody@clinic.test',
      'no-credential@clinic.test',
      '',
    ])
      expect(await issueStaffPasswordReset(pool, subject, OPERATOR)).toBeNull();
    expect(
      await count('SELECT count(*) AS n FROM staff_password_reset_tokens'),
    ).toBe(0);
    // Positive control: a staff account with a credential does get a token.
    expect(await issueStaffPasswordReset(pool, NAME, OPERATOR)).not.toBeNull();
  });

  it('rejects an invalid operator before changing anything', async () => {
    await expect(
      issueStaffPasswordReset(pool, NAME, { label: '  ' }),
    ).rejects.toThrow();
    expect(
      await count('SELECT count(*) AS n FROM staff_password_reset_tokens'),
    ).toBe(0);
  });

  it('supersedes the earlier unused token of the same account only', async () => {
    const first = await issue();
    const otherToken = await issue(OTHER);
    const second = await issue();
    expect(await redeemStaffPasswordReset(pool, first, NEW)).toEqual({
      ok: false,
    });
    expect((await redeemStaffPasswordReset(pool, second, NEW)).ok).toBe(true);
    expect((await redeemStaffPasswordReset(pool, otherToken, NEW)).ok).toBe(
      true,
    );
  });
});

describe('redeemStaffPasswordReset', () => {
  it('replaces the password, clears the lockout and revokes only that account sessions', async () => {
    const id = await userId(NAME);
    const otherId = await userId(OTHER);
    await addSession(id);
    await addSession(id);
    await addSession(otherId);
    await pool.query(
      `UPDATE staff_credentials SET failed_attempts = 5,
              locked_until = now() + interval '1 hour' WHERE user_id = $1`,
      [id],
    );
    const result = await redeemStaffPasswordReset(pool, await issue(), NEW);
    expect(result).toEqual({ ok: true, userId: id });
    expect(await liveSessions(id)).toBe(0);
    expect(await liveSessions(otherId)).toBe(1);
    const creds = (
      await pool.query(
        'SELECT failed_attempts, locked_until FROM staff_credentials WHERE user_id = $1',
        [id],
      )
    ).rows[0];
    expect(creds.failed_attempts).toBe(0);
    expect(creds.locked_until).toBeNull();
    expect(await verifyStaffPassword(pool, NAME, NEW)).toEqual({
      ok: true,
      userId: id,
    });
    expect(await verifyStaffPassword(pool, NAME, OLD)).toEqual({ ok: false });
  });

  it('is single use and leaves the password alone on replay', async () => {
    const token = await issue();
    expect((await redeemStaffPasswordReset(pool, token, NEW)).ok).toBe(true);
    expect(
      await redeemStaffPasswordReset(pool, token, 'another staple pass'),
    ).toEqual({ ok: false });
    expect((await verifyStaffPassword(pool, NAME, NEW)).ok).toBe(true);
  });

  it('refuses expired, unknown and malformed tokens identically', async () => {
    const expired = await issue(NAME, 1);
    await pool.query(
      `UPDATE staff_password_reset_tokens
          SET created_at = now() - interval '2 hours',
              expires_at = now() - interval '1 hour'`,
    );
    for (const token of [
      expired,
      randomBytes(32).toString('base64url'),
      'short',
      '',
    ])
      expect(await redeemStaffPasswordReset(pool, token, NEW)).toEqual({
        ok: false,
      });
    expect((await verifyStaffPassword(pool, NAME, OLD)).ok).toBe(true);
  });

  it('throws on a weak password before consuming the token', async () => {
    const token = await issue();
    await expect(
      redeemStaffPasswordReset(pool, token, 'short'),
    ).rejects.toBeInstanceOf(PasswordPolicyError);
    await expect(
      redeemStaffPasswordReset(pool, token, NAME),
    ).rejects.toBeInstanceOf(PasswordPolicyError);
    expect((await verifyStaffPassword(pool, NAME, OLD)).ok).toBe(true);
    expect((await redeemStaffPasswordReset(pool, token, NEW)).ok).toBe(true);
  });

  it('lets exactly one of several concurrent redemptions win', async () => {
    const token = await issue();
    const results = await Promise.all(
      [1, 2, 3, 4].map((n) =>
        redeemStaffPasswordReset(pool, token, `${NEW} ${n}`),
      ),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);
  });
});
