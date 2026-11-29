import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Pool } from 'pg';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { closePool, databaseIsReady, getPool } from '@/platform/database/pool';
import { getLogger } from '@/platform/observability/logger';

const run = promisify(execFile);
const admin = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });

afterAll(async () => {
  await closePool();
  await admin.end();
});

async function terminateBackend(pid: number): Promise<void> {
  await admin.query('SELECT pg_terminate_backend($1)', [pid]);
  // Let the socket close reach the pool's idle-client handler.
  await new Promise((resolve) => setTimeout(resolve, 300));
}

// Runs in a child process so an unhandled 'error' event cannot take down the
// test runner. Prints the outcome instead of exiting through Node's default.
const SCENARIO = `
const { Pool } = require('pg');
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
if (process.env.WITH_LISTENER === '1') pool.on('error', () => {});
const admin = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
(async () => {
  const pid = (await pool.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  await admin.query('SELECT pg_terminate_backend($1)', [pid]);
  await new Promise((r) => setTimeout(r, 300));
  console.log('survived');
  process.exit(0);
})();
`;

describe('database pool resilience (TAB-P1-08 restart drill)', () => {
  it('control: a pool without an error listener crashes the process when an idle client loses its backend', async () => {
    await expect(
      run(process.execPath, ['-e', SCENARIO], {
        env: { ...process.env, WITH_LISTENER: '0' },
        cwd: process.cwd(),
      }),
    ).rejects.toMatchObject({
      stderr: expect.stringContaining("Unhandled 'error' event"),
    });
  });

  it('control: the same scenario survives when a listener is attached', async () => {
    const { stdout } = await run(process.execPath, ['-e', SCENARIO], {
      env: { ...process.env, WITH_LISTENER: '1' },
      cwd: process.cwd(),
    });
    expect(stdout).toContain('survived');
  });

  it.each([undefined, 'public-discovery' as const])(
    'getPool(%s) logs an idle backend loss without crashing and serves the next query',
    async (scope) => {
      const logged = vi.spyOn(getLogger(), 'error');
      const pool = getPool(scope);
      const pid = (
        await pool.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      ).rows[0]!.pid;

      await terminateBackend(pid);

      expect(logged).toHaveBeenCalledWith(
        expect.objectContaining({
          pool: scope ?? 'shared',
          code: '57P01',
        }),
        'idle database client lost its connection',
      );
      // The pg error carries the live client with its connection parameters;
      // none of that may reach the log payload.
      const serialized = JSON.stringify(logged.mock.calls.map((c) => c[0]));
      expect(serialized).not.toContain('tabibi_test');
      expect(serialized).not.toContain('connectionParameters');
      await expect(databaseIsReady()).resolves.toBe(true);
      const next = await pool.query<{ pid: number }>(
        'SELECT pg_backend_pid() AS pid',
      );
      expect(next.rows[0]!.pid).not.toBe(pid);
      logged.mockRestore();
    },
  );
});
