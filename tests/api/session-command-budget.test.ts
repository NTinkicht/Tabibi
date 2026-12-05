import { beforeEach, describe, expect, it, vi } from 'vitest';

const command = vi.fn();
const delay = vi.fn();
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
    command(...args: unknown[]) {
      return command(...args);
    }
    delay(...args: unknown[]) {
      return delay(...args);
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
import { POST as postCommand } from '@/app/api/clinics/[clinicId]/sessions/[sessionId]/commands/route';
import { POST as postDelay } from '@/app/api/clinics/[clinicId]/sessions/[sessionId]/delay/route';

const clinicId = '11111111-1111-4111-8111-111111111111';
const sessionId = '22222222-2222-4222-8222-222222222222';
const origin = 'https://tabibi.test';

type Case = {
  name: string;
  bucket: string;
  path: string;
  post: typeof postCommand;
  body: unknown;
  service: typeof command;
};
const cases: Case[] = [
  {
    name: 'session lifecycle command',
    bucket: 'session-command',
    path: 'commands',
    post: postCommand,
    body: { command: 'pause' },
    service: command,
  },
  {
    name: 'session delay',
    bucket: 'session-delay',
    path: 'delay',
    post: postDelay,
    body: { command: 'declare_delay', minutes: 15, expectedVersion: 1 },
    service: delay,
  },
];

describe.each(cases)('POST $name budget (TAB-P1-07)', (c) => {
  function call(from: string | null = origin): Promise<Response> {
    return c.post(
      new Request(
        `${origin}/api/clinics/${clinicId}/sessions/${sessionId}/${c.path}`,
        {
          method: 'POST',
          headers: {
            'idempotency-key': 'key-1',
            ...(from ? { origin: from } : {}),
          },
          body: JSON.stringify(c.body),
        },
      ),
      { params: Promise.resolve({ clinicId, sessionId }) },
    );
  }

  beforeEach(() => {
    command.mockReset().mockResolvedValue({ id: sessionId });
    delay.mockReset().mockResolvedValue({ id: sessionId });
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
      expect(c.service).not.toHaveBeenCalled();
      // Positive control: with budget available the same request succeeds.
      consume.mockResolvedValue(true);
      expect((await call()).status).toBe(200);
      expect(c.service).toHaveBeenCalledTimes(1);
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
      [`${c.bucket}:ingress`]: 600,
      [`${c.bucket}:actor`]: 60,
    });
  });

  it('does not consume any budget for unauthenticated or cross-site callers', async () => {
    scopeFor.mockRejectedValue(new StaffAuthenticationError());
    expect((await call()).status).toBe(401);
    expect((await call('https://attacker.example')).status).toBe(403);
    expect(consume).not.toHaveBeenCalled();
  });
});
