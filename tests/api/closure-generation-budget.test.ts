import { beforeEach, describe, expect, it, vi } from 'vitest';

const addClosure = vi.fn();
const removeClosure = vi.fn();
const generateSessions = vi.fn();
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
vi.mock('@/modules/scheduling', async (original) => ({
  ...(await original<typeof import('@/modules/scheduling')>()),
  SchedulingService: class {
    addClosure(...args: unknown[]) {
      return addClosure(...args);
    }
    removeClosure(...args: unknown[]) {
      return removeClosure(...args);
    }
    generateSessions(...args: unknown[]) {
      return generateSessions(...args);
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
import { POST as POST_CLOSURE } from '@/app/api/clinics/[clinicId]/closures/route';
import { DELETE as DELETE_CLOSURE } from '@/app/api/clinics/[clinicId]/closures/[closureDate]/route';
import { POST as POST_GENERATION } from '@/app/api/clinics/[clinicId]/schedule-generations/route';

const clinicId = '11111111-1111-4111-8111-111111111111';
const origin = 'https://tabibi.test';
const generationBody = {
  doctorId: '66666666-6666-4666-8666-666666666666',
  startDate: '2027-03-01',
};
const clinicParams = { params: Promise.resolve({ clinicId }) };
const dayParams = {
  params: Promise.resolve({ clinicId, closureDate: '2027-03-01' }),
};
const base = `${origin}/api/clinics/${clinicId}`;

const cases = [
  {
    name: 'POST closure',
    bucket: 'closure-add',
    service: addClosure,
    call: (from: string | null = origin) =>
      POST_CLOSURE(
        new Request(`${base}/closures`, {
          method: 'POST',
          headers: from ? { origin: from } : {},
          body: JSON.stringify({ closureDate: '2027-03-01' }),
        }),
        clinicParams,
      ),
  },
  {
    name: 'DELETE closure',
    bucket: 'closure-remove',
    service: removeClosure,
    call: (from: string | null = origin) =>
      DELETE_CLOSURE(
        new Request(`${base}/closures/2027-03-01`, {
          method: 'DELETE',
          headers: from ? { origin: from } : {},
        }),
        dayParams,
      ),
  },
  {
    name: 'POST schedule generation',
    bucket: 'schedule-generation',
    service: generateSessions,
    call: (from: string | null = origin) =>
      POST_GENERATION(
        new Request(`${base}/schedule-generations`, {
          method: 'POST',
          headers: from ? { origin: from } : {},
          body: JSON.stringify(generationBody),
        }),
        clinicParams,
      ),
  },
];

describe.each(cases)('$name budget (TAB-P1-07)', (c) => {
  beforeEach(() => {
    addClosure.mockReset().mockResolvedValue({ created: true });
    removeClosure.mockReset().mockResolvedValue({ removed: true });
    generateSessions.mockReset().mockResolvedValue(0);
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
      const response = await c.call();
      expect(response.status).toBe(429);
      expect(response.headers.get('retry-after')).toBe('900');
      expect(await response.json()).toMatchObject({ error: 'rate_limited' });
      expect(c.service).not.toHaveBeenCalled();
      // Positive control: with budget available the same request succeeds.
      consume.mockResolvedValue(true);
      expect((await c.call()).status).toBeLessThan(300);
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
    consume.mockReset().mockResolvedValue(true);
    expect((await c.call()).status).toBeLessThan(300);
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
