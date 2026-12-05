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
vi.mock('@/modules/appointment', () => ({
  AppointmentService: class {
    constructor() {
      return anyMethod;
    }
  },
}));
vi.mock('@/modules/appointment/lifecycle', () => ({
  AppointmentLifecycleService: class {
    constructor() {
      return anyMethod;
    }
  },
}));
vi.mock('@/modules/appointment/recovery', () => ({
  AppointmentRecoveryService: class {
    constructor() {
      return anyMethod;
    }
  },
}));
vi.mock('@/modules/appointment/bulk-no-show', () => ({
  AppointmentBulkNoShowService: class {
    constructor() {
      return anyMethod;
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
import { POST as postBook } from '@/app/api/clinics/[clinicId]/sessions/[sessionId]/appointments/route';
import { PATCH as patchCommand } from '@/app/api/clinics/[clinicId]/sessions/[sessionId]/appointments/[appointmentId]/route';
import { POST as postBulkNoShow } from '@/app/api/clinics/[clinicId]/sessions/[sessionId]/appointments/bulk-no-show/route';

const clinicId = '11111111-1111-4111-8111-111111111111';
const sessionId = '22222222-2222-4222-8222-222222222222';
const appointmentId = '33333333-3333-4333-8333-333333333333';
const patientId = '44444444-4444-4444-8444-444444444444';
const origin = 'https://tabibi.test';

type Case = {
  name: string;
  bucket: string;
  method: 'POST' | 'PATCH';
  suffix: string;
  handler: (
    request: Request,
    context: {
      params: Promise<{
        clinicId: string;
        sessionId: string;
        appointmentId: string;
      }>;
    },
  ) => Promise<Response>;
  body: unknown;
};
const cases: Case[] = [
  {
    name: 'appointment booking',
    bucket: 'appointment-book',
    method: 'POST',
    suffix: '',
    handler: postBook,
    body: {
      patientId,
      scheduledStartAt: '2026-12-07T09:00:00.000Z',
      scheduledEndAt: '2026-12-07T09:20:00.000Z',
    },
  },
  {
    name: 'appointment command',
    bucket: 'appointment-command',
    method: 'PATCH',
    suffix: `/${appointmentId}`,
    handler: patchCommand,
    body: { command: 'check_in' },
  },
  {
    name: 'appointment recovery command',
    bucket: 'appointment-command',
    method: 'PATCH',
    suffix: `/${appointmentId}`,
    handler: patchCommand,
    body: { command: 'restore', reason: 'returned' },
  },
  {
    name: 'bulk no-show',
    bucket: 'appointment-bulk-no-show',
    method: 'POST',
    suffix: '/bulk-no-show',
    handler: postBulkNoShow,
    body: { reason: 'absent at close' },
  },
];

describe.each(cases)('$method $name budget (TAB-P1-07)', (c) => {
  function call(from: string | null = origin): Promise<Response> {
    return c.handler(
      new Request(
        `${origin}/api/clinics/${clinicId}/sessions/${sessionId}/appointments${c.suffix}`,
        {
          method: c.method,
          headers: {
            'idempotency-key': 'key-1',
            ...(from ? { origin: from } : {}),
          },
          body: JSON.stringify(c.body),
        },
      ),
      { params: Promise.resolve({ clinicId, sessionId, appointmentId }) },
    );
  }

  beforeEach(() => {
    service.mockReset().mockResolvedValue({ id: appointmentId });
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
