import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuthorizationError } from '@/modules/identity';
import {
  QueueConflictError,
  QueueDeferService,
  QueueService,
  QueueValidationError,
} from '@/modules/queue';
import { GuestLinkEnvelope } from '@/modules/guest-access/link-envelope';
import { QueueTransferService } from '@/modules/queue/transfer';
import { SessionService } from '@/modules/session';
import { migrate } from '../../scripts/db/lib';

// TAB-P1-09 slice 2: transactional receptionist defer service.
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const ids = {
  clinic: randomUUID(),
  otherClinic: randomUUID(),
  receptionist: randomUUID(),
  doctorRole: randomUUID(),
  outsider: randomUUID(),
  doctorUser: randomUUID(),
  doctor: randomUUID(),
  session: randomUUID(),
  closed: randomUUID(),
  target: randomUUID(),
};
const scope = { clinicId: ids.clinic, actorUserId: ids.receptionist };
let seq = 0;
const key = () => `qd-${++seq}`;
const queue = () => new QueueService(pool);
const svc = () => new QueueDeferService(pool);

beforeAll(async () => migrate());
beforeEach(async () => {
  await pool.query(`TRUNCATE appointment_lifecycle_receipts, appointment_booking_receipts,
    appointments, audit_events, queue_command_receipts,
    queue_reorder_receipts, queue_registration_receipts, queue_entries,
    patient_operational_records, session_command_receipts,
    consultation_sessions, schedule_templates, doctor_clinics, doctor_profiles,
    clinic_memberships, clinics, users CASCADE`);
  await pool.query(
    `INSERT INTO users(id,auth_subject,display_name) VALUES
      ($1,'qd-reception','Reception'),($2,'qd-doctor','Doctor'),
      ($3,'qd-doctor-role','Doctor Role'),($4,'qd-outsider','Outsider')`,
    [ids.receptionist, ids.doctorUser, ids.doctorRole, ids.outsider],
  );
  await pool.query(
    `INSERT INTO clinics(id,tenant_key,name,queue_defer_enabled) VALUES
      ($1,'qd-a','QD Clinic',true),($2,'qd-b','QD Other',true)`,
    [ids.clinic, ids.otherClinic],
  );
  await pool.query(
    `INSERT INTO clinic_memberships(clinic_id,user_id,role) VALUES
      ($1,$2,'receptionist'),($1,$3,'doctor'),($4,$5,'clinic_admin')`,
    [
      ids.clinic,
      ids.receptionist,
      ids.doctorRole,
      ids.otherClinic,
      ids.outsider,
    ],
  );
  await pool.query(
    `INSERT INTO doctor_profiles(id,user_id,display_name) VALUES($1,$2,'Dr QD')`,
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
      ($1,$3,$4,'2026-09-18','2026-09-18 09:00Z','2026-09-18 12:00Z','open'),
      ($2,$3,$4,'2026-09-19','2026-09-19 09:00Z','2026-09-19 12:00Z','closed'),
      ($5,$3,$4,'2026-09-20','2026-09-20 09:00Z','2026-09-20 12:00Z','planned')`,
    [ids.session, ids.closed, ids.clinic, ids.doctor, ids.target],
  );
});
afterAll(async () => {
  // Leave no audit rows behind: migration-chain validates a probe constraint
  // against every audit_events row.
  await pool.query('TRUNCATE audit_events, clinics, users CASCADE');
  await pool.end();
});

async function walkIn(name: string) {
  const item = await queue().registerWalkIn(scope, ids.session, {
    privateDisplayName: name,
    preferredLocale: 'ar',
    idempotencyKey: key(),
    correlationId: 'qd-register',
  });
  return item.entry.id;
}
async function cmd(
  entryId: string,
  command: Parameters<QueueService['command']>[3]['command'],
) {
  return queue().command(scope, ids.session, entryId, {
    command,
    reason: 'because',
    cancellationSource: command === 'cancel' ? 'clinic' : undefined,
    idempotencyKey: key(),
    correlationId: 'qd-cmd',
  });
}
async function checkedIn(name: string) {
  const id = await walkIn(name);
  await cmd(id, 'check_in');
  return id;
}
function defer(
  entryId: string,
  opts: {
    reason?: string;
    idempotencyKey?: string;
    actor?: string;
    clinic?: string;
    session?: string;
  } = {},
) {
  return svc().defer(
    {
      clinicId: opts.clinic ?? ids.clinic,
      actorUserId: opts.actor ?? ids.receptionist,
    },
    opts.session ?? ids.session,
    entryId,
    {
      reason: opts.reason ?? 'Patient stepped out',
      idempotencyKey: opts.idempotencyKey ?? key(),
      correlationId: 'qd-defer',
    },
  );
}
const row = async (id: string) =>
  (
    await pool.query<{
      state: string;
      eligibility_order: string | null;
      priority_order: string | null;
    }>(
      'SELECT state,eligibility_order,priority_order FROM queue_entries WHERE id=$1',
      [id],
    )
  ).rows[0]!;
const versionOf = async () =>
  Number(
    (
      await pool.query<{ v: string }>(
        'SELECT queue_order_version v FROM consultation_sessions WHERE id=$1',
        [ids.session],
      )
    ).rows[0]!.v,
  );
const epochOf = async () =>
  Number(
    (
      await pool.query<{ v: string }>(
        'SELECT eta_source_epoch v FROM consultation_sessions WHERE id=$1',
        [ids.session],
      )
    ).rows[0]!.v,
  );

describe('queue defer service', () => {
  it('moves a checked_in entry to a fresh tail, audits it, bumps order version and ETA epoch', async () => {
    const a = await checkedIn('A');
    const b = await checkedIn('B');
    const before = await row(a);
    const [v, e] = [await versionOf(), await epochOf()];
    const result = await defer(a, { reason: '  Needs forms  ' });
    expect(result).toMatchObject({
      id: a,
      state: 'checked_in',
      priorityOrder: null,
    });
    expect(result.eligibilityOrder).toBe(
      Number((await row(b)).eligibility_order) + 1,
    );
    expect(result.eligibilityOrder).toBeGreaterThan(
      Number(before.eligibility_order),
    );
    expect(await versionOf()).toBe(v + 1);
    expect(await epochOf()).toBeGreaterThan(e);
    const audit = await pool.query(
      `SELECT metadata FROM audit_events
        WHERE entity_id=$1 AND action='queue_entry.defer'`,
      [a],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0].metadata).toMatchObject({
      reason: 'Needs forms',
      from: 'checked_in',
      to: 'checked_in',
    });
  });

  it('returns a called entry to checked_in at the tail so the next entry is called', async () => {
    const a = await checkedIn('A');
    const b = await checkedIn('B');
    await cmd(a, 'call');
    expect((await row(a)).state).toBe('called');
    const result = await defer(a);
    expect(result.state).toBe('checked_in');
    expect((await row(a)).state).toBe('checked_in');
    await cmd(b, 'call');
    expect((await row(b)).state).toBe('called');
  });

  it('withdraws an undelivered patient_called intent when a called entry is deferred', async () => {
    const a = await checkedIn('A');
    await cmd(a, 'call');
    const states = async () =>
      (
        await pool.query<{ state: string }>(
          `SELECT state FROM notification_outbox
            WHERE queue_entry_id=$1 AND event_key='patient_called'
            ORDER BY intent_version`,
          [a],
        )
      ).rows.map((r) => r.state);
    // Positive control: the call left a deliverable intent behind.
    expect((await states()).at(-1)).toBe('pending');
    await defer(a);
    const after = await states();
    expect(after.at(-1)).toBe('suppressed');
    expect(after).not.toContain('sent');
  });

  it('does not preserve priority and compacts the remaining cohort', async () => {
    const a = await checkedIn('A');
    const b = await checkedIn('B');
    const c = await checkedIn('C');
    await pool.query('UPDATE queue_entries SET priority_order=1 WHERE id=$1', [
      a,
    ]);
    await pool.query('UPDATE queue_entries SET priority_order=2 WHERE id=$1', [
      b,
    ]);
    await pool.query('UPDATE queue_entries SET priority_order=3 WHERE id=$1', [
      c,
    ]);
    await defer(a);
    expect((await row(a)).priority_order).toBeNull();
    expect((await row(b)).priority_order).toBe('1');
    expect((await row(c)).priority_order).toBe('2');
  });

  it('replays idempotently and rejects a reused key for a different command', async () => {
    const a = await checkedIn('A');
    const b = await checkedIn('B');
    const first = await defer(a, { idempotencyKey: 'qd-same' });
    const v = await versionOf();
    const replay = await defer(a, { idempotencyKey: 'qd-same' });
    expect(replay).toEqual(first);
    expect(await versionOf()).toBe(v);
    expect(
      (
        await pool.query(
          `SELECT 1 FROM audit_events WHERE entity_id=$1 AND action='queue_entry.defer'`,
          [a],
        )
      ).rowCount,
    ).toBe(1);
    await expect(defer(b, { idempotencyKey: 'qd-same' })).rejects.toThrow(
      QueueConflictError,
    );
  });

  describe('concurrency and exactly-once settlement', () => {
    async function activeOrders() {
      return (
        await pool.query<{ eligibility_order: string }>(
          `SELECT eligibility_order FROM queue_entries
            WHERE session_id=$1 AND eligibility_order IS NOT NULL
            ORDER BY eligibility_order`,
          [ids.session],
        )
      ).rows.map((r) => Number(r.eligibility_order));
    }

    it('settles defer against start_consultation on a called entry coherently', async () => {
      const a = await checkedIn('A');
      await cmd(a, 'call');
      const results = await Promise.allSettled([
        defer(a),
        cmd(a, 'start_consultation'),
      ]);
      expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
      const after = await row(a);
      expect(['checked_in', 'in_consultation']).toContain(after.state);
      if (after.state === 'in_consultation') {
        // Defer lost the race: it must have been refused, never half applied.
        expect(results[0]!.status).toBe('rejected');
        expect(after.priority_order).toBeNull();
      } else {
        // Defer won: start must have been refused and the slot cleared.
        expect(results[1]!.status).toBe('rejected');
        expect(after.priority_order).toBeNull();
      }
      const orders = await activeOrders();
      expect(new Set(orders).size).toBe(orders.length);
    });

    it('positive control: start_consultation alone succeeds on the same called entry', async () => {
      const a = await checkedIn('A');
      await cmd(a, 'call');
      await cmd(a, 'start_consultation');
      expect((await row(a)).state).toBe('in_consultation');
    });

    it('never lets a session close succeed while a deferred entry is still active', async () => {
      const a = await checkedIn('A');
      const sessions = new SessionService(pool);
      const results = await Promise.allSettled([
        defer(a),
        sessions.command(scope, ids.session, {
          command: 'close',
          idempotencyKey: key(),
          correlationId: 'qd-close',
        }),
      ]);
      expect(results[0]!.status).toBe('fulfilled');
      expect(results[1]!.status).toBe('rejected');
      expect((await row(a)).state).toBe('checked_in');
      const status = (
        await pool.query<{ status: string }>(
          'SELECT status FROM consultation_sessions WHERE id=$1',
          [ids.session],
        )
      ).rows[0]!.status;
      expect(status).toBe('open');
    });

    it('applies two concurrent same-key defers exactly once', async () => {
      const a = await checkedIn('A');
      await checkedIn('B');
      const v = await versionOf();
      const results = await Promise.allSettled([
        defer(a, { idempotencyKey: 'qd-race-same' }),
        defer(a, { idempotencyKey: 'qd-race-same' }),
      ]);
      const ok = results.filter(
        (r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof defer>>> =>
          r.status === 'fulfilled',
      );
      // The idempotency advisory lock serialises same-key requests, so both must
      // fulfil and replay the identical response (no unique-constraint failure).
      expect(ok.length).toBe(2);
      expect(ok[0]!.value).toEqual(ok[1]!.value);
      expect(await versionOf()).toBe(v + 1);
      expect(
        (
          await pool.query(
            `SELECT 1 FROM audit_events WHERE entity_id=$1 AND action='queue_entry.defer'`,
            [a],
          )
        ).rowCount,
      ).toBe(1);
    });

    it('gives concurrent defers of different entries unique tails', async () => {
      const a = await checkedIn('A');
      const b = await checkedIn('B');
      const c = await checkedIn('C');
      const results = await Promise.allSettled([defer(a), defer(b)]);
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
      const orders = await activeOrders();
      expect(orders).toHaveLength(3);
      expect(new Set(orders).size).toBe(3);
      // C was never deferred so it must now precede both deferred entries.
      const co = Number((await row(c)).eligibility_order);
      expect(co).toBeLessThan(Number((await row(a)).eligibility_order));
      expect(co).toBeLessThan(Number((await row(b)).eligibility_order));
    });
  });

  describe('refusals leave the entry untouched', () => {
    it('positive control: the same setup defers when nothing is wrong', async () => {
      const a = await checkedIn('A');
      await expect(defer(a)).resolves.toMatchObject({ state: 'checked_in' });
    });

    it.each(['waiting', 'in_consultation', 'completed'] as const)(
      'refuses %s',
      async (target) => {
        const a = await walkIn('A');
        if (target !== 'waiting') {
          await cmd(a, 'check_in');
          await cmd(a, 'call');
          await cmd(a, 'start_consultation');
        }
        if (target === 'completed') await cmd(a, 'complete_consultation');
        const before = await row(a);
        await expect(defer(a)).rejects.toThrow(
          'Only checked-in or called entries can be deferred',
        );
        expect(await row(a)).toEqual(before);
      },
    );

    it('refuses a cancelled entry', async () => {
      const a = await checkedIn('A');
      await cmd(a, 'cancel');
      await expect(defer(a)).rejects.toThrow(
        'Only checked-in or called entries can be deferred',
      );
    });

    it('refuses a paused (not open) session', async () => {
      const a = await checkedIn('A');
      await pool.query(
        `UPDATE consultation_sessions SET status='paused' WHERE id=$1`,
        [ids.session],
      );
      await expect(defer(a)).rejects.toThrow(
        'Queue defer requires an open session',
      );
      await pool.query(
        `UPDATE consultation_sessions SET status='open' WHERE id=$1`,
        [ids.session],
      );
      await expect(defer(a)).resolves.toMatchObject({ state: 'checked_in' });
    });

    it('refuses when clinic policy is disabled and allows after enabling', async () => {
      const a = await checkedIn('A');
      await pool.query(
        'UPDATE clinics SET queue_defer_enabled=false WHERE id=$1',
        [ids.clinic],
      );
      await expect(defer(a)).rejects.toThrow(
        'Queue defer is not enabled for this clinic',
      );
      expect((await row(a)).eligibility_order).toBe('1');
      await pool.query(
        'UPDATE clinics SET queue_defer_enabled=true WHERE id=$1',
        [ids.clinic],
      );
      await expect(defer(a)).resolves.toMatchObject({ state: 'checked_in' });
    });

    it('refuses a doctor-role actor and an outsider with an authorization error', async () => {
      const a = await checkedIn('A');
      await expect(defer(a, { actor: ids.doctorRole })).rejects.toThrow(
        AuthorizationError,
      );
      await expect(defer(a, { actor: ids.outsider })).rejects.toThrow(
        AuthorizationError,
      );
      expect((await row(a)).eligibility_order).toBe('1');
    });

    it('refuses empty and over-long reasons', async () => {
      const a = await checkedIn('A');
      await expect(defer(a, { reason: '   ' })).rejects.toThrow(
        'Defer reason is required',
      );
      await expect(defer(a, { reason: 'x'.repeat(501) })).rejects.toThrow(
        QueueValidationError,
      );
      await expect(defer(a, { reason: 'x'.repeat(500) })).resolves.toBeTruthy();
    });

    it('is isolated across clinics', async () => {
      const a = await checkedIn('A');
      await expect(
        defer(a, { clinic: ids.otherClinic, actor: ids.outsider }),
      ).rejects.toThrow('not found in this clinic');
      expect((await row(a)).eligibility_order).toBe('1');
    });
  });

  it('serializes defer against a concurrent call so exactly one coherent order results', async () => {
    const a = await checkedIn('A');
    const b = await checkedIn('B');
    const results = await Promise.allSettled([defer(a), cmd(a, 'call')]);
    expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
    const state = (await row(a)).state;
    expect(['checked_in', 'called']).toContain(state);
    const orders = (
      await pool.query<{ eligibility_order: string }>(
        `SELECT eligibility_order FROM queue_entries
          WHERE session_id=$1 AND eligibility_order IS NOT NULL`,
        [ids.session],
      )
    ).rows.map((r) => r.eligibility_order);
    expect(new Set(orders).size).toBe(orders.length);
    expect((await row(b)).state).toBe('checked_in');
  });

  describe('linked appointment and lifecycle races', () => {
    // Appointment-sourced entry so the production sync trigger
    // (synchronize_appointment_from_queue_state) is exercised: the appointment
    // starts confirmed and the check_in/call transitions drive its status.
    async function appointmentEntry(name: string) {
      const entryId = await walkIn(name);
      await pool.query(
        `UPDATE queue_entries SET source='appointment' WHERE id=$1`,
        [entryId],
      );
      const appointment = await linkAppointment(entryId);
      await cmd(entryId, 'check_in');
      expect((await appointmentOf(appointment)).status).toBe('checked_in');
      return { entryId, appointment };
    }
    async function linkAppointment(entryId: string) {
      const patient = (
        await pool.query<{ patient_id: string }>(
          'SELECT patient_id FROM queue_entries WHERE id=$1',
          [entryId],
        )
      ).rows[0]!.patient_id;
      const appointment = randomUUID();
      await pool.query(
        `INSERT INTO appointments
           (id,clinic_id,doctor_id,session_id,patient_id,queue_entry_id,status,
            scheduled_start_at,scheduled_end_at,preferred_locale)
         VALUES($1,$2,$3,$4,$5,$6,'confirmed','2026-09-18 10:00Z',
                '2026-09-18 10:20Z','fr')`,
        [appointment, ids.clinic, ids.doctor, ids.session, patient, entryId],
      );
      return appointment;
    }
    const appointmentOf = async (id: string) =>
      (
        await pool.query<{ status: string; queue_entry_id: string }>(
          'SELECT status, queue_entry_id FROM appointments WHERE id=$1',
          [id],
        )
      ).rows[0]!;

    it('keeps the linked appointment checked_in for checked_in and called entries', async () => {
      const { entryId: a, appointment: apptA } = await appointmentEntry('A');
      const { entryId: b, appointment: apptB } = await appointmentEntry('B');
      await defer(a);
      await cmd(b, 'call');
      expect((await row(b)).state).toBe('called');
      await defer(b);
      expect((await row(b)).state).toBe('checked_in');
      expect(await appointmentOf(apptA)).toEqual({
        status: 'checked_in',
        queue_entry_id: a,
      });
      expect(await appointmentOf(apptB)).toEqual({
        status: 'checked_in',
        queue_entry_id: b,
      });
    });

    it('settles defer against session cancel coherently: the entry ends cancelled, never active', async () => {
      const a = await checkedIn('A');
      const sessions = new SessionService(pool);
      const results = await Promise.allSettled([
        defer(a),
        sessions.command(scope, ids.session, {
          command: 'cancel',
          reason: 'Doctor unavailable',
          idempotencyKey: key(),
          correlationId: 'qd-cancel',
        }),
      ]);
      expect(results[1]!.status).toBe('fulfilled');
      expect((await row(a)).state).toBe('cancelled');
      const status = (
        await pool.query<{ status: string }>(
          'SELECT status FROM consultation_sessions WHERE id=$1',
          [ids.session],
        )
      ).rows[0]!.status;
      expect(status).toBe('cancelled');
    });

    it('settles defer against transfer so the entry is active in exactly one session', async () => {
      const a = await checkedIn('A');
      const results = await Promise.allSettled([
        defer(a),
        new QueueTransferService(
          pool,
          new GuestLinkEnvelope('x'.repeat(48)),
        ).transfer(scope, ids.session, a, {
          targetSessionId: ids.target,
          reason: 'Doctor moved the consultation',
          idempotencyKey: key(),
          correlationId: 'qd-transfer',
        }),
      ]);
      expect(results[1]!.status).toBe('fulfilled');
      const active = (
        await pool.query<{ session_id: string; n: string }>(
          `SELECT session_id, count(*)::text n FROM queue_entries
            WHERE state IN ('checked_in','called','waiting')
              AND session_id IN ($1,$2) GROUP BY session_id`,
          [ids.session, ids.target],
        )
      ).rows;
      expect(active).toEqual([{ session_id: ids.target, n: '1' }]);
      expect((await row(a)).state).toBe('cancelled');
    });
  });
});
