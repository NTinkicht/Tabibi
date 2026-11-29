import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { appendAuditEvent } from '@/modules/audit';
import { type ClinicScope, requireClinicRole } from '@/modules/identity';
import {
  QueueConflictError,
  QueueValidationError,
  type StaffQueueEntry,
} from '@/modules/queue';
import {
  planQueueDeferral,
  type QueueDeferRefusal,
} from '@/modules/queue/defer-contract';
import { NotificationOutboxRepository } from '@/modules/notification-outbox';
import type { QueueEntryState } from '@/modules/queue/lifecycle-contract';
import type { SessionStatus } from '@/modules/session';
import { inTransaction } from '@/platform/database/transaction';

/**
 * Transactional receptionist defer (TAB-P1-09, slice 2). Applies the pure
 * `queue-defer/v1` plan: the entry becomes `checked_in` at a fresh eligibility
 * tail, any called slot and priority slot are cleared (priority cohort
 * compacted), and the ETA source epoch moves through the queue entry triggers.
 * No route or UI here; defer is policy gated per clinic and default off.
 */
export interface QueueDeferInput {
  reason: string;
  idempotencyKey: string;
  correlationId: string;
}

type EntryRow = {
  id: string;
  session_id: string;
  state: QueueEntryState;
  registration_order: string;
  eligibility_order: string | null;
  priority_order: string | null;
  public_display_label: string;
  private_display_name: string;
  preferred_locale: 'ar' | 'fr';
  contact_phone: string | null;
  contact_email: string | null;
};

async function loadEntry(
  client: PoolClient,
  clinicId: string,
  entryId: string,
): Promise<StaffQueueEntry> {
  const result = await client.query<EntryRow>(
    `SELECT entry.id, entry.session_id, entry.state, entry.registration_order,
            entry.eligibility_order, entry.priority_order,
            entry.public_display_label, patient.private_display_name,
            patient.preferred_locale, patient.contact_phone,
            patient.contact_email
       FROM queue_entries entry
       JOIN patient_operational_records patient
         ON patient.id=entry.patient_id AND patient.clinic_id=entry.clinic_id
      WHERE entry.id=$1 AND entry.clinic_id=$2`,
    [entryId, clinicId],
  );
  const row = result.rows[0]!;
  return {
    id: row.id,
    sessionId: row.session_id,
    state: row.state,
    registrationOrder: Number(row.registration_order),
    eligibilityOrder:
      row.eligibility_order === null ? null : Number(row.eligibility_order),
    priorityOrder:
      row.priority_order === null ? null : Number(row.priority_order),
    publicDisplayLabel: row.public_display_label,
    privateDisplayName: row.private_display_name,
    preferredLocale: row.preferred_locale,
    hasContact: row.contact_phone !== null || row.contact_email !== null,
  };
}

function refusalError(refusal: QueueDeferRefusal): Error {
  switch (refusal) {
    case 'reason_required':
      return new QueueValidationError('Defer reason is required');
    case 'reason_too_long':
      return new QueueValidationError(
        'Defer reason must be at most 500 characters',
      );
    case 'policy_disabled':
      return new QueueConflictError(
        'Queue defer is not enabled for this clinic',
      );
    case 'session_not_open':
      return new QueueConflictError('Queue defer requires an open session');
    case 'state_not_deferrable':
      return new QueueConflictError(
        'Only checked-in or called entries can be deferred',
      );
    default:
      return new QueueConflictError('Queue defer was refused');
  }
}

export class QueueDeferService {
  constructor(private readonly pool: Pool) {}

