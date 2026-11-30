import { beforeEach, describe, expect, it, vi } from 'vitest';

const setSpecialties = vi.fn();
const addAbsence = vi.fn();
const removeAbsence = vi.fn();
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
    addDoctorAbsence(...args: unknown[]) {
      return addAbsence(...args);
    }
    removeDoctorAbsence(...args: unknown[]) {
      return removeAbsence(...args);
    }
  },
}));
vi.mock('@/modules/clinic', async (original) => ({
  ...(await original<typeof import('@/modules/clinic')>()),
  ClinicService: class {
    setDoctorSpecialties(...args: unknown[]) {
      return setSpecialties(...args);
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
import { PATCH as PATCH_DOCTOR } from '@/app/api/clinics/[clinicId]/doctors/[doctorId]/route';
import { POST as POST_ABSENCE } from '@/app/api/clinics/[clinicId]/doctors/[doctorId]/absences/route';
import { DELETE as DELETE_ABSENCE } from '@/app/api/clinics/[clinicId]/doctors/[doctorId]/absences/[absenceDate]/route';

const clinicId = '11111111-1111-4111-8111-111111111111';
const doctorId = '66666666-6666-4666-8666-666666666666';
const origin = 'https://tabibi.test';
const doctorParams = { params: Promise.resolve({ clinicId, doctorId }) };
const dayParams = {
  params: Promise.resolve({ clinicId, doctorId, absenceDate: '2027-03-01' }),
};
const base = `${origin}/api/clinics/${clinicId}/doctors/${doctorId}`;

const cases = [
  {
    name: 'PATCH doctor specialties',
    bucket: 'doctor-specialties-update',
    service: setSpecialties,
    call: (from: string | null = origin) =>
      PATCH_DOCTOR(
        new Request(base, {
          method: 'PATCH',
          headers: from ? { origin: from } : {},
          body: JSON.stringify({ specialtyCodes: ['general_medicine'] }),
        }),
        doctorParams,
      ),
  },
  {
    name: 'POST doctor absence',
    bucket: 'doctor-absence-add',
    service: addAbsence,
    call: (from: string | null = origin) =>
      POST_ABSENCE(
        new Request(`${base}/absences`, {
          method: 'POST',
          headers: from ? { origin: from } : {},
          body: JSON.stringify({ absenceDate: '2027-03-01' }),
        }),
        doctorParams,
      ),
  },
  {
    name: 'DELETE doctor absence',
    bucket: 'doctor-absence-remove',
    service: removeAbsence,
    call: (from: string | null = origin) =>
      DELETE_ABSENCE(
        new Request(`${base}/absences/2027-03-01`, {
          method: 'DELETE',
          headers: from ? { origin: from } : {},
        }),
        dayParams,
      ),
  },
];

describe.each(cases)('$name budget (TAB-P1-07)', (c) => {
  beforeEach(() => {
    setSpecialties.mockReset().mockResolvedValue({ doctor: { id: doctorId } });
    addAbsence.mockReset().mockResolvedValue({ created: true });
    removeAbsence.mockReset().mockResolvedValue({ removed: true });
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
