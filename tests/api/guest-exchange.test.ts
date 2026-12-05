import { beforeEach, describe, expect, it, vi } from 'vitest';

const consume = vi.fn();
vi.mock('@/modules/guest-access', () => ({
  GuestAccessRejectedError: class extends Error {},
  GuestAccessService: class {
    consume(...args: unknown[]) {
      return consume(...args);
    }
  },
}));
const budget = vi.fn();
vi.mock('@/platform/http/sign-in-rate-limit', () => ({
  consumeSignInBudget: (...args: unknown[]) => budget(...args),
}));
vi.mock('@/platform/database/pool', () => ({ getPool: () => ({}) }));
vi.mock('@/platform/observability/logger', () => ({
  getLogger: () => ({ error: vi.fn() }),
}));
import { GET } from '@/app/api/guest/exchange/[exchangeId]/route';

describe('GET /api/guest/exchange/:exchangeId', () => {
  beforeEach(() => {
    consume.mockReset();
    budget.mockReset();
    budget.mockResolvedValue(true);
  });
  it('sets a hardened bearer cookie and redirects without credentials', async () => {
    consume.mockResolvedValue({
      bearer: 'raw-bearer-secret',
      expiresAt: new Date(Date.now() + 60_000),
    });
    const response = await GET(
      new Request('https://tabibi.test/api/guest/exchange/raw'),
      {
        params: Promise.resolve({ exchangeId: 'x'.repeat(43) }),
      },
    );
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/guest/status');
    expect(response.headers.get('location')).not.toContain('raw-bearer-secret');
    expect(response.headers.get('set-cookie')).toMatch(
      /^__Host-tabibi_guest=raw-bearer-secret; Path=\/; Max-Age=\d+; Secure; HttpOnly; SameSite=Lax$/,
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('content-security-policy')).toContain(
      "default-src 'none'",
    );
  });

  it('returns indistinguishable hardened rejection responses', async () => {
    const response = await GET(
      new Request('https://tabibi.test/api/guest/exchange/raw'),
      {
        params: Promise.resolve({ exchangeId: 'invalid' }),
      },
    );
    expect(response.status).toBe(400);
    expect(await response.text()).toBe('Guest access exchange rejected');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(consume).not.toHaveBeenCalled();
  });

  it('returns 429 without consuming or setting a cookie when the ingress budget is exhausted', async () => {
    consume.mockResolvedValue({
      bearer: 'raw-bearer-secret',
      expiresAt: new Date(Date.now() + 60_000),
    });
    const call = () =>
      GET(new Request('https://tabibi.test/api/guest/exchange/raw'), {
        params: Promise.resolve({ exchangeId: 'x'.repeat(43) }),
      });
    budget.mockResolvedValue(false);
    const limited = await call();
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('900');
    expect(limited.headers.get('set-cookie')).toBeNull();
    expect(limited.headers.get('cache-control')).toBe('no-store');
    expect(limited.headers.get('referrer-policy')).toBe('no-referrer');
    expect(await limited.text()).toBe('Guest access exchange rate limited');
    expect(consume).not.toHaveBeenCalled();
    expect(budget).toHaveBeenCalledWith('guest-exchange:ingress', 1200);
    // Positive control: with budget the same request is consumed and redirected.
    budget.mockResolvedValue(true);
    expect((await call()).status).toBe(303);
    expect(consume).toHaveBeenCalledTimes(1);
  });

  it('does not spend budget on malformed identifiers', async () => {
    const response = await GET(
      new Request('https://tabibi.test/api/guest/exchange/raw'),
      { params: Promise.resolve({ exchangeId: 'short' }) },
    );
    expect(response.status).toBe(400);
    expect(budget).not.toHaveBeenCalled();
  });

  it('fails closed when the budget store errors', async () => {
    budget.mockRejectedValue(new Error('db down'));
    const response = await GET(
      new Request('https://tabibi.test/api/guest/exchange/raw'),
      { params: Promise.resolve({ exchangeId: 'x'.repeat(43) }) },
    );
    expect(response.status).toBe(500);
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(consume).not.toHaveBeenCalled();
  });
});
