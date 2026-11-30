import { z } from 'zod';
import { requireClinicRole } from '@/modules/identity';
import { NotificationDeadLetterObservabilityRepository } from '@/modules/notification-outbox/observability';
import { getPool } from '@/platform/database/pool';
import { authenticatedClinicScope } from '@/platform/http/staff-auth';
import { operationalJson } from '@/platform/http/operational-response';
import { strictLimit100Schema } from '@/platform/http/query-limit';
import {
  SIGN_IN_RATE_WINDOW_SECONDS,
  consumeActorThenIngress,
  keyDigest,
} from '@/platform/http/sign-in-rate-limit';

const querySchema = z.object({
  limit: strictLimit100Schema.optional(),
});

type Context = { params: Promise<{ clinicId: string }> };

// TAB-P1-07 abuse bound: actor budget first, then a shared ingress budget.
function withinBudget(actorUserId: string): Promise<boolean> {
  return consumeActorThenIngress(
    {
      key: `notification-dead-letters:actor:${keyDigest(actorUserId)}`,
      limit: 60,
    },
    { key: 'notification-dead-letters:ingress', limit: 600 },
  );
}

export async function GET(
  request: Request,
  context: Context,
): Promise<Response> {
  let rateLimited = false;
  const response = await operationalJson(request, async (correlationId) => {
    const { clinicId } = await context.params;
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

    const { limit } = querySchema.parse({
      limit: new URL(request.url).searchParams.get('limit') ?? undefined,
    });
    const repository = new NotificationDeadLetterObservabilityRepository(pool);
    const deadLetters = await repository.listRecentForClinic({
      clinicId: scope.clinicId,
      limit,
    });

    return { status: 200, body: { deadLetters } };
  });
  if (rateLimited)
    response.headers.set('retry-after', String(SIGN_IN_RATE_WINDOW_SECONDS));
  return response;
}
