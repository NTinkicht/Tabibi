import { createHash, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import {
  AccountDependentNotFoundError,
  lockActiveAccountDependentForOperation,
} from '@/modules/account-dependent';
import { appendAuditEvent } from '@/modules/audit';
import { activeDoctorAssociationSql } from '@/modules/clinic/active-doctor';
import { NotificationOutboxRepository } from '@/modules/notification-outbox';
import { PublicAvailabilitySelectionService } from '@/modules/public-availability-selection';
import { inTransaction } from '@/platform/database/transaction';
import { correlationPattern } from '@/platform/http/request-context';

// TAB-P1-03 slice: a signed-in patient account books a selected public slot for
// itself or an owned dependent. This is the first production path that links
// patient_operational_records.account_user_id to an appointment. Every refusal
// is the same generic error so the route cannot be used as an existence oracle.
const ACTIVE_SESSION_STATES = ['planned', 'open', 'paused'];

export class PatientBookingRejectedError extends Error {
  constructor() {
    super('Booking request was rejected');
    this.name = 'PatientBookingRejectedError';
  }
}

export interface PatientBookingInput {
  accountUserId: string;
  accountDisplayName: string;
  selectionReference: string;
  dependentId: string | null;
  preferredLocale: 'ar' | 'fr';
  idempotencyKey: string;
  correlationId: string;
}

export interface PatientBookingResult {
  appointmentId: string;
  serviceDate: string;
  startsAt: string;
  endsAt: string;
  subjectKind: 'self' | 'dependent';
}

export class PatientBookingService {
  constructor(
    private readonly pool: Pool,
    private readonly selections: PublicAvailabilitySelectionService,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  async book(input: PatientBookingInput): Promise<PatientBookingResult> {
    if (
      !input.selectionReference ||
      input.idempotencyKey.length < 1 ||
      input.idempotencyKey.length > 128 ||
      !correlationPattern.test(input.idempotencyKey) ||
      (input.dependentId !== null && input.dependentId.length > 128)
    )
      throw new PatientBookingRejectedError();

    return inTransaction(this.pool, async (client) => {
      const selection = await this.selections.resolveForMutation(
        input.selectionReference,
        client,
      );
      if (!selection) throw new PatientBookingRejectedError();

      const dependentKey = input.dependentId?.trim().toLowerCase() ?? null;
      const fingerprint = createHash('sha256')
        .update(
          JSON.stringify([
            selection.sessionId,
            selection.startsAt,
            selection.endsAt,
            dependentKey,
            input.preferredLocale,
          ]),
        )
        .digest('hex');

      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [
          `patient-booking:${selection.clinicId}:${input.accountUserId}:${input.idempotencyKey}`,
        ],
      );
      const receipt = await client.query<{
        request_fingerprint: string;
        appointment_id: string;
      }>(
        `SELECT request_fingerprint, appointment_id
           FROM appointment_booking_receipts
          WHERE clinic_id = $1 AND actor_user_id = $2 AND idempotency_key = $3`,
        [selection.clinicId, input.accountUserId, input.idempotencyKey],
      );
      const existing = receipt.rows[0];
      if (existing) {
        if (existing.request_fingerprint !== fingerprint)
          throw new PatientBookingRejectedError();
        return loadResult(client, selection.clinicId, existing.appointment_id);
      }

      const sessionResult = await client.query<{
        starts_at: Date;
        ends_at: Date;
        status: string;
      }>(
        `SELECT session.starts_at, session.ends_at, session.status
           FROM consultation_sessions session
           JOIN clinics clinic
             ON clinic.id = session.clinic_id AND clinic.status = 'active'
           JOIN doctor_clinics association
             ON association.clinic_id = session.clinic_id
            AND association.doctor_id = session.doctor_id
          WHERE session.id = $1 AND session.clinic_id = $2 AND session.doctor_id = $3
            AND ${activeDoctorAssociationSql('association')}
          FOR UPDATE OF session FOR SHARE OF association`,
        [selection.sessionId, selection.clinicId, selection.doctorId],
      );
      const session = sessionResult.rows[0];
      if (
        !session ||
        !ACTIVE_SESSION_STATES.includes(session.status) ||
        session.starts_at.toISOString() !== selection.startsAt ||
        session.ends_at.toISOString() !== selection.endsAt ||
        session.starts_at <= this.clock()
      )
        throw new PatientBookingRejectedError();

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
            throw new PatientBookingRejectedError();
          throw error;
        }
      }

      let patientId: string;
      if (dependentId !== null) {
        // The operational record is the clinic's view of who is being seen, so
        // a dependent gets its own record carrying the dependent's name and the
        // booking locale. It is deliberately not account-linked: ownership is
        // proved through appointments.dependent_id, and the account holder's
        // own record is never reused for another person.
        // Each dependent booking has a fresh record, so the per-patient unique
        // constraint cannot see a duplicate. The session row is locked above,
        // which serializes this subject-level check against concurrent bookings.
        const duplicate = await client.query(
          `SELECT 1 FROM appointments
            WHERE clinic_id = $1 AND session_id = $2 AND dependent_id = $3
            LIMIT 1`,
          [selection.clinicId, selection.sessionId, dependentId],
        );
        if (duplicate.rowCount !== 0) throw new PatientBookingRejectedError();
        // A virtual queue join (TAB-P1-02) has no appointment row: refuse a
        // booking while the dependent holds an active virtual entry.
        const virtualDuplicate = await client.query(
          `SELECT 1 FROM queue_entries
            WHERE session_id = $1 AND dependent_id = $2 AND state <> 'cancelled'
            LIMIT 1`,
          [selection.sessionId, dependentId],
        );
        if (virtualDuplicate.rowCount !== 0)
          throw new PatientBookingRejectedError();
        patientId = randomUUID();
        const created = await client.query(
          `INSERT INTO patient_operational_records
             (id, clinic_id, private_display_name, preferred_locale)
           SELECT $1::uuid, $2::uuid, left(display_name, 120), $4::text
             FROM patient_dependents
            WHERE id = $3 AND owner_user_id = $5 AND status = 'active'`,
          [
            patientId,
            selection.clinicId,
            dependentId,
            input.preferredLocale,
            input.accountUserId,
          ],
        );
        if (created.rowCount !== 1) throw new PatientBookingRejectedError();
      } else {
        // One account-linked record per (clinic, account), serialized so two
        // first bookings with different keys cannot create two records.
        await client.query(
          'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          [
            `patient-booking-record:${selection.clinicId}:${input.accountUserId}`,
          ],
        );
        const found = await client.query<{ id: string }>(
          `SELECT id FROM patient_operational_records
            WHERE clinic_id = $1 AND account_user_id = $2
            ORDER BY created_at, id LIMIT 1 FOR UPDATE`,
          [selection.clinicId, input.accountUserId],
        );
        const existingId = found.rows[0]?.id;
        if (existingId) {
          patientId = existingId;
          // Notifications read the record's locale, so it follows the latest booking.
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
              selection.clinicId,
              input.accountUserId,
              input.accountDisplayName.trim().slice(0, 120) || 'Patient',
              input.preferredLocale,
            ],
          );
        }
      }

      if (dependentId === null) {
        // Same rule for self: an active virtual join (no appointment row) in
        // this session blocks a booking for the same account record.
        const virtualSelf = await client.query(
          `SELECT 1 FROM queue_entries
            WHERE session_id = $1 AND patient_id = $2 AND source = 'virtual'
              AND state <> 'cancelled'
            LIMIT 1`,
          [selection.sessionId, patientId],
        );
        if (virtualSelf.rowCount !== 0) throw new PatientBookingRejectedError();
      }
      const order = await client.query<{ next_order: string }>(
        `SELECT COALESCE(MAX(registration_order), 0) + 1 AS next_order
           FROM queue_entries WHERE session_id = $1`,
        [selection.sessionId],
      );
      const registrationOrder = Number(order.rows[0]?.next_order ?? '1');
      const entryId = randomUUID();
      const appointmentId = randomUUID();
      await client.query(
        `INSERT INTO queue_entries
           (id, clinic_id, session_id, patient_id, state, source, registration_order,
            eligibility_order, priority_order)
         VALUES ($1, $2, $3, $4, 'waiting', 'appointment', $5, NULL, NULL)`,
        [
          entryId,
          selection.clinicId,
          selection.sessionId,
          patientId,
          registrationOrder,
        ],
      );
      try {
        await client.query(
          `INSERT INTO appointments
             (id, clinic_id, doctor_id, session_id, patient_id, dependent_id,
              queue_entry_id, status, scheduled_start_at, scheduled_end_at,
              preferred_locale, contact_preference, source)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'confirmed', $8, $9, $10, 'none', 'public')`,
          [
            appointmentId,
            selection.clinicId,
            selection.doctorId,
            selection.sessionId,
            patientId,
            dependentId,
            entryId,
            new Date(selection.startsAt),
            new Date(selection.endsAt),
            input.preferredLocale,
          ],
        );
      } catch (error) {
        if (
          typeof error === 'object' &&
          error !== null &&
          'constraint' in error &&
          error.constraint === 'appointments_clinic_session_patient_uq'
        )
          throw new PatientBookingRejectedError();
        throw error;
      }
      await appendAuditEvent(client, {
        clinicId: selection.clinicId,
        actorUserId: input.accountUserId,
        entityType: 'appointment',
        entityId: appointmentId,
        action: 'patient_appointment_booked',
        metadata: {
          source: 'patient_account',
          status: 'confirmed',
          subjectKind: dependentId ? 'dependent' : 'self',
          sessionId: selection.sessionId,
          queueEntryId: entryId,
          registrationOrder,
          correlationId: input.correlationId,
        },
      });
      await NotificationOutboxRepository.enqueueNextVersionInTransaction(
        client,
        {
          clinicId: selection.clinicId,
          queueEntryId: entryId,
          logicalTargetKey: `queue-entry:${entryId}`,
          eventKey: 'appointment_confirmed',
          idempotencyKey: `appointment-event:${createHash('sha256')
            .update(
              `${selection.clinicId}:${input.accountUserId}:${input.idempotencyKey}`,
            )
            .digest('hex')}`,
          payload: { locale: input.preferredLocale },
        },
      );
      await client.query(
        `INSERT INTO appointment_booking_receipts
           (clinic_id, actor_user_id, idempotency_key, request_fingerprint, appointment_id)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          selection.clinicId,
          input.accountUserId,
          input.idempotencyKey,
          fingerprint,
          appointmentId,
        ],
      );
      return loadResult(client, selection.clinicId, appointmentId);
    });
  }
}

async function loadResult(
  client: { query: Pool['query'] },
  clinicId: string,
  appointmentId: string,
): Promise<PatientBookingResult> {
  const result = await client.query<{
    id: string;
    service_date: Date | string;
    scheduled_start_at: Date;
    scheduled_end_at: Date;
    dependent_id: string | null;
  }>(
    `SELECT appt.id, to_char(session.service_date, 'YYYY-MM-DD') AS service_date,
            appt.scheduled_start_at, appt.scheduled_end_at, appt.dependent_id
       FROM appointments appt
       JOIN consultation_sessions session
         ON session.id = appt.session_id AND session.clinic_id = appt.clinic_id
      WHERE appt.id = $1 AND appt.clinic_id = $2`,
    [appointmentId, clinicId],
  );
  const row = result.rows[0];
  if (!row) throw new PatientBookingRejectedError();
  return {
    appointmentId: row.id,
    serviceDate: String(row.service_date),
    startsAt: row.scheduled_start_at.toISOString(),
    endsAt: row.scheduled_end_at.toISOString(),
    subjectKind: row.dependent_id ? 'dependent' : 'self',
  };
}
