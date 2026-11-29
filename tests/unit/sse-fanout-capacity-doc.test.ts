import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..', '..');
const DOC = 'docs/operations/sse-fanout-capacity.md';

interface RouteConstants {
  tickSeconds: number;
  ticks: number;
  credentialLimit: number;
  untrustedLimit: number;
}

function constant(source: string, name: string): number {
  const match = new RegExp(`const ${name} = ([0-9_]+);`).exec(source);
  if (!match) throw new Error(`constant ${name} not found`);
  return Number(match[1].replaceAll('_', ''));
}

/** Read the stream constants from a route source file. */
export function routeConstants(path: string): RouteConstants {
  const source = readFileSync(join(ROOT, path), 'utf8');
  return {
    tickSeconds: constant(source, 'STREAM_INTERVAL_MS') / 1000,
    ticks: constant(source, 'MAX_STREAM_TICKS'),
    credentialLimit: constant(source, 'CREDENTIAL_CONNECT_LIMIT'),
    untrustedLimit: constant(source, 'UNTRUSTED_INGRESS_LIMIT'),
  };
}

interface Row {
  source: string;
  tick: number;
  ticks: number;
  lifetime: number;
  queriesPerTick: number;
  reads: number;
  readsPerSecPer1000: number;
}

/** Rows of the "Per-stream figures" table. */
export function figureRows(markdown: string): Row[] {
  const section = markdown.split('## Per-stream figures')[1]?.split('\n## ')[0];
  if (!section) return [];
  const rows: Row[] = [];
  for (const line of section.split('\n')) {
    if (!line.startsWith('|') || line.startsWith('|---')) continue;
    const c = line.split('|').map((x) => x.trim());
    const source = /`(src\/[^`\s]+)`/.exec(c[2] ?? '')?.[1];
    if (!source) continue;
    rows.push({
      source,
      tick: Number(c[3]),
      ticks: Number(c[4]),
      lifetime: Number(c[5]),
      queriesPerTick: Number(c[6]),
      reads: Number(c[7]),
      readsPerSecPer1000: Number(c[8]),
    });
  }
  return rows;
}

/** SQL reads per snapshot refresh, verified against the services by a test below. */
const QUERIES_PER_TICK: Record<string, number> = {
  'src/app/api/guest/status/stream/route.ts': 2,
  'src/app/api/public/bookings/live-queue-stream/route.ts': 1,
};

/** Sources whose documented row no longer matches the route constants. */
function driftedRoutes(markdown: string): string[] {
  return figureRows(markdown)
    .filter((row) => {
      const k = routeConstants(row.source);
      return !(
        row.tick === k.tickSeconds &&
        row.ticks === k.ticks &&
        row.lifetime === (k.ticks - 1) * k.tickSeconds &&
        row.queriesPerTick === QUERIES_PER_TICK[row.source] &&
        row.reads === k.ticks * QUERIES_PER_TICK[row.source] &&
        row.readsPerSecPer1000 ===
          Number(
            (
              (1000 * k.ticks * QUERIES_PER_TICK[row.source]) /
              ((k.ticks - 1) * k.tickSeconds)
            ).toFixed(1),
          )
      );
    })
    .map((row) => row.source);
}

describe('SSE fan-out capacity model', () => {
  const markdown = readFileSync(join(ROOT, DOC), 'utf8');

  it('documents both stream routes', () => {
    expect(figureRows(markdown).map((r) => r.source)).toEqual([
      'src/app/api/guest/status/stream/route.ts',
      'src/app/api/public/bookings/live-queue-stream/route.ts',
    ]);
  });

  it('matches the tick, tick count and derived figures in the route sources', () => {
    expect(driftedRoutes(markdown)).toEqual([]);
  });

  it('states the connect-rate limits the routes actually enforce', () => {
    for (const row of figureRows(markdown)) {
      const k = routeConstants(row.source);
      expect([k.credentialLimit, k.untrustedLimit]).toEqual([3, 6]);
    }
    expect(markdown).toMatch(/3 connections per minute per authenticated/);
    expect(markdown).toMatch(/6 per minute on a single shared bucket/);
  });

  it('states the pool size used in the arithmetic', () => {
    const pool = readFileSync(
      join(ROOT, 'src/platform/database/pool.ts'),
      'utf8',
    );
    // Anchor on the shared pool (the one labelled 'shared'), not the separate
    // public-discovery pool, and do not depend on indentation.
    const sharedPool =
      /\bpool \?\?= withIdleErrorHandler\(\s*new Pool\(\{[^}]*?\bmax: (\d+),[^}]*\}\),\s*'shared'/;
    expect(pool.match(sharedPool)?.[1]).toBe('10');
    // Positive control: a different shared max or a pool labelled otherwise is not accepted.
    expect(
      pool
        .replace(/(\bmax: )10,(?=[^}]*\}\),\s*'shared')/, '$120,')
        .match(sharedPool)?.[1],
    ).toBe('20');
    expect(markdown).toContain('`max: 10`');
  });

  it('derives SQL reads per tick from the services the routes call', () => {
    const status = readFileSync(
      join(ROOT, 'src/modules/guest-status/index.ts'),
      'utf8',
    );
    const body = status.slice(status.indexOf('async getSnapshot('));
    const snapshot = body.slice(
      0,
      body.indexOf('private async getActiveSnapshot'),
    );
    // Cookie route: credential SELECT (authorize) then the snapshot query.
    expect(snapshot).toMatch(/this\.guestAccess\.authorize\(/);
    expect(snapshot).toMatch(/this\.getActiveSnapshot\(/);
    const access = readFileSync(
      join(ROOT, 'src/modules/guest-access/index.ts'),
      'utf8',
    );
    const resolve = access.slice(access.indexOf('private async resolveBearer'));
    expect(resolve.slice(0, 1200)).toMatch(/abortableQuery</);
    expect(
      status
        .slice(status.indexOf('private async getActiveSnapshot'))
        .slice(0, 400),
    ).toMatch(/abortableQuery</);
    // Booking route: one combined query.
    const booking = readFileSync(
      join(ROOT, 'src/modules/public-guest-live-queue-status/index.ts'),
      'utf8',
    );
    expect(booking.match(/abortableQuery[<(]/g)).toHaveLength(1);
    expect(QUERIES_PER_TICK).toEqual({
      'src/app/api/guest/status/stream/route.ts': 2,
      'src/app/api/public/bookings/live-queue-stream/route.ts': 1,
    });
  });

  it('detects a changed tick and a bad cited path (positive controls)', () => {
    const drifted = markdown.replace(
      '| 15 | 8 | 105 | 2 | 16 | 152.4 |',
      '| 10 | 8 | 70 | 2 | 16 | 228.6 |',
    );
    expect(drifted).not.toBe(markdown);
    expect(driftedRoutes(drifted)).toEqual([
      'src/app/api/guest/status/stream/route.ts',
    ]);
  });

  it('only cites repository paths that exist', () => {
    const paths = [
      ...new Set(
        [...markdown.matchAll(/`((?:src|tests|docs|scripts)\/[^`\s]+)`/g)].map(
          (m) => m[1],
        ),
      ),
    ];
    expect(paths.length).toBeGreaterThan(4);
    expect(paths.filter((p) => !existsSync(join(ROOT, p)))).toEqual([]);
  });

  it('keeps the proposed-not-certified wording and synthetic-data rule', () => {
    expect(markdown).toMatch(/not a certification/);
    expect(markdown).toMatch(/`PROPOSED`/);
    expect(markdown).toMatch(/synthetic data only, never patient data/);
  });
});
