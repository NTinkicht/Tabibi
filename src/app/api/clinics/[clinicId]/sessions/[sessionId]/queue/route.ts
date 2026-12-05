import { z } from 'zod';
import { QueueService } from '@/modules/queue';
import { getPool } from '@/platform/database/pool';
import {
  authenticatedClinicScope,
  requireSameOrigin,
} from '@/platform/http/staff-auth';
import { operationalJson } from '@/platform/http/operational-response';
import { consumeSessionReadBudget } from '@/platform/http/session-read-budget';
import {
  consumeQueueEntryBudget,
  rateLimitedResponse,
  withRetryAfter,
} from '@/platform/http/queue-entry-budget';

const paramsSchema = z.object({
  clinicId: z.string().uuid(),
  sessionId: z.string().uuid(),
});

const registrationSchema = z.object({
  privateDisplayName: z.string().trim().min(1).max(120),
  contactPhone: z.string().trim().min(3).max(32).optional().nullable(),
  contactEmail: z.string().trim().email().max(254).optional().nullable(),
  preferredLocale: z.enum(['ar', 'fr']),
});

type Context = {
  params: Promise<{ clinicId: string; sessionId: string }>;
};

export async function GET(
  request: Request,
  context: Context,
): Promise<Response> {
  let rateLimited = false;
  const response = await operationalJson(request, async (correlationId) => {
    const { clinicId, sessionId } = paramsSchema.parse(await context.params);
    const scope = await authenticatedClinicScope(request, clinicId);
    if (
      !(await consumeSessionReadBudget('session-queue-read', scope.actorUserId))
    ) {
      rateLimited = true;
      return rateLimitedResponse(correlationId);
    }
    const snapshot = await new QueueService(getPool()).listOperational(
      scope,
      sessionId,
    );
    return { status: 200, body: snapshot };
  });
  return rateLimited ? withRetryAfter(response) : response;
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
    if (!(await consumeQueueEntryBudget('queue-register', scope.actorUserId))) {
      rateLimited = true;
      return rateLimitedResponse(correlationId);
    }
    const input = registrationSchema.parse(await request.json());
    const registration = await new QueueService(getPool()).registerWalkIn(
      scope,
      sessionId,
      {
        ...input,
        idempotencyKey: request.headers.get('idempotency-key') ?? '',
        correlationId,
      },
    );
    return { status: 201, body: { registration } };
  });
  return rateLimited ? withRetryAfter(response) : response;
}
