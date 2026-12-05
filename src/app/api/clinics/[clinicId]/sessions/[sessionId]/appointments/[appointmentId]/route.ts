import { z } from 'zod';
import { AppointmentLifecycleService } from '@/modules/appointment/lifecycle';
import { AppointmentRecoveryService } from '@/modules/appointment/recovery';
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
  appointmentId: z.string().uuid(),
});

const commandSchema = z.discriminatedUnion('command', [
  z.object({ command: z.literal('check_in') }),
  z.object({
    command: z.literal('cancel'),
    reason: z.string().trim().min(1).max(500),
  }),
  z.object({
    command: z.literal('restore'),
    reason: z.string().trim().min(1).max(500),
  }),
  z.object({
    command: z.literal('restore_and_check_in'),
    reason: z.string().trim().min(1).max(500),
  }),
  z.object({
    command: z.literal('transfer'),
    reason: z.string().trim().min(1).max(500),
    targetSessionId: z.string().uuid(),
  }),
]);

type Context = {
  params: Promise<{
    clinicId: string;
    sessionId: string;
    appointmentId: string;
  }>;
};

export async function PATCH(
  request: Request,
  context: Context,
): Promise<Response> {
  let rateLimited = false;
  const response = await operationalJson(request, async (correlationId) => {
    requireSameOrigin(request);
    const { clinicId, sessionId, appointmentId } = paramsSchema.parse(
      await context.params,
    );
    const scope = await authenticatedClinicScope(request, clinicId);
    if (
      !(await consumeQueueEntryBudget('appointment-command', scope.actorUserId))
    ) {
      rateLimited = true;
      return rateLimitedResponse(correlationId);
    }
    const input = commandSchema.parse(await request.json());
    const idempotencyKey = request.headers.get('idempotency-key') ?? '';

    const booking =
      input.command === 'restore' ||
      input.command === 'restore_and_check_in' ||
      input.command === 'transfer'
        ? await new AppointmentRecoveryService(getPool()).command(
            scope,
            sessionId,
            appointmentId,
            {
              ...input,
              idempotencyKey,
              correlationId,
            },
          )
        : await new AppointmentLifecycleService(getPool()).command(
            scope,
            sessionId,
            appointmentId,
            {
              ...input,
              idempotencyKey,
              correlationId,
            },
          );

    return { status: 200, body: { booking } };
  });
  return rateLimited ? withRetryAfter(response) : response;
}
