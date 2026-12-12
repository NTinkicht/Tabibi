import { expect, test, type Page } from '@playwright/test';
import { expectAccessible } from './support/accessibility-audit';

// TAB-P0-14: the receptionist console and the doctor view swept across locale
// x viewport width with the same audit as the public matrix. Staff APIs are
// mocked with page.route; no server session is needed.
const WIDTHS = [375, 1024, 1280] as const;
const LOCALES = ['fr', 'ar'] as const;
type Locale = (typeof LOCALES)[number];
const dirOf = (l: Locale) => (l === 'ar' ? 'rtl' : 'ltr');

const clinicId = '20000000-0000-4000-8000-000000000001';
const sessionId = '20000000-0000-4000-8000-000000000002';
const id = (n: number) => `20000000-0000-4000-8000-00000000010${n}`;

function entry(n: number, state: string) {
  return {
    id: id(n),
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
    activeConsultationRemainingMinutes: state === 'in_consultation' ? 7 : null,
    eta:
      state === 'checked_in'
        ? { minWaitMinutes: 10, maxWaitMinutes: 25 }
        : null,
  };
}

async function mockStaff(page: Page) {
  await page.context().addCookies([
    {
      name: 'tabibi_staff_session',
      value: 'mocked-staff-session',
      url: 'http://127.0.0.1:3000',
      httpOnly: true,
      sameSite: 'Strict',
    },
  ]);
  const writes: string[] = [];
  await page.route('**/api/clinics/**', (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() !== 'GET') {
      writes.push(path);
      return route.fulfill({ status: 409, json: { message: 'unexpected' } });
    }
    if (path.endsWith('/notifications/dead-letters'))
      return route.fulfill({ json: { deadLetters: [] } });
    if (path.endsWith('/notifications/guest-link-failures'))
      return route.fulfill({ json: { failures: [] } });
    return route.fulfill({
      json: {
        entries: [
          entry(1, 'in_consultation'),
          entry(2, 'called'),
          entry(3, 'checked_in'),
          entry(4, 'waiting'),
        ],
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
      },
    });
  });
  return writes;
}

const pages = [
  {
    label: 'reception console',
    path: `/operations/${clinicId}/sessions/${sessionId}/queue`,
    ready: (page: Page) => page.getByText('A-03').first(),
  },
  {
    label: 'doctor view',
    path: `/operations/${clinicId}/sessions/${sessionId}/doctor`,
    ready: (page: Page) => page.locator('.doctorPrimary'),
  },
] as const;

for (const locale of LOCALES) {
  for (const width of WIDTHS) {
    test.describe(`staff ${locale} at ${width}px`, () => {
      test.use({ viewport: { width, height: 800 } });

      for (const { label, path, ready } of pages) {
        test(`${label} sets lang/dir, mirrors direction and passes the audit`, async ({
          page,
        }) => {
          const writes = await mockStaff(page);
          await page.goto(`${path}?locale=${locale}`);
          await expect(ready(page)).toBeVisible();
          const html = page.locator('html');
          await expect(html).toHaveAttribute('lang', locale);
          await expect(html).toHaveAttribute('dir', dirOf(locale));
          // RTL mirroring: the rendered main content really flows in the
          // locale's direction, not just the attribute on <html>.
          const flow = await page
            .locator('main, [role=main]')
            .first()
            .evaluate((el) => getComputedStyle(el).direction);
          expect(flow).toBe(dirOf(locale));
          await expectAccessible(page);
          // Rendering and auditing a staff page never issues a command.
          expect(writes).toEqual([]);
        });
      }
    });
  }
}
