import { z } from 'zod';
import { SessionService } from '@/modules/session';
import { getPool } from '@/platform/database/pool';
import {
  authenticatedClinicScope,
  requireSameOrigin,
} from '@/platform/http/staff-auth';
import { operationalJson } from '@/platform/http/operational-response';
import {
  SIGN_IN_RATE_WINDOW_SECONDS,
  consumeActorThenIngress,
  keyDigest,
} from '@/platform/http/sign-in-rate-limit';
const schema = z.object({
  command: z.enum(['declare_delay', 'update_delay', 'clear_delay']),
  minutes: z.number().finite().int().optional(),
  expectedVersion: z.number().int().nonnegative(),
});
const paramsSchema = z.object({
  clinicId: z.string().uuid(),
  sessionId: z.string().uuid(),
});
type Context = { params: Promise<{ clinicId: string; sessionId: string }> };

// TAB-P1-07 abuse bound: actor budget first, then a shared ingress budget.
function withinBudget(actorUserId: string): Promise<boolean> {
  return consumeActorThenIngress(
    { key: `session-delay:actor:${keyDigest(actorUserId)}`, limit: 60 },
    { key: 'session-delay:ingress', limit: 600 },
  );
}
export async function POST(
  request: Request,
  context: Context,
): Promise<Response> {
  let rateLimited = false;
  const response = await operationalJson(request, async (correlationId) => {
    requireSameOrigin(request);
    const { clinicId, sessionId } = paramsSchema.parse(await context.params);
    const scope = await authenticatedClinicScope(request, clinicId);
    if (!(await withinBudget(scope.actorUserId))) {
      rateLimited = true;
      return {
        status: 429,
        body: { error: 'rate_limited', requestId: correlationId },
      };
    }
    const input = schema.parse(await request.json());
    const session = await new SessionService(getPool()).delay(
      scope,
      sessionId,
      {
        ...input,
        idempotencyKey: request.headers.get('idempotency-key') ?? '',
        correlationId,
      },
    );
    return { status: 200, body: { session } };
  });
  if (rateLimited)
    response.headers.set('retry-after', String(SIGN_IN_RATE_WINDOW_SECONDS));
  return response;
}
