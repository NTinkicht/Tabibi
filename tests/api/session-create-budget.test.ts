import { beforeEach, describe, expect, it, vi } from 'vitest';

const createManual = vi.fn();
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
vi.mock('@/modules/session', async (original) => ({
  ...(await original<typeof import('@/modules/session')>()),
  SessionService: class {
    createManual(...args: unknown[]) {
      return createManual(...args);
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
import { POST } from '@/app/api/clinics/[clinicId]/sessions/route';

const clinicId = '11111111-1111-4111-8111-111111111111';
const doctorId = '66666666-6666-4666-8666-666666666666';
const origin = 'https://tabibi.test';
const bucket = 'session-create';

function call(from: string | null = origin): Promise<Response> {
  return POST(
    new Request(`${origin}/api/clinics/${clinicId}/sessions`, {
      method: 'POST',
      headers: {
        'idempotency-key': 'key-1',
        ...(from ? { origin: from } : {}),
      },
      body: JSON.stringify({
        doctorId,
        serviceDate: '2027-03-01',
        startsAt: '2027-03-01T08:00:00.000Z',
        endsAt: '2027-03-01T12:00:00.000Z',
      }),
    }),
    { params: Promise.resolve({ clinicId }) },
  );
}

describe('POST manual session budget (TAB-P1-07)', () => {
  beforeEach(() => {
    createManual.mockReset().mockResolvedValue({ id: 'session-1' });
    scopeFor
      .mockReset()
      .mockResolvedValue({ clinicId, actorUserId: 'actor-1' });
    consume.mockReset().mockResolvedValue(true);
  });

  it.each([
    ['actor', `${bucket}:actor:`],
    ['ingress', `${bucket}:ingress`],
  ])(
    'returns 429 with retry-after when the %s budget is exhausted and mutates nothing',
    async (_label, bucketPrefix) => {
      consume.mockImplementation(
        async (key: string) => !String(key).startsWith(bucketPrefix),
      );
      const response = await call();
      expect(response.status).toBe(429);
      expect(response.headers.get('retry-after')).toBe('900');
      expect(await response.json()).toMatchObject({ error: 'rate_limited' });
      expect(createManual).not.toHaveBeenCalled();
      // Positive control: with budget available the same request succeeds.
      consume.mockResolvedValue(true);
      expect((await call()).status).toBe(201);
      expect(createManual).toHaveBeenCalledTimes(1);
    },
  );

  it('does not consume the shared ingress budget once the actor is exhausted', async () => {
    consume.mockImplementation(
      async (key: string) => !String(key).startsWith(`${bucket}:actor:`),
    );
    expect((await call()).status).toBe(429);
    const keys = consume.mock.calls.map(([key]) => String(key));
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(new RegExp(`^${bucket}:actor:`));
    consume.mockReset().mockResolvedValue(true);
    expect((await call()).status).toBe(201);
    expect(consume.mock.calls.map(([key]) => String(key))).toContain(
      `${bucket}:ingress`,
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
      [`${bucket}:ingress`]: 600,
      [`${bucket}:actor`]: 60,
    });
  });

  it('does not consume any budget for unauthenticated or cross-site callers', async () => {
    scopeFor.mockRejectedValue(new StaffAuthenticationError());
    expect((await call()).status).toBe(401);
    expect((await call('https://attacker.example')).status).toBe(403);
    expect(consume).not.toHaveBeenCalled();
  });
});
