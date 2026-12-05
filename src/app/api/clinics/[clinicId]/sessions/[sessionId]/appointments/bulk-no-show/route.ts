import { z } from 'zod';
import { AppointmentBulkNoShowService } from '@/modules/appointment/bulk-no-show';
import { getPool } from '@/platform/database/pool';
import {
  authenticatedClinicScope,
  requireSameOrigin,
} from '@/platform/http/staff-auth';
import { operationalJson } from '@/platform/http/operational-response';
import {
  consumeQueueEntryBudget,
  rateLimitedResponse,
  withRetryAfter,
} from '@/platform/http/queue-entry-budget';

const schema = z.object({
  reason: z.string().trim().min(1).max(500),
});

const paramsSchema = z.object({
  clinicId: z.string().uuid(),
  sessionId: z.string().uuid(),
});

type Context = { params: Promise<{ clinicId: string; sessionId: string }> };

export async function POST(
  request: Request,
  context: Context,
): Promise<Response> {
  let rateLimited = false;
  const response = await operationalJson(request, async (correlationId) => {
    requireSameOrigin(request);
    const { clinicId, sessionId } = paramsSchema.parse(await context.params);
    const scope = await authenticatedClinicScope(request, clinicId);
    if (
      !(await consumeQueueEntryBudget(
        'appointment-bulk-no-show',
        scope.actorUserId,
      ))
    ) {
      rateLimited = true;
      return rateLimitedResponse(correlationId);
    }
    const input = schema.parse(await request.json());
    const receipt = await new AppointmentBulkNoShowService(
      getPool(),
    ).resolveWaiting(scope, sessionId, {
      reason: input.reason,
      idempotencyKey: request.headers.get('idempotency-key') ?? '',
      correlationId,
    });
    return { status: 200, body: { receipt } };
  });
  return rateLimited ? withRetryAfter(response) : response;
}
