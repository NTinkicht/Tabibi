import { z } from 'zod';
import { requireClinicRole } from '@/modules/identity';
import { createQueueNotificationDispatchBatchRunner } from '@/modules/guest-push/dispatch-runtime';
import { getPool } from '@/platform/database/pool';
import {
  authenticatedClinicScope,
  requireSameOrigin,
} from '@/platform/http/staff-auth';
import { operationalJson } from '@/platform/http/operational-response';
import { strictLimit100Schema } from '@/platform/http/query-limit';
import {
  SIGN_IN_RATE_WINDOW_SECONDS,
  consumeActorThenIngress,
  keyDigest,
} from '@/platform/http/sign-in-rate-limit';

const DEFAULT_BATCH_LIMIT = 20;
const paramsSchema = z.object({
  clinicId: z.string().uuid(),
});
const querySchema = z.object({
  limit: strictLimit100Schema.optional(),
});

type Context = { params: Promise<{ clinicId: string }> };

// TAB-P1-07 abuse bound: actor budget first, then a shared ingress budget.
function withinBudget(actorUserId: string): Promise<boolean> {
  return consumeActorThenIngress(
    { key: `notification-dispatch:actor:${keyDigest(actorUserId)}`, limit: 30 },
    { key: 'notification-dispatch:ingress', limit: 300 },
  );
}

export async function POST(
  request: Request,
  context: Context,
): Promise<Response> {
  let rateLimited = false;
  const response = await operationalJson(request, async (correlationId) => {
    requireSameOrigin(request);
    const { clinicId } = paramsSchema.parse(await context.params);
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
    const summary = await createQueueNotificationDispatchBatchRunner(pool).run({
      clinicId: scope.clinicId,
      limit: limit ?? DEFAULT_BATCH_LIMIT,
    });

    return { status: 200, body: { summary } };
  });
  if (rateLimited)
    response.headers.set('retry-after', String(SIGN_IN_RATE_WINDOW_SECONDS));
  return response;
}
