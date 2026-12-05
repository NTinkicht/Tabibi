import { z } from 'zod';
import { GuestLinkEnvelope } from '@/modules/guest-access/link-envelope';
import { guestBearerSigningSecret } from '@/modules/guest-access';
import { optionalPushSealer } from '@/modules/guest-push/config';
import { QueueTransferService } from '@/modules/queue/transfer';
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

const paramsSchema = z.object({
  clinicId: z.string().uuid(),
  sessionId: z.string().uuid(),
  entryId: z.string().uuid(),
});
const bodySchema = z.object({
  reason: z.string().trim().min(1).max(500),
  targetSessionId: z.string().uuid(),
});
type Context = {
  params: Promise<{ clinicId: string; sessionId: string; entryId: string }>;
};

export async function POST(
  request: Request,
  context: Context,
): Promise<Response> {
  let rateLimited = false;
  const response = await operationalJson(request, async (correlationId) => {
    requireSameOrigin(request);
    const { clinicId, sessionId, entryId } = paramsSchema.parse(
      await context.params,
    );
    const scope = await authenticatedClinicScope(request, clinicId);
    if (!(await consumeQueueEntryBudget('queue-transfer', scope.actorUserId))) {
      rateLimited = true;
      return rateLimitedResponse(correlationId);
    }
    const input = bodySchema.parse(await request.json());
    const result = await new QueueTransferService(
      getPool(),
      new GuestLinkEnvelope(guestBearerSigningSecret()),
      optionalPushSealer(),
    ).transfer(scope, sessionId, entryId, {
      reason: input.reason,
      targetSessionId: input.targetSessionId,
      idempotencyKey: request.headers.get('idempotency-key') ?? '',
      correlationId,
    });
    return { status: 200, body: result };
  });
  return rateLimited ? withRetryAfter(response) : response;
}
