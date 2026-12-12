import { expect, test } from '@playwright/test';
import { auditDocument, expectAccessible } from './support/accessibility-audit';

// TAB-P0-14: public pages swept across locale x viewport width. Each page is
// held to the same structural accessibility invariants instead of per-spec
// spot checks.
const WIDTHS = [320, 768, 1280] as const;
const LOCALES = ['fr', 'ar'] as const;
type Locale = (typeof LOCALES)[number];
const dirOf = (l: Locale) => (l === 'ar' ? 'rtl' : 'ltr');

test('positive control: the audit flags overflow, missing names and landmarks', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.setContent(
    `<html><body>
       <div style="width:900px">wide</div>
       <button></button><a href="/x"></a><input type="text" />
       <select><option>Alger</option></select>
     </body></html>`,
  );
  const audit = await page.evaluate(auditDocument);
  expect(audit.overflow).toBe(true);
  expect(audit.mains).toBe(0);
  expect(audit.h1s).toBe(0);
  expect(audit.unnamed).toEqual(['button', 'a', 'input', 'select']);

  await page.setContent(
    `<html><body><main><h1>T</h1>
       <button aria-label="ok"></button><label>Nom<input type="text" /></label>
       <label>Wilaya<select><option>Alger</option></select></label>
     </main></body></html>`,
  );
  const clean = await page.evaluate(auditDocument);
  expect(clean).toEqual({ overflow: false, mains: 1, h1s: 1, unnamed: [] });
});

for (const locale of LOCALES) {
  for (const width of WIDTHS) {
    test.describe(`${locale} at ${width}px`, () => {
      test.use({ viewport: { width, height: 800 } });

      const single: Array<[string, string]> = [
        ['staff sign-in', `/staff/sign-in?locale=${locale}`],
        ['ETA explainer', `/guest/eta-explained?lang=${locale}`],
      ];
      for (const [label, url] of single) {
        test(`${label} sets lang/dir and passes the audit`, async ({
          page,
        }) => {
          await page.goto(url);
          const html = page.locator('html');
          await expect(html).toHaveAttribute('lang', locale);
          await expect(html).toHaveAttribute('dir', dirOf(locale));
          await expectAccessible(page);
        });
      }

      test('find a doctor passes the audit with mocked discovery', async ({
        page,
      }) => {
        await page.addInitScript(
          (value) => {
            Object.defineProperty(navigator, 'language', {
              configurable: true,
              value,
            });
          },
          locale === 'ar' ? 'ar-DZ' : 'fr-FR',
        );
        await page.route('**/api/public/**', (route) =>
          route.fulfill({
            json: { page: 1, hasMore: false, clinics: [] },
          }),
        );
        await page.goto('/');
        await expect(page.locator('html')).toHaveAttribute('lang', locale);
        await expect(page.locator('html')).toHaveAttribute(
          'dir',
          dirOf(locale),
        );
        await expectAccessible(page);
      });
    });
  }
}

// Bilingual static guidance pages carry both languages in one document; each
// language section must declare its own lang/dir pair.
const bilingual = [
  '/guest/help',
  '/guest/privacy-help',
  '/guest/booking-help',
  '/guest/queue-next-steps',
];
for (const width of WIDTHS) {
  test.describe(`bilingual guidance at ${width}px`, () => {
    test.use({ viewport: { width, height: 800 } });
    for (const url of bilingual) {
      test(`${url} has fr/ltr and ar/rtl sections and passes the audit`, async ({
        page,
      }) => {
        await page.goto(url);
        await expect(page.locator('section[lang="fr"][dir="ltr"]')).toHaveCount(
          1,
        );
        await expect(page.locator('section[lang="ar"][dir="rtl"]')).toHaveCount(
          1,
        );
        await expectAccessible(page);
      });
    }
  });
}
