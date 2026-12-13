import net from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GET as health } from '@/app/api/health/route';
import { GET as ready } from '@/app/api/ready/route';
import { resetEnvironmentForTests } from '@/platform/config/env';
import { closePool, getPool } from '@/platform/database/pool';

// TAB-P1-08 drill 5 (docs/release/recovery-objectives-and-launch-readiness.md):
// with the database unreachable, /api/health stays 200, /api/ready is 503 and
// the same pool recovers without a restart once the database is back.

const upstream = new URL(process.env.DATABASE_URL ?? '');
const originalUrl = process.env.DATABASE_URL;
const sockets = new Set<net.Socket>();
let server: net.Server | undefined;
let port = 0;

function startRelay(listenPort: number): Promise<void> {
  server = net.createServer((client) => {
    const target = net.connect(
      Number(upstream.port || 5432),
      upstream.hostname,
    );
    for (const s of [client, target]) {
      sockets.add(s);
      s.on('close', () => sockets.delete(s));
      s.on('error', () => s.destroy());
    }
    client.pipe(target);
    target.pipe(client);
  });
  return new Promise((resolve, reject) => {
    server!.once('error', reject);
    server!.listen(listenPort, '127.0.0.1', () => resolve());
  });
}

async function cutRelay(): Promise<void> {
  for (const s of sockets) s.destroy();
  await new Promise<void>((resolve) => server!.close(() => resolve()));
}

const call = (handler: (r: Request) => Promise<Response>, path: string) =>
  handler(new Request(`http://localhost${path}`));

beforeAll(async () => {
  await closePool();
  await startRelay(0);
  port = (server!.address() as net.AddressInfo).port;
  const routed = new URL(upstream.toString());
  routed.hostname = '127.0.0.1';
  routed.port = String(port);
  process.env.DATABASE_URL = routed.toString();
  resetEnvironmentForTests();
});

afterAll(async () => {
  await closePool();
  if (server?.listening) await cutRelay();
  process.env.DATABASE_URL = originalUrl;
  resetEnvironmentForTests();
});

describe('database unavailable drill (TAB-P1-08)', () => {
  it('stays healthy, reports not ready while the database is unreachable, and recovers on the same pool', async () => {
    // Positive control: through the relay the database is reachable and ready.
    expect((await call(health, '/api/health')).status).toBe(200);
    const before = await call(ready, '/api/ready');
    expect(before.status).toBe(200);
    expect(await before.json()).toMatchObject({ status: 'ready' });
    const pool = getPool();
    expect((await pool.query('SELECT 1 AS one')).rows[0]).toEqual({ one: 1 });

    // Cut: existing connections reset and new ones refused.
    await cutRelay();
    await new Promise((resolve) => setTimeout(resolve, 300));

    const health503 = await call(health, '/api/health');
    expect(health503.status).toBe(200);
    expect(await health503.json()).toMatchObject({ status: 'ok' });
    const down = await call(ready, '/api/ready');
    expect(down.status).toBe(503);
    expect(await down.json()).toMatchObject({ status: 'not_ready' });
    // Fail closed: a query on the same pool errors instead of returning data.
    await expect(getPool().query('SELECT 1')).rejects.toBeDefined();

    // Restore on the same port: no restart, same pool instance.
    await startRelay(port);
    const after = await call(ready, '/api/ready');
    expect(after.status).toBe(200);
    expect(await after.json()).toMatchObject({ status: 'ready' });
    expect(getPool()).toBe(pool);
  });
});
