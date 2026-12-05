import { beforeEach, describe, expect, it, vi } from 'vitest';

const { service, consume, serviceClass } = vi.hoisted(() => {
  const service = vi.fn();
  const consume = vi.fn();
  const anyMethod = new Proxy(
    {},
    {
      get:
        () =>
        (...args: unknown[]) =>
          service(...args),
    },
  );
  class Svc {
    constructor() {
      return anyMethod;
    }
  }
  return {
    service,
    consume,
    serviceClass: {
      PublicDiscoveryService: Svc,
      PublicBookableSessionService: Svc,
      PublicAvailabilitySelectionService: Svc,
      WaitingRoomService: Svc,
    },
  };
});
vi.mock('@/platform/http/sign-in-rate-limit', () => ({
  SIGN_IN_RATE_WINDOW_SECONDS: 900,
  consumeSignInBudget: (key: string, limit: number) => consume(key, limit),
}));
vi.mock('@/modules/clinic', async (original) => ({
  ...(await original<typeof import('@/modules/clinic')>()),
  ...serviceClass,
}));
vi.mock('@/modules/public-availability', () => serviceClass);
vi.mock('@/modules/public-availability-selection', () => serviceClass);
vi.mock('@/modules/waiting-room', async (original) => ({
  ...(await original<typeof import('@/modules/waiting-room')>()),
  ...serviceClass,
}));
vi.mock('@/platform/database/pool', () => ({ getPool: () => ({}) }));
vi.mock('@/platform/observability/logger', () => ({
  getLogger: () => ({ info: vi.fn(), error: vi.fn() }),
}));

import { GET as getDiscovery } from '@/app/api/public/discovery/route';
import { GET as getBookable } from '@/app/api/public/bookable-sessions/route';
import { GET as getWaitingRoom } from '@/app/api/public/clinics/[clinicId]/sessions/[sessionId]/waiting-room/route';

const clinicId = '11111111-1111-4111-8111-111111111111';
const sessionId = '22222222-2222-4222-8222-222222222222';
const origin = 'https://tabibi.test';

const cases = [
  {
    name: 'discovery',
    bucket: 'public-discovery:ingress',
    limit: 3000,
    call: (query = '') =>
      getDiscovery(new Request(`${origin}/api/public/discovery${query}`)),
    badCall: () =>
      getDiscovery(new Request(`${origin}/api/public/discovery?bogus=1`)),
    result: { clinics: [], hasMore: false },
  },
  {
    name: 'bookable sessions',
    bucket: 'public-bookable-sessions:ingress',
    limit: 3000,
    call: (query = '') =>
      getBookable(
        new Request(`${origin}/api/public/bookable-sessions${query}`),
      ),
    badCall: () =>
      getBookable(
        new Request(`${origin}/api/public/bookable-sessions?bogus=1`),
      ),
    result: { clinics: [], hasMore: false },
  },
  {
    name: 'waiting room',
    bucket: 'public-waiting-room:ingress',
    limit: 6000,
    call: () =>
      getWaitingRoom(
        new Request(
          `${origin}/api/public/clinics/${clinicId}/sessions/${sessionId}/waiting-room`,
        ),
        { params: Promise.resolve({ clinicId, sessionId }) },
      ),
    badCall: () =>
      getWaitingRoom(
        new Request(
          `${origin}/api/public/clinics/not-a-uuid/sessions/${sessionId}/waiting-room`,
        ),
        { params: Promise.resolve({ clinicId: 'not-a-uuid', sessionId }) },
      ),
    result: { entries: [] },
  },
];

describe.each(cases)('public $name read budget (TAB-P0-15)', (c) => {
  beforeEach(() => {
    process.env.PUBLIC_AVAILABILITY_SELECTION_SECRET =
      'ci-only-public-availability-selection-secret-replace-in-production';
    service.mockReset().mockResolvedValue(c.result);
    consume.mockReset().mockResolvedValue(true);
  });

  it('returns 429 with retry-after and reads nothing when exhausted', async () => {
    consume.mockResolvedValue(false);
    const response = await c.call();
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('900');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(service).not.toHaveBeenCalled();
    // Positive control: with budget available the same request succeeds.
    consume.mockResolvedValue(true);
    expect((await c.call()).status).toBe(200);
    expect(service).toHaveBeenCalledTimes(1);
  });

  it('uses the documented deployment-wide ingress bucket and limit', async () => {
    await c.call();
    expect(consume.mock.calls).toEqual([[c.bucket, c.limit]]);
  });

  it('does not consume budget for invalid input', async () => {
    expect((await c.badCall()).status).toBeGreaterThanOrEqual(400);
    expect(consume).not.toHaveBeenCalled();
    expect(service).not.toHaveBeenCalled();
  });

  it('fails closed when the budget backend errors', async () => {
    consume.mockRejectedValue(new Error('db down'));
    const response = await c.call();
    expect(response.status).toBe(500);
    expect(service).not.toHaveBeenCalled();
  });
});

describe.each(cases.filter((c) => c.name !== 'waiting room'))(
  'public $name budget lookup deadline (TAB-P0-15)',
  (c) => {
    it('answers within the deadline when the budget backend hangs, with no unhandled rejection', async () => {
      vi.useFakeTimers();
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);
      try {
        process.env.PUBLIC_AVAILABILITY_SELECTION_SECRET =
          'ci-only-public-availability-selection-secret-replace-in-production';
        service.mockReset().mockResolvedValue(c.result);
        consume.mockReset().mockReturnValue(new Promise<boolean>(() => {}));
        const pending = c.call();
        await vi.advanceTimersByTimeAsync(2_500);
        const response = await pending;
        expect(response.status).toBe(500);
        expect(service).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(10);
        expect(unhandled).not.toHaveBeenCalled();
      } finally {
        process.off('unhandledRejection', unhandled);
        vi.useRealTimers();
      }
    });
  },
);
