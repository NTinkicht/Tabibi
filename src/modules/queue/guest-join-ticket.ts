import { createHmac, timingSafeEqual } from 'node:crypto';
import { guestBearerSigningSecret } from '@/modules/guest-access';

/**
 * TAB-P1-02 guest-capability join, slice 1: a signed, expiring, single-session
 * join ticket. The MAC key is derived from the guest bearer secret with a
 * fixed domain label, so a guest bearer signature can never verify as a
 * ticket and vice versa. Verification returns null for every failure so the
 * caller can only produce one generic refusal.
 */
export const GUEST_QUEUE_JOIN_TICKET_VERSION = 'gqj1' as const;
const DOMAIN = 'tabibi:guest-queue-join-ticket:v1';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_TICKET_LENGTH = 512;

export interface GuestQueueJoinTicketClaims {
  ticketId: string;
  clinicId: string;
  sessionId: string;
  expiresAt: Date;
}

function ticketKey(): Buffer {
  return createHmac('sha256', guestBearerSigningSecret())
    .update(DOMAIN, 'utf8')
    .digest();
}

function mac(body: string): Buffer {
  return createHmac('sha256', ticketKey()).update(body, 'utf8').digest();
}

export function signGuestQueueJoinTicket(
  claims: GuestQueueJoinTicketClaims,
): string {
  const payload = Buffer.from(
    JSON.stringify([
      claims.ticketId.toLowerCase(),
      claims.clinicId.toLowerCase(),
      claims.sessionId.toLowerCase(),
      Math.floor(claims.expiresAt.getTime() / 1000),
    ]),
    'utf8',
  ).toString('base64url');
  const body = `${GUEST_QUEUE_JOIN_TICKET_VERSION}.${payload}`;
  return `${body}.${mac(body).toString('base64url')}`;
}

export function verifyGuestQueueJoinTicket(
  ticket: string,
  now: Date,
): GuestQueueJoinTicketClaims | null {
  if (typeof ticket !== 'string' || ticket.length > MAX_TICKET_LENGTH)
    return null;
  const parts = ticket.split('.');
  if (parts.length !== 3 || parts[0] !== GUEST_QUEUE_JOIN_TICKET_VERSION)
    return null;
  const [version, payload, signature] = parts as [string, string, string];
  const expected = mac(`${version}.${payload}`);
  const given = Buffer.from(signature, 'base64url');
  if (
    given.length !== expected.length ||
    given.toString('base64url') !== signature ||
    !timingSafeEqual(given, expected)
  )
    return null;
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!Array.isArray(decoded) || decoded.length !== 4) return null;
  const [ticketId, clinicId, sessionId, exp] = decoded as unknown[];
  if (
    typeof ticketId !== 'string' ||
    typeof clinicId !== 'string' ||
    typeof sessionId !== 'string' ||
    !UUID.test(ticketId) ||
    !UUID.test(clinicId) ||
    !UUID.test(sessionId) ||
    typeof exp !== 'number' ||
    !Number.isSafeInteger(exp)
  )
    return null;
  const expiresAt = new Date(exp * 1000);
  if (expiresAt.getTime() <= now.getTime()) return null;
  return { ticketId, clinicId, sessionId, expiresAt };
}
