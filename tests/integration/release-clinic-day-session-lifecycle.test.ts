import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../../scripts/db/lib';
import { NotificationOutboxRepository } from '@/modules/notification-outbox';
import { QueueConflictError, QueueService } from '@/modules/queue';
import { SessionConflictError, SessionService } from '@/modules/session';

// TAB-P0-16 slices 1 and 2: one clinic day on real PostgreSQL that walks the
// session lifecycle (open, pause, resume, close, cancel) and a doctor delay
// declare/update/clear against live queue entries, with the session_delayed
// notification intent each delay change produces (issue #1203).

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 6 });
const ids = {
  clinic: randomUUID(),
  receptionist: randomUUID(),
  doctorUser: randomUUID(),
  doctor: randomUUID(),
  day: randomUUID(),
  afternoon: randomUUID(),
};
const scope = { clinicId: ids.clinic, actorUserId: ids.receptionist };
let counter = 0;
const key = () => `day-${++counter}`;

beforeAll(migrate);
beforeEach(async () => {
  counter = 0;
  await pool.query(`TRUNCATE notification_outbox, audit_events,
    queue_command_receipts, queue_registration_receipts, queue_entries,
    patient_operational_records, session_command_receipts,
    consultation_sessions, schedule_templates, doctor_clinics, doctor_profiles,
    clinic_memberships, clinics, users CASCADE`);
  await pool.query(
    `INSERT INTO users(id,auth_subject,display_name) VALUES
    ($1,'day-reception','Reception'),($2,'day-doctor','Doctor')`,
    [ids.receptionist, ids.doctorUser],
  );
  await pool.query(
    `INSERT INTO clinics(id,tenant_key,name) VALUES ($1,'day-clinic','Clinic')`,
    [ids.clinic],
  );
  await pool.query(
    `INSERT INTO clinic_memberships(clinic_id,user_id,role) VALUES ($1,$2,'receptionist')`,
    [ids.clinic, ids.receptionist],
  );
  await pool.query(
    `INSERT INTO doctor_profiles(id,user_id,display_name) VALUES($1,$2,'Doctor')`,
    [ids.doctor, ids.doctorUser],
  );
  await pool.query(
    `INSERT INTO doctor_clinics(clinic_id,doctor_id) VALUES($1,$2)`,
    [ids.clinic, ids.doctor],
  );
  await pool.query(
    `INSERT INTO consultation_sessions(id,clinic_id,doctor_id,service_date,starts_at,ends_at,status)
     VALUES
      ($1,$3,$4,CURRENT_DATE,CURRENT_DATE+time '09:00',CURRENT_DATE+time '12:00','planned'),
      ($2,$3,$4,CURRENT_DATE,CURRENT_DATE+time '14:00',CURRENT_DATE+time '17:00','planned')`,
    [ids.day, ids.afternoon, ids.clinic, ids.doctor],
  );
});
afterAll(() => pool.end());

const sessions = () => new SessionService(pool);
const queue = () => new QueueService(pool);

const sessionCommand = (
  sessionId: string,
  command: 'open' | 'pause' | 'resume' | 'close' | 'cancel',
) => {
  const k = key();
  return sessions().command(scope, sessionId, {
    command,
    ...(command === 'cancel' ? { reason: 'Doctor unavailable' } : {}),
    idempotencyKey: k,
    correlationId: k,
  });
};

const delay = (
  command: 'declare_delay' | 'update_delay' | 'clear_delay',
  expectedVersion: number,
  minutes?: number,
) => {
  const k = key();
  return sessions().delay(scope, ids.day, {
    command,
    expectedVersion,
    idempotencyKey: k,
    correlationId: k,
    ...(minutes === undefined ? {} : { minutes }),
  });
};

async function register(sessionId: string, name: string) {
  const k = key();
  const result = await queue().registerWalkIn(scope, sessionId, {
    privateDisplayName: name,
    preferredLocale: 'fr',
    idempotencyKey: k,
    correlationId: k,
  });
  return result.entry.id;
}

function entryCommand(
  sessionId: string,
  entryId: string,
  command:
    | 'check_in'
    | 'call'
    | 'start_consultation'
    | 'complete_consultation'
    | 'cancel',
) {
  const k = key();
  return queue().command(scope, sessionId, entryId, {
    command,
    ...(command === 'cancel'
      ? { reason: 'left', cancellationSource: 'clinic' as const }
      : {}),
    idempotencyKey: k,
    correlationId: k,
  });
}

