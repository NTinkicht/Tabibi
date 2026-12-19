import { z } from 'zod';
import { GuestQueueJoinService } from '@/modules/queue/guest-join';
import { verifyGuestQueueJoinTicket } from '@/modules/queue/guest-join-ticket';
import {
  QueueJoinRefusedError,
  QueueJoinRejectedError,
} from '@/modules/queue/join';
import { getPool } from '@/platform/database/pool';
import { operationalJson } from '@/platform/http/operational-response';
import {
  SIGN_IN_RATE_WINDOW_SECONDS,
  consumeActorThenIngress,
  keyDigest,
} from '@/platform/http/sign-in-rate-limit';

// TAB-P1-02 slice 2: public guest join with a signed single-use ticket.
// Capability-only (no cookie, so no CSRF surface). The rate-limit bucket is
// chosen from the MAC-verified ticket id; every unverifiable ticket shares one
// small bucket so forged input can neither mint buckets nor drain real ones.
// Every QueueJoinRejectedError cause yields the same generic response.
const TICKET_LIMIT = 10;
const UNTRUSTED_LIMIT = 60;
const INGRESS_LIMIT = 600;

const bodySchema = z
  .object({
    ticket: z.string().min(1).max(512),
    sessionId: z.string().min(1).max(64),
    displayName: z.string().min(1).max(120),
    preferredLocale: z.enum(['ar', 'fr']),
  })
  .strict();

export async function POST(request: Request): Promise<Response> {
  let rateLimited = false;
  const response = await operationalJson(request, async (correlationId) => {
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    const claims = parsed.success
      ? verifyGuestQueueJoinTicket(parsed.data.ticket, new Date())
      : null;
    if (
      !(await consumeActorThenIngress(
        claims
          ? {
              key: `guest-queue-join:ticket:${keyDigest(claims.ticketId)}`,
              limit: TICKET_LIMIT,
            }
          : { key: 'guest-queue-join:untrusted', limit: UNTRUSTED_LIMIT },
        { key: 'guest-queue-join:ingress', limit: INGRESS_LIMIT },
      ))
    ) {
      rateLimited = true;
      return { status: 429, body: { error: 'rate_limited' } };
    }
    const operationId = request.headers.get('idempotency-key') ?? '';
    if (!parsed.success || !operationId)
      return { status: 400, body: { error: 'invalid_request' } };
    try {
      const result = await new GuestQueueJoinService(getPool()).join({
        ...parsed.data,
        operationId,
        correlationId,
      });
      return {
        status: 201,
        body: {
          queueEntry: {
            id: result.entry.id,
            sessionId: result.entry.sessionId,
            state: result.entry.state,
            publicDisplayLabel: result.entry.publicDisplayLabel,
          },
          // Relative path: never built from a client-controlled Host header.
          ...(result.statusExchange
            ? {
                statusLink: {
                  path: `/api/guest/exchange/${result.statusExchange.exchangeId}`,
                  expiresAt: result.statusExchange.expiresAt.toISOString(),
                  singleUse: true,
                },
              }
            : {}),
        },
      };
    } catch (error) {
      if (error instanceof QueueJoinRejectedError)
        return { status: 404, body: { error: 'guest_join_unavailable' } };
      if (error instanceof QueueJoinRefusedError)
        return {
          status: 409,
          body: { error: 'join_refused', reason: error.refusal },
        };
      throw error;
    }
  });
  response.headers.set('referrer-policy', 'no-referrer');
  if (rateLimited)
    response.headers.set('retry-after', String(SIGN_IN_RATE_WINDOW_SECONDS));
  return response;
}
