import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../../scripts/db/lib';
import { GuestAccessService } from '@/modules/guest-access';
import { PublicAvailabilitySelectionService } from '@/modules/public-availability-selection';
import {
  PublicGuestBookingRejectedError,
  PublicGuestBookingService,
  PublicGuestBookingValidationError,
  scrubExpiredBookingReceipts,
} from '@/modules/public-guest-booking';

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 8 });
const selectionSecret =
  'wu59-selection-secret-that-is-deliberately-long-enough';

beforeAll(async () => migrate());
beforeEach(async () => {
  await pool.query(`TRUNCATE public_guest_booking_receipts, guest_credentials, guest_exchange_ids,
    audit_events, queue_reorder_receipts, queue_command_receipts, queue_registration_receipts,
    appointments, appointment_booking_receipts, queue_entries, patient_operational_records,
    session_command_receipts, consultation_sessions, schedule_templates,
    doctor_clinics, doctor_profiles, clinic_memberships, clinics, users CASCADE`);
});
afterAll(async () => pool.end());

async function seed(now: Date) {
  const clinicId = randomUUID();
  const doctorId = randomUUID();
  const doctorUserId = randomUUID();
  const sessionId = randomUUID();
  const startsAt = '2099-03-01T08:00:00.000Z';
  const endsAt = '2099-03-01T09:00:00.000Z';
  await pool.query(
    `INSERT INTO users (id, auth_subject, display_name) VALUES ($1, $2, 'Private Doctor')`,
    [doctorUserId, `wu59-doctor-${doctorUserId}`],
  );
  await pool.query(
    `INSERT INTO clinics (id, tenant_key, name, status) VALUES ($1, $2, 'Private Clinic', 'active')`,
    [clinicId, `wu59-clinic-${clinicId}`],
  );
  await pool.query(
    `INSERT INTO doctor_profiles (id, user_id, display_name) VALUES ($1, $2, 'Private Doctor')`,
    [doctorId, doctorUserId],
  );
  await pool.query(
    `INSERT INTO doctor_clinics (clinic_id, doctor_id) VALUES ($1, $2)`,
    [clinicId, doctorId],
  );
  await pool.query(
    `INSERT INTO consultation_sessions
       (id, clinic_id, doctor_id, service_date, starts_at, ends_at, status)
     VALUES ($1, $2, $3, '2099-03-01', $4, $5, 'planned')`,
    [sessionId, clinicId, doctorId, startsAt, endsAt],
  );
  const selections = new PublicAvailabilitySelectionService(
    pool,
    selectionSecret,
    () => now,
    60_000,
  );
  const reference = await selections.issue({
    clinicId,
    doctorId,
    sessionId,
    startsAt,
    endsAt,
  });
  if (!reference) throw new Error('selection reference not issued');
  return {
    clinicId,
    doctorId,
    sessionId,
    startsAt,
    endsAt,
    selections,
    reference,
  };
}

function input(reference: string, idempotencyKey = 'guest-booking-1') {
  return {
    selectionReference: reference,
    privateDisplayName: 'Private Guest Name',
    contactPhone: '+213555010101',
    contactEmail: 'Guest@Example.COM',
    preferredLocale: 'fr' as const,
    contactPreference: 'phone' as const,
    idempotencyKey,
    correlationId: 'public-correlation-1',
  };
}

async function counts() {
  const result = await pool.query<Record<string, string>>(`SELECT
    (SELECT count(*)::text FROM public_guest_booking_receipts) receipts,
    (SELECT count(*)::text FROM patient_operational_records) patients,
    (SELECT count(*)::text FROM appointments) appointments,
    (SELECT count(*)::text FROM queue_entries) entries,
    (SELECT count(*)::text FROM guest_credentials) credentials,
    (SELECT count(*)::text FROM audit_events) audits`);
  return result.rows[0];
}

const zeroCounts = {
  receipts: '0',
  patients: '0',
  appointments: '0',
  entries: '0',
  credentials: '0',
  audits: '0',
};

