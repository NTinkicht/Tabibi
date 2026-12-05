import { consumeSignInBudget } from './sign-in-rate-limit';

// TAB-P0-15 abuse bound for unauthenticated public reads. Caller-controlled
// forwarding headers are not trusted, so each route has one deployment-wide
// ingress bucket consumed after input validation and before any database read.
export const PUBLIC_DISCOVERY_INGRESS_LIMIT = 3000;
export const PUBLIC_BOOKABLE_SESSIONS_INGRESS_LIMIT = 3000;
export const PUBLIC_WAITING_ROOM_INGRESS_LIMIT = 6000;

export function consumePublicReadBudget(
  bucket: string,
  limit: number,
): Promise<boolean> {
  return consumeSignInBudget(`${bucket}:ingress`, limit);
}
