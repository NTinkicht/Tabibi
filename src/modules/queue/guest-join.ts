import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { appendAuditEvent } from '@/modules/audit';
import { issueGuestJoinExchangeInTransaction } from '@/modules/guest-access';
import { activeDoctorAssociationSql } from '@/modules/clinic/active-doctor';
import {
  QUEUE_JOIN_ACTIVE_STATES,
  planQueueJoin,
} from '@/modules/queue/join-contract';
import { verifyGuestQueueJoinTicket } from '@/modules/queue/guest-join-ticket';
import {
  QueueJoinRefusedError,
  QueueJoinRejectedError,
} from '@/modules/queue/join';
import type { SessionStatus } from '@/modules/session';
import { inTransaction } from '@/platform/database/transaction';
import { correlationPattern } from '@/platform/http/request-context';

/**
 * TAB-P1-02 guest-capability join, slice 1 (no route, no issuance yet).
 * A holder of a valid signed ticket creates at most one waiting virtual entry
 * for the ticket's session. Forged, expired, wrong-clinic, wrong-session,
 * non-joinable-session and reused tickets all raise `QueueJoinRejectedError`.
 * Policy disabled and capacity reached raise `QueueJoinRefusedError`.
 */
export interface GuestQueueJoinRequest {
  ticket: string;
  sessionId: string;
  operationId: string;
  displayName: string;
  preferredLocale: 'ar' | 'fr';
  correlationId: string;
  now?: Date;
}

export interface GuestQueueJoinResult {
  entry: {
    id: string;
    sessionId: string;
    state: 'waiting';
    publicDisplayLabel: string;
  };
  /**
   * Single-use status exchange, present only on the ticket's first use.
   * Idempotent retries return the same entry without minting another one.
   */
  statusExchange?: { exchangeId: string; expiresAt: Date };
}

export class GuestQueueJoinService {
  constructor(private readonly pool: Pool) {}

  async join(input: GuestQueueJoinRequest): Promise<GuestQueueJoinResult> {
    const claims = verifyGuestQueueJoinTicket(
      input.ticket,
      input.now ?? new Date(),
    );
    const displayName = input.displayName.trim().slice(0, 120);
    if (
      claims === null ||
      claims.sessionId !== input.sessionId.toLowerCase() ||
      input.operationId.length < 1 ||
      input.operationId.length > 128 ||
      !correlationPattern.test(input.operationId) ||
      displayName.length < 1
    )
      throw new QueueJoinRejectedError();

    return inTransaction(this.pool, async (client) => {
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`guest-queue-join-ticket:${claims.ticketId}`],
      );
      const used = await client.query<{
        operation_id: string;
        clinic_id: string;
        queue_entry_id: string;
      }>(
        `SELECT operation_id, clinic_id, queue_entry_id
           FROM guest_queue_join_ticket_uses WHERE ticket_id = $1`,
        [claims.ticketId],
      );
      const prior = used.rows[0];
      if (prior) {
        if (prior.operation_id !== input.operationId)
          throw new QueueJoinRejectedError();
        return load(client, prior.clinic_id, prior.queue_entry_id);
      }

      const sessionResult = await client.query<{
        status: SessionStatus;
        enabled: boolean;
        capacity: number | null;
        clinic_status: string;
      }>(
        `SELECT s.status,
                c.virtual_queue_join_enabled AS enabled,
                c.virtual_queue_join_capacity AS capacity,
                c.status AS clinic_status
           FROM consultation_sessions s
           JOIN clinics c ON c.id = s.clinic_id
           JOIN doctor_clinics association
             ON association.clinic_id = s.clinic_id
            AND association.doctor_id = s.doctor_id
          WHERE s.id = $1 AND s.clinic_id = $2
            AND ${activeDoctorAssociationSql('association')}
          FOR UPDATE OF s FOR SHARE OF association`,
        [claims.sessionId, claims.clinicId],
      );
      const session = sessionResult.rows[0];
      if (!session || session.clinic_status !== 'active')
        throw new QueueJoinRejectedError();

      const active = await client.query<{ n: string }>(
        `SELECT count(*) AS n FROM queue_entries
          WHERE session_id = $1 AND state = ANY($2::queue_entry_status[])`,
        [claims.sessionId, [...QUEUE_JOIN_ACTIVE_STATES]],
      );
      const plan = planQueueJoin({
        policyEnabled: session.enabled,
        capacity: session.capacity,
        sessionStatus: session.status,
        existingEntryStates: [],
        activeEntryCount: Number(active.rows[0]?.n ?? '0'),
      });
      if (!plan.ok) {
        if (plan.refusal === 'session_not_joinable')
          throw new QueueJoinRejectedError();
        throw new QueueJoinRefusedError(plan.refusal);
      }

      const patientId = randomUUID();
      await client.query(
        `INSERT INTO patient_operational_records
           (id, clinic_id, private_display_name, preferred_locale)
         VALUES ($1, $2, $3, $4)`,
        [patientId, claims.clinicId, displayName, input.preferredLocale],
      );
      const order = await client.query<{ next_order: string }>(
        `SELECT COALESCE(MAX(registration_order), 0) + 1 AS next_order
           FROM queue_entries WHERE session_id = $1`,
        [claims.sessionId],
      );
      const registrationOrder = Number(order.rows[0]?.next_order ?? '1');
      const entryId = randomUUID();
      await client.query(
        `INSERT INTO queue_entries
           (id, clinic_id, session_id, patient_id, state, source,
            registration_order, eligibility_order, priority_order)
         VALUES ($1, $2, $3, $4, 'waiting', 'virtual', $5, NULL, NULL)`,
        [
          entryId,
          claims.clinicId,
          claims.sessionId,
          patientId,
          registrationOrder,
        ],
      );
      await appendAuditEvent(client, {
        clinicId: claims.clinicId,
        actorUserId: null,
        entityType: 'queue_entry',
        entityId: entryId,
        action: 'virtual_queue_joined',
        metadata: {
          source: 'virtual',
          state: 'waiting',
          subjectKind: 'guest',
          sessionId: claims.sessionId,
          registrationOrder,
          correlationId: input.correlationId,
        },
      });
      await client.query(
        `INSERT INTO guest_queue_join_ticket_uses
           (ticket_id, operation_id, clinic_id, session_id, queue_entry_id)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          claims.ticketId,
          input.operationId,
          claims.clinicId,
          claims.sessionId,
          entryId,
        ],
      );
      const statusExchange = await issueGuestJoinExchangeInTransaction(
        client,
        {
          clinicId: claims.clinicId,
          sessionId: claims.sessionId,
          queueEntryId: entryId,
        },
        input.now,
      );
      return {
        ...(await load(client, claims.clinicId, entryId)),
        statusExchange,
      };
    });
  }
}

async function load(
  client: PoolClient,
  clinicId: string,
  entryId: string,
): Promise<GuestQueueJoinResult> {
  const result = await client.query<{
    id: string;
    session_id: string;
    public_display_label: string;
  }>(
    `SELECT id, session_id, public_display_label
       FROM queue_entries WHERE id = $1 AND clinic_id = $2`,
    [entryId, clinicId],
  );
  const row = result.rows[0];
  if (!row) throw new QueueJoinRejectedError();
  return {
    entry: {
      id: row.id,
      sessionId: row.session_id,
      state: 'waiting',
      publicDisplayLabel: row.public_display_label,
    },
  };
}
