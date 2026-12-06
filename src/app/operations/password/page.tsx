import { PasswordForm } from './password-form';

// TAB-P0-01: signed-in staff password change. The /operations middleware
// already sends visitors without a session cookie to sign-in; the API still
// verifies the signed, revocable session itself.
export default async function StaffPasswordPage({
  searchParams,
}: {
  searchParams: Promise<{ locale?: string }>;
}) {
  const { locale } = await searchParams;
  return <PasswordForm initialLocale={locale === 'fr' ? 'fr' : 'ar'} />;
}
