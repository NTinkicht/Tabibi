import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// TAB-P1-07 (#1037): a throttled authenticated account must be refused before
// it can consume the deployment-wide ingress bucket that every account shares.
const buckets = vi.hoisted(() => ({ counts: new Map<string, number>() }));
vi.mock('@/platform/database/pool', () => ({
  getPool: () => ({
    // Mirrors the fixed-window upsert: count up to the limit ($2), then refuse.
    query: async (_sql: string, params: [string, number, number]) => {
      const [key, limit] = params;
      const count = buckets.counts.get(key) ?? 0;
      if (count >= limit) return { rows: [{ allowed: false }] };
      buckets.counts.set(key, count + 1);
      return { rows: [{ allowed: true }] };
    },
  }),
}));

import { consumeActorThenIngress } from '@/platform/http/sign-in-rate-limit';

const actor = { key: 'actor:a', limit: 2 };
const ingress = { key: 'ingress', limit: 100 };

describe('consumeActorThenIngress', () => {
  beforeEach(() => buckets.counts.clear());

  it('consumes both buckets while the actor is within budget (positive control)', async () => {
    expect(await consumeActorThenIngress(actor, ingress)).toBe(true);
    expect(await consumeActorThenIngress(actor, ingress)).toBe(true);
    expect(buckets.counts.get('actor:a')).toBe(2);
    expect(buckets.counts.get('ingress')).toBe(2);
  });

  it('refuses a throttled actor without touching the shared ingress bucket', async () => {
    await consumeActorThenIngress(actor, ingress);
    await consumeActorThenIngress(actor, ingress);
    for (let i = 0; i < 50; i += 1) {
      expect(await consumeActorThenIngress(actor, ingress)).toBe(false);
    }
    expect(buckets.counts.get('ingress')).toBe(2);
    // Another account is still served from the unchanged shared bucket.
    expect(
      await consumeActorThenIngress({ key: 'actor:b', limit: 2 }, ingress),
    ).toBe(true);
  });

  it('still refuses when the shared ingress bucket is exhausted', async () => {
    const tight = { key: 'ingress-tight', limit: 1 };
    expect(await consumeActorThenIngress(actor, tight)).toBe(true);
    expect(
      await consumeActorThenIngress({ key: 'actor:c', limit: 5 }, tight),
    ).toBe(false);
  });
});

describe('authenticated patient routes use actor-first budgeting', () => {
  const root = join(__dirname, '..', '..', 'src', 'app', 'api', 'patient');
  const routes = [
    'dependents/route.ts',
    'dependents/[dependentId]/route.ts',
    'dependents/[dependentId]/archive/route.ts',
    'saved-doctors/[clinicId]/[doctorId]/route.ts',
    'visits/[appointmentId]/cancel/route.ts',
    'visits/[appointmentId]/reschedule/route.ts',
    'visits/[appointmentId]/reschedule-options/route.ts',
    'password/route.ts',
  ];

  it.each(routes)('%s', (route) => {
    const source = readFileSync(join(root, route), 'utf8');
    expect(source).toContain('consumeActorThenIngress(');
    // The shared ingress bucket is never consumed on its own ahead of the actor.
    expect(source).not.toContain('consumeSignInBudget');
    expect(source).not.toMatch(/withinSource/);
  });

  it('flags a route that consumes the ingress bucket first (positive control)', () => {
    const regressed =
      'const withinSource = await consumeSignInBudget(INGRESS_BUCKET, 1);';
    expect(regressed).toContain('consumeSignInBudget');
    expect(regressed).toMatch(/withinSource/);
  });
});
