import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../../scripts/db/lib';
import { QueueConflictError, QueueService } from '@/modules/queue';
import {
  ETA_MAX_MULTIPLIER,
  ETA_MIN_MULTIPLIER,
} from '@/modules/queue-eta-estimator';
import { ReceptionistDashboardService } from '@/modules/receptionist-dashboard';
import { SessionService } from '@/modules/session';

// TAB-P0-16 (issue #1207): inside one two-clinic day on real PostgreSQL, every
// committed mutation bumps the clinic's session eta_source_epoch exactly once
// and moves the receptionist ETA of every live entry to the exact expected
// range with a new revision. The other clinic's epoch and ETA never move, and
// a refused mutation moves nothing.

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 6 });
const clinicIds = (tenant: string) => ({
  tenant,
  clinic: randomUUID(),
  receptionist: randomUUID(),
  doctorUser: randomUUID(),
  doctor: randomUUID(),
  session: randomUUID(),
});
const a = clinicIds('eta-day-a');
const b = clinicIds('eta-day-b');
type Clinic = typeof a;
const scopeOf = (c: Clinic) => ({
  clinicId: c.clinic,
  actorUserId: c.receptionist,
});
let counter = 0;
const key = () => `eta-day-${++counter}`;

beforeAll(migrate);
beforeEach(async () => {
  counter = 0;
  await pool.query(`TRUNCATE notification_outbox, audit_events,
    queue_command_receipts, queue_registration_receipts, queue_entries,
    patient_operational_records, session_command_receipts,
    consultation_sessions, schedule_templates, doctor_clinics, doctor_profiles,
    clinic_memberships, clinics, users CASCADE`);
  for (const c of [a, b]) {
    await pool.query(
      `INSERT INTO users(id,auth_subject,display_name) VALUES
       ($1,$3||'-reception','Reception'),($2,$3||'-doctor','Doctor')`,
      [c.receptionist, c.doctorUser, c.tenant],
    );
    await pool.query(
      `INSERT INTO clinics(id,tenant_key,name) VALUES ($1,$2,'Clinic')`,
      [c.clinic, c.tenant],
    );
    await pool.query(
      `INSERT INTO clinic_memberships(clinic_id,user_id,role) VALUES ($1,$2,'receptionist')`,
      [c.clinic, c.receptionist],
    );
    await pool.query(
      `INSERT INTO doctor_profiles(id,user_id,display_name) VALUES($1,$2,'Doctor')`,
      [c.doctor, c.doctorUser],
    );
    await pool.query(
      `INSERT INTO doctor_clinics(clinic_id,doctor_id) VALUES($1,$2)`,
      [c.clinic, c.doctor],
    );
    await pool.query(
      `INSERT INTO consultation_sessions(id,clinic_id,doctor_id,service_date,starts_at,ends_at,status)
       VALUES ($1,$2,$3,CURRENT_DATE,CURRENT_DATE+time '00:00',CURRENT_DATE+time '23:59','planned')`,
      [c.session, c.clinic, c.doctor],
    );
  }
});
afterAll(() => pool.end());

const sessions = () => new SessionService(pool);
const queue = () => new QueueService(pool);
const dashboard = () => new ReceptionistDashboardService(pool);

function sessionCommand(c: Clinic, command: 'open' | 'pause' | 'resume') {
  const k = key();
  return sessions().command(scopeOf(c), c.session, {
    command,
    idempotencyKey: k,
    correlationId: k,
  });
}

function delay(
  c: Clinic,
  command: 'declare_delay' | 'clear_delay',
  expectedVersion: number,
  minutes?: number,
) {
  const k = key();
  return sessions().delay(scopeOf(c), c.session, {
    command,
    expectedVersion,
    idempotencyKey: k,
    correlationId: k,
    ...(minutes === undefined ? {} : { minutes }),
  });
}

async function register(c: Clinic, name: string) {
  const k = key();
  const result = await queue().registerWalkIn(scopeOf(c), c.session, {
    privateDisplayName: name,
    preferredLocale: 'fr',
    idempotencyKey: k,
    correlationId: k,
  });
  return result.entry.id;
}

function entryCommand(
  c: Clinic,
  entryId: string,
  command:
    | 'check_in'
    | 'call'
    | 'start_consultation'
    | 'complete_consultation'
    | 'no_show',
) {
  const k = key();
  return queue().command(scopeOf(c), c.session, entryId, {
    command,
    ...(command === 'no_show' ? { reason: 'Did not answer the call' } : {}),
    idempotencyKey: k,
    correlationId: k,
  });
}

