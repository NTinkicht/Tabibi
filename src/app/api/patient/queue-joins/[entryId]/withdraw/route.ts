import { QueueJoinWithdrawalService } from '@/modules/queue/join-withdrawal';
import { getPool } from '@/platform/database/pool';
import { operationalJson } from '@/platform/http/operational-response';
import { authenticatedPatient } from '@/platform/http/patient-auth';
import {
  SIGN_IN_RATE_WINDOW_SECONDS,
  consumeActorThenIngress,
  keyDigest,
} from '@/platform/http/sign-in-rate-limit';
import { requireSameOrigin } from '@/platform/http/staff-auth';

type Context = { params: Promise<{ entryId: string }> };

// TAB-P1-02 slice 3: same-origin, budgeted withdrawal of the signed-in
// patient's own virtual-join entry. The owner always comes from the session;
// the path identifier only selects among that owner's entries. Idempotent.
const ACCOUNT_LIMIT = 30;
const INGRESS_LIMIT = 300;
const INGRESS_BUCKET = 'patient-queue-withdraw:ingress';

export async function POST(
  request: Request,
  context: Context,
): Promise<Response> {
  let rateLimited = false;
  const response = await operationalJson(request, async (correlationId) => {
    const patient = await authenticatedPatient(request);
    requireSameOrigin(request);
    const withinBudget = await consumeActorThenIngress(
      {
        key: `patient-queue-withdraw:account:${keyDigest(patient.userId)}`,
        limit: ACCOUNT_LIMIT,
      },
      { key: INGRESS_BUCKET, limit: INGRESS_LIMIT },
    );
    if (!withinBudget) {
      rateLimited = true;
      return { status: 429, body: { error: 'rate_limited' } };
    }
    const { entryId } = await context.params;
    const result = await new QueueJoinWithdrawalService(getPool()).withdraw(
      patient.userId,
      entryId,
      correlationId,
    );
    return { status: 200, body: result };
  });
  if (rateLimited)
    response.headers.set('retry-after', String(SIGN_IN_RATE_WINDOW_SECONDS));
  return response;
}
