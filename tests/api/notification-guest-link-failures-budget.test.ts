import { beforeEach, describe, expect, it, vi } from 'vitest';

const readList = vi.fn();
const scopeFor = vi.fn();
const roleCheck = vi.fn();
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
vi.mock('@/modules/identity', async (original) => ({
  ...(await original<typeof import('@/modules/identity')>()),
  requireClinicRole: (...args: unknown[]) => roleCheck(...args),
}));
vi.mock('@/modules/guest-access/link-failure-observability', () => ({
  GuestLinkFailureObservabilityRepository: class {
    listRecentForClinic(...args: unknown[]) {
      return readList(...args);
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
import { GET } from '@/app/api/clinics/[clinicId]/notifications/guest-link-failures/route';

const clinicId = '11111111-1111-4111-8111-111111111111';

function call(): Promise<Response> {
  return GET(
    new Request(
      `https://tabibi.test/api/clinics/${clinicId}/notifications/guest-link-failures?limit=10`,
    ),
    { params: Promise.resolve({ clinicId }) },
  );
}

describe('guest-link-failures budget (TAB-P1-07)', () => {
  beforeEach(() => {
    readList.mockReset().mockResolvedValue([]);
    scopeFor
      .mockReset()
      .mockResolvedValue({ clinicId, actorUserId: 'actor-1' });
    roleCheck.mockReset().mockResolvedValue('clinic_admin');
    consume.mockReset().mockResolvedValue(true);
  });

  it.each([
    ['actor', 'notification-guest-link-failures:actor:'],
    ['ingress', 'notification-guest-link-failures:ingress'],
  ])(
    'returns 429 with retry-after when the %s budget is exhausted and reads nothing',
    async (_label, bucketPrefix) => {
      consume.mockImplementation(
        async (key: string) => !String(key).startsWith(bucketPrefix),
      );
      const response = await call();
      expect(response.status).toBe(429);
      expect(response.headers.get('retry-after')).toBe('900');
      expect(await response.json()).toMatchObject({ error: 'rate_limited' });
      expect(readList).not.toHaveBeenCalled();
      // Positive control: with budget available the same request succeeds.
      consume.mockResolvedValue(true);
      expect((await call()).status).toBe(200);
      expect(readList).toHaveBeenCalledTimes(1);
    },
  );

  it('does not consume the shared ingress budget once the actor is exhausted', async () => {
    consume.mockImplementation(
      async (key: string) =>
        !String(key).startsWith('notification-guest-link-failures:actor:'),
    );
    expect((await call()).status).toBe(429);
    const keys = consume.mock.calls.map(([key]) => String(key));
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^notification-guest-link-failures:actor:/);
    consume.mockReset().mockResolvedValue(true);
    expect((await call()).status).toBe(200);
    expect(consume.mock.calls.map(([key]) => String(key))).toContain(
      'notification-guest-link-failures:ingress',
    );
  });

  it('uses the documented per-actor and ingress limits', async () => {
    await call();
    const limits = Object.fromEntries(
      consume.mock.calls.map(([key, limit]) => [
        String(key).replace(/:actor:.*/, ':actor'),
        limit,
      ]),
    );
    expect(limits).toEqual({
      'notification-guest-link-failures:ingress': 600,
      'notification-guest-link-failures:actor': 60,
    });
  });

  it('does not consume any budget for unauthenticated or wrong-role callers', async () => {
    scopeFor.mockRejectedValueOnce(new StaffAuthenticationError());
    expect((await call()).status).toBe(401);
    roleCheck.mockRejectedValueOnce(new StaffAuthenticationError());
    expect((await call()).status).toBe(401);
    expect(roleCheck).toHaveBeenCalledTimes(1);
    expect(consume).not.toHaveBeenCalled();
    expect(readList).not.toHaveBeenCalled();
  });
});
