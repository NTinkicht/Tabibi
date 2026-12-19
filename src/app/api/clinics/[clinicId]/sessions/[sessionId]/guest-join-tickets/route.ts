import { z } from 'zod';
import {
  GuestQueueJoinTicketUnavailableError,
  issueGuestQueueJoinTicket,
} from '@/modules/queue/guest-join-ticket-issuance';
import { getPool } from '@/platform/database/pool';
import { operationalJson } from '@/platform/http/operational-response';
import {
  SIGN_IN_RATE_WINDOW_SECONDS,
  consumeActorThenIngress,
  keyDigest,
} from '@/platform/http/sign-in-rate-limit';
import {
  authenticatedClinicScope,
  requireSameOrigin,
} from '@/platform/http/staff-auth';

// TAB-P1-02 slice 2: a receptionist or clinic_admin of the clinic mints a
// short-lived signed guest join ticket for one of its planned or open
// sessions. The ticket is returned once, never logged or audited.
const paramsSchema = z.object({
  clinicId: z.string().uuid(),
  sessionId: z.string().uuid(),
});
const ACTOR_LIMIT = 30;
const INGRESS_LIMIT = 300;

type Context = { params: Promise<{ clinicId: string; sessionId: string }> };

export async function POST(
  request: Request,
  context: Context,
): Promise<Response> {
  let rateLimited = false;
  const response = await operationalJson(request, async (requestId) => {
    requireSameOrigin(request);
    const { clinicId, sessionId } = paramsSchema.parse(await context.params);
    const scope = await authenticatedClinicScope(request, clinicId);
    if (
      !(await consumeActorThenIngress(
        {
          key: `guest-join-ticket:actor:${keyDigest(scope.actorUserId)}`,
          limit: ACTOR_LIMIT,
        },
        { key: 'guest-join-ticket:ingress', limit: INGRESS_LIMIT },
      ))
    ) {
      rateLimited = true;
      return { status: 429, body: { error: 'rate_limited', requestId } };
    }
    try {
      const issued = await issueGuestQueueJoinTicket(
        getPool(),
        { clinicId, sessionId },
        scope.actorUserId,
      );
      return {
        status: 201,
        body: {
          guestJoinTicket: {
            ticket: issued.ticket,
            sessionId: issued.sessionId,
            expiresAt: issued.expiresAt.toISOString(),
            singleUse: true,
          },
        },
      };
    } catch (error) {
      // Unknown, cross-clinic, closed or inactive sessions: one answer.
      if (error instanceof GuestQueueJoinTicketUnavailableError)
        return {
          status: 409,
          body: {
            error: 'conflict',
            message: 'Guest join ticket unavailable',
            requestId,
          },
        };
      throw error;
    }
  });
  if (rateLimited)
    response.headers.set('retry-after', String(SIGN_IN_RATE_WINDOW_SECONDS));
  return response;
}
