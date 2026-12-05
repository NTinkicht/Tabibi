import { PublicDiscoveryService } from '@/modules/clinic';
import { getPool } from '@/platform/database/pool';
import { parseDiscoveryFilters } from '@/platform/http/discovery-input';
import { observedJson } from '@/platform/http/request-context';
import {
  PUBLIC_DISCOVERY_INGRESS_LIMIT,
  consumePublicReadBudget,
} from '@/platform/http/public-read-budget';

const DISCOVERY_DEADLINE_MS = 2_000;
const RATE_LIMIT_RETRY_AFTER_SECONDS = '900';
const PUBLIC_HEADERS = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
};

export async function GET(request: Request): Promise<Response> {
  const controller = new AbortController();
  const onRequestAbort = () => controller.abort();
  if (request.signal.aborted) {
    controller.abort();
  } else {
    request.signal.addEventListener('abort', onRequestAbort, { once: true });
    // AbortSignal does not replay an abort that races listener registration.
    if (request.signal.aborted) controller.abort();
  }
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    deadlineTimer = setTimeout(() => {
      controller.abort();
      reject(new Error('Public discovery API deadline exceeded'));
    }, DISCOVERY_DEADLINE_MS);
  });
  // Observed by Promise.race below; this keeps an early rejection (while the
  // budget lookup is still pending) from surfacing as an unhandled rejection.
  deadline.catch(() => undefined);

  let rateLimited = false;
  try {
    const response = await observedJson(request, async (requestId) => {
      const parsed = parseDiscoveryFilters(request.url);
      if (parsed === null) {
        return { status: 400, body: { status: 'rejected', requestId } };
      }
      if (
        !(await Promise.race([
          consumePublicReadBudget(
            'public-discovery',
            PUBLIC_DISCOVERY_INGRESS_LIMIT,
          ),
          deadline,
        ]))
      ) {
        rateLimited = true;
        return { status: 429, body: { status: 'rate_limited', requestId } };
      }
      // Bound the HTTP response even if a query implementation ignores abort.
      // The signal also tears down real in-flight PostgreSQL work.
      const { page = 1, ...filters } = parsed;
      const { clinics, hasMore } = await Promise.race([
        new PublicDiscoveryService(getPool('public-discovery')).listClinicsPage(
          undefined,
          controller.signal,
          filters,
          page,
        ),
        deadline,
      ]);

      return {
        status: 200,
        body: {
          clinics: clinics.map((clinic) => ({
            name: clinic.name,
            defaultLocale: clinic.defaultLocale,
            enabledLocales: clinic.enabledLocales,
            wilayaCode: clinic.wilayaCode,
            commune: clinic.commune,
            addressLine: clinic.addressLine,
            doctors: clinic.doctors.map((doctor) => ({
              displayName: doctor.displayName,
              specialtyCodes: [...doctor.specialtyCodes],
            })),
          })),
          page,
          hasMore: hasMore === true,
        },
      };
    });

    for (const [name, value] of Object.entries(PUBLIC_HEADERS)) {
      response.headers.set(name, value);
    }
    if (rateLimited) {
      response.headers.set('retry-after', RATE_LIMIT_RETRY_AFTER_SECONDS);
    }
    return response;
  } finally {
    if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
    request.signal.removeEventListener('abort', onRequestAbort);
  }
}
