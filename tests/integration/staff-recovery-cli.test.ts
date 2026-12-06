import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { userInfo } from 'node:os';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../../scripts/db/lib';
import { setStaffPassword } from '@/modules/identity/staff-credentials';
import { redeemStaffPasswordReset } from '@/modules/identity/staff-recovery';

// TAB-P0-01 slice 3 (#1123): operator CLI that issues staff reset tokens.
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
const SUBJECT = 'cli-alice@example.test';
const OLD = 'correct horse battery';
const NEW = 'a brand new staple pass';
const ORIGIN = 'https://tabibi.example';
const TOKEN = /^Reset token \(single use\): ([A-Za-z0-9_-]{43})$/mu;
const userId = randomUUID();

const run = (args: string[], input: string, env: Record<string, string> = {}) =>
  spawnSync('npx', ['tsx', 'scripts/db/issue-staff-reset.ts', ...args], {
    input,
    encoding: 'utf8',
    env: { ...process.env, PUBLIC_ORIGIN: ORIGIN, ...env },
  });
const tokenRows = async () =>
  (
    await pool.query(
      'SELECT issued_by, host_user FROM staff_password_reset_tokens',
    )
  ).rows;

beforeAll(async () => {
  await migrate();
});
beforeEach(async () => {
  await pool.query('TRUNCATE staff_credentials, users CASCADE');
  await pool.query(
    `INSERT INTO users(id,auth_subject,display_name) VALUES ($1,$2,'Alice')`,
    [userId, SUBJECT],
  );
  await setStaffPassword(pool, userId, OLD);
});
afterAll(async () => {
  await pool.end();
});

describe('issue-staff-reset CLI', () => {
  it('prints a redeemable token, keeps the identifier off argv and output, and records the operator', async () => {
    const args = ['--operator', 'Samira (support)'];
    const result = run(args, `${SUBJECT}\n`);
    expect(result.status).toBe(0);
    expect(args.join(' ')).not.toContain(SUBJECT);
    expect(result.stdout + result.stderr).not.toContain(SUBJECT);
    expect(result.stdout).toContain(`${ORIGIN}/api/staff/recovery/redeem`);
    const token = TOKEN.exec(result.stdout)?.[1] as string;
    expect(token).toBeTruthy();
    expect(await tokenRows()).toEqual([
      { issued_by: 'Samira (support)', host_user: userInfo().username },
    ]);
    const redeemed = await redeemStaffPasswordReset(pool, token, NEW);
    expect(redeemed.ok).toBe(true);
  }, 60_000);

  it('a second issuance supersedes the first token', async () => {
    const first = TOKEN.exec(
      run(['--operator', 'S'], `${SUBJECT}\n`).stdout,
    )?.[1] as string;
    const second = TOKEN.exec(
      run(['--operator', 'S'], `${SUBJECT}\n`).stdout,
    )?.[1] as string;
    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
    expect((await redeemStaffPasswordReset(pool, first, NEW)).ok).toBe(false);
    expect((await redeemStaffPasswordReset(pool, second, NEW)).ok).toBe(true);
  }, 120_000);

  it('an unknown identifier exits 1 with no token and no row', async () => {
    const result = run(['--operator', 'S'], 'nobody@example.test\n');
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/No staff account/);
    expect(result.stdout).not.toMatch(/Reset token/);
    expect(await tokenRows()).toHaveLength(0);
  }, 60_000);

  it('refuses without an operator, with --email or --subject, or without a usable origin', async () => {
    const cases: [string[], Record<string, string>, RegExp][] = [
      [[], {}, /--operator/],
      [['--operator', 'S', '--email', SUBJECT], {}, /stdin/],
      [['--operator', 'S', '--subject', SUBJECT], {}, /stdin/],
      [['--operator', 'S'], { PUBLIC_ORIGIN: '' }, /PUBLIC_ORIGIN is not set/],
      [
        ['--operator', 'S'],
        { PUBLIC_ORIGIN: 'http://tabibi.example' },
        /https origin/,
      ],
      [
        ['--operator', 'S'],
        { PUBLIC_ORIGIN: `${ORIGIN}/staff` },
        /https origin/,
      ],
    ];
    for (const [args, env, message] of cases) {
      const result = run(args, `${SUBJECT}\n`, env);
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(message);
      expect(result.stdout).not.toMatch(/Reset token/);
    }
    expect(await tokenRows()).toHaveLength(0);
    // positive control: the same stdin with valid arguments succeeds
    expect(run(['--operator', 'S'], `${SUBJECT}\n`).status).toBe(0);
    expect(await tokenRows()).toHaveLength(1);
  }, 180_000);
});
