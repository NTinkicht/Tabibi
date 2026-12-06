import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AppointmentConflictError,
  AppointmentService,
} from '@/modules/appointment';
import { AppointmentLifecycleService } from '@/modules/appointment/lifecycle';
import { AppointmentRecoveryService } from '@/modules/appointment/recovery';
import { QueueJoinService } from '@/modules/queue/join';
import { migrate } from '../../scripts/db/lib';

// TAB-P1-02: cancel -> virtual join -> staff restore/transfer must not leave
// two active queue entries for one subject in a session (fail closed).
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const ids = {
  clinic: randomUUID(),
  receptionist: randomUUID(),
  doctorUser: randomUUID(),
  doctor: randomUUID(),
  source: randomUUID(),
  target: randomUUID(),
  account: randomUUID(),
  patient: randomUUID(),
  child: randomUUID(),
};
const scope = { clinicId: ids.clinic, actorUserId: ids.receptionist };
const joins = new QueueJoinService(pool);
const recovery = new AppointmentRecoveryService(pool);
let seq = 0;
const key = () => `vd-${++seq}`;

beforeAll(async () => migrate());
beforeEach(async () => {
  await pool.query(`TRUNCATE appointment_recovery_receipts,
    appointment_lifecycle_receipts, appointment_booking_receipts,
    queue_join_receipts, appointments, audit_events, queue_command_receipts,
    queue_reorder_receipts, queue_registration_receipts, queue_entries,
    patient_operational_records, patient_dependents, session_command_receipts,
    consultation_sessions, schedule_templates, doctor_clinics, doctor_profiles,
    clinic_memberships, clinics, users CASCADE`);
  await pool.query(
    `INSERT INTO users(id,auth_subject,display_name) VALUES
      ($1,'vd-reception','Reception'),($2,'vd-doctor','Doctor'),
      ($3,'patient:vd','Amina')`,
    [ids.receptionist, ids.doctorUser, ids.account],
  );
  await pool.query(
    `INSERT INTO clinics(id,tenant_key,name,virtual_queue_join_enabled)
       VALUES($1,'vd','VD Clinic',true)`,
    [ids.clinic],
  );
  await pool.query(
    `INSERT INTO clinic_memberships(clinic_id,user_id,role)
      VALUES($1,$2,'receptionist')`,
    [ids.clinic, ids.receptionist],
  );
  await pool.query(
    `INSERT INTO doctor_profiles(id,user_id,display_name) VALUES($1,$2,'Dr VD')`,
    [ids.doctor, ids.doctorUser],
  );
  await pool.query(
    `INSERT INTO doctor_clinics(clinic_id,doctor_id) VALUES($1,$2)`,
    [ids.clinic, ids.doctor],
  );
  await pool.query(
    `INSERT INTO consultation_sessions
      (id,clinic_id,doctor_id,service_date,starts_at,ends_at,status)
      VALUES
      ($1,$3,$4,'2026-09-16','2026-09-16 09:00Z','2026-09-16 12:00Z','open'),
      ($2,$3,$4,'2026-09-17','2026-09-17 09:00Z','2026-09-17 12:00Z','planned')`,
    [ids.source, ids.target, ids.clinic, ids.doctor],
  );
  await pool.query(
    `INSERT INTO patient_operational_records
      (id,clinic_id,account_user_id,private_display_name,preferred_locale)
      VALUES ($1,$2,$3,'Amina','fr')`,
    [ids.patient, ids.clinic, ids.account],
  );
  await pool.query(
    `INSERT INTO patient_dependents(id,owner_user_id,display_name,status)
      VALUES ($1,$2,'Child','active')`,
    [ids.child, ids.account],
  );
});
afterAll(async () => pool.end());

async function book() {
  const k = key();
  return new AppointmentService(pool).bookForExistingPatient(
    scope,
    ids.source,
    {
      patientId: ids.patient,
      scheduledStartAt: new Date('2026-09-16T09:30:00Z'),
      scheduledEndAt: new Date('2026-09-16T09:45:00Z'),
      contactPreference: 'none',
      idempotencyKey: k,
      correlationId: k,
    },
  );
}

