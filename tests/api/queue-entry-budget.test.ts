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
vi.mock('@/modules/queue/defer', () => ({
  QueueDeferService: class {
    constructor() {
      return anyMethod;
    }
  },
}));
vi.mock('@/modules/queue/restore', () => ({
  QueueRestoreService: class {
    constructor() {
      return anyMethod;
    }
  },
}));
vi.mock('@/modules/queue/transfer', () => ({
  QueueTransferService: class {
    constructor() {
      return anyMethod;
    }
  },
}));
vi.mock('@/modules/guest-access', () => ({
  guestBearerSigningSecret: () => 'secret',
}));
vi.mock('@/modules/guest-access/link-envelope', () => ({
  GuestLinkEnvelope: class {},
}));
vi.mock('@/modules/guest-push/config', () => ({
  optionalPushSealer: () => undefined,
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
import { POST as postRegister } from '@/app/api/clinics/[clinicId]/sessions/[sessionId]/queue/route';
import { POST as postCommand } from '@/app/api/clinics/[clinicId]/sessions/[sessionId]/queue/[entryId]/commands/route';
import { POST as postDefer } from '@/app/api/clinics/[clinicId]/sessions/[sessionId]/queue/[entryId]/defer/route';
import { POST as postReorder } from '@/app/api/clinics/[clinicId]/sessions/[sessionId]/queue/[entryId]/reorder/route';
import { POST as postRestore } from '@/app/api/clinics/[clinicId]/sessions/[sessionId]/queue/[entryId]/restore/route';
import { POST as postTransfer } from '@/app/api/clinics/[clinicId]/sessions/[sessionId]/queue/[entryId]/transfer/route';

const clinicId = '11111111-1111-4111-8111-111111111111';
const sessionId = '22222222-2222-4222-8222-222222222222';
const entryId = '33333333-3333-4333-8333-333333333333';
const origin = 'https://tabibi.test';

type Case = {
  name: string;
  bucket: string;
  suffix: string;
  post: (
    request: Request,
    context: {
      params: Promise<{ clinicId: string; sessionId: string; entryId: string }>;
    },
  ) => Promise<Response>;
  body: unknown;
};
const cases: Case[] = [
  {
    name: 'walk-in registration',
    bucket: 'queue-register',
    suffix: '',
    post: postRegister,
    body: { privateDisplayName: 'Walk In', preferredLocale: 'fr' },
  },
  {
    name: 'entry command',
    bucket: 'queue-entry-command',
    suffix: `/${entryId}/commands`,
    post: postCommand,
    body: { command: 'check_in' },
  },
  {
    name: 'entry defer',
    bucket: 'queue-defer',
    suffix: `/${entryId}/defer`,
    post: postDefer,
    body: { reason: 'stepped out' },
  },
  {
    name: 'entry reorder',
    bucket: 'queue-reorder',
    suffix: `/${entryId}/reorder`,
    post: postReorder,
    body: { targetPosition: 1, expectedVersion: 1, reason: 'priority' },
  },
  {
    name: 'entry restore',
    bucket: 'queue-restore',
    suffix: `/${entryId}/restore`,
    post: postRestore,
    body: { reason: 'returned' },
  },
  {
    name: 'entry transfer',
    bucket: 'queue-transfer',
    suffix: `/${entryId}/transfer`,
    post: postTransfer,
    body: { reason: 'move', targetSessionId: sessionId },
  },
];

describe.each(cases)('POST $name budget (TAB-P1-07)', (c) => {
  function call(from: string | null = origin): Promise<Response> {
    return c.post(
      new Request(
        `${origin}/api/clinics/${clinicId}/sessions/${sessionId}/queue${c.suffix}`,
        {
          method: 'POST',
          headers: {
            'idempotency-key': 'key-1',
            ...(from ? { origin: from } : {}),
          },
          body: JSON.stringify(c.body),
        },
      ),
      { params: Promise.resolve({ clinicId, sessionId, entryId }) },
    );
  }

  beforeEach(() => {
    service.mockReset().mockResolvedValue({ id: entryId });
    scopeFor
      .mockReset()
      .mockResolvedValue({ clinicId, actorUserId: 'actor-1' });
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
      const response = await call();
      expect(response.status).toBe(429);
      expect(response.headers.get('retry-after')).toBe('900');
      expect(await response.json()).toMatchObject({ error: 'rate_limited' });
      expect(service).not.toHaveBeenCalled();
      // Positive control: with budget available the same request succeeds.
      consume.mockResolvedValue(true);
      expect((await call()).status).toBeLessThan(300);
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
      [`${c.bucket}:ingress`]: 3000,
      [`${c.bucket}:actor`]: 300,
    });
  });

  it('does not consume any budget for unauthenticated or cross-site callers', async () => {
    scopeFor.mockRejectedValue(new StaffAuthenticationError());
    expect((await call()).status).toBe(401);
    expect((await call('https://attacker.example')).status).toBe(403);
    expect(consume).not.toHaveBeenCalled();
  });
});
