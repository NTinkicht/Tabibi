import { createHash, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import {
  AccountDependentNotFoundError,
  lockActiveAccountDependentForOperation,
} from '@/modules/account-dependent';
import { appendAuditEvent } from '@/modules/audit';
import { activeDoctorAssociationSql } from '@/modules/clinic/active-doctor';
import {
  QUEUE_JOIN_ACTIVE_STATES,
  planQueueJoin,
  type QueueJoinRefusal,
} from '@/modules/queue/join-contract';
import type { QueueEntryState } from '@/modules/queue/lifecycle-contract';
import type { SessionStatus } from '@/modules/session';
import { inTransaction } from '@/platform/database/transaction';
import { correlationPattern } from '@/platform/http/request-context';

/**
 * TAB-P1-02 slice 2: authenticated patient joins a session queue.
 * Never a check-in (no eligibility/priority order) and never an appointment.
 * Not-found, unowned/archived dependent and other-account reuse of a key all
 * collapse into one `QueueJoinRejectedError` so nothing is an existence oracle.
 */
export class QueueJoinRejectedError extends Error {
  constructor() {
    super('Queue join rejected');
    this.name = 'QueueJoinRejectedError';
  }
}

export class QueueJoinRefusedError extends Error {
  constructor(readonly refusal: QueueJoinRefusal) {
    super(`Queue join refused: ${refusal}`);
    this.name = 'QueueJoinRefusedError';
  }
}

export interface QueueJoinRequest {
  accountUserId: string;
  accountDisplayName: string;
  sessionId: string;
  dependentId: string | null;
  preferredLocale: 'ar' | 'fr';
  idempotencyKey: string;
  correlationId: string;
}

export interface QueueJoinResult {
  entry: {
    id: string;
    sessionId: string;
    state: 'waiting';
    publicDisplayLabel: string;
    subjectKind: 'self' | 'dependent';
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class QueueJoinService {
  constructor(private readonly pool: Pool) {}

  async join(input: QueueJoinRequest): Promise<QueueJoinResult> {
    const dependentKey = input.dependentId?.trim().toLowerCase() ?? null;
    if (
      input.idempotencyKey.length < 1 ||
      input.idempotencyKey.length > 128 ||
      !correlationPattern.test(input.idempotencyKey) ||
      !UUID.test(input.sessionId) ||
      (dependentKey !== null && !UUID.test(dependentKey))
    )
      throw new QueueJoinRejectedError();
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify([
          input.sessionId.toLowerCase(),
          dependentKey,
          input.preferredLocale,
        ]),
      )
      .digest('hex');
    const sessionId = input.sessionId.toLowerCase();

    return inTransaction(this.pool, async (client) => {
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`queue-join:${input.accountUserId}:${input.idempotencyKey}`],
      );
      const receipt = await client.query<{
        request_fingerprint: string;
        queue_entry_id: string;
        clinic_id: string;
      }>(
        `SELECT request_fingerprint, queue_entry_id, clinic_id
           FROM queue_join_receipts
          WHERE account_user_id = $1 AND idempotency_key = $2`,
        [input.accountUserId, input.idempotencyKey],
      );
      const existing = receipt.rows[0];
      if (existing) {
        if (existing.request_fingerprint !== fingerprint)
          throw new QueueJoinRejectedError();
        return this.load(client, existing.clinic_id, existing.queue_entry_id);
      }

      const sessionResult = await client.query<{
        clinic_id: string;
        status: SessionStatus;
        enabled: boolean;
        capacity: number | null;
        clinic_status: string;
      }>(
        `SELECT s.clinic_id, s.status,
                c.virtual_queue_join_enabled AS enabled,
                c.virtual_queue_join_capacity AS capacity,
                c.status AS clinic_status
           FROM consultation_sessions s
           JOIN clinics c ON c.id = s.clinic_id
           JOIN doctor_clinics association
             ON association.clinic_id = s.clinic_id
            AND association.doctor_id = s.doctor_id
          WHERE s.id = $1
            AND ${activeDoctorAssociationSql('association')}
          FOR UPDATE OF s FOR SHARE OF association`,
        [sessionId],
      );
      const session = sessionResult.rows[0];
      if (!session || session.clinic_status !== 'active')
        throw new QueueJoinRejectedError();

      let dependentId: string | null = null;
      if (dependentKey !== null) {
        try {
          dependentId = (
            await lockActiveAccountDependentForOperation(
              client,
              { ownerUserId: input.accountUserId },
              dependentKey,
            )
          ).id;
        } catch (error) {
          if (error instanceof AccountDependentNotFoundError)
            throw new QueueJoinRejectedError();
          throw error;
        }
      }

      let selfRecordId: string | null = null;
      if (dependentId === null) {
        await client.query(
          'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          [
            `patient-booking-record:${session.clinic_id}:${input.accountUserId}`,
          ],
        );
        const found = await client.query<{ id: string }>(
          `SELECT id FROM patient_operational_records
            WHERE clinic_id = $1 AND account_user_id = $2
            ORDER BY created_at, id LIMIT 1 FOR UPDATE`,
          [session.clinic_id, input.accountUserId],
        );
        selfRecordId = found.rows[0]?.id ?? null;
      }

      const existingStates =
        dependentId !== null
          ? await client.query<{ state: QueueEntryState }>(
              `SELECT e.state
                 FROM queue_entries e
                 LEFT JOIN appointments a
                   ON a.queue_entry_id = e.id AND a.clinic_id = e.clinic_id
                WHERE e.session_id = $1
                  AND (e.dependent_id = $2 OR a.dependent_id = $2)`,
              [sessionId, dependentId],
            )
          : selfRecordId === null
            ? { rows: [] as { state: QueueEntryState }[] }
            : await client.query<{ state: QueueEntryState }>(
                `SELECT e.state
                   FROM queue_entries e
                   LEFT JOIN appointments a
                     ON a.queue_entry_id = e.id AND a.clinic_id = e.clinic_id
                  WHERE e.session_id = $1 AND e.patient_id = $2
                    AND e.dependent_id IS NULL AND a.dependent_id IS NULL`,
                [sessionId, selfRecordId],
              );
      const active = await client.query<{ n: string }>(
        `SELECT count(*) AS n FROM queue_entries
          WHERE session_id = $1 AND state = ANY($2::queue_entry_status[])`,
        [sessionId, [...QUEUE_JOIN_ACTIVE_STATES]],
      );
      const plan = planQueueJoin({
        policyEnabled: session.enabled,
        capacity: session.capacity,
        sessionStatus: session.status,
        existingEntryStates: existingStates.rows.map((row) => row.state),
        activeEntryCount: Number(active.rows[0]?.n ?? '0'),
      });
      if (!plan.ok) throw new QueueJoinRefusedError(plan.refusal);

      let patientId: string;
      if (dependentId !== null) {
        patientId = randomUUID();
        const created = await client.query(
          `INSERT INTO patient_operational_records
             (id, clinic_id, private_display_name, preferred_locale)
           SELECT $1::uuid, $2::uuid, left(display_name, 120), $4::text
             FROM patient_dependents
            WHERE id = $3 AND owner_user_id = $5 AND status = 'active'`,
          [
            patientId,
            session.clinic_id,
            dependentId,
            input.preferredLocale,
            input.accountUserId,
          ],
        );
        if (created.rowCount !== 1) throw new QueueJoinRejectedError();
      } else if (selfRecordId !== null) {
        patientId = selfRecordId;
        await client.query(
          `UPDATE patient_operational_records
              SET preferred_locale = $2, updated_at = now()
            WHERE id = $1 AND preferred_locale <> $2`,
          [patientId, input.preferredLocale],
        );
      } else {
        patientId = randomUUID();
        await client.query(
          `INSERT INTO patient_operational_records
             (id, clinic_id, account_user_id, private_display_name, preferred_locale)
           VALUES ($1, $2, $3, $4, $5)`,
          [
            patientId,
            session.clinic_id,
            input.accountUserId,
            input.accountDisplayName.trim().slice(0, 120) || 'Patient',
            input.preferredLocale,
          ],
        );
      }

      const order = await client.query<{ next_order: string }>(
        `SELECT COALESCE(MAX(registration_order), 0) + 1 AS next_order
           FROM queue_entries WHERE session_id = $1`,
        [sessionId],
      );
      const registrationOrder = Number(order.rows[0]?.next_order ?? '1');
      const entryId = randomUUID();
      await client.query(
        `INSERT INTO queue_entries
           (id, clinic_id, session_id, patient_id, dependent_id, state, source,
            registration_order, eligibility_order, priority_order)
         VALUES ($1, $2, $3, $4, $5, 'waiting', 'virtual', $6, NULL, NULL)`,
        [
          entryId,
          session.clinic_id,
          sessionId,
          patientId,
          dependentId,
          registrationOrder,
        ],
      );
      await appendAuditEvent(client, {
        clinicId: session.clinic_id,
        actorUserId: input.accountUserId,
        entityType: 'queue_entry',
        entityId: entryId,
        action: 'virtual_queue_joined',
        metadata: {
          source: 'virtual',
          state: 'waiting',
          subjectKind: dependentId ? 'dependent' : 'self',
          sessionId,
          registrationOrder,
          correlationId: input.correlationId,
          idempotencyKey: input.idempotencyKey,
        },
      });
      await client.query(
        `INSERT INTO queue_join_receipts
           (account_user_id, idempotency_key, request_fingerprint, clinic_id, queue_entry_id)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          input.accountUserId,
          input.idempotencyKey,
          fingerprint,
          session.clinic_id,
          entryId,
        ],
      );
      return this.load(client, session.clinic_id, entryId);
    });
  }

  private async load(
    client: {
      query: <R extends object>(
        text: string,
        values?: unknown[],
      ) => Promise<{ rows: R[] }>;
    },
    clinicId: string,
    entryId: string,
  ): Promise<QueueJoinResult> {
    const result = await client.query<{
      id: string;
      session_id: string;
      public_display_label: string;
      dependent_id: string | null;
    }>(
      `SELECT id, session_id, public_display_label, dependent_id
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
        subjectKind: row.dependent_id ? 'dependent' : 'self',
      },
    };
  }
}