describe('public guest booking transaction', () => {
  it('creates one privacy-safe booking and replays the same usable capability', async () => {
    const now = new Date('2099-02-01T00:00:00.000Z');
    const seeded = await seed(now);
    const service = new PublicGuestBookingService(
      pool,
      seeded.selections,
      () => now,
    );
    const result = await service.book(input(seeded.reference));

    expect(result).toMatchObject({
      serviceDate: '2099-03-01',
      startsAt: seeded.startsAt,
      endsAt: seeded.endsAt,
    });
    expect(result.queueLabel).toMatch(/^W-[A-F0-9]{10}$/);
    expect(result.guestBearer.split('.')).toHaveLength(3);
    expect(await counts()).toEqual({
      receipts: '1',
      patients: '1',
      appointments: '1',
      entries: '1',
      credentials: '1',
      audits: '1',
    });

    const serialized = JSON.stringify(result);
    for (const forbidden of [
      seeded.clinicId,
      seeded.doctorId,
      seeded.sessionId,
      'Private Guest Name',
      '+213555010101',
      'guest@example.com',
    ]) {
      expect(serialized).not.toContain(forbidden);
    }

    const target = await new GuestAccessService(pool).authorize(
      result.guestBearer,
      undefined,
      now,
    );
    expect(target).toMatchObject({
      clinicId: seeded.clinicId,
      sessionId: seeded.sessionId,
    });

    const audit = await pool.query<{
      action: string;
      actor_user_id: string | null;
      metadata: Record<string, unknown>;
    }>(
      `SELECT action, actor_user_id, metadata
         FROM audit_events
        WHERE clinic_id = $1`,
      [seeded.clinicId],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({
      action: 'public_guest_appointment_booked',
      actor_user_id: null,
    });
    expect(audit.rows[0]?.metadata).toMatchObject({ source: 'guest_public' });
    const auditSerialized = JSON.stringify(audit.rows[0]?.metadata);
    for (const forbidden of [
      'Private Guest Name',
      '+213555010101',
      'guest@example.com',
      seeded.doctorId,
      seeded.sessionId,
    ]) {
      expect(auditSerialized).not.toContain(forbidden);
    }

    expect(await service.book(input(seeded.reference))).toEqual(result);
    expect(await counts()).toEqual({
      receipts: '1',
      patients: '1',
      appointments: '1',
      entries: '1',
      credentials: '1',
      audits: '1',
    });

    await expect(
      service.book({
        ...input(seeded.reference),
        privateDisplayName: 'Changed Guest',
      }),
    ).rejects.toBeInstanceOf(PublicGuestBookingRejectedError);
    expect(await counts()).toEqual({
      receipts: '1',
      patients: '1',
      appointments: '1',
      entries: '1',
      credentials: '1',
      audits: '1',
    });
  });

  it('rejects swapping two genuine encrypted replay receipts between bookings', async () => {
    const now = new Date('2099-02-01T00:00:00.000Z');
    const seeded = await seed(now);
    const service = new PublicGuestBookingService(
      pool,
      seeded.selections,
      () => now,
    );
    const firstRequest = input(seeded.reference, 'receipt-swap-A');
    const secondRequest = input(seeded.reference, 'receipt-swap-B');
    const first = await service.book(firstRequest);
    const second = await service.book(secondRequest);
    expect(first.guestBearer).not.toBe(second.guestBearer);

    const receipts = await pool.query<{
      idempotency_key: string;
      credential_id: string;
      access_ciphertext: string;
    }>(
      `SELECT idempotency_key, credential_id::text, access_ciphertext
         FROM public_guest_booking_receipts
        WHERE clinic_id = $1
          AND idempotency_key IN ($2, $3)
        ORDER BY idempotency_key`,
      [
        seeded.clinicId,
        firstRequest.idempotencyKey,
        secondRequest.idempotencyKey,
      ],
    );
    expect(receipts.rows).toHaveLength(2);
    const [originalA, originalB] = receipts.rows;
    if (!originalA || !originalB) throw new Error('receipts missing');
    expect(originalA.credential_id).not.toBe(originalB.credential_id);
    // Both ciphertext envelopes remain authentic under legacy v1 GCM.
    // The receipt-linked credential ID must still reject a swapped bearer.
    await pool.query(
      `UPDATE public_guest_booking_receipts
          SET access_ciphertext = CASE idempotency_key
             WHEN $2 THEN $4
             WHEN $3 THEN $5
             ELSE access_ciphertext END
        WHERE clinic_id = $1
          AND idempotency_key IN ($2, $3)`,
      [
        seeded.clinicId,
        firstRequest.idempotencyKey,
        secondRequest.idempotencyKey,
        originalB.access_ciphertext,
        originalA.access_ciphertext,
      ],
    );

    await expect(service.book(firstRequest)).rejects.toBeInstanceOf(
      PublicGuestBookingRejectedError,
    );
    await expect(service.book(secondRequest)).rejects.toBeInstanceOf(
      PublicGuestBookingRejectedError,
    );
    expect(await counts()).toEqual({
      receipts: '2',
      patients: '2',
      appointments: '2',
      entries: '2',
      credentials: '2',
      audits: '2',
    });

    // Restoring each matching encrypted receipt preserves identical-retry
    // convergence without migrating or invalidating existing v1 ciphertext.
    await pool.query(
      `UPDATE public_guest_booking_receipts
          SET access_ciphertext = CASE idempotency_key
             WHEN $2 THEN $4
             WHEN $3 THEN $5
             ELSE access_ciphertext END
        WHERE clinic_id = $1
          AND idempotency_key IN ($2, $3)`,
      [
        seeded.clinicId,
        firstRequest.idempotencyKey,
        secondRequest.idempotencyKey,
        originalA.access_ciphertext,
        originalB.access_ciphertext,
      ],
    );
    expect(await service.book(firstRequest)).toEqual(first);
    expect(await service.book(secondRequest)).toEqual(second);
    expect(await counts()).toEqual({
      receipts: '2',
      patients: '2',
      appointments: '2',
      entries: '2',
      credentials: '2',
      audits: '2',
    });
  });

  it('fails closed before mutation for malformed, tampered, expired, and stale selections', async () => {
    const now = new Date('2099-02-01T00:00:00.000Z');
    const seeded = await seed(now);
    const service = new PublicGuestBookingService(
      pool,
      seeded.selections,
      () => now,
    );

    await expect(
      service.book(input('not-a-selection-reference', 'malformed')),
    ).rejects.toBeInstanceOf(PublicGuestBookingRejectedError);
    expect(await counts()).toEqual(zeroCounts);

    const [version, iv, ciphertext, tag] = seeded.reference.split('.');
    if (!version || !iv || !ciphertext || !tag) {
      throw new Error('selection reference has an unexpected format');
    }
    const tamperedCiphertext = `${ciphertext[0] === 'A' ? 'B' : 'A'}${ciphertext.slice(1)}`;
    const tampered = [version, iv, tamperedCiphertext, tag].join('.');
    await expect(
      service.book(input(tampered, 'tampered')),
    ).rejects.toBeInstanceOf(PublicGuestBookingRejectedError);
    expect(await counts()).toEqual(zeroCounts);

    const expiredNow = new Date(now.getTime() + 120_000);
    const expiredSelections = new PublicAvailabilitySelectionService(
      pool,
      selectionSecret,
      () => expiredNow,
      60_000,
    );
    const expiredService = new PublicGuestBookingService(
      pool,
      expiredSelections,
      () => expiredNow,
    );
    await expect(
      expiredService.book(input(seeded.reference, 'expired')),
    ).rejects.toBeInstanceOf(PublicGuestBookingRejectedError);
    expect(await counts()).toEqual(zeroCounts);

    await pool.query(
      `UPDATE consultation_sessions
          SET starts_at = starts_at + interval '5 minutes',
              ends_at = ends_at + interval '5 minutes'
        WHERE id = $1 AND clinic_id = $2`,
      [seeded.sessionId, seeded.clinicId],
    );
    await expect(
      service.book(input(seeded.reference, 'window-drift')),
    ).rejects.toBeInstanceOf(PublicGuestBookingRejectedError);
    expect(await counts()).toEqual(zeroCounts);
  });

  it('fails closed for inactive clinic, terminal session, and doctor-clinic association drift', async () => {
    const now = new Date('2099-02-01T00:00:00.000Z');

    const inactive = await seed(now);
    await pool.query(`UPDATE clinics SET status = 'inactive' WHERE id = $1`, [
      inactive.clinicId,
    ]);
    await expect(
      new PublicGuestBookingService(pool, inactive.selections, () => now).book(
        input(inactive.reference, 'inactive-clinic'),
      ),
    ).rejects.toBeInstanceOf(PublicGuestBookingRejectedError);
    expect(await counts()).toEqual(zeroCounts);

    const terminal = await seed(now);
    await pool.query(
      `UPDATE consultation_sessions SET status = 'closed' WHERE id = $1 AND clinic_id = $2`,
      [terminal.sessionId, terminal.clinicId],
    );
    await expect(
      new PublicGuestBookingService(pool, terminal.selections, () => now).book(
        input(terminal.reference, 'terminal-session'),
      ),
    ).rejects.toBeInstanceOf(PublicGuestBookingRejectedError);
    expect(await counts()).toEqual(zeroCounts);

    const drifted = await seed(now);
    const replacementDoctorUserId = randomUUID();
    const replacementDoctorId = randomUUID();
    await pool.query(
      `INSERT INTO users (id, auth_subject, display_name)
       VALUES ($1, $2, 'Replacement Doctor')`,
      [
        replacementDoctorUserId,
        `wu59-replacement-doctor-${replacementDoctorUserId}`,
      ],
    );
    await pool.query(
      `INSERT INTO doctor_profiles (id, user_id, display_name)
       VALUES ($1, $2, 'Replacement Doctor')`,
      [replacementDoctorId, replacementDoctorUserId],
    );
    await pool.query(
      `INSERT INTO doctor_clinics (clinic_id, doctor_id) VALUES ($1, $2)`,
      [drifted.clinicId, replacementDoctorId],
    );
    await pool.query(
      `UPDATE consultation_sessions
          SET doctor_id = $1
        WHERE id = $2 AND clinic_id = $3`,
      [replacementDoctorId, drifted.sessionId, drifted.clinicId],
    );
    await pool.query(
      `DELETE FROM doctor_clinics WHERE clinic_id = $1 AND doctor_id = $2`,
      [drifted.clinicId, drifted.doctorId],
    );
    await expect(
      new PublicGuestBookingService(pool, drifted.selections, () => now).book(
        input(drifted.reference, 'association-drift'),
      ),
    ).rejects.toBeInstanceOf(PublicGuestBookingRejectedError);
    expect(await counts()).toEqual(zeroCounts);
  });

  it('enforces locale and contact-preference validation before database mutation', async () => {
    const now = new Date('2099-02-01T00:00:00.000Z');
    const seeded = await seed(now);
    const service = new PublicGuestBookingService(
      pool,
      seeded.selections,
      () => now,
    );

    await expect(
      service.book({
        ...input(seeded.reference, 'bad-locale'),
        preferredLocale: 'en' as never,
      }),
    ).rejects.toBeInstanceOf(PublicGuestBookingValidationError);
    await expect(
      service.book({
        ...input(seeded.reference, 'missing-phone'),
        contactPhone: null,
        contactPreference: 'phone',
      }),
    ).rejects.toBeInstanceOf(PublicGuestBookingValidationError);
    await expect(
      service.book({
        ...input(seeded.reference, 'missing-contact'),
        contactPhone: null,
        contactEmail: null,
        contactPreference: 'none',
      }),
    ).rejects.toBeInstanceOf(PublicGuestBookingValidationError);
    expect(await counts()).toEqual(zeroCounts);
  });

  it('rejects correlation ids that could smuggle guest PII before any mutation', async () => {
    const now = new Date('2099-02-01T00:00:00.000Z');
    const seeded = await seed(now);
    const service = new PublicGuestBookingService(
      pool,
      seeded.selections,
      () => now,
    );

    const unsafeCorrelationIds = [
      'guest@example.com',
      '+213555010101',
      'Private Guest Name',
      'has spaces',
      'semi;colon',
    ];
    for (const [index, unsafeCorrelationId] of unsafeCorrelationIds.entries()) {
      await expect(
        service.book({
          ...input(seeded.reference, `unsafe-correlation-${index}`),
          correlationId: unsafeCorrelationId,
        }),
      ).rejects.toBeInstanceOf(PublicGuestBookingValidationError);
    }
    expect(await counts()).toEqual(zeroCounts);

    const safeResult = await service.book({
      ...input(seeded.reference, 'safe-correlation'),
      correlationId: 'wu59-safe.correlation_id-1',
    });
    expect(safeResult.guestBearer.split('.')).toHaveLength(3);
    expect(await counts()).toEqual({
      receipts: '1',
      patients: '1',
      appointments: '1',
      entries: '1',
      credentials: '1',
      audits: '1',
    });

    const audit = await pool.query<{ metadata: Record<string, unknown> }>(
      `SELECT metadata FROM audit_events WHERE clinic_id = $1`,
      [seeded.clinicId],
    );
    expect(audit.rows[0]?.metadata).toMatchObject({
      correlationId: 'wu59-safe.correlation_id-1',
    });
  });

  it('converges concurrent equivalents and rolls back every row after a late failure', async () => {
    const now = new Date('2099-02-01T00:00:00.000Z');
    const seeded = await seed(now);
    const service = new PublicGuestBookingService(
      pool,
      seeded.selections,
      () => now,
    );
    const concurrentInput = input(seeded.reference, 'concurrent-booking');
    const [first, second] = await Promise.all([
      service.book(concurrentInput),
      service.book(concurrentInput),
    ]);
    expect(second).toEqual(first);
    expect(await counts()).toEqual({
      receipts: '1',
      patients: '1',
      appointments: '1',
      entries: '1',
      credentials: '1',
      audits: '1',
    });

    await pool.query(`TRUNCATE public_guest_booking_receipts, guest_credentials, audit_events,
      appointments, queue_entries, patient_operational_records CASCADE`);
    const failing = new PublicGuestBookingService(
      pool,
      seeded.selections,
      () => now,
      async () => {
        throw new Error('injected late failure');
      },
    );
    await expect(
      failing.book(input(seeded.reference, 'rollback-booking')),
    ).rejects.toThrow('injected late failure');
    expect(await counts()).toEqual(zeroCounts);
  });

  it('scrubs replay ciphertext only after the credential expires or is revoked', async () => {
    const now = new Date('2099-02-01T00:00:00.000Z');
    const seeded = await seed(now);
    const service = new PublicGuestBookingService(
      pool,
      seeded.selections,
      () => now,
    );
    await service.book(input(seeded.reference, 'scrub-live'));
    expect(await service.scrubExpiredReceipts()).toBe(0);
    const live = await pool.query(
      `SELECT access_ciphertext, scrubbed_at FROM public_guest_booking_receipts`,
    );
    expect(live.rows[0].access_ciphertext).toEqual(expect.any(String));
    expect(live.rows[0].scrubbed_at).toBeNull();

    const later = new Date(now.getTime() + 25 * 60 * 60 * 1000);
    const lateService = new PublicGuestBookingService(
      pool,
      seeded.selections,
      () => later,
    );
    const before = await counts();
    expect(await lateService.scrubExpiredReceipts()).toBe(1);
    expect(await lateService.scrubExpiredReceipts()).toBe(0);
    const scrubbed = await pool.query(
      `SELECT access_ciphertext, scrubbed_at FROM public_guest_booking_receipts`,
    );
    expect(scrubbed.rows[0].access_ciphertext).toBeNull();
    expect(scrubbed.rows[0].scrubbed_at).toEqual(later);
    expect(await counts()).toEqual(before);
    await expect(
      service.book(input(seeded.reference, 'scrub-live')),
    ).rejects.toBeInstanceOf(PublicGuestBookingRejectedError);
    expect(await counts()).toEqual(before);
  });

  it('scrubs a revoked credential early and rejects half-scrubbed receipt rows', async () => {
    const now = new Date('2099-02-01T00:00:00.000Z');
    const seeded = await seed(now);
    const service = new PublicGuestBookingService(
      pool,
      seeded.selections,
      () => now,
    );
    await service.book(input(seeded.reference, 'scrub-revoked'));
    await expect(
      pool.query(
        `UPDATE public_guest_booking_receipts SET access_ciphertext = NULL`,
      ),
    ).rejects.toThrow(/public_guest_booking_receipts_state_check/);
    await pool.query(`UPDATE guest_credentials SET revoked_at = $1`, [now]);
    expect(await service.scrubExpiredReceipts()).toBe(1);
  });

  it('scrubs through the pool-level function the retention sweep calls', async () => {
    const now = new Date('2099-02-01T00:00:00.000Z');
    const seeded = await seed(now);
    const service = new PublicGuestBookingService(
      pool,
      seeded.selections,
      () => now,
    );
    await service.book(input(seeded.reference, 'scrub-pool-fn'));
    // Positive control: a live credential keeps its replay ciphertext.
    expect(await scrubExpiredBookingReceipts(pool, now)).toBe(0);
    const later = new Date(now.getTime() + 25 * 60 * 60 * 1000);
    expect(await scrubExpiredBookingReceipts(pool, later)).toBe(1);
    expect(await scrubExpiredBookingReceipts(pool, later)).toBe(0);
    const row = await pool.query(
      `SELECT access_ciphertext, scrubbed_at FROM public_guest_booking_receipts`,
    );
    expect(row.rows[0].access_ciphertext).toBeNull();
    expect(row.rows[0].scrubbed_at).toEqual(later);
  });

  it('fails closed on an altered stored replay ciphertext and replays again once restored', async () => {
    const now = new Date('2099-02-01T00:00:00.000Z');
    const seeded = await seed(now);
    const service = new PublicGuestBookingService(
      pool,
      seeded.selections,
      () => now,
    );
    const request = input(seeded.reference, 'receipt-alteration');
    const original = await service.book(request);
    const stored = await pool.query<{ access_ciphertext: string }>(
      `SELECT access_ciphertext FROM public_guest_booking_receipts`,
    );
    const authentic = stored.rows[0]!.access_ciphertext;
    const [version, iv, body, tag] = authentic.split('.');
    const altered = [
      version,
      iv,
      `${body![0] === 'A' ? 'B' : 'A'}${body!.slice(1)}`,
      tag,
    ].join('.');
    expect(altered).not.toBe(authentic);
    const before = await counts();

    await pool.query(
      `UPDATE public_guest_booking_receipts SET access_ciphertext = $1`,
      [altered],
    );
    await expect(service.book(request)).rejects.toBeInstanceOf(
      PublicGuestBookingRejectedError,
    );
    expect(await counts()).toEqual(before);

    // Positive control: the same retry succeeds once the authentic
    // ciphertext is restored, so the refusal above is the alteration.
    await pool.query(
      `UPDATE public_guest_booking_receipts SET access_ciphertext = $1`,
      [authentic],
    );
    expect(await service.book(request)).toEqual(original);
    expect(await counts()).toEqual(before);
  });

  it.each([
    ['unavailable', undefined],
    ['rotated', 'rotated-ci-only-guest-bearer-signing-secret-0123456789'],
  ])(
    'fails closed generically when the replay key is %s, without new rows',
    async (_label, replacement) => {
      const now = new Date('2099-02-01T00:00:00.000Z');
      const seeded = await seed(now);
      const service = new PublicGuestBookingService(
        pool,
        seeded.selections,
        () => now,
      );
      const request = input(seeded.reference, `receipt-key-${_label}`);
      const original = await service.book(request);
      const before = await counts();
      const secret = process.env.GUEST_BEARER_SIGNING_SECRET;
      try {
        if (replacement === undefined) {
          delete process.env.GUEST_BEARER_SIGNING_SECRET;
        } else {
          process.env.GUEST_BEARER_SIGNING_SECRET = replacement;
        }
        await expect(service.book(request)).rejects.toBeInstanceOf(
          PublicGuestBookingRejectedError,
        );
      } finally {
        process.env.GUEST_BEARER_SIGNING_SECRET = secret;
      }
      expect(await counts()).toEqual(before);
      // Positive control: with the original key the exact retry replays.
      expect(await service.book(request)).toEqual(original);
      expect(await counts()).toEqual(before);
    },
  );
});
