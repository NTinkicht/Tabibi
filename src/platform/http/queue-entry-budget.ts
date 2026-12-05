import {
  SIGN_IN_RATE_WINDOW_SECONDS,
  consumeActorThenIngress,
  keyDigest,
} from './sign-in-rate-limit';

// TAB-P1-07 abuse bound for staff queue-entry mutations: actor budget first,
// then a shared ingress budget. Sized for a live front desk per window.
export const QUEUE_ENTRY_ACTOR_LIMIT = 300;
export const QUEUE_ENTRY_INGRESS_LIMIT = 3000;

export function consumeQueueEntryBudget(
  bucket: string,
  actorUserId: string,
): Promise<boolean> {
  return consumeActorThenIngress(
    {
      key: `${bucket}:actor:${keyDigest(actorUserId)}`,
      limit: QUEUE_ENTRY_ACTOR_LIMIT,
    },
    { key: `${bucket}:ingress`, limit: QUEUE_ENTRY_INGRESS_LIMIT },
  );
}

export function rateLimitedResponse(correlationId: string): {
  status: number;
  body: { error: string; requestId: string };
} {
  return {
    status: 429,
    body: { error: 'rate_limited', requestId: correlationId },
  };
}

export function withRetryAfter(response: Response): Response {
  response.headers.set('retry-after', String(SIGN_IN_RATE_WINDOW_SECONDS));
  return response;
}