  async defer(
    scope: ClinicScope,
    sessionId: string,
    entryId: string,
    rawInput: QueueDeferInput,
  ): Promise<StaffQueueEntry> {
    if (!rawInput.idempotencyKey || rawInput.idempotencyKey.length > 128)
      throw new QueueValidationError('A valid idempotency key is required');
    const reason = rawInput.reason.trim();
    const requestFingerprint = createHash('sha256')
      .update(JSON.stringify({ sessionId, entryId, command: 'defer', reason }))
      .digest('hex');

    return inTransaction(this.pool, async (client) => {
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [
          `queue-command:${scope.clinicId}:${scope.actorUserId}:${rawInput.idempotencyKey}`,
        ],
      );
      await requireClinicRole(client, scope, ['receptionist', 'clinic_admin']);
      const receipt = await client.query<{
        request_fingerprint: string;
        response: StaffQueueEntry;
      }>(
        `SELECT request_fingerprint, response FROM queue_command_receipts
          WHERE clinic_id=$1 AND actor_user_id=$2 AND idempotency_key=$3`,
        [scope.clinicId, scope.actorUserId, rawInput.idempotencyKey],
      );
      if (receipt.rows[0]) {
        if (receipt.rows[0].request_fingerprint !== requestFingerprint)
          throw new QueueConflictError(
            'Idempotency key was already used for a different queue command',
          );
        return receipt.rows[0].response;
      }

      const session = await client.query<{ status: SessionStatus }>(
        `SELECT status FROM consultation_sessions
          WHERE id=$1 AND clinic_id=$2 FOR UPDATE`,
        [sessionId, scope.clinicId],
      );
      if (!session.rows[0])
        throw new QueueConflictError(
          'Consultation session was not found in this clinic',
        );
      const current = await client.query<{
        state: QueueEntryState;
        priority_order: string | null;
      }>(
        `SELECT state, priority_order FROM queue_entries
          WHERE id=$1 AND session_id=$2 AND clinic_id=$3 FOR UPDATE`,
        [entryId, sessionId, scope.clinicId],
      );
      const entry = current.rows[0];
      if (!entry)
        throw new QueueConflictError(
          'Queue entry was not found in this clinic and session',
        );
      const policy = await client.query<{ enabled: boolean }>(
        'SELECT queue_defer_enabled AS enabled FROM clinics WHERE id=$1',
        [scope.clinicId],
      );
      const tail = await client.query<{ tail: string }>(
        `SELECT COALESCE(MAX(eligibility_order),0)::text AS tail
           FROM queue_entries WHERE session_id=$1 AND clinic_id=$2`,
        [sessionId, scope.clinicId],
      );
      const plan = planQueueDeferral({
        state: entry.state,
        priorityOrder:
          entry.priority_order === null ? null : Number(entry.priority_order),
        sessionStatus: session.rows[0].status,
        policyEnabled: policy.rows[0]?.enabled === true,
        actorPermitted: true,
        reason,
        eligibilityTail: Number(tail.rows[0]!.tail),
      });
      if (!plan.ok) throw refusalError(plan.refusal);

      await client.query(
        `UPDATE queue_entries
            SET state='checked_in', eligibility_order=$3, priority_order=NULL,
                updated_at=now()
          WHERE id=$1 AND clinic_id=$2`,
        [entryId, scope.clinicId, plan.eligibilityOrder],
      );
      if (plan.clearsPriority)
        await this.compactPriority(client, scope.clinicId, sessionId);
      // A deferred patient must never receive an outstanding call instruction:
      // withdraw undelivered patient_called intents in the same transaction.
      await NotificationOutboxRepository.withdrawOutstandingInTransaction(
        client,
        {
          clinicId: scope.clinicId,
          queueEntryId: entryId,
          logicalTargetKey: `queue-entry:${entryId}`,
          eventKey: 'patient_called',
          idempotencyKey: `queue-defer-withdraw:${createHash('sha256')
            .update(
              `${scope.clinicId}:${scope.actorUserId}:${rawInput.idempotencyKey}`,
            )
            .digest('hex')}`,
          outcomeCode: 'deferred',
        },
      );
      await client.query(
        `UPDATE consultation_sessions
            SET queue_order_version=queue_order_version+1, updated_at=now()
          WHERE id=$1 AND clinic_id=$2`,
        [sessionId, scope.clinicId],
      );

      const response = await loadEntry(client, scope.clinicId, entryId);
      await appendAuditEvent(client, {
        ...scope,
        entityType: 'queue_entry',
        entityId: entryId,
        action: 'queue_entry.defer',
        metadata: {
          command: 'defer',
          outcome: 'applied',
          contractVersion: plan.contractVersion,
          sessionId,
          from: plan.fromState,
          to: plan.targetState,
          eligibilityOrder: plan.eligibilityOrder,
          clearedPriority: plan.clearsPriority,
          clearedCalledSlot: plan.clearsCalledSlot,
          reason: plan.reason,
          correlationId: rawInput.correlationId,
          idempotencyKey: rawInput.idempotencyKey,
        },
      });
      await client.query(
        `INSERT INTO queue_command_receipts
          (clinic_id,actor_user_id,idempotency_key,request_fingerprint,queue_entry_id,response)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [
          scope.clinicId,
          scope.actorUserId,
          rawInput.idempotencyKey,
          requestFingerprint,
          entryId,
          JSON.stringify(response),
        ],
      );
      return response;
    });
  }

  private async compactPriority(
    client: PoolClient,
    clinicId: string,
    sessionId: string,
  ) {
    const cohort = await client.query<{ id: string }>(
      `SELECT id FROM queue_entries
        WHERE session_id=$1 AND clinic_id=$2
          AND state IN ('waiting','checked_in')
          AND priority_order IS NOT NULL
        ORDER BY priority_order, registration_order
        FOR UPDATE`,
      [sessionId, clinicId],
    );
    const ids = cohort.rows.map((row) => row.id);
    if (!ids.length) return;
    await client.query(
      'UPDATE queue_entries SET priority_order=NULL WHERE id=ANY($1::uuid[])',
      [ids],
    );
    for (let index = 0; index < ids.length; index++)
      await client.query(
        'UPDATE queue_entries SET priority_order=$2,updated_at=now() WHERE id=$1',
        [ids[index], index + 1],
      );
  }
}
