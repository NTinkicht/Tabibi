import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../../scripts/db/lib';
import { SPECIALTIES } from '@/modules/clinic/specialties';
import { WILAYAS } from '@/modules/clinic/wilayas';

const client = new Client({ connectionString: process.env.DATABASE_URL });
const committedMigrations = [
  '0001_platform_baseline.sql',
  '0002_clinic_scheduling_foundation.sql',
  '0003_session_operations.sql',
  '0004_walkin_queue_foundation.sql',
  '0005_queue_lifecycle.sql',
  '0006_queue_priority_order.sql',
  '0007_waiting_room_public_labels.sql',
  '0008_queue_eta_timing.sql',
  '0009_appointment_booking_foundation.sql',
  '0010_appointment_booking_constraint_validation.sql',
  '0011_appointment_lifecycle.sql',
  '0012_appointment_lifecycle_terminal_commands.sql',
  '0013_appointment_recovery.sql',
  '0014_guest_exchange_credential_foundation.sql',
  '0015_guest_status_rate_limit.sql',
  '0016_notification_outbox_foundation.sql',
  '0017_notification_dispatch_claim.sql',
  '0018_notification_dispatch_outcomes.sql',
  '0019_notification_retry_eligibility.sql',
  '0020_notification_retry_constraint_validation.sql',
  '0021_notification_retry_claim_index.sql',
  '0022_notification_preferences.sql',
  '0023_notification_suppressed_state.sql',
  '0024_notification_suppression_constraints.sql',
  '0025_notification_inbox.sql',
  '0026_notification_inbox_read_state.sql',
  '0027_public_guest_booking.sql',
  '0028_public_guest_check_in_operations.sql',
  '0029_account_owned_dependents.sql',
  '0030_dependent_booking_reference.sql',
  '0031_appointment_bulk_no_show.sql',
  '0032_doctor_global_consultation_open_guard.sql',
  '0033_doctor_global_consultation_insert_guard.sql',
  '0034_doctor_global_active_consultation_guard.sql',
  '0035_audit_queue_reorder_session_index.sql',
  '0036_staff_sessions.sql',
  '0037_clinic_closures.sql',
  '0038_consultation_types.sql',
  '0039_doctor_absences.sql',
  '0040_clinic_location.sql',
  '0041_clinic_doctor_specialties.sql',
  '0042_eta_source_epoch.sql',
  '0043_clinic_eta_prior_epoch.sql',
  '0044_eta_publication_claims.sql',
  '0045_staff_credentials.sql',
  '0046_staff_sign_in_rate_limits.sql',
  '0047_staff_invites.sql',
  '0048_guest_link_intents.sql',
  '0049_guest_link_intent_dispatch.sql',
  '0050_eta_notification_baselines.sql',
  '0051_booking_receipt_ciphertext_scrub.sql',
  '0052_doctor_clinic_departure.sql',
  '0053_notification_dead_letter_handlings.sql',
  '0054_patient_credentials.sql',
  '0055_patient_sessions.sql',
  '0056_guest_push_subscriptions.sql',
  '0057_guest_exchange_push_contact_kind.sql',
  '0058_guest_push_rate_limit_buckets.sql',
  '0059_guest_credential_revocation_reason.sql',
  '0060_patient_password_reset_tokens.sql',
  '0061_guest_credential_class.sql',
  '0062_patient_account_audit_events.sql',
  '0063_patient_saved_doctors.sql',
  '0064_clinic_queue_defer_policy.sql',
  '0065_clinic_eta_notification_policies.sql',
  '0066_staff_password_reset_tokens.sql',
  '0067_clinic_virtual_queue_join_policy.sql',
  '0068_virtual_queue_join_entries.sql',
  '0069_guest_queue_join_ticket_uses.sql',
  '0070_guest_exchange_guest_join_kind.sql',
];

beforeAll(async () => {
  await migrate();
  await client.connect();
});

afterAll(async () => {
  await client.end();
});

