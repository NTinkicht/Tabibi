import { consumeActorThenIngress, keyDigest } from './sign-in-rate-limit';

// TAB-P1-07 abuse bound for live-session snapshot reads: actor budget first,
// then a shared ingress budget. The UI polls every 30s per open tab, so the
// per-window limits leave headroom for several tabs plus post-mutation refreshes.
export const SESSION_READ_ACTOR_LIMIT = 600;
export const SESSION_READ_INGRESS_LIMIT = 6000;

export function consumeSessionReadBudget(
  bucket: string,
  actorUserId: string,
): Promise<boolean> {
  return consumeActorThenIngress(
    {
      key: `${bucket}:actor:${keyDigest(actorUserId)}`,
      limit: SESSION_READ_ACTOR_LIMIT,
    },
    { key: `${bucket}:ingress`, limit: SESSION_READ_INGRESS_LIMIT },
  );
}
