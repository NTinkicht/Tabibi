import { ResetForm } from './reset-form';

// TAB-P0-01: the operator-issued reset link is /staff/reset#<token>. The token
// is in the URL fragment, which browsers never send to the server, so it stays
// out of access logs, referrers and analytics.
export default async function StaffResetPage({
  searchParams,
}: {
  searchParams: Promise<{ locale?: string }>;
}) {
  const { locale } = await searchParams;
  return <ResetForm initialLocale={locale === 'fr' ? 'fr' : 'ar'} />;
}