describe('committed migration chain', () => {
  it('applies every committed migration through the real migrator and re-runs as a no-op', async () => {
    await migrate();
    const applied = await client.query<{ name: string }>(
      'SELECT name FROM schema_migrations ORDER BY name',
    );
    expect(applied.rows.map((row) => row.name)).toEqual(committedMigrations);

    await migrate();
    const rerun = await client.query<{ count: string }>(
      'SELECT count(*)::text count FROM schema_migrations',
    );
    expect(rerun.rows[0]!.count).toBe(String(committedMigrations.length));
  });

  it('constrains clinic locations to the versioned wilaya list and never stores a commune or address without a wilaya (#686)', async () => {
    const attempt = async (
      wilaya: string | null,
      commune: string | null,
      address: string | null,
    ): Promise<string> => {
      await client.query('SAVEPOINT location_attempt');
      try {
        await client.query(
          `INSERT INTO clinics (id, tenant_key, name, wilaya_code, commune, address_line)
           VALUES ($1, $2, 'Location', $3, $4, $5)`,
          [
            randomUUID(),
            `loc-${randomUUID().slice(0, 8)}`,
            wilaya,
            commune,
            address,
          ],
        );
        await client.query('RELEASE SAVEPOINT location_attempt');
        return 'ok';
      } catch (error) {
        await client.query('ROLLBACK TO SAVEPOINT location_attempt');
        return (error as { constraint?: string }).constraint ?? 'error';
      }
    };
    await client.query('BEGIN');
    try {
      for (const wilaya of WILAYAS) {
        expect(await attempt(wilaya.code, null, null)).toBe('ok');
      }
      expect(await attempt(null, null, null)).toBe('ok');
      expect(await attempt('16', 'Bab Ezzouar', 'Rue 1')).toBe('ok');
      for (const code of ['00', '59', '1', '016', 'Alger']) {
        expect(await attempt(code, null, null)).toBe(
          'clinics_wilaya_code_known',
        );
      }
      expect(await attempt(null, 'Bab Ezzouar', null)).toBe(
        'clinics_location_requires_wilaya',
      );
      expect(await attempt(null, null, 'Rue 1')).toBe(
        'clinics_location_requires_wilaya',
      );
      expect(await attempt('16', '', null)).toBe('clinics_commune_length');
      expect(await attempt('16', ' x', null)).toBe('clinics_commune_length');
      expect(await attempt('16', 'c'.repeat(101), null)).toBe(
        'clinics_commune_length',
      );
      expect(await attempt('16', null, 'a'.repeat(201))).toBe(
        'clinics_address_line_length',
      );
    } finally {
      await client.query('ROLLBACK');
    }
  });

  it('bounds the v1 priority-change audit lookup with a valid session-scoped partial index', async () => {
    const index = await client.query<{ indexdef: string; valid: boolean }>(
      `SELECT pg_get_indexdef(i.indexrelid) AS indexdef, i.indisvalid AS valid
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
        WHERE c.relname = 'audit_events_queue_reorder_session_idx'`,
    );
    expect(index.rows).toHaveLength(1);
    expect(index.rows[0]!.valid).toBe(true);
    expect(index.rows[0]!.indexdef).toContain(
      "(metadata ->> 'sessionId'::text)",
    );
    expect(index.rows[0]!.indexdef).toContain(
      "WHERE (action = 'queue_entry.reordered'::text)",
    );

    // The service predicates (clinic, literal reorder action, sessionId text)
    // must be able to use it. Sequential scans are disabled only to prove
    // index eligibility independent of this tiny fixture table's statistics.
    await client.query('BEGIN');
    try {
      await client.query('SET LOCAL enable_seqscan = off');
      const plan = await client.query<{ 'QUERY PLAN': unknown }>(
        `EXPLAIN (FORMAT JSON)
         SELECT 1 FROM audit_events audit
          WHERE audit.clinic_id = $1::uuid
            AND audit.action = 'queue_entry.reordered'
            AND audit.metadata->>'sessionId' = $2`,
        [randomUUID(), randomUUID()],
      );
      expect(JSON.stringify(plan.rows[0]!['QUERY PLAN'])).toContain(
        'audit_events_queue_reorder_session_idx',
      );
    } finally {
      await client.query('ROLLBACK');
    }
  });

  it('exposes queue lifecycle, ETA timing, appointment-booking and notification artifacts created by later migrations', async () => {
    const artifacts = await client.query<{
      queue_order_version: string;
      reorder_receipts: string | null;
      priority_selection_idx: string | null;
      one_called_idx: string | null;
      one_consultation_idx: string | null;
      consultation_started_at: string;
      completed_at: string;
      eta_timing_idx: string | null;
      appointments: string | null;
      appointment_receipts: string | null;
      appointment_recovery_receipts: string | null;
      appointment_bulk_no_show_receipts: string | null;
      clinic_arrival_grace: string;
      guest_exchange_ids: string | null;
      guest_credentials: string | null;
      guest_status_rate_limits: string | null;
      notification_outbox: string | null;
      notification_pending_idx: string | null;
      notification_preferences: string | null;
      notification_preference_receipts: string | null;
      appointment_source_allowed: boolean;
      appointment_entity_allowed: boolean;
      patient_session_uq: string | null;
      temp_queue_source_constraint: string | null;
      temp_audit_constraint: string | null;
      retry_constraint_validated: boolean;
      retry_claim_index_definition: string;
      doctor_active_consultations: string | null;
    }>(
      `SELECT
         EXISTS (
           SELECT 1
             FROM information_schema.columns
            WHERE table_name = 'consultation_sessions'
              AND column_name = 'queue_order_version'
         )::text queue_order_version,
         to_regclass('queue_reorder_receipts')::text reorder_receipts,
         to_regclass('queue_entries_session_priority_selection_idx')::text priority_selection_idx,
         to_regclass('queue_entries_one_called_per_session_uq')::text one_called_idx,
         to_regclass('queue_entries_one_consultation_per_session_uq')::text one_consultation_idx,
         EXISTS (
           SELECT 1 FROM information_schema.columns
            WHERE table_name='queue_entries' AND column_name='in_consultation_started_at'
         )::text consultation_started_at,
         EXISTS (
           SELECT 1 FROM information_schema.columns
            WHERE table_name='queue_entries' AND column_name='completed_at'
         )::text completed_at,
         to_regclass('queue_entries_session_completed_timing_idx')::text eta_timing_idx,
         to_regclass('appointments')::text appointments,
         to_regclass('appointment_booking_receipts')::text appointment_receipts,
         to_regclass('appointment_recovery_receipts')::text appointment_recovery_receipts,
         to_regclass('appointment_bulk_no_show_receipts')::text appointment_bulk_no_show_receipts,
         EXISTS (
           SELECT 1 FROM information_schema.columns
            WHERE table_name='clinics' AND column_name='appointment_arrival_grace_minutes'
         )::text clinic_arrival_grace,
         to_regclass('guest_exchange_ids')::text guest_exchange_ids,
         to_regclass('guest_credentials')::text guest_credentials,
         to_regclass('guest_status_rate_limit_buckets')::text guest_status_rate_limits,
         to_regclass('notification_outbox')::text notification_outbox,
         to_regclass('notification_outbox_pending_target_idx')::text notification_pending_idx,
         to_regclass('notification_preferences')::text notification_preferences,
         to_regclass('notification_preference_receipts')::text notification_preference_receipts,
         (SELECT pg_get_constraintdef(oid) LIKE '%appointment%'
            FROM pg_constraint
           WHERE conname='queue_entries_source_check') AS appointment_source_allowed,
         (SELECT pg_get_constraintdef(oid) LIKE '%appointment%'
            FROM pg_constraint
           WHERE conname='audit_events_entity_type_check') AS appointment_entity_allowed,
         (SELECT conname
            FROM pg_constraint
           WHERE conname='appointments_clinic_session_patient_uq') patient_session_uq,
         (SELECT conname
            FROM pg_constraint
           WHERE conname='queue_entries_source_check_wu11_tmp') temp_queue_source_constraint,
         (SELECT conname
            FROM pg_constraint
           WHERE conname='audit_events_entity_type_check_wu11_tmp') temp_audit_constraint,
         (SELECT convalidated
            FROM pg_constraint
           WHERE conname='notification_outbox_retry_schedule_check') retry_constraint_validated,
         pg_get_indexdef(
           'notification_outbox_dispatch_claim_eligible_idx'::regclass
         ) retry_claim_index_definition,
         to_regclass('doctor_active_consultations')::text doctor_active_consultations`,
    );

    expect(artifacts.rows[0]).toEqual({
      queue_order_version: 'true',
      reorder_receipts: 'queue_reorder_receipts',
      priority_selection_idx: 'queue_entries_session_priority_selection_idx',
      one_called_idx: 'queue_entries_one_called_per_session_uq',
      one_consultation_idx: 'queue_entries_one_consultation_per_session_uq',
      consultation_started_at: 'true',
      completed_at: 'true',
      eta_timing_idx: 'queue_entries_session_completed_timing_idx',
      appointments: 'appointments',
      appointment_receipts: 'appointment_booking_receipts',
      appointment_recovery_receipts: 'appointment_recovery_receipts',
      appointment_bulk_no_show_receipts: 'appointment_bulk_no_show_receipts',
      clinic_arrival_grace: 'true',
      guest_exchange_ids: 'guest_exchange_ids',
      guest_credentials: 'guest_credentials',
      guest_status_rate_limits: 'guest_status_rate_limit_buckets',
      notification_outbox: 'notification_outbox',
      notification_pending_idx: 'notification_outbox_pending_target_idx',
      notification_preferences: 'notification_preferences',
      notification_preference_receipts: 'notification_preference_receipts',
      appointment_source_allowed: true,
      appointment_entity_allowed: true,
      patient_session_uq: 'appointments_clinic_session_patient_uq',
      temp_queue_source_constraint: null,
      temp_audit_constraint: null,
      retry_constraint_validated: true,
      retry_claim_index_definition: expect.stringContaining('next_attempt_at'),
      doctor_active_consultations: 'doctor_active_consultations',
    });
  });

  it('keeps 0010 queue lock escalation after both validation scans', async () => {
    const migration = await readFile(
      resolve(
        process.cwd(),
        'db/migrations/0010_appointment_booking_constraint_validation.sql',
      ),
      'utf8',
    );
    const queueValidate = migration.indexOf(
      'ALTER TABLE queue_entries\n  VALIDATE CONSTRAINT queue_entries_source_check_wu11_tmp;',
    );
    const auditValidate = migration.indexOf(
      'ALTER TABLE audit_events\n  VALIDATE CONSTRAINT audit_events_entity_type_check_wu11_tmp;',
    );
    const queueRename = migration.indexOf(
      'ALTER TABLE queue_entries\n  RENAME CONSTRAINT queue_entries_source_check_wu11_tmp',
    );
    const auditRename = migration.indexOf(
      'ALTER TABLE audit_events\n  RENAME CONSTRAINT audit_events_entity_type_check_wu11_tmp',
    );
    expect(queueValidate).toBeGreaterThanOrEqual(0);
    expect(auditValidate).toBeGreaterThan(queueValidate);
    expect(queueRename).toBeGreaterThan(auditValidate);
    expect(auditRename).toBeGreaterThan(queueRename);

    const writer = new Client({ connectionString: process.env.DATABASE_URL });
    const competitor = new Client({
      connectionString: process.env.DATABASE_URL,
    });
    const tryQueueWriterLock = async () => {
      await competitor.query('BEGIN');
      try {
        const result = await competitor.query(
          'LOCK TABLE queue_entries IN ROW EXCLUSIVE MODE NOWAIT',
        );
        await competitor.query('ROLLBACK');
        return result;
      } catch (error) {
        await competitor.query('ROLLBACK');
        throw error;
      }
    };
    const queueConstraint = 'queue_entries_source_check_lock_probe_tmp';
    const auditConstraint = 'audit_events_entity_type_check_lock_probe_tmp';
    await writer.connect();
    await competitor.connect();
    await client.query(
      `ALTER TABLE queue_entries
         DROP CONSTRAINT IF EXISTS ${queueConstraint}`,
    );
    await client.query(
      `ALTER TABLE queue_entries
         DROP CONSTRAINT IF EXISTS ${queueConstraint}_renamed`,
    );
    await client.query(
      `ALTER TABLE audit_events
         DROP CONSTRAINT IF EXISTS ${auditConstraint}`,
    );
    await client.query(
      `ALTER TABLE queue_entries
         ADD CONSTRAINT ${queueConstraint}
         CHECK (source IN ('walk_in', 'appointment')) NOT VALID`,
    );
    await client.query(
      `ALTER TABLE audit_events
         ADD CONSTRAINT ${auditConstraint}
         CHECK (entity_type IN (
           'clinic',
           'membership',
           'doctor',
           'schedule_template',
           'consultation_session',
           'queue_entry',
           'appointment',
           'staff_invite'
         )) NOT VALID`,
    );
    let writerInTransaction = false;
    try {
      await writer.query('BEGIN');
      writerInTransaction = true;
      await writer.query(
        `ALTER TABLE queue_entries VALIDATE CONSTRAINT ${queueConstraint}`,
      );
      await writer.query(
        `ALTER TABLE audit_events VALIDATE CONSTRAINT ${auditConstraint}`,
      );
      await expect(tryQueueWriterLock()).resolves.toMatchObject({
        command: 'LOCK',
      });

      await writer.query(
        `ALTER TABLE queue_entries
           RENAME CONSTRAINT ${queueConstraint} TO ${queueConstraint}_renamed`,
      );

      await expect(tryQueueWriterLock()).rejects.toMatchObject({
        code: '55P03',
      });
      await writer.query('ROLLBACK');
      writerInTransaction = false;
    } finally {
      if (writerInTransaction) {
        await writer.query('ROLLBACK');
      }
      await client.query(
        `ALTER TABLE queue_entries
           DROP CONSTRAINT IF EXISTS ${queueConstraint}`,
      );
      await client.query(
        `ALTER TABLE queue_entries
           DROP CONSTRAINT IF EXISTS ${queueConstraint}_renamed`,
      );
      await client.query(
        `ALTER TABLE audit_events
           DROP CONSTRAINT IF EXISTS ${auditConstraint}`,
      );
      await writer.end();
      await competitor.end();
    }
  });

  it('runs the retry claim index replacement outside a migration transaction', async () => {
    const migration = await readFile(
      resolve(
        process.cwd(),
        'db/migrations/0021_notification_retry_claim_index.sql',
      ),
      'utf8',
    );
    expect(migration.startsWith('-- tabibi:no-transaction\n')).toBe(true);
    expect(migration).toContain('CREATE INDEX CONCURRENTLY');
    expect(migration).toContain('DROP INDEX CONCURRENTLY');
  });

  it('recovers safely when an interrupted concurrent retry-index build leaves the temporary index behind', async () => {
    const migration = await readFile(
      resolve(
        process.cwd(),
        'db/migrations/0021_notification_retry_claim_index.sql',
      ),
      'utf8',
    );
    const statements = migration
      .split(';')
      .map((statement) =>
        statement.replace('-- tabibi:no-transaction', '').trim(),
      )
      .filter(Boolean);

    await client.query(
      'DROP INDEX CONCURRENTLY IF EXISTS notification_outbox_dispatch_claim_eligible_idx_wu23',
    );
    await client.query(
      `CREATE INDEX notification_outbox_dispatch_claim_eligible_idx_wu23
         ON notification_outbox (clinic_id, created_at)`,
    );

    for (const statement of statements) await client.query(statement);

    const recovered = await client.query<{
      canonical: string;
      temporary: string | null;
    }>(
      `SELECT
         pg_get_indexdef(
           'notification_outbox_dispatch_claim_eligible_idx'::regclass
         ) canonical,
         to_regclass(
           'notification_outbox_dispatch_claim_eligible_idx_wu23'
         )::text temporary`,
    );
    expect(recovered.rows[0]?.canonical).toContain('next_attempt_at');
    expect(recovered.rows[0]?.temporary).toBeNull();
  });
  it('0041: doctor_clinics.specialty_codes accepts exactly 0 to 3 unique codes of the TypeScript list', async () => {
    const user = randomUUID();
    const clinic = randomUUID();
    const doctor = randomUUID();
    await client.query('BEGIN');
    try {
      await client.query(
        `INSERT INTO users (id, auth_subject, display_name)
         VALUES ($1, $2, 'Chain Doctor')`,
        [user, `chain-0041-${user}`],
      );
      await client.query(
        `INSERT INTO clinics (id, tenant_key, name) VALUES ($1, $2, 'Chain')`,
        [clinic, `chain-0041-${clinic}`],
      );
      await client.query(
        `INSERT INTO doctor_profiles (id, user_id, display_name)
         VALUES ($1, $2, 'Dr Chain')`,
        [doctor, user],
      );
      await client.query(
        'INSERT INTO doctor_clinics (clinic_id, doctor_id) VALUES ($1, $2)',
        [clinic, doctor],
      );
      const stored = await client.query<{ specialty_codes: string[] }>(
        'SELECT specialty_codes FROM doctor_clinics WHERE clinic_id = $1',
        [clinic],
      );
      expect(stored.rows[0]!.specialty_codes).toEqual([]);

      const attempt = async (codes: unknown) => {
        await client.query('SAVEPOINT specialty_vector');
        try {
          await client.query(
            `UPDATE doctor_clinics SET specialty_codes = $2::text[]
              WHERE clinic_id = $1`,
            [clinic, codes],
          );
          await client.query('RELEASE SAVEPOINT specialty_vector');
          return 'accepted';
        } catch (error) {
          await client.query('ROLLBACK TO SAVEPOINT specialty_vector');
          return (error as { constraint?: string }).constraint ?? 'error';
        }
      };

      for (const { code } of SPECIALTIES) {
        expect(await attempt([code])).toBe('accepted');
      }
      expect(await attempt(['pediatrics', 'ent', 'dentistry'])).toBe(
        'accepted',
      );
      expect(await attempt([])).toBe('accepted');
      expect(
        await attempt(['pediatrics', 'ent', 'dentistry', 'cardiology']),
      ).toBe('doctor_clinics_specialty_codes_count');
      expect(await attempt(['pediatrics', null])).toBe(
        'doctor_clinics_specialty_codes_count',
      );
      expect(await attempt(['ent', 'ent'])).toBe(
        'doctor_clinics_specialty_codes_unique',
      );
      for (const unknown of ['astrology', 'Pediatrics', ' ent', '']) {
        expect(await attempt([unknown])).toBe(
          'doctor_clinics_specialty_codes_known',
        );
      }
    } finally {
      await client.query('ROLLBACK');
    }
  });
});
