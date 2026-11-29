import type { Page } from '@playwright/test';
import { expect, test } from '@playwright/test';
// TAB-P1-09: reception console defer in both staff locales. All staff API
// calls are mocked with page.route; no server session is needed.
const clinicId = '20000000-0000-4000-8000-000000000001';
const sessionId = '20000000-0000-4000-8000-000000000002';
const entryId = '20000000-0000-4000-8000-000000000102';

function entry(n: number, state: 'checked_in' | 'waiting') {
  return {
    id: `20000000-0000-4000-8000-00000000010${n}`,
    sessionId,
    state,
    registrationOrder: n,
    publicDisplayLabel: `A-0${n}`,
    privateDisplayName: `Patient ${n}`,
    preferredLocale: 'fr',
    hasContact: false,
    eligibilityOrder: state === 'waiting' ? null : n,
    priorityOrder: null,
    origin: 'walk_in',
    appointmentStartsAt: null,
    activeConsultationRemainingMinutes: null,
    eta: null,
  };
}
function snapshot(deferEnabled: boolean) {
  return {
    entries: [entry(2, 'checked_in'), entry(3, 'waiting')],
    deferEnabled,
    session: {
      doctorDisplayName: 'Dr Leila',
      startsAt: '2026-09-08T09:00:00.000Z',
      endsAt: '2026-09-08T12:00:00.000Z',
      status: 'open',
      declaredDelayMinutes: null,
      delayVersion: 1,
      queueOrderVersion: 1,
    },
    generatedAt: new Date().toISOString(),
    refreshAfterSeconds: 30,
  };
}
async function authenticate(page: Page) {
  await page.context().addCookies([
    {
      name: 'tabibi_staff_session',
      value: 'mocked-staff-session',
      url: 'http://127.0.0.1:3000',
      httpOnly: true,
      sameSite: 'Strict',
    },
  ]);
}

const copy = {
  fr: {
    more: 'Plus d’actions pour A-02',
    reason: 'Motif opérationnel (obligatoire)',
    defer: 'Reporter',
    deferred: 'reporté en fin de file',
    dir: 'ltr',
  },
  ar: {
    more: 'إجراءات أخرى لـ A-02',
    reason: 'السبب التشغيلي (مطلوب)',
    defer: 'تأجيل',
    deferred: 'تم التأجيل إلى آخر القائمة',
    dir: 'rtl',
  },
} as const;

for (const locale of ['fr', 'ar'] as const) {
  const c = copy[locale];
  const url = `/operations/${clinicId}/sessions/${sessionId}/queue?locale=${locale}`;

  test(`defer ${locale}: hidden when the clinic policy is off`, async ({
    page,
  }) => {
    await authenticate(page);
    await page.route('**/api/clinics/**', (route) =>
      route.fulfill({ json: snapshot(false) }),
    );
    await page.goto(url);
    await expect(page.locator('main.desk')).toHaveAttribute('dir', c.dir);
    await page.getByRole('button', { name: c.more }).click();
    await expect(page.getByLabel(c.reason)).toBeVisible();
    await expect(page.getByRole('button', { name: c.defer })).toHaveCount(0);
  });

  test(`defer ${locale}: reason-gated, posts idempotently and reports the localized result`, async ({
    page,
  }) => {
    await authenticate(page);
    const posts: Array<{
      path: string;
      key: string | undefined;
      body: Record<string, unknown>;
    }> = [];
    await page.route('**/api/clinics/**', async (route) => {
      const request = route.request();
      if (request.method() === 'GET')
        return route.fulfill({ json: snapshot(true) });
      posts.push({
        path: new URL(request.url()).pathname.split('/sessions/')[1]!,
        key: request.headers()['idempotency-key'],
        body: request.postDataJSON(),
      });
      return route.fulfill({ json: { id: entryId, state: 'checked_in' } });
    });
    await page.goto(url);
    await page.getByRole('button', { name: c.more }).click();
    const defer = page.getByRole('button', { name: c.defer });
    await expect(defer).toBeDisabled();
    await page.getByLabel(c.reason).fill('forms');
    await expect(defer).toBeEnabled();
    await defer.click();
    await expect(page.getByRole('status')).toContainText(c.deferred);
    expect(posts).toHaveLength(1);
    expect(posts[0]!.path).toBe(`${sessionId}/queue/${entryId}/defer`);
    expect(posts[0]!.body).toEqual({ reason: 'forms' });
    expect(posts[0]!.key).toBeTruthy();
  });

  test(`defer ${locale}: a rejected defer shows the server message and posts once`, async ({
    page,
  }) => {
    await authenticate(page);
    let posts = 0;
    await page.route('**/api/clinics/**', async (route) => {
      if (route.request().method() === 'GET')
        return route.fulfill({ json: snapshot(true) });
      posts += 1;
      return route.fulfill({ status: 409, json: { message: 'Stale entry' } });
    });
    await page.goto(url);
    await page.getByRole('button', { name: c.more }).click();
    await page.getByLabel(c.reason).fill('forms');
    await page.getByRole('button', { name: c.defer }).click();
    await expect(page.locator('.alert')).toContainText('Stale entry');
    expect(posts).toBe(1);
    await expect(page.locator('.consoleRow')).toHaveCount(2);
  });
}
