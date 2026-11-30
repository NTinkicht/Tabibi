import { beforeEach, describe, expect, it, vi } from 'vitest';

const forWindow = vi.fn();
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
vi.mock('@/modules/clinic-statistics', () => ({
  ClinicStatisticsRepository: class {
    forWindow(...args: unknown[]) {
      return forWindow(...args);
    }
  },
  ownDoctorId: async () => 'doctor-1',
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
import { GET } from '@/app/api/clinics/[clinicId]/statistics/route';

const clinicId = '11111111-1111-4111-8111-111111111111';

function call(): Promise<Response> {
  return GET(
    new Request(
      `https://tabibi.test/api/clinics/${clinicId}/statistics?from=2027-03-01&to=2027-03-07`,
    ),
    { params: Promise.resolve({ clinicId }) },
  );
}

describe('clinic statistics budget (TAB-P1-07)', () => {
  beforeEach(() => {
    forWindow.mockReset().mockResolvedValue({ totals: {} });
    scopeFor
      .mockReset()
      .mockResolvedValue({ clinicId, actorUserId: 'actor-1' });
    roleCheck.mockReset().mockResolvedValue('clinic_admin');
    consume.mockReset().mockResolvedValue(true);
  });

  it.each([
    ['actor', 'clinic-statistics:actor:'],
    ['ingress', 'clinic-statistics:ingress'],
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
      expect(forWindow).not.toHaveBeenCalled();
      // Positive control: with budget available the same request succeeds.
      consume.mockResolvedValue(true);
      expect((await call()).status).toBe(200);
      expect(forWindow).toHaveBeenCalledTimes(1);
    },
  );

  it('does not consume the shared ingress budget once the actor is exhausted', async () => {
    consume.mockImplementation(
      async (key: string) =>
        !String(key).startsWith('clinic-statistics:actor:'),
    );
    expect((await call()).status).toBe(429);
    const keys = consume.mock.calls.map(([key]) => String(key));
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^clinic-statistics:actor:/);
    consume.mockReset().mockResolvedValue(true);
    expect((await call()).status).toBe(200);
    expect(consume.mock.calls.map(([key]) => String(key))).toContain(
      'clinic-statistics:ingress',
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
      'clinic-statistics:ingress': 600,
      'clinic-statistics:actor': 60,
    });
  });

  it('does not consume any budget for unauthenticated or wrong-role callers', async () => {
    scopeFor.mockRejectedValueOnce(new StaffAuthenticationError());
    expect((await call()).status).toBe(401);
    roleCheck.mockRejectedValueOnce(new StaffAuthenticationError());
    expect((await call()).status).toBe(401);
    expect(roleCheck).toHaveBeenCalledTimes(1);
    expect(consume).not.toHaveBeenCalled();
    expect(forWindow).not.toHaveBeenCalled();
  });
});
