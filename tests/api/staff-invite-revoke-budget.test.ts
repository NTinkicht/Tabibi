import { beforeEach, describe, expect, it, vi } from 'vitest';

const revoke = vi.fn();
const scopeFor = vi.fn();
const consume = vi.fn();
vi.mock('@/platform/http/sign-in-rate-limit', async (original) => ({
  ...(await original<typeof import('@/platform/http/sign-in-rate-limit')>()),
  consumeSignInBudget: (...args: unknown[]) => consume(...args),
  // Same actor-then-ingress ordering as the real helper, over the mocked bucket.
  consumeActorThenIngress: async (
    actor: { key: string; limit: number },
    ingress: { key: string; limit: number },
  ) =>
    (await consume(actor.key, actor.limit)) &&
    (await consume(ingress.key, ingress.limit)),
}));
vi.mock('@/modules/identity/staff-invites', async (original) => ({
  ...(await original<typeof import('@/modules/identity/staff-invites')>()),
  StaffInviteService: class {
    revoke(...args: unknown[]) {
      return revoke(...args);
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
import { DELETE } from '@/app/api/clinics/[clinicId]/staff-invites/[inviteId]/route';

const clinicId = '11111111-1111-4111-8111-111111111111';

const inviteId = '44444444-4444-4444-8444-444444444444';

function call(origin: string | null = 'https://tabibi.test') {
  return DELETE(
    new Request(
      `https://tabibi.test/api/clinics/${clinicId}/staff-invites/${inviteId}`,
      { method: 'DELETE', headers: origin ? { origin } : {} },
    ),
    { params: Promise.resolve({ clinicId, inviteId }) },
  );
}

describe('DELETE staff-invites budget (TAB-P1-07)', () => {
  beforeEach(() => {
    revoke.mockReset();
    scopeFor.mockReset();
    consume.mockReset();
    consume.mockResolvedValue(true);
    scopeFor.mockResolvedValue({ clinicId, actorUserId: 'actor-1' });
    revoke.mockResolvedValue(undefined);
  });

  it.each([
    ['actor', 'staff-invite-revoke:actor:'],
    ['ingress', 'staff-invite-revoke:ingress'],
  ])(
    'returns 429 with retry-after when the %s budget is exhausted and revokes nothing',
    async (_label, bucketPrefix) => {
      consume.mockImplementation(
        async (key: string) => !String(key).startsWith(bucketPrefix),
      );
      const response = await call();
      expect(response.status).toBe(429);
      expect(response.headers.get('retry-after')).toBe('900');
      expect(await response.json()).toMatchObject({ error: 'rate_limited' });
      expect(revoke).not.toHaveBeenCalled();
      // Positive control: with budget available the same request revokes.
      consume.mockResolvedValue(true);
      expect((await call()).status).toBe(200);
      expect(revoke).toHaveBeenCalledTimes(1);
    },
  );

  it('does not consume the shared ingress budget once the actor is exhausted', async () => {
    consume.mockImplementation(
      async (key: string) =>
        !String(key).startsWith('staff-invite-revoke:actor:'),
    );
    expect((await call()).status).toBe(429);
    const keys = consume.mock.calls.map(([key]) => String(key));
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^staff-invite-revoke:actor:/);
    // Positive control: a within-budget actor does reach the ingress bucket.
    consume.mockReset();
    consume.mockResolvedValue(true);
    expect((await call()).status).toBe(200);
    expect(consume.mock.calls.map(([key]) => String(key))).toContain(
      'staff-invite-revoke:ingress',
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
      'staff-invite-revoke:ingress': 600,
      'staff-invite-revoke:actor': 60,
    });
  });

  it('does not consume any budget for unauthenticated or cross-site callers', async () => {
    scopeFor.mockRejectedValue(new StaffAuthenticationError());
    expect((await call()).status).toBe(401);
    expect((await call('https://attacker.example')).status).toBe(403);
    expect(consume).not.toHaveBeenCalled();
  });
});
