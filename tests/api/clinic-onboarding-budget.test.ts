import { beforeEach, describe, expect, it, vi } from 'vitest';

const updateClinic = vi.fn();
const addDoctor = vi.fn();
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
vi.mock('@/modules/clinic', async (original) => ({
  ...(await original<typeof import('@/modules/clinic')>()),
  ClinicService: class {
    updateClinic(...args: unknown[]) {
      return updateClinic(...args);
    }
    addDoctor(...args: unknown[]) {
      return addDoctor(...args);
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
import { PATCH } from '@/app/api/clinics/[clinicId]/route';
import { POST } from '@/app/api/clinics/[clinicId]/doctors/route';

const clinicId = '11111111-1111-4111-8111-111111111111';
const userId = '44444444-4444-4444-8444-444444444444';
const params = { params: Promise.resolve({ clinicId }) };
const origin = 'https://tabibi.test';

const clinicRow = {
  id: clinicId,
  name: 'Clinic',
  timezone: 'Africa/Algiers',
  defaultLocale: 'fr',
  enabledLocales: ['fr'],
  status: 'active',
  wilayaCode: '16',
  commune: 'Alger',
  addressLine: 'Rue 1',
  queueDeferEnabled: false,
  virtualQueueJoinEnabled: false,
  virtualQueueJoinCapacity: null,
};

const cases = [
  {
    name: 'PATCH clinic settings',
    bucket: 'clinic-settings',
    service: updateClinic,
    call: (from: string | null = origin) =>
      PATCH(
        new Request(`${origin}/api/clinics/${clinicId}`, {
          method: 'PATCH',
          headers: from ? { origin: from } : {},
          body: JSON.stringify({ name: 'Clinic' }),
        }),
        params,
      ),
  },
  {
    name: 'POST doctor association',
    bucket: 'clinic-doctor-add',
    service: addDoctor,
    call: (from: string | null = origin) =>
      POST(
        new Request(`${origin}/api/clinics/${clinicId}/doctors`, {
          method: 'POST',
          headers: from ? { origin: from } : {},
          body: JSON.stringify({ userId, displayName: 'Dr Test' }),
        }),
        params,
      ),
  },
];

describe.each(cases)('$name budget (TAB-P1-07)', (c) => {
  beforeEach(() => {
    updateClinic.mockReset().mockResolvedValue(clinicRow);
    addDoctor.mockReset().mockResolvedValue({
      doctor: { id: 'd1' },
      changed: true,
    });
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
