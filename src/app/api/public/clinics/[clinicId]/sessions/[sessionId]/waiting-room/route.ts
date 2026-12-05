import { z } from 'zod';
import { WaitingRoomService } from '@/modules/waiting-room';
import { getPool } from '@/platform/database/pool';
import { operationalJson } from '@/platform/http/operational-response';
import {
  PUBLIC_WAITING_ROOM_INGRESS_LIMIT,
  consumePublicReadBudget,
} from '@/platform/http/public-read-budget';
import {
  rateLimitedResponse,
  withRetryAfter,
} from '@/platform/http/queue-entry-budget';

const paramsSchema = z.object({
  clinicId: z.string().uuid(),
  sessionId: z.string().uuid(),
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
    if (
      !(await consumePublicReadBudget(
        'public-waiting-room',
        PUBLIC_WAITING_ROOM_INGRESS_LIMIT,
      ))
    ) {
      rateLimited = true;
      return rateLimitedResponse(correlationId);
    }
    const snapshot = await new WaitingRoomService(getPool()).getPublicSnapshot(
      clinicId,
      sessionId,
    );
    return { status: 200, body: snapshot };
  });
  return rateLimited ? withRetryAfter(response) : response;
}