async function sessionRow(sessionId: string) {
  const row = await pool.query<{ status: string; epoch: string }>(
    `SELECT status::text AS status, eta_source_epoch::text AS epoch
       FROM consultation_sessions WHERE id=$1`,
    [sessionId],
  );
  return { status: row.rows[0]!.status, epoch: Number(row.rows[0]!.epoch) };
}

async function entryState(entryId: string) {
  return (
    await pool.query<{ state: string }>(
      `SELECT state::text AS state FROM queue_entries WHERE id=$1`,
      [entryId],
    )
  ).rows[0]!.state;
}

async function delayIntents(entryIds: string[]) {
  const rows = await pool.query<{
    queue_entry_id: string;
    intent_version: string;
    state: string;
    payload: Record<string, unknown>;
  }>(
    `SELECT queue_entry_id, intent_version::text, state::text AS state, payload
       FROM notification_outbox
      WHERE event_key='session_delayed'
      ORDER BY queue_entry_id, intent_version`,
  );
  return entryIds.map((entryId) =>
    rows.rows
      .filter((row) => row.queue_entry_id === entryId)
      .map((row) => [
        Number(row.intent_version),
        row.state,
        row.payload.delayMinutes ?? null,
      ]),
  );
}

describe('TAB-P0-16 clinic day: session lifecycle and doctor delay', () => {
  it('walks open, pause, resume, delay, blocked close, close and cancel with live entries', async () => {
    // Positive control: registration is refused only by the session state, not
    // by the fixture. The planned morning session accepts entries.
    const first = await register(ids.day, 'Patient One');
    const second = await register(ids.day, 'Patient Two');
    const third = await register(ids.day, 'Patient Three');

    await sessionCommand(ids.day, 'open');
    await entryCommand(ids.day, first, 'check_in');
    await entryCommand(ids.day, second, 'check_in');

    // Paused: reception may still check in, but must not call.
    await sessionCommand(ids.day, 'pause');
    await entryCommand(ids.day, third, 'check_in');
    await expect(entryCommand(ids.day, first, 'call')).rejects.toThrow(
      QueueConflictError,
    );
    await expect(entryCommand(ids.day, first, 'call')).rejects.toThrow(
      'while the session is paused',
    );
    expect(await entryState(first)).toBe('checked_in');
    expect(
      (
        await pool.query(
          `SELECT 1 FROM audit_events WHERE entity_id=$1 AND action LIKE '%call%'`,
          [first],
        )
      ).rowCount,
    ).toBe(0);

    await sessionCommand(ids.day, 'resume');
    const afterResume = await sessionRow(ids.day);
    expect(afterResume.status).toBe('open');

    // Doctor delay declare, update and clear each bump the ETA source epoch
    // once and keep the queue order and entry states untouched.
    const declared = await delay('declare_delay', 0, 15);
    expect(declared).toMatchObject({
      declaredDelayMinutes: 15,
      delayVersion: 1,
    });
    expect((await sessionRow(ids.day)).epoch).toBe(afterResume.epoch + 1);
    // Each checked-in entry gets one pending intent whose payload is only the
    // locale and the declared minutes: no patient name reaches the outbox.
    const live = [first, second, third];
    expect(await delayIntents(live)).toEqual(
      live.map(() => [[1, 'pending', 15]]),
    );
    const declaredRows = await pool.query<{
      payload: Record<string, unknown>;
    }>(
      `SELECT payload FROM notification_outbox WHERE event_key='session_delayed'`,
    );
    expect(declaredRows.rows.map((row) => row.payload)).toEqual(
      live.map(() => ({ locale: 'fr', delayMinutes: 15 })),
    );
    expect(JSON.stringify(declaredRows.rows)).not.toMatch(/Patient/);
    const updated = await delay('update_delay', 1, 30);
    expect(updated).toMatchObject({
      declaredDelayMinutes: 30,
      delayVersion: 2,
    });
    expect((await sessionRow(ids.day)).epoch).toBe(afterResume.epoch + 2);
    // The update supersedes the first notice with a second version.
    expect(await delayIntents(live)).toEqual(
      live.map(() => [
        [1, 'superseded', 15],
        [2, 'pending', 30],
      ]),
    );
    const cleared = await delay('clear_delay', 2);
    expect(cleared).toMatchObject({
      declaredDelayMinutes: null,
      delayVersion: 3,
    });
    expect((await sessionRow(ids.day)).epoch).toBe(afterResume.epoch + 3);
    // Clear withdraws the undelivered notice: nothing is pending and the
    // dispatcher cannot claim any delay intent of the day.
    const afterClear = await delayIntents(live);
    for (const entryIntents of afterClear) {
      expect(entryIntents.some(([, state]) => state === 'pending')).toBe(false);
      expect(entryIntents.slice(0, 2)).toEqual([
        [1, 'superseded', 15],
        [2, 'superseded', 30],
      ]);
    }
    const outbox = new NotificationOutboxRepository(pool);
    for (const row of (
      await pool.query<{ id: string }>(
        `SELECT id FROM notification_outbox WHERE event_key='session_delayed'`,
      )
    ).rows) {
      expect(
        await outbox.claimPendingIntent({
          clinicId: ids.clinic,
          intentId: row.id,
          leaseMs: 60_000,
        }),
      ).toBeNull();
    }
    expect(await Promise.all([first, second, third].map(entryState))).toEqual([
      'checked_in',
      'checked_in',
      'checked_in',
    ]);

    // A stale delay version is refused and writes nothing.
    await expect(delay('update_delay', 0, 5)).rejects.toThrow();
    expect((await sessionRow(ids.day)).epoch).toBe(afterResume.epoch + 3);
    expect(await delayIntents(live)).toEqual(afterClear);

    // Close is blocked while entries are unresolved.
    await expect(sessionCommand(ids.day, 'close')).rejects.toThrow(
      SessionConflictError,
    );
    await expect(sessionCommand(ids.day, 'close')).rejects.toThrow(
      'active queue entries remain',
    );
    expect((await sessionRow(ids.day)).status).toBe('open');

    // Resolve every entry, then close; afterwards queue commands are refused.
    await entryCommand(ids.day, first, 'call');
    await entryCommand(ids.day, first, 'start_consultation');
    await entryCommand(ids.day, first, 'complete_consultation');
    await entryCommand(ids.day, second, 'cancel');
    await entryCommand(ids.day, third, 'cancel');
    expect(await Promise.all([first, second, third].map(entryState))).toEqual([
      'completed',
      'cancelled',
      'cancelled',
    ]);
    const closed = await sessionCommand(ids.day, 'close');
    expect(closed.status).toBe('closed');
    await expect(sessionCommand(ids.day, 'resume')).rejects.toThrow(
      SessionConflictError,
    );

    // The afternoon session is cancelled with one waiting and one checked-in
    // entry: both cascade to cancelled and each gets one session_cancelled
    // intent whose payload is only the locale.
    const waiting = await register(ids.afternoon, 'Afternoon Waiting');
    const arrived = await register(ids.afternoon, 'Afternoon Arrived');
    await sessionCommand(ids.afternoon, 'open');
    await entryCommand(ids.afternoon, arrived, 'check_in');
    const cancelled = await sessionCommand(ids.afternoon, 'cancel');
    expect(cancelled.status).toBe('cancelled');
    expect(await entryState(waiting)).toBe('cancelled');
    expect(await entryState(arrived)).toBe('cancelled');
    const intents = await pool.query<{
      queue_entry_id: string;
      event_key: string;
      payload: Record<string, unknown>;
    }>(
      `SELECT queue_entry_id, event_key, payload FROM notification_outbox
        WHERE event_key='session_cancelled' ORDER BY queue_entry_id`,
    );
    expect(intents.rows.map((row) => row.queue_entry_id).sort()).toEqual(
      [waiting, arrived].sort(),
    );
    expect(JSON.stringify(intents.rows)).not.toMatch(/Afternoon|Patient/);
    // The closed morning session produced no cancellation intent.
    expect(
      (
        await pool.query(
          `SELECT 1 FROM notification_outbox WHERE queue_entry_id = ANY($1::uuid[]) AND event_key='session_cancelled'`,
          [[first, second, third]],
        )
      ).rowCount,
    ).toBe(0);
  });
});
