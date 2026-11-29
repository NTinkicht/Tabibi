import { PatientVisitCancellationService } from '@/modules/patient-visit-history';
import { getPool } from '@/platform/database/pool';
import { operationalJson } from '@/platform/http/operational-response';
import { authenticatedPatient } from '@/platform/http/patient-auth';
import {
  SIGN_IN_RATE_WINDOW_SECONDS,
  consumeActorThenIngress,
  keyDigest,
} from '@/platform/http/sign-in-rate-limit';
import { requireSameOrigin } from '@/platform/http/staff-auth';

type Context = { params: Promise<{ appointmentId: string }> };

// TAB-P1-04 slice 4: same-origin, budgeted patient cancellation of an upcoming
// visit. The owner is always the authenticated patient; the path identifier
// only selects among that owner's visits. Repeating the request is idempotent.
const ACCOUNT_LIMIT = 30;
const INGRESS_LIMIT = 300;
const INGRESS_BUCKET = 'patient-visit-cancel:ingress';

export async function POST(
  request: Request,
  context: Context,
): Promise<Response> {
  let rateLimited = false;
  const response = await operationalJson(request, async () => {
    const patient = await authenticatedPatient(request);
    requireSameOrigin(request);
    // Account first: a throttled account must not drain the shared ingress budget.
    const withinBudget = await consumeActorThenIngress(
      {
        key: `patient-visit-cancel:account:${keyDigest(patient.userId)}`,
        limit: ACCOUNT_LIMIT,
      },
      { key: INGRESS_BUCKET, limit: INGRESS_LIMIT },
    );
    if (!withinBudget) {
      rateLimited = true;
      return { status: 429, body: { error: 'rate_limited' } };
    }
    const { appointmentId } = await context.params;
    const result = await new PatientVisitCancellationService(getPool()).cancel(
      patient.userId,
      appointmentId,
    );
    return { status: 200, body: result };
  });
  if (rateLimited)
    response.headers.set('retry-after', String(SIGN_IN_RATE_WINDOW_SECONDS));
  return response;
}
