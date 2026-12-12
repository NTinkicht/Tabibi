import type { Pool } from 'pg';

// TAB-P1-02 slice 4: the signed-in patient reads their own active virtual-join
// entries (self and active owned dependents). Read-only; the owner always comes
// from the verified session, never from the request. Appointment-linked and
// walk-in entries, other accounts' entries and archived dependents' entries are
// never returned, and nothing about other patients in the session is exposed.
const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const QUEUE_JOIN_LIST_MAX = 50;

export type PatientQueueJoinListState =
  | 'waiting'
  | 'checked_in'
  | 'called'
  | 'in_consultation';

export interface PatientQueueJoinListItem {
  entryId: string;
  clinicId: string;
  sessionId: string;
  serviceDate: string;
  state: PatientQueueJoinListState;
  publicDisplayLabel: string;
  subjectKind: 'self' | 'dependent';
  dependentId: string | null;
  /** Only a still-`waiting` entry can be withdrawn by the patient. */
  withdrawable: boolean;
}

interface Row {
  id: string;
  clinic_id: string;
  session_id: string;
  service_date: string;
  state: PatientQueueJoinListState;
  public_display_label: string;
  dependent_id: string | null;
}

export class PatientQueueJoinListService {
  constructor(private readonly pool: Pool) {}

  async list(ownerUserId: string): Promise<PatientQueueJoinListItem[]> {
    if (!uuidPattern.test(ownerUserId)) return [];
    const result = await this.pool.query<Row>(
      `SELECT e.id, e.clinic_id, e.session_id,
              to_char(s.service_date, 'YYYY-MM-DD') AS service_date,
              e.state::text AS state, e.public_display_label, e.dependent_id
         FROM queue_entries e
         JOIN consultation_sessions s
           ON s.id = e.session_id AND s.clinic_id = e.clinic_id
         JOIN patient_operational_records patient
           ON patient.id = e.patient_id AND patient.clinic_id = e.clinic_id
         LEFT JOIN patient_dependents dependent ON dependent.id = e.dependent_id
        WHERE e.source = 'virtual'
          AND e.state IN ('waiting','checked_in','called','in_consultation')
          AND (
            (e.dependent_id IS NULL AND patient.account_user_id = $1)
            OR (dependent.owner_user_id = $1 AND dependent.status = 'active')
          )
        ORDER BY s.service_date, e.created_at, e.id
        LIMIT $2`,
      [ownerUserId.toLowerCase(), QUEUE_JOIN_LIST_MAX],
    );
    return result.rows.map((row) => ({
      entryId: row.id,
      clinicId: row.clinic_id,
      sessionId: row.session_id,
      serviceDate: row.service_date,
      state: row.state,
      publicDisplayLabel: row.public_display_label,
      subjectKind: row.dependent_id ? 'dependent' : 'self',
      dependentId: row.dependent_id,
      withdrawable: row.state === 'waiting',
    }));
  }
}
