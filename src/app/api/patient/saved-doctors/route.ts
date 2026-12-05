import { SavedDoctorService } from '@/modules/saved-doctor';
import { getPool } from '@/platform/database/pool';
import { operationalJson } from '@/platform/http/operational-response';
import { authenticatedPatient } from '@/platform/http/patient-auth';
import {
  SIGN_IN_RATE_WINDOW_SECONDS,
  consumeActorThenIngress,
  keyDigest,
} from '@/platform/http/sign-in-rate-limit';

// TAB-P1-04 slice 1: the signed-in patient's saved doctors. The owner is
// always the authenticated patient; no owner identifier is read from the request.
const ACCOUNT_LIMIT = 60;
const INGRESS_LIMIT = 600;

export async function GET(request: Request): Promise<Response> {
  let rateLimited = false;
  const response = await operationalJson(request, async () => {
    const patient = await authenticatedPatient(request);
    // Account first: a throttled account must not drain the shared ingress budget.
    const withinBudget = await consumeActorThenIngress(
      {
        key: `patient-saved-doctors-list:account:${keyDigest(patient.userId)}`,
        limit: ACCOUNT_LIMIT,
      },
      { key: 'patient-saved-doctors-list:ingress', limit: INGRESS_LIMIT },
    );
    if (!withinBudget) {
      rateLimited = true;
      return { status: 429, body: { error: 'rate_limited' } };
    }
    const doctors = await new SavedDoctorService(getPool()).list(
      patient.userId,
    );
    return { status: 200, body: { doctors } };
  });
  if (rateLimited)
    response.headers.set('retry-after', String(SIGN_IN_RATE_WINDOW_SECONDS));
  return response;
}
