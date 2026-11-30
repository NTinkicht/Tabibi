import { z } from 'zod';
import { requireClinicRole } from '@/modules/identity';
import { NotificationDeadLetterObservabilityRepository } from '@/modules/notification-outbox/observability';
import { getPool } from '@/platform/database/pool';
import { operationalJson } from '@/platform/http/operational-response';
import {
  authenticatedClinicScope,
  requireSameOrigin,
} from '@/platform/http/staff-auth';
import {
  SIGN_IN_RATE_WINDOW_SECONDS,
  consumeActorThenIngress,
  keyDigest,
} from '@/platform/http/sign-in-rate-limit';

type Context = { params: Promise<{ clinicId: string; intentId: string }> };

// TAB-P1-07 abuse bound: actor budget first, then a shared ingress budget.
function withinBudget(actorUserId: string): Promise<boolean> {
  return consumeActorThenIngress(
    { key: `notification-handled:actor:${keyDigest(actorUserId)}`, limit: 120 },
    { key: 'notification-handled:ingress', limit: 1200 },
  );
}

// TAB-P1-06 (#871): staff record that a dead-lettered notification was
// handled (for example by a manual call). Idempotent; the response carries
// only the intent id and time, never payload or contact data.
export async function POST(
  request: Request,
  context: Context,
): Promise<Response> {
  let rateLimited = false;
  const response = await operationalJson(request, async (correlationId) => {
    requireSameOrigin(request);
    const { clinicId, intentId } = await context.params;
    const scope = await authenticatedClinicScope(request, clinicId);
    const pool = getPool();
    await requireClinicRole(pool, scope, ['clinic_admin', 'receptionist']);
    if (!(await withinBudget(scope.actorUserId))) {
      rateLimited = true;
      return {
        status: 429,
        body: { error: 'rate_limited', requestId: correlationId },
      };
    }
    const id = z.string().uuid().parse(intentId);
    const handled = await new NotificationDeadLetterObservabilityRepository(
      pool,
    ).markHandled({
      clinicId: scope.clinicId,
      intentId: id,
      actorUserId: scope.actorUserId,
    });
    return { status: 200, body: handled };
  });
  if (rateLimited)
    response.headers.set('retry-after', String(SIGN_IN_RATE_WINDOW_SECONDS));
  return response;
}
