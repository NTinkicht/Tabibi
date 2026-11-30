import { beforeEach, describe, expect, it, vi } from 'vitest';

const run = vi.fn();
const markHandled = vi.fn();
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
vi.mock('@/modules/guest-push/dispatch-runtime', () => ({
  createQueueNotificationDispatchBatchRunner: () => ({ run }),
}));
vi.mock('@/modules/notification-outbox/observability', () => ({
  NotificationDeadLetterObservabilityRepository: class {
    markHandled(...args: unknown[]) {
      return markHandled(...args);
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
import { POST as dispatch } from '@/app/api/clinics/[clinicId]/notifications/dispatch/route';
import { POST as handled } from '@/app/api/clinics/[clinicId]/notifications/dead-letters/[intentId]/handled/route';

const clinicId = '11111111-1111-4111-8111-111111111111';
const intentId = '22222222-2222-4222-8222-222222222222';
const origin = 'https://tabibi.test';

type Case = {
  name: string;
  bucket: string;
  actorLimit: number;
  ingressLimit: number;
  success: number;
  call: (from?: string | null) => Promise<Response>;
  mutation: () => ReturnType<typeof vi.fn>;
};

function headers(from: string | null): Record<string, string> {
  return from ? { origin: from } : {};
}

const cases: Case[] = [
  {
    name: 'notification dispatch',
    bucket: 'notification-dispatch',
    actorLimit: 30,
    ingressLimit: 300,
    success: 200,
    call: (from = origin) =>
      dispatch(
        new Request(
          `${origin}/api/clinics/${clinicId}/notifications/dispatch`,
          {
            method: 'POST',
            headers: headers(from),
          },
        ),
        { params: Promise.resolve({ clinicId }) },
      ),
    mutation: () => run,
  },
  {
    name: 'dead-letter handled',
    bucket: 'notification-handled',
    actorLimit: 120,
    ingressLimit: 1200,
    success: 200,
    call: (from = origin) =>
      handled(
        new Request(
          `${origin}/api/clinics/${clinicId}/notifications/dead-letters/${intentId}/handled`,
          { method: 'POST', headers: headers(from) },
        ),
        { params: Promise.resolve({ clinicId, intentId }) },
      ),
    mutation: () => markHandled,
  },
];

describe.each(cases)('$name budget (TAB-P1-07)', (c) => {
  beforeEach(() => {
    run.mockReset().mockResolvedValue({ dispatched: 0 });
    markHandled
      .mockReset()
      .mockResolvedValue({ intentId, handledAt: '2027-03-01T08:00:00.000Z' });
    scopeFor
      .mockReset()
      .mockResolvedValue({ clinicId, actorUserId: 'actor-1' });
    roleCheck.mockReset().mockResolvedValue(undefined);
    consume.mockReset().mockResolvedValue(true);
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
      expect(c.mutation()).not.toHaveBeenCalled();
      // Positive control: with budget available the same request succeeds.
      consume.mockResolvedValue(true);
      expect((await c.call()).status).toBe(c.success);
      expect(c.mutation()).toHaveBeenCalledTimes(1);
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
    consume.mockReset().mockResolvedValue(true);
    expect((await c.call()).status).toBe(c.success);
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
      [`${c.bucket}:ingress`]: c.ingressLimit,
      [`${c.bucket}:actor`]: c.actorLimit,
    });
  });

  it('does not consume any budget for unauthenticated, cross-site or wrong-role callers', async () => {
    scopeFor.mockRejectedValueOnce(new StaffAuthenticationError());
    expect((await c.call()).status).toBe(401);
    expect((await c.call('https://attacker.example')).status).toBe(403);
    roleCheck.mockRejectedValueOnce(new StaffAuthenticationError());
    expect((await c.call()).status).toBe(401);
    expect(roleCheck).toHaveBeenCalledTimes(1);
    expect(consume).not.toHaveBeenCalled();
    expect(c.mutation()).not.toHaveBeenCalled();
  });
});
