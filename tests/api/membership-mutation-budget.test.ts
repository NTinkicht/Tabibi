import { beforeEach, describe, expect, it, vi } from 'vitest';

const setMembership = vi.fn();
const removeMembership = vi.fn();
const scopeFor = vi.fn();
const consume = vi.fn();
vi.mock('@/platform/http/sign-in-rate-limit', async (original) => ({
  ...(await original<typeof import('@/platform/http/sign-in-rate-limit')>()),
  // Same actor-then-ingress ordering as the real helper, over the mocked bucket.
  consumeActorThenIngress: async (
    actor: { key: string; limit: number },
    ingress: { key: string; limit: number },
  ) =>
    (await consume(actor.key, actor.limit)) &&
    (await consume(ingress.key, ingress.limit)),
}));
vi.mock('@/modules/clinic', async (original) => ({
  ...(await original<typeof import('@/modules/clinic')>()),
  ClinicService: class {
    setMembership(...args: unknown[]) {
      return setMembership(...args);
    }
    removeMembership(...args: unknown[]) {
      return removeMembership(...args);
    }
  },
}));
vi.mock('@/platform/database/pool', () => ({ getPool: () => ({}) }));
vi.mock('@/platform/observability/logger', () => ({
  getLogger: () => ({ error: vi.fn() }),
}));
vi.mock('@/platform/http/staff-auth', async (original) => ({
  ...(await original<typeof import('@/platform/http/staff-auth')>()),
  authenticatedClinicScope: (...args: unknown[]) => scopeFor(...args),
}));
import { StaffAuthenticationError } from '@/platform/http/staff-auth';
import {
  DELETE,
  PATCH,
} from '@/app/api/clinics/[clinicId]/memberships/[userId]/route';

const clinicId = '11111111-1111-4111-8111-111111111111';
const userId = '44444444-4444-4444-8444-444444444444';
const url = `https://tabibi.test/api/clinics/${clinicId}/memberships/${userId}`;
const params = { params: Promise.resolve({ clinicId, userId }) };

const cases = [
  {
    name: 'PATCH',
    bucket: 'membership-role',
    service: setMembership,
    call: (origin: string | null = 'https://tabibi.test') =>
      PATCH(
        new Request(url, {
          method: 'PATCH',
          headers: origin ? { origin } : {},
          body: JSON.stringify({ role: 'receptionist' }),
        }),
        params,
      ),
  },
  {
    name: 'DELETE',
    bucket: 'membership-remove',
    service: removeMembership,
    call: (origin: string | null = 'https://tabibi.test') =>
      DELETE(
        new Request(url, {
          method: 'DELETE',
          headers: origin ? { origin } : {},
        }),
        params,
      ),
  },
];

describe.each(cases)('$name memberships budget (TAB-P1-07)', (c) => {
  beforeEach(() => {
    setMembership.mockReset().mockResolvedValue(undefined);
    removeMembership.mockReset().mockResolvedValue(undefined);
    scopeFor.mockReset();
    consume.mockReset().mockResolvedValue(true);
    scopeFor.mockResolvedValue({ clinicId, actorUserId: 'actor-1' });
  });

  it.each([
    ['actor', `${c.bucket}:actor:`],
    ['ingress', `${c.bucket}:ingress`],
  ])(
    'returns 429 with retry-after when the %s budget is exhausted and mutates nothing',
    async (_label, bucketPrefix) => {
      consume.mockImplementation(
        async (key: string) => !String(key).startsWith(bucketPrefix),
      );
      const response = await c.call();
      expect(response.status).toBe(429);
      expect(response.headers.get('retry-after')).toBe('900');
      expect(await response.json()).toMatchObject({ error: 'rate_limited' });
      expect(c.service).not.toHaveBeenCalled();
      // Positive control: with budget available the same request succeeds.
      consume.mockResolvedValue(true);
      expect((await c.call()).status).toBe(200);
      expect(c.service).toHaveBeenCalledTimes(1);
    },
  );

  it('does not consume the shared ingress budget once the actor is exhausted', async () => {
    consume.mockImplementation(
      async (key: string) => !String(key).startsWith(`${c.bucket}:actor:`),
    );
    expect((await c.call()).status).toBe(429);
    const keys = consume.mock.calls.map(([key]) => String(key));
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(new RegExp(`^${c.bucket}:actor:`));
    // Positive control: a within-budget actor does reach the ingress bucket.
    consume.mockReset().mockResolvedValue(true);
    expect((await c.call()).status).toBe(200);
    expect(consume.mock.calls.map(([key]) => String(key))).toContain(
      `${c.bucket}:ingress`,
    );
  });

  it('uses the documented per-actor and ingress limits', async () => {
    await c.call();
    const limits = Object.fromEntries(
      consume.mock.calls.map(([key, limit]) => [
        String(key).replace(/:actor:.*/, ':actor'),
        limit,
      ]),
    );
    expect(limits).toEqual({
      [`${c.bucket}:ingress`]: 600,
      [`${c.bucket}:actor`]: 60,
    });
  });

  it('does not consume any budget for unauthenticated or cross-site callers', async () => {
    scopeFor.mockRejectedValue(new StaffAuthenticationError());
    expect((await c.call()).status).toBe(401);
    expect((await c.call('https://attacker.example')).status).toBe(403);
    expect(consume).not.toHaveBeenCalled();
  });
});
