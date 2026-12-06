import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { Pool } from 'pg';
import { setStaffPassword } from '@/modules/identity/staff-credentials';
import { staffPasswordStrings } from '@/app/operations/password/strings';

// TAB-P0-01: the signed-in staff password change page. Wrong current password
// and weak new password change nothing; a real change revokes the account's
// other sessions while the calling session stays valid.
const OLD_PASSWORD = 'correct horse battery staple 1128';
const NEW_PASSWORD = 'a brand new staff passphrase 1128';

const probe = (page: Page) =>
  page.evaluate(
    async () =>
      (
        await fetch('/api/staff/password', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            currentPassword: 'wrong wrong wrong 12',
            newPassword: 'another passphrase 12345',
          }),
        })
      ).status,
  );

const signIn = (page: Page, subject: string, password: string) =>
  page.evaluate(
    async ([s, p]) =>
      (
        await fetch('/api/staff/session', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ subject: s, password: p }),
        })
      ).status,
    [subject, password],
  );

for (const [locale, dir] of [
  ['fr', 'ltr'],
  ['ar', 'rtl'],
] as const) {
  test(`staff password change ${locale}: refusals change nothing, success revokes other sessions`, async ({
    browser,
  }) => {
    const t = staffPasswordStrings[locale];
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    const userId = randomUUID();
    const subject = `browser-staff-password-${userId}`;
    const first = await browser.newContext();
    const second = await browser.newContext();
    try {
      await pool.query(
        `INSERT INTO users(id,auth_subject,display_name) VALUES($1,$2,'Change')`,
        [userId, subject],
      );
      await setStaffPassword(pool, userId, OLD_PASSWORD);
      const page = await first.newPage();
      const other = await second.newPage();
      await page.setViewportSize({ width: 320, height: 640 });

      // No session cookie: sent to sign-in.
      await page.goto(`/operations/password?locale=${locale}`);
      await expect(page).toHaveURL(/\/staff\/sign-in/);

      await page.goto(`/staff/sign-in?locale=${locale}`);
      expect(await signIn(page, subject, OLD_PASSWORD)).toBeLessThan(300);
      await other.goto(`/staff/sign-in?locale=${locale}`);
      expect(await signIn(other, subject, OLD_PASSWORD)).toBeLessThan(300);

      await page.goto(`/operations/password?locale=${locale}`);
      const main = page.getByTestId('staff-password');
      await expect(main).toHaveAttribute('lang', locale);
      await expect(main).toHaveAttribute('dir', dir);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      ).toBe(true);

      // Wrong current password: neutral refusal, focused, form stays.
      await page.locator('#staff-current-password').fill('not the password 1');
      await page.locator('#staff-new-password').fill(NEW_PASSWORD);
      await page.getByRole('button', { name: t.submit }).click();
      await expect(page.getByTestId('password-error')).toContainText(
        t.wrongCurrent,
      );
      await expect(page.getByTestId('password-error')).toBeFocused();

      // Weak new password: policy message, nothing changed.
      await page.locator('#staff-current-password').fill(OLD_PASSWORD);
      await page.locator('#staff-new-password').fill('short');
      await page.getByRole('button', { name: t.submit }).click();
      await expect(page.getByTestId('password-error')).toContainText(t.policy);
      expect(await signIn(other, subject, OLD_PASSWORD)).toBeLessThan(300);

      // Correct change: form cleared, success status.
      await page.locator('#staff-current-password').fill(OLD_PASSWORD);
      await page.locator('#staff-new-password').fill(NEW_PASSWORD);
      await page.getByRole('button', { name: t.submit }).click();
      await expect(page.getByTestId('password-notice')).toContainText(
        t.changed,
      );
      await expect(page.locator('#staff-current-password')).toHaveValue('');
      await expect(page.locator('#staff-new-password')).toHaveValue('');

      // Old password refused, new works; the other session was revoked and the
      // calling session still works.
      expect(await signIn(page, subject, OLD_PASSWORD)).toBe(401);
      expect(await signIn(page, subject, NEW_PASSWORD)).toBeLessThan(300);
      // 401 = session revoked; 403 = valid session that reached the password check.
      expect(await probe(other)).toBe(401);
      expect(await probe(page)).toBe(403);
    } finally {
      await first.close();
      await second.close();
      await pool.end();
    }
  });
}
