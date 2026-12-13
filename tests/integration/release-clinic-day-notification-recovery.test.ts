import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../../scripts/db/lib';
import { GET } from '@/app/api/clinics/[clinicId]/notifications/dead-letters/route';
import { POST } from '@/app/api/clinics/[clinicId]/notifications/dead-letters/[intentId]/handled/route';
import { GuestLinkEnvelope } from '@/modules/guest-access/link-envelope';
import { GuestLinkIntentStore } from '@/modules/guest-access/link-intents';
import { NotificationDispatchService } from '@/modules/notification-domain';
import {
  createOutcomeCountingBatchRunner,
  runDispatchTick,
} from '@/modules/notification-domain/dispatch-worker';
import { NotificationOutboxRepository } from '@/modules/notification-outbox';
import { NotificationDispatchEligibilityRepository } from '@/modules/notification-outbox/dispatch-eligibility';
import { QueueService } from '@/modules/queue';
import { SessionService } from '@/modules/session';
import { closePool } from '@/platform/database/pool';
import { createStaffSessionToken } from '@/platform/http/staff-auth';

// TAB-P0-16 slice 4 (issue #1211): inside one clinic day on real PostgreSQL,
// the session_delayed intents the day produces survive a worker that dies
// holding a claim (each due intent is delivered exactly once after restart),
// and an intent whose delivery is exhausted becomes a dead letter that the
// clinic's exceptions read surfaces and a receptionist marks handled.

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 8 });
const ids = {
  clinic: randomUUID(),
  other: randomUUID(),
  receptionist: randomUUID(),
  doctorUser: randomUUID(),
  doctor: randomUUID(),
  day: randomUUID(),
};
const authSubject = 'recovery-day-reception';
const secret = 'recovery-day-staff-session-secret-at-least-32-chars';
const scope = { clinicId: ids.clinic, actorUserId: ids.receptionist };
let counter = 0;
const key = () => `recovery-day-${++counter}`;