async function epochOf(c: Clinic) {
  const row = await pool.query<{ epoch: string }>(
    `SELECT eta_source_epoch::text AS epoch FROM consultation_sessions WHERE id=$1`,
    [c.session],
  );
  return Number(row.rows[0]!.epoch);
}

type EtaView = Record<
  string,
  {
    state: string;
    eta: { ahead: number; min: number; max: number; revision: string } | null;
  }
>;

async function etaView(c: Clinic): Promise<EtaView> {
  const snapshot = await dashboard().getSnapshot(scopeOf(c), c.session);
  return Object.fromEntries(
    snapshot.entries.map((entry) => [
      entry.privateDisplayName,
      {
        state: entry.state,
        eta: entry.eta && {
          ahead: entry.eta.patientsAhead,
          min: entry.eta.minWaitMinutes,
          max: entry.eta.maxWaitMinutes,
          revision: entry.eta.revision,
        },
      },
    ]),
  );
}

// Every estimate in this synthetic day comes from the same consultation
// estimate (no history yet); it is read once and asserted to stay constant.
let consultationMinutes = 0;
const range = (ahead: number, delayMinutes = 0) => ({
  ahead,
  min: Math.round(
    delayMinutes + ahead * consultationMinutes * ETA_MIN_MULTIPLIER,
  ),
  max: Math.round(
    delayMinutes + ahead * consultationMinutes * ETA_MAX_MULTIPLIER,
  ),
});

function expectEtas(
  view: EtaView,
  expected: Record<string, ReturnType<typeof range> | null>,
) {
  expect(Object.keys(view).sort()).toEqual(Object.keys(expected).sort());
  for (const [name, eta] of Object.entries(expected)) {
    if (eta === null) expect(view[name]!.eta, name).toBeNull();
    else
      expect(view[name]!.eta, name).toMatchObject({
        ahead: eta.ahead,
        min: eta.min,
        max: eta.max,
      });
  }
}

const revisions = (view: EtaView) =>
  Object.fromEntries(
    Object.entries(view).map(([name, row]) => [
      name,
      row.eta?.revision ?? null,
    ]),
  );

