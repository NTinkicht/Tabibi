import type { Pool } from 'pg';
import { inTransaction } from '@/platform/database/transaction';

// TAB-P1-02 slice 3: the signed-in patient withdraws their own virtual-join
// entry. Valid only while the entry is still `waiting` (a join is never a
// check-in); once staff check in or call the patient, staff own later exits
// (first-commit-wins under the session lock). Appointment-linked entries are
// out of scope here: they cancel through the visit-cancellation path.
const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class QueueJoinWithdrawalNotFoundError extends Error {
  constructor() {
    super('Queue entry not found');
    this.name = 'QueueJoinWithdrawalNotFoundError';
  }
}

export class QueueJoinWithdrawalConflictError extends Error {
  constructor() {
    super('Queue entry can no longer be withdrawn by the patient');
    this.name = 'QueueJoinWithdrawalConflictError';
  }
}

export interface QueueJoinWithdrawalResult {
  entryId: string;
  state: 'cancelled';
}

interface OwnedEntryRow {
  id: string;
  clinic_id: string;
  session_id: string;
  state: string;
  dependent_id: string | null;
  priority_order: string | null;
}

// Ownership always comes from the verified session: the account's own
// operational record (self) or an active dependent it owns. Foreign,
// unknown, archived-dependent and non-virtual entries are indistinguishable.
const OWNED_VIRTUAL_ENTRY_SQL = `
  SELECT e.id, e.clinic_id, e.session_id, e.state::text AS state,
         e.dependent_id, e.priority_order::text AS priority_order
    FROM queue_entries e
    JOIN patient_operational_records patient
      ON patient.id = e.patient_id AND patient.clinic_id = e.clinic_id
    LEFT JOIN patient_dependents dependent ON dependent.id = e.dependent_id
   WHERE e.id = $1
     AND e.source = 'virtual'
     AND (
       (e.dependent_id IS NULL AND patient.account_user_id = $2)
       OR (dependent.owner_user_id = $2 AND dependent.status = 'active')
     )`;

export class QueueJoinWithdrawalService {
  constructor(private readonly pool: Pool) {}

  async withdraw(
    ownerUserId: string,
    entryId: string,
    correlationId: string,
  ): Promise<QueueJoinWithdrawalResult> {
    if (!uuidPattern.test(ownerUserId) || !uuidPattern.test(entryId))
      throw new QueueJoinWithdrawalNotFoundError();
    const owner = ownerUserId.toLowerCase();
    const id = entryId.toLowerCase();

    return inTransaction(this.pool, async (client) => {
      const probe = await client.query<OwnedEntryRow>(OWNED_VIRTUAL_ENTRY_SQL, [
        id,
        owner,
      ]);
      const target = probe.rows[0];
      if (!target) throw new QueueJoinWithdrawalNotFoundError();

      // Same serialization boundary as every staff queue command.
      await client.query(
        `SELECT id FROM consultation_sessions
          WHERE id = $1 AND clinic_id = $2 FOR UPDATE`,
        [target.session_id, target.clinic_id],
      );
      const locked = await client.query<OwnedEntryRow>(
        `${OWNED_VIRTUAL_ENTRY_SQL} FOR UPDATE OF e`,
        [id, owner],
      );
      const row = locked.rows[0];
      if (!row) throw new QueueJoinWithdrawalNotFoundError();
      // A concurrent transfer moved the entry after the probe: this
      // transaction holds the wrong session lock, so fail closed.
      if (row.session_id !== target.session_id)
        throw new QueueJoinWithdrawalConflictError();

      if (row.state === 'cancelled')
        return { entryId: id, state: 'cancelled' as const };
      if (row.state !== 'waiting') throw new QueueJoinWithdrawalConflictError();

      await client.query(
        `UPDATE queue_entries
            SET state = 'cancelled'::queue_entry_status,
                priority_order = NULL, updated_at = now()
          WHERE id = $1 AND session_id = $2 AND clinic_id = $3`,
        [row.id, row.session_id, row.clinic_id],
      );

      if (row.priority_order !== null) {
        const cohort = await client.query<{ id: string }>(
          `SELECT id FROM queue_entries
            WHERE session_id = $1 AND clinic_id = $2
              AND state IN ('waiting','checked_in')
              AND priority_order IS NOT NULL
            ORDER BY priority_order, registration_order
            FOR UPDATE`,
          [row.session_id, row.clinic_id],
        );
        const ids = cohort.rows.map((entry) => entry.id);
        if (ids.length) {
          await client.query(
            'UPDATE queue_entries SET priority_order = NULL WHERE id = ANY($1::uuid[])',
            [ids],
          );
          for (let index = 0; index < ids.length; index += 1) {
            await client.query(
              'UPDATE queue_entries SET priority_order = $2, updated_at = now() WHERE id = $1',
              [ids[index], index + 1],
            );
          }
        }
      }

      await client.query(
        `UPDATE consultation_sessions
            SET queue_order_version = queue_order_version + 1,
                updated_at = now()
          WHERE id = $1 AND clinic_id = $2`,
        [row.session_id, row.clinic_id],
      );

      await client.query(
        `INSERT INTO audit_events
           (clinic_id, actor_user_id, entity_type, entity_id, action, metadata)
         VALUES ($1, $2, 'queue_entry', $3,
                 'patient_virtual_queue_withdrawn', $4::jsonb)`,
        [
          row.clinic_id,
          owner,
          row.id,
          JSON.stringify({
            queueFrom: 'waiting',
            queueTo: 'cancelled',
            subjectKind: row.dependent_id ? 'dependent' : 'self',
            authority: 'patient_account',
            correlationId,
          }),
        ],
      );
      return { entryId: id, state: 'cancelled' as const };
    });
  }
}
