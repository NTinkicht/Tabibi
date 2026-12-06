'use client';

import { useEffect, useRef, useState } from 'react';
import '../../staff/sign-in/sign-in.css';
import '../../staff/invite/invite.css';
import { Button } from '@/app/ui';
import { DocumentLocaleSync } from '@/app/DocumentLocaleSync';
import { staffPasswordStrings, type StaffPasswordLocale } from './strings';

type Outcome =
  | 'changed'
  | 'wrongCurrent'
  | 'policy'
  | 'rateLimited'
  | 'unavailable';

function classify(status: number): Outcome {
  if (status === 200) return 'changed';
  if (status === 403) return 'wrongCurrent';
  if (status === 400) return 'policy';
  if (status === 429) return 'rateLimited';
  return 'unavailable';
}

// TAB-P0-01: signed-in staff password change over POST /api/staff/password.
// Both passwords are read from the form only at submit and are never stored,
// logged or placed in the URL. An expired session (401) goes back to sign-in.
export function PasswordForm({
  initialLocale,
}: {
  initialLocale: StaffPasswordLocale;
}) {
  const [locale, setLocale] = useState<StaffPasswordLocale>(initialLocale);
  const [pending, setPending] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const summaryRef = useRef<HTMLDivElement>(null);
  const t = staffPasswordStrings[locale];
  const failed = outcome !== null && outcome !== 'changed';

  useEffect(() => {
    if (failed) summaryRef.current?.focus();
  }, [failed, outcome]);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    setPending(true);
    setOutcome(null);
    try {
      const response = await fetch('/api/staff/password', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          currentPassword: String(data.get('currentPassword') ?? ''),
          newPassword: String(data.get('newPassword') ?? ''),
        }),
      });
      if (response.status === 401) {
        window.location.href = `/staff/sign-in?locale=${locale}&returnTo=${encodeURIComponent('/operations/password')}`;
        return;
      }
      const next = classify(response.status);
      if (next === 'changed') form.reset();
      setOutcome(next);
    } catch {
      setOutcome('unavailable');
    } finally {
      setPending(false);
    }
  }

  return (
    <main
      className="si"
      lang={locale}
      dir={locale === 'ar' ? 'rtl' : 'ltr'}
      data-testid="staff-password"
    >
      <DocumentLocaleSync locale={locale} />
      <div className="si-card">
        <p className="si-brand" lang="fr" dir="ltr">
          Tabibi
        </p>
        <h1>{t.title}</h1>
        {failed ? (
          <div
            ref={summaryRef}
            className="si-error"
            tabIndex={-1}
            role="alert"
            data-testid="password-error"
          >
            <strong>{t.errorSummary}</strong>
            <p>{t[outcome as Exclude<Outcome, 'changed'>]}</p>
          </div>
        ) : null}
        {outcome === 'changed' ? (
          <p
            role="status"
            className="si-subtitle"
            data-testid="password-notice"
          >
            {t.changed}
          </p>
        ) : null}
        <form onSubmit={submit} method="post" action="#" noValidate>
          <div className="si-field">
            <label htmlFor="staff-current-password">{t.currentPassword}</label>
            <input
              id="staff-current-password"
              name="currentPassword"
              type="password"
              autoComplete="current-password"
              required
              maxLength={1024}
              dir="ltr"
              aria-invalid={outcome === 'wrongCurrent' || undefined}
            />
          </div>
          <div className="si-field">
            <label htmlFor="staff-new-password">{t.newPassword}</label>
            <input
              id="staff-new-password"
              name="newPassword"
              type="password"
              autoComplete="new-password"
              required
              maxLength={1024}
              dir="ltr"
              aria-invalid={outcome === 'policy' || undefined}
              aria-describedby="staff-new-password-hint"
            />
            <small id="staff-new-password-hint">{t.passwordHint}</small>
          </div>
          <Button
            type="submit"
            variant="primary"
            className="si-submit"
            disabled={pending}
          >
            {pending ? t.submitting : t.submit}
          </Button>
        </form>
      </div>
      <button
        type="button"
        className="si-language"
        lang={locale === 'ar' ? 'fr' : 'ar'}
        onClick={() => setLocale(locale === 'ar' ? 'fr' : 'ar')}
      >
        {t.otherLanguage}
      </button>
    </main>
  );
}