describe('TAB-P0-16 clinic day: ETA after each committed mutation (real PostgreSQL)', () => {
  it('bumps the epoch once and republishes the exact ETA after every committed mutation, never in the other clinic', async () => {
    await sessionCommand(a, 'open');
    await sessionCommand(b, 'open');
    const bOnly = await register(b, 'B-Walk');
    await entryCommand(b, bOnly, 'check_in');
    const bEpoch = await epochOf(b);
    const bView = await etaView(b);
    expect(bView['B-Walk']!.eta).not.toBeNull();

    let epoch = await epochOf(a);
    let previous: EtaView = await etaView(a);
    // One committed clinic A mutation: exactly one epoch bump, the expected
    // ETA for every entry, a new revision for every changed range, and clinic B
    // untouched.
    async function committed(
      mutation: () => Promise<unknown>,
      expected: Record<string, ReturnType<typeof range> | null>,
    ) {
      await mutation();
      const next = await epochOf(a);
      expect(next).toBe(epoch + 1);
      epoch = next;
      const view = await etaView(a);
      expectEtas(view, expected);
      // A changed ETA range never reuses the revision it replaces.
      for (const [name, row] of Object.entries(view)) {
        const before = previous[name]?.eta;
        if (!row.eta || !before) continue;
        if (row.eta.min !== before.min || row.eta.max !== before.max)
          expect(row.eta.revision, name).not.toBe(before.revision);
      }
      previous = view;
      expect(await epochOf(b)).toBe(bEpoch);
      expect(await etaView(b)).toEqual(bView);
    }

    const first = await register(a, 'A-First');
    const snapshot = await dashboard().getSnapshot(scopeOf(a), a.session);
    consultationMinutes =
      snapshot.entries[0]!.eta!.estimatedConsultationMinutes;
    expect(consultationMinutes).toBeGreaterThan(0);
    epoch = await epochOf(a);
    previous = await etaView(a);
    expectEtas(previous, { 'A-First': range(0) });

    let second = '';
    let third = '';
    await committed(async () => (second = await register(a, 'A-Second')), {
      'A-First': range(0),
      'A-Second': range(1),
    });
    await committed(async () => (third = await register(a, 'A-Third')), {
      'A-First': range(0),
      'A-Second': range(1),
      'A-Third': range(2),
    });
    await committed(() => entryCommand(a, first, 'check_in'), {
      'A-First': range(0),
      'A-Second': range(1),
      'A-Third': range(2),
    });
    await committed(() => entryCommand(a, second, 'check_in'), {
      'A-First': range(0),
      'A-Second': range(1),
      'A-Third': range(2),
    });
    await committed(() => entryCommand(a, third, 'check_in'), {
      'A-First': range(0),
      'A-Second': range(1),
      'A-Third': range(2),
    });
    await committed(() => entryCommand(a, first, 'call'), {
      'A-First': range(0),
      'A-Second': range(1),
      'A-Third': range(2),
    });
    await committed(() => entryCommand(a, first, 'start_consultation'), {
      'A-First': range(0),
      'A-Second': range(1),
      'A-Third': range(2),
    });
    await committed(() => delay(a, 'declare_delay', 0, 20), {
      'A-First': range(0, 20),
      'A-Second': range(1, 20),
      'A-Third': range(2, 20),
    });
    await committed(() => entryCommand(a, first, 'complete_consultation'), {
      'A-First': null,
      'A-Second': range(0, 20),
      'A-Third': range(1, 20),
    });
    await committed(() => entryCommand(a, second, 'call'), {
      'A-First': null,
      'A-Second': range(0, 20),
      'A-Third': range(1, 20),
    });
    await committed(() => entryCommand(a, second, 'no_show'), {
      'A-First': null,
      'A-Second': null,
      'A-Third': range(0, 20),
    });
    await committed(() => delay(a, 'clear_delay', 1), {
      'A-First': null,
      'A-Second': null,
      'A-Third': range(0),
    });

    // A paused session publishes no ETA for any entry; resuming restores it.
    await committed(() => sessionCommand(a, 'pause'), {
      'A-First': null,
      'A-Second': null,
      'A-Third': null,
    });
    await committed(() => sessionCommand(a, 'resume'), {
      'A-First': null,
      'A-Second': null,
      'A-Third': range(0),
    });
  });

  it('moves neither the epoch nor any ETA for a refused mutation, and commits the same command from the legal state', async () => {
    await sessionCommand(a, 'open');
    const first = await register(a, 'A-First');
    const second = await register(a, 'A-Second');
    await entryCommand(a, first, 'check_in');
    await entryCommand(a, second, 'check_in');
    consultationMinutes = (await dashboard().getSnapshot(scopeOf(a), a.session))
      .entries[0]!.eta!.estimatedConsultationMinutes;
    const epoch = await epochOf(a);
    const view = await etaView(a);
    expectEtas(view, { 'A-First': range(0), 'A-Second': range(1) });
    const before = revisions(view);
    expect(view['A-First']!.eta).not.toBeNull();
    expect(view['A-Second']!.eta).not.toBeNull();

    // start_consultation is illegal from checked_in (only from called).
    await expect(
      entryCommand(a, first, 'start_consultation'),
    ).rejects.toBeInstanceOf(QueueConflictError);
    // Clinic B's receptionist cannot move clinic A's entry.
    await sessionCommand(b, 'open');
    const crossKey = key();
    await expect(
      queue().command(scopeOf(b), a.session, first, {
        command: 'call',
        idempotencyKey: crossKey,
        correlationId: crossKey,
      }),
    ).rejects.toBeInstanceOf(QueueConflictError);
    expect(await epochOf(a)).toBe(epoch);
    expect(await etaView(a)).toEqual(view);

    // Positive control: the same commands from the legal state and scope commit
    // and each moves the epoch exactly once.
    await entryCommand(a, first, 'call');
    expect(await epochOf(a)).toBe(epoch + 1);
    await entryCommand(a, first, 'start_consultation');
    expect(await epochOf(a)).toBe(epoch + 2);
    const after = await etaView(a);
    expect(after['A-First']!.state).toBe('in_consultation');
    expectEtas(after, { 'A-First': range(0), 'A-Second': range(1) });
    for (const name of ['A-First', 'A-Second'])
      expect(revisions(after)[name], name).not.toBe(before[name]);
  });
});
