import { randomBytes, randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { Pool } from 'pg';
import { setStaffPassword } from '@/modules/identity/staff-credentials';
import { issueStaffPasswordReset } from '@/modules/identity/staff-recovery';
import { staffResetStrings } from '@/app/staff/reset/strings';

// TAB-P0-01: the operator-issued link /staff/reset#<token>. The token is read
// from the fragment, dropped from the address bar at once, and sent only in
// the POST body.
const OLD_PASSWORD = 'correct horse battery staple 1125';
const NEW_PASSWORD = 'a brand new staff passphrase 1125';

for (const [locale, dir] of [
  ['fr', 'ltr'],
  ['ar', 'rtl'],
] as const) {
  test(`staff reset link ${locale}: fragment removed, bad token neutral, policy keeps token, success signs in`, async ({
    page,
  }) => {
    const t = staffResetStrings[locale];
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    const userId = randomUUID();
    const subject = `browser-staff-reset-${userId}`;
    try {
      await pool.query(
        `INSERT INTO users(id,auth_subject,display_name) VALUES($1,$2,'Reset')`,
        [userId, subject],
      );
      await setStaffPassword(pool, userId, OLD_PASSWORD);
      await page.setViewportSize({ width: 320, height: 640 });

      // No token, or a query-string token: neutral refusal, no form.
      await page.goto(`/staff/reset?locale=${locale}&token=abc`);
      const main = page.getByTestId('staff-reset');
      await expect(main).toHaveAttribute('lang', locale);
      await expect(main).toHaveAttribute('dir', dir);
      await expect(page.getByTestId('reset-error')).toContainText(
        t.invalidToken,
      );
      await expect(page.locator('#reset-new-password')).toHaveCount(0);

      // A well-formed but unknown token gets the same message.
      const unknown = randomBytes(32).toString('base64url');
      await page.goto(`/staff/reset?locale=${locale}#${unknown}`);
      await page.locator('#reset-new-password').fill(NEW_PASSWORD);
      await page.getByRole('button', { name: t.submit }).click();
      await expect(page.getByTestId('reset-error')).toContainText(
        t.invalidToken,
      );
      await expect(page.getByTestId('reset-error')).toBeFocused();

      const issued = await issueStaffPasswordReset(pool, subject, {
        label: 'test-operator',
      });
      expect(issued).not.toBeNull();
      await page.goto(`/staff/reset?locale=${locale}#${issued!.token}`);
      await expect(page.locator('#reset-new-password')).toBeVisible();
      await expect.poll(() => page.url()).not.toContain(issued!.token);
      expect(await page.content()).not.toContain(issued!.token);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      ).toBe(true);

      // A policy failure keeps the form and the token usable.
      await page.locator('#reset-new-password').fill('short');
      await page.getByRole('button', { name: t.submit }).click();
      await expect(page.getByTestId('reset-error')).toContainText(t.policy);
      await expect(page.locator('#reset-new-password')).toBeVisible();

      await page.locator('#reset-new-password').fill(NEW_PASSWORD);
      await page.getByRole('button', { name: t.submit }).click();
      await expect(page.getByTestId('reset-notice')).toContainText(t.done);
      await expect(page.locator('#reset-new-password')).toHaveCount(0);
      await expect(page.getByRole('link', { name: t.signIn })).toHaveAttribute(
        'href',
        `/staff/sign-in?locale=${locale}`,
      );

      // The same link a second time is no longer valid.
      await page.goto(`/staff/reset?locale=${locale}#${issued!.token}`);
      await page.locator('#reset-new-password').fill(NEW_PASSWORD);
      await page.getByRole('button', { name: t.submit }).click();
      await expect(page.getByTestId('reset-error')).toContainText(
        t.invalidToken,
      );

      // The new password signs in; the old one does not.
      const attempt = (password: string) =>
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
      expect(await attempt(OLD_PASSWORD)).toBe(401);
      expect(await attempt(NEW_PASSWORD)).toBeLessThan(300);
    } finally {
      await pool.end();
    }
  });
}
