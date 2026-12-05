import { beforeEach, describe, expect, it, vi } from 'vitest';

const service = vi.fn();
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
const anyMethod = new Proxy(
  {},
  {
    get:
      () =>
      (...args: unknown[]) =>
        service(...args),
  },
);
vi.mock('@/modules/queue', () => ({
  QueueService: class {
    constructor() {
      return anyMethod;
    }
  },
}));
vi.mock('@/modules/receptionist-dashboard', () => ({
  ReceptionistDashboardService: class {
    constructor() {
      return anyMethod;
    }
  },
}));
vi.mock('@/platform/database/pool', () => ({
  getPool: () => ({
    query: async () => ({
      rows: [{ timezone: 'Africa/Algiers', queue_defer_enabled: false }],
    }),
  }),
}));
vi.mock('@/platform/observability/logger', () => ({
  getLogger: () => ({ error: vi.fn() }),
}));
vi.mock('@/platform/http/staff-auth', async (original) => ({
  ...(await original<typeof import('@/platform/http/staff-auth')>()),
  authenticatedClinicScope: (...args: unknown[]) => scopeFor(...args),
}));
import { StaffAuthenticationError } from '@/platform/http/staff-auth';
import { GET as getDashboard } from '@/app/api/clinics/[clinicId]/sessions/[sessionId]/dashboard/route';
import { GET as getQueue } from '@/app/api/clinics/[clinicId]/sessions/[sessionId]/queue/route';

const clinicId = '11111111-1111-4111-8111-111111111111';
const sessionId = '22222222-2222-4222-8222-222222222222';
const origin = 'https://tabibi.test';

const cases = [
  {
    name: 'dashboard',
    bucket: 'session-dashboard-read',
    get: getDashboard,
    path: '/dashboard',
  },
  {
    name: 'queue snapshot',
    bucket: 'session-queue-read',
    get: getQueue,
    path: '/queue',
  },
];

describe.each(cases)('GET $name budget (TAB-P1-07)', (c) => {
  function call(): Promise<Response> {
    return c.get(
      new Request(
        `${origin}/api/clinics/${clinicId}/sessions/${sessionId}${c.path}`,
      ),
      { params: Promise.resolve({ clinicId, sessionId }) },
    );
  }

  beforeEach(() => {
    service.mockReset().mockResolvedValue({ entries: [] });
    scopeFor
      .mockReset()
      .mockResolvedValue({ clinicId, actorUserId: 'actor-1' });
    consume.mockReset().mockResolvedValue(true);
  });

  it.each([
    ['actor', `${c.bucket}:actor:`],
    ['ingress', `${c.bucket}:ingress`],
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
      expect(service).not.toHaveBeenCalled();
      // Positive control: with budget available the same request succeeds.
      consume.mockResolvedValue(true);
      expect((await call()).status).toBe(200);
      expect(service).toHaveBeenCalledTimes(1);
    },
  );

  it('does not consume the shared ingress budget once the actor is exhausted', async () => {
    consume.mockImplementation(
      async (key: string) => !String(key).startsWith(`${c.bucket}:actor:`),
    );
    expect((await call()).status).toBe(429);
    const keys = consume.mock.calls.map(([key]) => String(key));
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(new RegExp(`^${c.bucket}:actor:`));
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
      [`${c.bucket}:ingress`]: 6000,
      [`${c.bucket}:actor`]: 600,
    });
  });

  it('does not consume any budget for unauthenticated callers', async () => {
    scopeFor.mockRejectedValue(new StaffAuthenticationError());
    expect((await call()).status).toBe(401);
    expect(consume).not.toHaveBeenCalled();
  });
});
