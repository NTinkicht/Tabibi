import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../../scripts/db/lib';
import { SessionConflictError, SessionService } from '@/modules/session';
import {
  SESSION_COMMANDS,
  SESSION_STATUSES,
  applySessionCommand,
  isTerminalSessionStatus,
  type SessionCommand,
  type SessionStatus,
} from '@/modules/session/lifecycle-contract';

// TAB-P0-05: real-PostgreSQL proof of the session status x session command
// matrix (applySessionCommand) enforced by SessionService.command. Closed and
// cancelled sessions are terminal and refuse every command; each refusal
// writes nothing and each allowed cell is its own positive control.
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const ids = {
  clinic: randomUUID(),
  admin: randomUUID(),
  doctorUser: randomUUID(),
  doctor: randomUUID(),
  session: randomUUID(),
};
const scope = { clinicId: ids.clinic, actorUserId: ids.admin };

beforeAll(migrate);
beforeEach(async () => {
  await pool.query(`TRUNCATE audit_events, session_command_receipts,
    queue_command_receipts, queue_registration_receipts, queue_entries,
    patient_operational_records, consultation_sessions, schedule_templates,
    doctor_clinics, doctor_profiles, clinic_memberships, clinics, users CASCADE`);
  await pool.query(
    `INSERT INTO users(id,auth_subject,display_name) VALUES
    ($1,'scg-admin','Admin'),($2,'scg-doctor','Doctor')`,
    [ids.admin, ids.doctorUser],
  );
  await pool.query(
    `INSERT INTO clinics(id,tenant_key,name) VALUES($1,'scg-clinic','Clinic')`,
    [ids.clinic],
  );
  await pool.query(
    `INSERT INTO clinic_memberships(clinic_id,user_id,role) VALUES($1,$2,'clinic_admin')`,
    [ids.clinic, ids.admin],
  );
  await pool.query(
    `INSERT INTO doctor_profiles(id,user_id,display_name) VALUES($1,$2,'Doctor')`,
    [ids.doctor, ids.doctorUser],
  );
  await pool.query(
    `INSERT INTO doctor_clinics(clinic_id,doctor_id) VALUES($1,$2)`,
    [ids.clinic, ids.doctor],
  );
});
afterAll(() => pool.end());

async function seed(status: SessionStatus) {
  await pool.query(
    `INSERT INTO consultation_sessions(id,clinic_id,doctor_id,service_date,starts_at,ends_at,status)
     VALUES($1,$2,$3,CURRENT_DATE,CURRENT_DATE+time '09:00',CURRENT_DATE+time '12:00',$4)`,
    [ids.session, ids.clinic, ids.doctor, status],
  );
}

function run(command: SessionCommand, key: string) {
  return new SessionService(pool).command(scope, ids.session, {
    command,
    reason: command === 'cancel' ? 'gate test' : undefined,
    idempotencyKey: key,
    correlationId: `corr-${key}`,
  });
}

async function snapshot() {
  const [session, audit, receipts] = await Promise.all([
    pool.query(`SELECT status FROM consultation_sessions WHERE id=$1`, [
      ids.session,
    ]),
    pool.query(`SELECT count(*)::int AS count FROM audit_events`),
    pool.query(`SELECT count(*)::int AS count FROM session_command_receipts`),
  ]);
  return {
    status: session.rows[0].status as string,
    audit: audit.rows[0].count as number,
    receipts: receipts.rows[0].count as number,
  };
}

describe('session status x session command gate (real PostgreSQL)', () => {
  it('covers every session command and status, with terminal rows empty', () => {
    expect(SESSION_COMMANDS).toHaveLength(5);
    expect(SESSION_STATUSES).toHaveLength(5);
    for (const status of SESSION_STATUSES.filter(isTerminalSessionStatus)) {
      expect(status === 'closed' || status === 'cancelled').toBe(true);
      for (const command of SESSION_COMMANDS)
        expect(applySessionCommand(command, status)).toBeNull();
    }
  });

  for (const status of SESSION_STATUSES) {
    for (const command of SESSION_COMMANDS) {
      const target = applySessionCommand(command, status);
      it(`${status} session + ${command}: ${target ? `allowed -> ${target}` : 'refused'}`, async () => {
        await seed(status);
        const before = await snapshot();
        const key = `gate-${status}-${command}`;
        if (target) {
          const result = await run(command, key);
          expect(result.status).toBe(target);
          expect(await snapshot()).toEqual({
            status: target,
            audit: before.audit + 1,
            receipts: before.receipts + 1,
          });
          return;
        }
        await expect(run(command, key)).rejects.toBeInstanceOf(
          SessionConflictError,
        );
        expect(await snapshot()).toEqual(before);
        // A refusal stores no receipt, so the same key is refused again
        // rather than replayed.
        await expect(run(command, key)).rejects.toBeInstanceOf(
          SessionConflictError,
        );
        expect(await snapshot()).toEqual(before);
      });
    }
  }
});
