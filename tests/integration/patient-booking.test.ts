import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../../scripts/db/lib';
import {
  PatientBookingRejectedError,
  PatientBookingService,
} from '@/modules/patient-booking';
import { PatientVisitHistoryService } from '@/modules/patient-visit-history';
import { PatientVisitRescheduleService } from '@/modules/patient-visit-history/reschedule';
import { PatientVisitRescheduleOptionsService } from '@/modules/patient-visit-history/reschedule-options';
import { PublicAvailabilitySelectionService } from '@/modules/public-availability-selection';

// TAB-P1-03 slice (#1041): a signed-in account books for itself or an owned
// dependent through a signed availability selection.
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 8 });
const secret = 'patient-booking-selection-secret-long-enough-0123';
const now = new Date('2099-02-01T00:00:00.000Z');
const selections = new PublicAvailabilitySelectionService(
  pool,
  secret,
  () => now,
  60_000,
);
const service = new PatientBookingService(pool, selections, () => now);

beforeAll(async () => migrate());
beforeEach(async () => {
  await pool.query(`TRUNCATE notification_outbox, audit_events,
    appointments, appointment_booking_receipts, queue_entries,
    patient_operational_records, patient_dependents, consultation_sessions,
    doctor_clinics, doctor_profiles, clinics, users CASCADE`);
});
afterAll(async () => pool.end());

async function seed(
  starts = '2099-03-01T08:00:00.000Z',
  same?: { clinicId: string; doctorId: string },
) {
  const clinicId = same?.clinicId ?? randomUUID();
  const doctorId = same?.doctorId ?? randomUUID();
  const doctorUserId = randomUUID();
  const sessionId = randomUUID();
  const endsAt = new Date(new Date(starts).getTime() + 3_600_000).toISOString();
  if (!same) {
    await pool.query(
      `INSERT INTO users (id, auth_subject, display_name) VALUES ($1, $2, 'Dr')`,
      [doctorUserId, `pb-doctor-${doctorUserId}`],
    );
    await pool.query(
      `INSERT INTO clinics (id, tenant_key, name, status) VALUES ($1, $2, 'C', 'active')`,
      [clinicId, `pb-${clinicId}`],
    );
    await pool.query(
      `INSERT INTO doctor_profiles (id, user_id, display_name) VALUES ($1, $2, 'Dr')`,
      [doctorId, doctorUserId],
    );
    await pool.query(
      `INSERT INTO doctor_clinics (clinic_id, doctor_id) VALUES ($1, $2)`,
      [clinicId, doctorId],
    );
  }
  await pool.query(
    `INSERT INTO consultation_sessions
       (id, clinic_id, doctor_id, service_date, starts_at, ends_at, status)
     VALUES ($1, $2, $3, $4, $5, $6, 'planned')`,
    [sessionId, clinicId, doctorId, starts.slice(0, 10), starts, endsAt],
  );
  const reference = await selections.issue({
    clinicId,
    doctorId,
    sessionId,
    startsAt: starts,
    endsAt,
  });
  if (!reference) throw new Error('selection not issued');
  return { clinicId, doctorId, sessionId, reference };
}

async function account(name = 'Amina Patient') {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO users (id, auth_subject, display_name) VALUES ($1, $2, $3)`,
    [id, `patient:${id}`, name],
  );
  return { id, name };
}

async function dependent(owner: string, status = 'active') {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO patient_dependents(id, owner_user_id, display_name, status, archived_at)
     VALUES ($1, $2, 'Child', $3::dependent_status, CASE WHEN $3::text = 'archived' THEN now() END)`,
    [id, owner, status],
  );
  return id;
}

function req(
  a: { id: string; name: string },
  reference: string,
  over: Partial<{ dependentId: string | null; idempotencyKey: string }> = {},
) {
  return {
    accountUserId: a.id,
    accountDisplayName: a.name,
    selectionReference: reference,
    dependentId: over.dependentId ?? null,
    preferredLocale: 'fr' as const,
    idempotencyKey: over.idempotencyKey ?? 'pb-key-1',
    correlationId: 'pb-correlation-1',
  };
}

async function counts() {
  const r = await pool.query<Record<string, string>>(`SELECT
    (SELECT count(*)::text FROM appointments) appointments,
    (SELECT count(*)::text FROM queue_entries) entries,
    (SELECT count(*)::text FROM patient_operational_records) patients,
    (SELECT count(*)::text FROM appointment_booking_receipts) receipts`);
  return r.rows[0];
}

