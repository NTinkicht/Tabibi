import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { appendAuditEvent } from '@/modules/audit';
import { requireClinicRole } from '@/modules/identity';
import { signGuestQueueJoinTicket } from '@/modules/queue/guest-join-ticket';
import { inTransaction } from '@/platform/database/transaction';

/**
 * TAB-P1-02 guest-capability join, slice 2: staff-authorised issuance of the
 * signed join ticket. Only a receptionist or clinic_admin of the session's
 * clinic may issue, only for a planned or open session of that clinic, and the
 * ticket lifetime is a fixed short bound the caller cannot widen. The result
 * and the audit event carry no patient data and never the ticket itself.
 */
export const GUEST_QUEUE_JOIN_TICKET_TTL_MS = 15 * 60 * 1000;
const ISSUABLE_SESSION_STATUSES = ['planned', 'open'];

export class GuestQueueJoinTicketUnavailableError extends Error {
  constructor() {
    super('Guest queue join ticket unavailable');
    this.name = 'GuestQueueJoinTicketUnavailableError';
  }
}

export interface IssuedGuestQueueJoinTicket {
  ticket: string;
  sessionId: string;
  expiresAt: Date;
}

export async function issueGuestQueueJoinTicket(
  pool: Pool,
  target: { clinicId: string; sessionId: string },
  actorUserId: string,
  now: Date = new Date(),
): Promise<IssuedGuestQueueJoinTicket> {
  return inTransaction(pool, async (client) => {
    await requireClinicRole(
      client,
      { clinicId: target.clinicId, actorUserId },
      ['receptionist', 'clinic_admin'],
    );
    const session = await client.query<{ status: string }>(
      `SELECT s.status
         FROM consultation_sessions s JOIN clinics c ON c.id = s.clinic_id
        WHERE s.id = $1 AND s.clinic_id = $2 AND c.status = 'active'
        FOR SHARE OF s`,
      [target.sessionId, target.clinicId],
    );
    const status = session.rows[0]?.status;
    if (!status || !ISSUABLE_SESSION_STATUSES.includes(status))
      throw new GuestQueueJoinTicketUnavailableError();
    const ticketId = randomUUID();
    const expiresAt = new Date(now.getTime() + GUEST_QUEUE_JOIN_TICKET_TTL_MS);
    await appendAuditEvent(client, {
      clinicId: target.clinicId,
      actorUserId,
      entityType: 'consultation_session',
      entityId: target.sessionId,
      action: 'guest_queue_join_ticket_issued',
      metadata: { ticketId, expiresAt: expiresAt.toISOString() },
    });
    return {
      ticket: signGuestQueueJoinTicket({
        ticketId,
        clinicId: target.clinicId,
        sessionId: target.sessionId,
        expiresAt,
      }),
      sessionId: target.sessionId,
      expiresAt,
    };
  });
}