beforeAll(async () => {
  process.env.STAFF_SESSION_SECRET = secret;
  await migrate();
});
beforeEach(async () => {
  counter = 0;
  await pool.query(`TRUNCATE notification_dead_letter_handlings,
    notification_outbox, guest_link_intents, audit_events,
    queue_command_receipts, queue_registration_receipts, queue_entries,
    patient_operational_records, session_command_receipts,
    consultation_sessions, schedule_templates, doctor_clinics, doctor_profiles,
    clinic_memberships, clinics, users CASCADE`);
  await pool.query(
    `INSERT INTO users(id,auth_subject,display_name) VALUES
    ($1,$3,'Reception'),($2,'recovery-day-doctor','Doctor')`,
    [ids.receptionist, ids.doctorUser, authSubject],
  );
  await pool.query(
    `INSERT INTO clinics(id,tenant_key,name) VALUES
    ($1,'recovery-day','Clinic'),($2,'recovery-day-other','Other')`,
    [ids.clinic, ids.other],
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
     VALUES ($1,$2,$3,CURRENT_DATE,CURRENT_DATE+time '09:00',CURRENT_DATE+time '12:00','planned')`,
    [ids.day, ids.clinic, ids.doctor],
  );
});
afterAll(async () => {
  await pool.end();
  await closePool();
});

const outbox = new NotificationOutboxRepository(pool);
const linkStore = new GuestLinkIntentStore(
  pool,
  new GuestLinkEnvelope('r'.repeat(48)),
);
const deliveryContext = {
  resolve: async (intent: { clinicId: string }) => ({
    target: {
      subjectKind: 'visit_patient' as const,
      subjectId: '00000000-0000-0000-0000-000000000001',
      channel: 'sms' as const,
    },
    preference: {
      id: '00000000-0000-0000-0000-000000000002',
      clinicId: intent.clinicId,
      subjectKind: 'visit_patient' as const,
      subjectId: '00000000-0000-0000-0000-000000000001',
      channel: 'sms' as const,
      preferenceState: 'enabled' as const,
      consentState: 'granted' as const,
      revision: 1,
      createdAt: '2026-09-11T00:00:00.000Z',
      updatedAt: '2026-09-11T00:00:00.000Z',
    },
  }),
};

type ProviderResult = { kind: 'delivered' } | { kind: 'retryable_failure' };

// A fresh worker process: its own runner over the same database. The
// provider counts every call per provider idempotency key.
function worker(
  calls: Map<string, number>,
  outcome: (k: string) => ProviderResult,
) {
  const provider = {
    dispatch: async (request: { providerIdempotencyKey: string }) => {
      const k = request.providerIdempotencyKey;
      calls.set(k, (calls.get(k) ?? 0) + 1);
      return outcome(k);
    },
  };
  const outboxRunner = createOutcomeCountingBatchRunner(
    new NotificationDispatchEligibilityRepository(pool),
    new NotificationDispatchService(
      outbox,
      provider as never,
      deliveryContext as never,
    ),
  );
  return () => runDispatchTick({ pool, outboxRunner, linkStore });
}

async function startDayWithDelay(): Promise<string[]> {
  const run = (command: 'open') => {
    const k = key();
    return new SessionService(pool).command(scope, ids.day, {
      command,
      idempotencyKey: k,
      correlationId: k,
    });
  };
  await run('open');
  const entries: string[] = [];
  for (const name of ['Amina', 'Bilal', 'Chafia']) {
    const k = key();
    const registered = await new QueueService(pool).registerWalkIn(
      scope,
      ids.day,
      {
        privateDisplayName: name,
        preferredLocale: 'fr',
        idempotencyKey: k,
        correlationId: k,
      },
    );
    const c = key();
    await new QueueService(pool).command(scope, ids.day, registered.entry.id, {
      command: 'check_in',
      idempotencyKey: c,
      correlationId: c,
    });
    entries.push(registered.entry.id);
  }
  const d = key();
  await new SessionService(pool).delay(scope, ids.day, {
    command: 'declare_delay',
    expectedVersion: 0,
    minutes: 20,
    idempotencyKey: d,
    correlationId: d,
  });
  return entries;
}

async function delayIntents() {
  const rows = await pool.query<{
    id: string;
    queue_entry_id: string;
    state: string;
    attempts: number;
  }>(
    `SELECT id, queue_entry_id, state::text AS state,
            dispatch_attempt_count AS attempts
       FROM notification_outbox
      WHERE clinic_id=$1 AND event_key='session_delayed'
      ORDER BY created_at, id`,
    [ids.clinic],
  );
  return rows.rows;
}

async function staffRequest(path: string, method = 'GET') {
  const token = await createStaffSessionToken(
    authSubject,
    new Date(Date.now() + 60_000),
  );
  return new Request(`http://localhost${path}`, {
    method,
    headers: {
      cookie: `tabibi_staff_session=${token}`,
      host: 'localhost',
      origin: 'http://localhost',
    },
  });
}

async function deadLetters(clinicId: string) {
  const response = await GET(
    await staffRequest(`/api/clinics/${clinicId}/notifications/dead-letters`),
    { params: Promise.resolve({ clinicId }) },
  );
  return {
    status: response.status,
    body: (await response.json()) as {
      deadLetters?: Array<Record<string, unknown>>;
    },
  };
}

