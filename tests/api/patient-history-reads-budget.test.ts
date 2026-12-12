import { beforeEach, describe, expect, it, vi } from 'vitest';

const listVisits = vi.fn();
const listSaved = vi.fn();
const listQueueJoins = vi.fn();
const patientAuth = vi.fn();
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
vi.mock('@/modules/patient-visit-history', async (original) => ({
  ...(await original<typeof import('@/modules/patient-visit-history')>()),
  PatientVisitHistoryService: class {
    list(...args: unknown[]) {
      return listVisits(...args);
    }
  },
}));
vi.mock('@/modules/saved-doctor', async (original) => ({
  ...(await original<typeof import('@/modules/saved-doctor')>()),
  SavedDoctorService: class {
    list(...args: unknown[]) {
      return listSaved(...args);
    }
  },
}));
vi.mock('@/modules/queue/join-list', async (original) => ({
  ...(await original<typeof import('@/modules/queue/join-list')>()),
  PatientQueueJoinListService: class {
    list(...args: unknown[]) {
      return listQueueJoins(...args);
    }
  },
}));
vi.mock('@/platform/database/pool', () => ({ getPool: () => ({}) }));
vi.mock('@/platform/observability/logger', () => ({
  getLogger: () => ({ error: vi.fn() }),
}));
vi.mock('@/platform/http/patient-auth', () => ({
  authenticatedPatient: (...args: unknown[]) => patientAuth(...args),
}));
import { StaffAuthenticationError } from '@/platform/http/staff-auth';
import { GET as getVisits } from '@/app/api/patient/visits/route';
import { GET as getSaved } from '@/app/api/patient/saved-doctors/route';
import { GET as getQueueJoins } from '@/app/api/patient/queue-joins/route';

const cases = [
  {
    name: 'visits',
    prefix: 'patient-visits',
    read: listVisits,
    call: () =>
      getVisits(new Request('https://tabibi.test/api/patient/visits')),
  },
  {
    name: 'saved-doctors',
    prefix: 'patient-saved-doctors-list',
    read: listSaved,
    call: () =>
      getSaved(new Request('https://tabibi.test/api/patient/saved-doctors')),
  },
  {
    name: 'queue-joins',
    prefix: 'patient-queue-joins-list',
    read: listQueueJoins,
    call: () =>
      getQueueJoins(new Request('https://tabibi.test/api/patient/queue-joins')),
  },
];

describe.each(cases)(
  'patient $name read budget (TAB-P1-04/P1-07)',
  ({ prefix, read, call }) => {
    beforeEach(() => {
      listVisits
        .mockReset()
        .mockResolvedValue({ visits: [], nextCursor: null });
      listSaved.mockReset().mockResolvedValue([]);
      listQueueJoins.mockReset().mockResolvedValue([]);
      patientAuth
        .mockReset()
        .mockResolvedValue({ userId: 'patient-1', displayName: 'P' });
      consume.mockReset().mockResolvedValue(true);
    });

    it.each([
      ['account', `${prefix}:account:`],
      ['ingress', `${prefix}:ingress`],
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
        expect(read).not.toHaveBeenCalled();
        // Positive control: with budget available the same request succeeds.
        consume.mockResolvedValue(true);
        expect((await call()).status).toBe(200);
        expect(read).toHaveBeenCalledTimes(1);
      },
    );

    it('does not consume the shared ingress budget once the account is exhausted', async () => {
      consume.mockImplementation(
        async (key: string) => !String(key).startsWith(`${prefix}:account:`),
      );
      expect((await call()).status).toBe(429);
      const keys = consume.mock.calls.map(([key]) => String(key));
      expect(keys).toHaveLength(1);
      expect(keys[0]).toMatch(new RegExp(`^${prefix}:account:`));
      consume.mockReset().mockResolvedValue(true);
      expect((await call()).status).toBe(200);
      expect(consume.mock.calls.map(([key]) => String(key))).toContain(
        `${prefix}:ingress`,
      );
    });

    it('uses the documented per-account and ingress limits', async () => {
      await call();
      const limits = Object.fromEntries(
        consume.mock.calls.map(([key, limit]) => [
          String(key).replace(/:account:.*/, ':account'),
          limit,
        ]),
      );
      expect(limits).toEqual({
        [`${prefix}:ingress`]: 600,
        [`${prefix}:account`]: 60,
      });
    });

    it('does not consume any budget for unauthenticated callers', async () => {
      patientAuth.mockRejectedValueOnce(new StaffAuthenticationError());
      expect((await call()).status).toBe(401);
      expect(consume).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
    });
  },
);

describe('patient queue-joins list (TAB-P1-02 slice 4)', () => {
  beforeEach(() => {
    listQueueJoins.mockReset().mockResolvedValue([]);
    patientAuth
      .mockReset()
      .mockResolvedValue({ userId: 'patient-1', displayName: 'P' });
    consume.mockReset().mockResolvedValue(true);
  });

  it('reads only for the session owner and wraps the list', async () => {
    const response = await getQueueJoins(
      new Request('https://tabibi.test/api/patient/queue-joins'),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ queueJoins: [] });
    expect(listQueueJoins).toHaveBeenCalledWith('patient-1');
  });

  it('refuses any query parameter, including an owner override, before reading', async () => {
    const response = await getQueueJoins(
      new Request(
        'https://tabibi.test/api/patient/queue-joins?ownerUserId=someone-else',
      ),
    );
    expect(response.status).toBe(400);
    expect(listQueueJoins).not.toHaveBeenCalled();
  });
});