async function cancel(appointmentId: string) {
  const k = key();
  await new AppointmentLifecycleService(pool).command(
    scope,
    ids.source,
    appointmentId,
    {
      command: 'cancel',
      reason: 'Patient cancelled',
      idempotencyKey: k,
      correlationId: k,
    },
  );
}

async function joinVirtual(sessionId: string, dependentId: string | null) {
  const k = key();
  return joins.join({
    accountUserId: ids.account,
    accountDisplayName: 'Amina',
    sessionId,
    dependentId,
    preferredLocale: 'fr',
    idempotencyKey: k,
    correlationId: k,
  });
}

const recover = (
  appointmentId: string,
  command: 'restore' | 'restore_and_check_in' | 'transfer',
) => {
  const k = key();
  return recovery.command(scope, ids.source, appointmentId, {
    command,
    reason: 'Staff recovery',
    idempotencyKey: k,
    correlationId: k,
    targetSessionId: command === 'transfer' ? ids.target : null,
  });
};

const cancelVirtual = (entryId: string) =>
  pool.query(`UPDATE queue_entries SET state='cancelled' WHERE id=$1`, [
    entryId,
  ]);

const activeCount = async (sessionId: string) =>
  Number(
    (
      await pool.query<{ n: string }>(
        `SELECT count(*) n FROM queue_entries WHERE session_id=$1
          AND state IN ('waiting','checked_in','called','in_consultation')`,
        [sessionId],
      )
    ).rows[0]!.n,
  );

describe('restore/transfer refuse a duplicate active virtual entry', () => {
  for (const command of ['restore', 'restore_and_check_in'] as const) {
    it(`${command} refuses while the subject has an active virtual entry; succeeds once it is cancelled (positive control)`, async () => {
      const booking = await book();
      await cancel(booking.appointment.id);
      const joined = await joinVirtual(ids.source, null);
      await expect(recover(booking.appointment.id, command)).rejects.toThrow(
        AppointmentConflictError,
      );
      expect(await activeCount(ids.source)).toBe(1);
      const status = await pool.query<{ status: string }>(
        `SELECT status::text FROM appointments WHERE id=$1`,
        [booking.appointment.id],
      );
      expect(status.rows[0]?.status).toBe('cancelled');

      await cancelVirtual(joined.entry.id);
      const restored = await recover(booking.appointment.id, command);
      expect(restored.entry.state).toBe(
        command === 'restore' ? 'waiting' : 'checked_in',
      );
      expect(await activeCount(ids.source)).toBe(1);
    });
  }

  it('transfer refuses when the target session already has an active virtual entry for the subject; succeeds once it is cancelled (positive control)', async () => {
    const booking = await book();
    const joined = await joinVirtual(ids.target, null);
    await expect(recover(booking.appointment.id, 'transfer')).rejects.toThrow(
      AppointmentConflictError,
    );
    const stay = await pool.query<{ session_id: string }>(
      `SELECT session_id FROM appointments WHERE id=$1`,
      [booking.appointment.id],
    );
    expect(stay.rows[0]?.session_id).toBe(ids.source);

    await cancelVirtual(joined.entry.id);
    const moved = await recover(booking.appointment.id, 'transfer');
    expect(moved.appointment.sessionId).toBe(ids.target);
    expect(await activeCount(ids.target)).toBe(1);
  });

  it('matches a dependent subject through the appointment and does not block a different subject', async () => {
    const booking = await book();
    await pool.query(`UPDATE appointments SET dependent_id=$2 WHERE id=$1`, [
      booking.appointment.id,
      ids.child,
    ]);
    // The account's own virtual entry is a different subject: transfer proceeds.
    const own = await joinVirtual(ids.target, null);
    const child = await joinVirtual(ids.target, ids.child);
    await expect(recover(booking.appointment.id, 'transfer')).rejects.toThrow(
      AppointmentConflictError,
    );
    await cancelVirtual(child.entry.id);
    const moved = await recover(booking.appointment.id, 'transfer');
    expect(moved.appointment.sessionId).toBe(ids.target);
    expect(own.entry.state).toBe('waiting');
  });
});