describe('TAB-P0-16 clinic day: worker restart and dead letter (real PostgreSQL)', () => {
  it('delivers each due delay notice exactly once after a worker dies holding a claim', async () => {
    const entries = await startDayWithDelay();
    const intents = await delayIntents();
    expect(intents.map((i) => i.queue_entry_id).sort()).toEqual(
      [...entries].sort(),
    );
    expect(intents.every((i) => i.state === 'pending')).toBe(true);

    // Worker 1 claims the first intent and dies before recording an outcome.
    const crashed = intents[0]!;
    const claim = await outbox.claimPendingIntent({
      clinicId: ids.clinic,
      intentId: crashed.id,
      leaseMs: 60_000,
    });
    expect(claim).not.toBeNull();

    // Worker 2 starts while the lease is live: it delivers the other two and
    // never touches the claimed intent.
    const calls = new Map<string, number>();
    const restarted = worker(calls, () => ({ kind: 'delivered' }));
    expect(await restarted()).toMatchObject({ delivered: 2, errors: 0 });
    expect([...calls.values()]).toEqual([1, 1]);
    let states = new Map((await delayIntents()).map((i) => [i.id, i]));
    expect(states.get(crashed.id)).toMatchObject({ state: 'pending' });

    // The dead worker's lease expires: the next tick recovers the claim into
    // a backed-off retry instead of delivering at once.
    await pool.query(
      `UPDATE notification_outbox
          SET dispatch_claimed_at = dispatch_claimed_at - interval '2 minutes',
              dispatch_claim_expires_at = dispatch_claimed_at - interval '1 minute'
        WHERE id=$1`,
      [crashed.id],
    );
    expect(await restarted()).toMatchObject({ delivered: 0 });
    states = new Map((await delayIntents()).map((i) => [i.id, i]));
    expect(states.get(crashed.id)).toMatchObject({
      state: 'unknown',
      attempts: 1,
    });
    expect(calls.size).toBe(2);

    // After the backoff the recovered intent is delivered once; further
    // ticks deliver nothing more and every notice was sent exactly once.
    await pool.query(
      `UPDATE notification_outbox SET next_attempt_at = now() WHERE id=$1`,
      [crashed.id],
    );
    expect(await restarted()).toMatchObject({ delivered: 1 });
    expect(await restarted()).toMatchObject({ delivered: 0 });
    expect(calls.size).toBe(3);
    expect([...calls.values()]).toEqual([1, 1, 1]);
    expect((await delayIntents()).map((i) => i.state)).toEqual([
      'delivered',
      'delivered',
      'delivered',
    ]);
  });

  it('surfaces an exhausted delay notice on the clinic exceptions read and marks it handled', async () => {
    await startDayWithDelay();
    const intents = await delayIntents();
    // Delivery of these notices gets a single attempt in this day.
    await pool.query(
      `UPDATE notification_outbox SET dispatch_max_attempts=1
        WHERE clinic_id=$1 AND event_key='session_delayed'`,
      [ids.clinic],
    );

    const calls = new Map<string, number>();
    // The provider fails the second notice it is asked to deliver.
    const tick = worker(calls, () =>
      calls.size === 2 ? { kind: 'retryable_failure' } : { kind: 'delivered' },
    );
    await tick();
    await tick();
    const after = await delayIntents();
    expect(after.filter((i) => i.state === 'delivered')).toHaveLength(2);
    const failedRow = after.find((i) => i.state !== 'delivered')!;
    expect(failedRow).toMatchObject({ state: 'dead_letter', attempts: 1 });
    expect(intents.map((i) => i.id)).toContain(failedRow.id);
    expect(calls.size).toBe(3);
    expect([...calls.values()]).toEqual([1, 1, 1]);

    // The clinic's exceptions read lists exactly that dead letter with its
    // minimal shape; the other clinic's read lists nothing of it.
    const listed = await deadLetters(ids.clinic);
    expect(listed.status).toBe(200);
    expect(listed.body.deadLetters!.map((d) => d.intentId)).toEqual([
      failedRow.id,
    ]);
    const serialized = JSON.stringify(listed.body);
    for (const name of ['Amina', 'Bilal', 'Chafia'])
      expect(serialized).not.toContain(name);
    expect(serialized).not.toContain(failedRow.queue_entry_id);
    expect((await deadLetters(ids.other)).status).toBe(403);

    // A receptionist marks it handled; it leaves the list for good.
    const handled = await POST(
      await staffRequest(
        `/api/clinics/${ids.clinic}/notifications/dead-letters/${failedRow.id}/handled`,
        'POST',
      ),
      {
        params: Promise.resolve({
          clinicId: ids.clinic,
          intentId: failedRow.id,
        }),
      },
    );
    expect(handled.status).toBe(200);
    expect((await deadLetters(ids.clinic)).body.deadLetters).toEqual([]);
    expect(await tick()).toMatchObject({ delivered: 0 });
    expect(calls.size).toBe(3);
  });
});
