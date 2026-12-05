import { z } from 'zod';
import {
  PatientVisitHistoryService,
  VISIT_HISTORY_DEFAULT_LIMIT,
  VISIT_HISTORY_MAX_LIMIT,
} from '@/modules/patient-visit-history';
import { getPool } from '@/platform/database/pool';
import { operationalJson } from '@/platform/http/operational-response';
import { authenticatedPatient } from '@/platform/http/patient-auth';
import {
  SIGN_IN_RATE_WINDOW_SECONDS,
  consumeActorThenIngress,
  keyDigest,
} from '@/platform/http/sign-in-rate-limit';

// TAB-P1-04 slice 3: read-only operational visit history for the signed-in
// patient. The owner is always the authenticated patient; no owner identifier
// is read from the request.
const querySchema = z
  .object({
    limit: z
      .string()
      .regex(/^\d{1,2}$/)
      .transform(Number)
      .pipe(z.number().int().min(1).max(VISIT_HISTORY_MAX_LIMIT))
      .optional(),
    cursor: z.string().min(1).max(200).optional(),
  })
  .strict();

const ACCOUNT_LIMIT = 60;
const INGRESS_LIMIT = 600;

export async function GET(request: Request): Promise<Response> {
  let rateLimited = false;
  const response = await operationalJson(request, async () => {
    const patient = await authenticatedPatient(request);
    // Account first: a throttled account must not drain the shared ingress budget.
    const withinBudget = await consumeActorThenIngress(
      {
        key: `patient-visits:account:${keyDigest(patient.userId)}`,
        limit: ACCOUNT_LIMIT,
      },
      { key: 'patient-visits:ingress', limit: INGRESS_LIMIT },
    );
    if (!withinBudget) {
      rateLimited = true;
      return { status: 429, body: { error: 'rate_limited' } };
    }
    const query = querySchema.parse(
      Object.fromEntries(new URL(request.url).searchParams),
    );
    const page = await new PatientVisitHistoryService(getPool()).list(
      patient.userId,
      {
        limit: query.limit ?? VISIT_HISTORY_DEFAULT_LIMIT,
        ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
      },
    );
    return { status: 200, body: page };
  });
  if (rateLimited)
    response.headers.set('retry-after', String(SIGN_IN_RATE_WINDOW_SECONDS));
  return response;
}