describe('patient account booking', () => {
  it('books for self, links the account and shows up in visit history', async () => {
    const s = await seed();
    const a = await account();
    const result = await service.book(req(a, s.reference));
    expect(result.subjectKind).toBe('self');
    const row = await pool.query(
      `SELECT p.account_user_id, e.state::text, e.source, ap.source AS asource,
              ap.status::text, ap.dependent_id
         FROM appointments ap
         JOIN patient_operational_records p ON p.id = ap.patient_id
         JOIN queue_entries e ON e.id = ap.queue_entry_id
        WHERE ap.id = $1`,
      [result.appointmentId],
    );
    expect(row.rows[0]).toMatchObject({
      account_user_id: a.id,
      state: 'waiting',
      source: 'appointment',
      asource: 'public',
      status: 'confirmed',
      dependent_id: null,
    });
    const audit = await pool.query(
      `SELECT actor_user_id, action FROM audit_events WHERE entity_id = $1`,
      [result.appointmentId],
    );
    expect(audit.rows).toEqual([
      { actor_user_id: a.id, action: 'patient_appointment_booked' },
    ]);
    const history = await new PatientVisitHistoryService(pool).list(a.id);
    expect(JSON.stringify(history)).toContain(result.appointmentId);
  });

  it('books for an owned dependent and refuses foreign, archived and unknown ones identically', async () => {
    const a = await account();
    const other = await account('Other');
    const owned = await dependent(a.id);
    const foreign = await dependent(other.id);
    const archived = await dependent(a.id, 'archived');
    const s = await seed();
    const ok = await service.book(req(a, s.reference, { dependentId: owned }));
    expect(ok.subjectKind).toBe('dependent');
    const dep = await pool.query(
      `SELECT dependent_id FROM appointments WHERE id = $1`,
      [ok.appointmentId],
    );
    expect(dep.rows[0].dependent_id).toBe(owned);
    const before = await counts();
    for (const [i, id] of [foreign, archived, randomUUID()].entries()) {
      const t = await seed('2099-03-02T08:00:00.000Z');
      await expect(
        service.book(
          req(a, t.reference, { dependentId: id, idempotencyKey: `d-${i}` }),
        ),
      ).rejects.toBeInstanceOf(PatientBookingRejectedError);
    }
    expect(await counts()).toEqual(before);
  });

  it('shows the dependent, not the account holder, on the clinic record', async () => {
    const a = await account('Holder Parent');
    const dep = await dependent(a.id);
    const s = await seed();
    const result = await service.book(
      req(a, s.reference, { dependentId: dep }),
    );
    const row = await pool.query(
      `SELECT p.private_display_name, p.account_user_id, p.preferred_locale
         FROM appointments ap JOIN patient_operational_records p ON p.id = ap.patient_id
        WHERE ap.id = $1`,
      [result.appointmentId],
    );
    expect(row.rows[0]).toEqual({
      private_display_name: 'Child',
      account_user_id: null,
      preferred_locale: 'fr',
    });
    // The holder can still book the same session for themselves.
    const own = await service.book(
      req(a, s.reference, { idempotencyKey: 'own' }),
    );
    expect(own.subjectKind).toBe('self');
    const history = await new PatientVisitHistoryService(pool).list(a.id);
    const text = JSON.stringify(history);
    expect(text).toContain(result.appointmentId);
    expect(text).toContain(own.appointmentId);
  });

  it('refreshes the reused account record locale from the latest booking', async () => {
    const a = await account();
    const s = await seed();
    const t = await seed('2099-03-02T08:00:00.000Z', s);
    await service.book(req(a, s.reference));
    await service.book({
      ...req(a, t.reference, { idempotencyKey: 'pb-key-2' }),
      preferredLocale: 'ar',
    });
    const rows = await pool.query(
      `SELECT preferred_locale FROM patient_operational_records WHERE account_user_id = $1`,
      [a.id],
    );
    expect(rows.rows).toEqual([{ preferred_locale: 'ar' }]);
  });

  it('refuses a second booking of the same dependent for the same session', async () => {
    const a = await account();
    const dep = await dependent(a.id);
    const other = await dependent(a.id);
    const s = await seed();
    // Positive control: a different dependent in the same session is accepted.
    await service.book(
      req(a, s.reference, { dependentId: other, idempotencyKey: 'o' }),
    );
    await service.book(
      req(a, s.reference, { dependentId: dep, idempotencyKey: 'k1' }),
    );
    const before = await counts();
    await expect(
      service.book(
        req(a, s.reference, { dependentId: dep, idempotencyKey: 'k2' }),
      ),
    ).rejects.toBeInstanceOf(PatientBookingRejectedError);
    expect(await counts()).toEqual(before);
    const dep2 = await dependent(a.id);
    const raced = await Promise.allSettled(
      ['r1', 'r2', 'r3'].map((k) =>
        service.book(
          req(a, s.reference, { dependentId: dep2, idempotencyKey: k }),
        ),
      ),
    );
    expect(raced.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });

  it('does not reschedule a dependent into a session the same dependent already occupies', async () => {
    const a = await account();
    const dep = await dependent(a.id);
    const s1 = await seed('2099-03-01T08:00:00.000Z');
    const s2 = await seed('2099-03-02T08:00:00.000Z', s1);
    const s3 = await seed('2099-03-03T08:00:00.000Z', s1);
    const first = await service.book(
      req(a, s1.reference, { dependentId: dep, idempotencyKey: 'a' }),
    );
    await service.book(
      req(a, s2.reference, { dependentId: dep, idempotencyKey: 'b' }),
    );
    const options = await new PatientVisitRescheduleOptionsService(pool).list(
      a.id,
      first.appointmentId,
    );
    const offered = JSON.stringify(options);
    expect(offered).not.toContain(s2.sessionId);
    // Positive control: the free session is offered and accepted.
    expect(offered).toContain(s3.sessionId);
    const rescheduler = new PatientVisitRescheduleService(pool);
    await expect(
      rescheduler.reschedule(a.id, first.appointmentId, s2.sessionId),
    ).rejects.toThrow();
    const moved = await rescheduler.reschedule(
      a.id,
      first.appointmentId,
      s3.sessionId,
    );
    expect(moved.appointmentId).toBe(first.appointmentId);
    const active = await pool.query(
      `SELECT count(*)::int AS n FROM appointments
        WHERE dependent_id = $1 AND session_id = $2 AND status <> 'cancelled'`,
      [dep, s2.sessionId],
    );
    expect(active.rows[0].n).toBe(1);
  });

  it('replays an exact retry and rejects the same key for a different request', async () => {
    const s = await seed();
    const a = await account();
    const dep = await dependent(a.id);
    const first = await service.book(req(a, s.reference));
    const again = await service.book(req(a, s.reference));
    expect(again).toEqual(first);
    expect((await counts()).appointments).toBe('1');
    await expect(
      service.book(req(a, s.reference, { dependentId: dep })),
    ).rejects.toBeInstanceOf(PatientBookingRejectedError);
    expect((await counts()).appointments).toBe('1');
  });

  it('serializes concurrent identical and distinct-key requests', async () => {
    const s = await seed();
    const a = await account();
    const same = await Promise.all(
      Array.from({ length: 5 }, () => service.book(req(a, s.reference))),
    );
    expect(new Set(same.map((r) => r.appointmentId)).size).toBe(1);
    const t = await seed('2099-03-02T08:00:00.000Z');
    const b = await account('Second');
    const settled = await Promise.allSettled(
      ['k1', 'k2', 'k3'].map((k) =>
        service.book(req(b, t.reference, { idempotencyKey: k })),
      ),
    );
    expect(settled.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    const c = await counts();
    expect(c.appointments).toBe('2');
    expect(c.patients).toBe('2');
  });

  it('rejects started, terminal and past sessions and tampered selections', async () => {
    const a = await account();
    const closed = await seed('2099-03-03T08:00:00.000Z');
    await pool.query(
      `UPDATE consultation_sessions SET status = 'closed' WHERE id = $1`,
      [closed.sessionId],
    );
    await expect(service.book(req(a, closed.reference))).rejects.toBeInstanceOf(
      PatientBookingRejectedError,
    );
    const live = await seed('2099-03-04T08:00:00.000Z');
    await pool.query(
      `UPDATE consultation_sessions SET status = 'cancelled' WHERE id = $1`,
      [live.sessionId],
    );
    await expect(service.book(req(a, live.reference))).rejects.toBeInstanceOf(
      PatientBookingRejectedError,
    );
    const future = await seed('2099-03-05T08:00:00.000Z');
    const late = new PatientBookingService(
      pool,
      selections,
      () => new Date('2099-03-05T08:30:00.000Z'),
    );
    await expect(late.book(req(a, future.reference))).rejects.toBeInstanceOf(
      PatientBookingRejectedError,
    );
    await expect(
      service.book(req(a, `${future.reference}x`)),
    ).rejects.toBeInstanceOf(PatientBookingRejectedError);
    expect((await counts()).appointments).toBe('0');
  });
});

describe('booking after a virtual queue join (TAB-P1-02)', () => {
  it('refuses a self booking and a dependent booking when a virtual entry is active', async () => {
    const { QueueJoinService } = await import('@/modules/queue/join');
    const s = await seed();
    await pool.query(
      `UPDATE clinics SET virtual_queue_join_enabled=true WHERE id=$1`,
      [s.clinicId],
    );
    const a = await account();
    const child = await dependent(a.id);
    const joins = new QueueJoinService(pool);
    const base = {
      accountUserId: a.id,
      accountDisplayName: a.name,
      sessionId: s.sessionId,
      preferredLocale: 'fr' as const,
      correlationId: 'corr-1',
    };
    await joins.join({ ...base, dependentId: null, idempotencyKey: 'j-self' });
    await joins.join({ ...base, dependentId: child, idempotencyKey: 'j-kid' });
    await expect(service.book(req(a, s.reference))).rejects.toBeInstanceOf(
      PatientBookingRejectedError,
    );
    await expect(
      service.book(
        req(a, s.reference, { dependentId: child, idempotencyKey: 'b-kid' }),
      ),
    ).rejects.toBeInstanceOf(PatientBookingRejectedError);
    expect((await pool.query('SELECT 1 FROM appointments')).rowCount).toBe(0);
    // positive control: with the virtual entries cancelled the same bookings succeed
    await pool.query(`UPDATE queue_entries SET state='cancelled'`);
    await service.book(req(a, s.reference, { idempotencyKey: 'b-self' }));
    await service.book(
      req(a, s.reference, { dependentId: child, idempotencyKey: 'b-kid2' }),
    );
    expect((await pool.query('SELECT 1 FROM appointments')).rowCount).toBe(2);
  });
});
