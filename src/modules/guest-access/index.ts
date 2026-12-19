import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { appendAuditEvent } from '@/modules/audit';
import { requireClinicRole } from '@/modules/identity';
import { abortableQuery } from '@/platform/database/abortable-query';
import { inTransaction } from '@/platform/database/transaction';

const EXCHANGE_TTL_MS = 10 * 60 * 1_000;
const BEARER_TTL_MS = 24 * 60 * 60 * 1_000;
const ACTIVE_ENTRY_STATES = [
  'waiting',
  'checked_in',
  'called',
  'in_consultation',
];
const ACTIVE_SESSION_STATES = ['planned', 'open', 'paused'];
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const BEARER_SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export class GuestAccessRejectedError extends Error {
  constructor() {
    super('Guest access exchange rejected');
  }
}

export type GuestTarget = {
  clinicId: string;
  sessionId: string;
  queueEntryId: string;
};

/**
 * The two non-interchangeable guest credential classes (`SECURITY.md` "Class
 * non-interchangeability"): `status` is minted only by exchange consumption and
 * travels only in the HttpOnly cookie; `booking` is the booking-origin
 * `guestBearer` and travels only in `Authorization`. A route that accepts one
 * transport must pass its class so a credential of the other class presented
 * through that transport fails closed.
 */
export type GuestCredentialClass = 'status' | 'booking';

type ParsedBearer = {
  credentialId: string;
  secret: string;
  signature: string;
};

type AuthorizedBearerRow = {
  target: GuestTarget;
  entryState: string;
  sessionStatus: string;
};

function secret(): string {
  return randomBytes(32).toString('base64url');
}

/** Shared sha256 hex digest used for both exchange and bearer verifiers. */
export function verifier(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** Sole source of truth for the guest bearer HMAC signing secret. */
export function guestBearerSigningSecret(): string {
  const signingSecret = process.env.GUEST_BEARER_SIGNING_SECRET;
  if (!signingSecret || signingSecret.length < 32) {
    throw new Error(
      'GUEST_BEARER_SIGNING_SECRET must contain at least 32 characters',
    );
  }
  return signingSecret;
}

/** Sole source of truth for the guest bearer signature construction. */
export function bearerSignature(
  credentialId: string,
  bearerSecret: string,
): string {
  return createHmac('sha256', guestBearerSigningSecret())
    .update(`${credentialId}.${bearerSecret}`, 'utf8')
    .digest('base64url');
}

function parseBearer(bearer: string): ParsedBearer | null {
  const parts = bearer.split('.');
  if (parts.length !== 3) return null;
  const [credentialId, bearerSecret, signature] = parts;
  if (
    !credentialId ||
    !bearerSecret ||
    !signature ||
    !UUID_PATTERN.test(credentialId) ||
    !BEARER_SIGNATURE_PATTERN.test(signature)
  )
    return null;
  return { credentialId, secret: bearerSecret, signature };
}

function authenticatedBearer(bearer: string): ParsedBearer | null {
  const parsed = parseBearer(bearer);
  if (!parsed) return null;
  const expected = Buffer.from(
    bearerSignature(parsed.credentialId, parsed.secret),
    'utf8',
  );
  const provided = Buffer.from(parsed.signature, 'utf8');
  if (
    expected.length !== provided.length ||
    !timingSafeEqual(expected, provided)
  )
    return null;
  return parsed;
}

/** Verify the server-authenticated bearer envelope without querying credential storage. */
export function authenticatedGuestCredentialId(bearer: string): string | null {
  return authenticatedBearer(bearer)?.credentialId.toLowerCase() ?? null;
}

/** Timing-safe comparison for a presented guest secret and persisted verifier. */
export function verifierMatches(
  storedVerifier: string,
  bearerSecret: string,
): boolean {
  if (!/^[0-9a-f]{64}$/i.test(storedVerifier)) return false;
  const stored = Buffer.from(storedVerifier, 'hex');
  const candidate = Buffer.from(verifier(bearerSecret), 'hex');
  return (
    stored.length === candidate.length && timingSafeEqual(stored, candidate)
  );
}

/** PostgreSQL-backed guest credential primitive. Raw secrets never cross a query boundary. */
/**
 * TAB-P1-02 slice 3: system issuance of one status exchange for the entry a
 * guest just created with a signed single-use join ticket. Called only by
 * `GuestQueueJoinService` inside the transaction that records the ticket's
 * first use, so a ticket yields at most one exchange. There is no staff
 * actor; the audit event never carries the exchange ID.
 */
export async function issueGuestJoinExchangeInTransaction(
  client: PoolClient,
  target: GuestTarget,
  now = new Date(),
): Promise<{ exchangeId: string; expiresAt: Date }> {
  const exchangeId = secret();
  const expiresAt = new Date(now.getTime() + EXCHANGE_TTL_MS);
  await client.query(
    `INSERT INTO guest_exchange_ids
       (id,clinic_id,session_id,queue_entry_id,issued_by_user_id,
        exchange_verifier,contact_kind,created_at,expires_at)
     VALUES($1,$2,$3,$4,NULL,$5,'guest_join',$6,$7)`,
    [
      randomUUID(),
      target.clinicId,
      target.sessionId,
      target.queueEntryId,
      verifier(exchangeId),
      now,
      expiresAt,
    ],
  );
  await appendAuditEvent(client, {
    clinicId: target.clinicId,
    actorUserId: null,
    entityType: 'queue_entry',
    entityId: target.queueEntryId,
    action: 'guest_exchange_issued',
    metadata: {
      sessionId: target.sessionId,
      contactKind: 'guest_join',
      expiresAt: expiresAt.toISOString(),
    },
  });
  return { exchangeId, expiresAt };
}

export class GuestAccessService {
  constructor(
    private readonly pool: Pool,
    private readonly afterConsumeForTest?: (
      client: PoolClient,
    ) => Promise<void>,
  ) {}

  async issue(
    target: GuestTarget,
    actorUserId: string,
    now = new Date(),
  ): Promise<{ exchangeId: string; expiresAt: Date }> {
    let issued: { exchangeId: string; expiresAt: Date } | undefined;
    await inTransaction(this.pool, async (client) => {
      issued = await this.issueInTransaction(client, target, actorUserId, now);
    });
    return issued!;
  }

  /**
   * Issues an exchange ID inside the caller's transaction so a staff command
   * (for example a transfer) can commit the exchange atomically with its own
   * state change. Same role, state and contact checks as `issue`.
   */
  async issueInTransaction(
    client: PoolClient,
    target: GuestTarget,
    actorUserId: string,
    now = new Date(),
  ): Promise<{ exchangeId: string; expiresAt: Date }> {
    const exchangeId = secret();
    const expiresAt = new Date(now.getTime() + EXCHANGE_TTL_MS);
    {
      await requireClinicRole(
        client,
        { clinicId: target.clinicId, actorUserId },
        ['receptionist', 'clinic_admin'],
      );
      const result = await client.query<{
        state: string;
        session_status: string;
        contact_phone: string | null;
        contact_email: string | null;
      }>(
        `SELECT entry.state, session.status AS session_status,
                patient.contact_phone, patient.contact_email
           FROM queue_entries entry
           JOIN consultation_sessions session
             ON session.id=entry.session_id AND session.clinic_id=entry.clinic_id
           JOIN patient_operational_records patient
             ON patient.id=entry.patient_id AND patient.clinic_id=entry.clinic_id
          WHERE entry.id=$1 AND entry.session_id=$2 AND entry.clinic_id=$3
          FOR UPDATE OF entry, session, patient`,
        [target.queueEntryId, target.sessionId, target.clinicId],
      );
      const row = result.rows[0];
      if (
        !row ||
        !ACTIVE_ENTRY_STATES.includes(row.state) ||
        !ACTIVE_SESSION_STATES.includes(row.session_status) ||
        (!row.contact_phone && !row.contact_email)
      ) {
        throw new GuestAccessRejectedError();
      }
      const contactKind = row.contact_phone ? 'phone' : 'email';
      await client.query(
        `INSERT INTO guest_exchange_ids
           (id,clinic_id,session_id,queue_entry_id,issued_by_user_id,
            exchange_verifier,contact_kind,created_at,expires_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          randomUUID(),
          target.clinicId,
          target.sessionId,
          target.queueEntryId,
          actorUserId,
          verifier(exchangeId),
          contactKind,
          now,
          expiresAt,
        ],
      );
      await appendAuditEvent(client, {
        clinicId: target.clinicId,
        actorUserId,
        entityType: 'queue_entry',
        entityId: target.queueEntryId,
        action: 'guest_exchange_issued',
        metadata: {
          sessionId: target.sessionId,
          contactKind,
          expiresAt: expiresAt.toISOString(),
        },
      });
    }
    return { exchangeId, expiresAt };
  }

  /**
   * System issuance of a push exchange (docs/design/pwa-push.md section 3).
   * Allowed only for an entry and session that are still active and a
   * specific, unexpired, unrevoked push binding of that same entry; there is
   * no staff actor, and this never relaxes the contact rule for staff
   * issuance (`issueInTransaction`). Runs inside the caller's transaction.
   */
  async issueSystemPushInTransaction(
    client: PoolClient,
    target: { clinicId: string; queueEntryId: string; subscriptionId: string },
    now = new Date(),
  ): Promise<{ exchangeId: string; expiresAt: Date }> {
    const result = await client.query<{
      session_id: string;
      state: string;
      session_status: string;
      binding: string | null;
    }>(
      `SELECT entry.session_id, entry.state, session.status AS session_status,
              (SELECT sub.id FROM guest_push_subscriptions sub
                WHERE sub.id=$3 AND sub.clinic_id=entry.clinic_id
                  AND sub.queue_entry_id=entry.id AND sub.revoked_at IS NULL
                  AND sub.expires_at>$4) AS binding
         FROM queue_entries entry
         JOIN consultation_sessions session
           ON session.id=entry.session_id AND session.clinic_id=entry.clinic_id
        WHERE entry.id=$1 AND entry.clinic_id=$2
        FOR UPDATE OF entry, session`,
      [target.queueEntryId, target.clinicId, target.subscriptionId, now],
    );
    const row = result.rows[0];
    if (
      !row ||
      !row.binding ||
      !ACTIVE_ENTRY_STATES.includes(row.state) ||
      !ACTIVE_SESSION_STATES.includes(row.session_status)
    ) {
      throw new GuestAccessRejectedError();
    }
    const exchangeId = secret();
    const expiresAt = new Date(now.getTime() + EXCHANGE_TTL_MS);
    await client.query(
      `INSERT INTO guest_exchange_ids
         (id,clinic_id,session_id,queue_entry_id,issued_by_user_id,
          exchange_verifier,contact_kind,created_at,expires_at)
       VALUES($1,$2,$3,$4,NULL,$5,'push',$6,$7)`,
      [
        randomUUID(),
        target.clinicId,
        row.session_id,
        target.queueEntryId,
        verifier(exchangeId),
        now,
        expiresAt,
      ],
    );
    await appendAuditEvent(client, {
      clinicId: target.clinicId,
      actorUserId: null,
      entityType: 'queue_entry',
      entityId: target.queueEntryId,
      action: 'guest_exchange_issued',
      metadata: {
        sessionId: row.session_id,
        contactKind: 'push',
        expiresAt: expiresAt.toISOString(),
      },
    });
    return { exchangeId, expiresAt };
  }

  async consume(
    exchangeId: string,
    expectedTarget?: GuestTarget,
    now = new Date(),
  ): Promise<{ bearer: string; expiresAt: Date; target: GuestTarget }> {
    const exchangeVerifier = verifier(exchangeId);
    return inTransaction(this.pool, async (client) => {
      const result = await client.query<{
        id: string;
        clinic_id: string;
        session_id: string;
        queue_entry_id: string;
        issued_by_user_id: string | null;
        contact_kind: string;
        expires_at: Date;
        consumed_at: Date | null;
        entry_state: string;
        session_status: string;
      }>(
        `SELECT exchange.id,exchange.clinic_id,exchange.session_id,exchange.queue_entry_id,
                exchange.issued_by_user_id,exchange.contact_kind,exchange.expires_at,exchange.consumed_at,
                entry.state AS entry_state,session.status AS session_status
           FROM guest_exchange_ids exchange
           JOIN queue_entries entry ON entry.id=exchange.queue_entry_id
             AND entry.clinic_id=exchange.clinic_id AND entry.session_id=exchange.session_id
           JOIN consultation_sessions session ON session.id=exchange.session_id
             AND session.clinic_id=exchange.clinic_id
          WHERE exchange.exchange_verifier=$1
          FOR UPDATE OF exchange, entry, session`,
        [exchangeVerifier],
      );
      const row = result.rows[0];
      const target: GuestTarget | undefined = row
        ? {
            clinicId: row.clinic_id,
            sessionId: row.session_id,
            queueEntryId: row.queue_entry_id,
          }
        : undefined;
      if (
        !row ||
        row.consumed_at ||
        row.expires_at <= now ||
        !ACTIVE_ENTRY_STATES.includes(row.entry_state) ||
        !ACTIVE_SESSION_STATES.includes(row.session_status) ||
        (expectedTarget &&
          (expectedTarget.clinicId !== target?.clinicId ||
            expectedTarget.sessionId !== target?.sessionId ||
            expectedTarget.queueEntryId !== target?.queueEntryId))
      )
        throw new GuestAccessRejectedError();

      // docs/design/pwa-push.md section 3: only the device holding a push
      // subscription's private keys can read a push link, so consuming one
      // rotates the entry's status credential. Staff-issued exchanges keep
      // the one-live-status-credential refusal below. Booking credentials
      // (credential_class='booking') are a separate class that carries
      // poll/cancel/check-in authority: rotation never revokes them and they
      // never block a status credential (one live credential per class).
      if (row.contact_kind === 'push') {
        const rotated = await client.query(
          `UPDATE guest_credentials
              SET revoked_at=$2, revocation_reason='rotated'
            WHERE queue_entry_id=$1 AND revoked_at IS NULL
              AND credential_class='status'`,
          [row.queue_entry_id, now],
        );
        if (rotated.rowCount)
          await appendAuditEvent(client, {
            clinicId: row.clinic_id,
            actorUserId: null,
            entityType: 'queue_entry',
            entityId: row.queue_entry_id,
            action: 'guest_credential_rotated',
            metadata: { exchangeKind: 'push' },
          });
      }
      const liveCredential = await client.query<{ id: string }>(
        `SELECT id
           FROM guest_credentials
          WHERE queue_entry_id=$1 AND revoked_at IS NULL
            AND credential_class='status'
          FOR UPDATE`,
        [row.queue_entry_id],
      );
      if (liveCredential.rows[0]) throw new GuestAccessRejectedError();

      const credentialId = randomUUID();
      const bearerSecret = secret();
      const bearer = `${credentialId}.${bearerSecret}.${bearerSignature(credentialId, bearerSecret)}`;
      const expiresAt = new Date(now.getTime() + BEARER_TTL_MS);
      await client.query(
        'UPDATE guest_exchange_ids SET consumed_at=$2 WHERE id=$1',
        [row.id, now],
      );
      if (this.afterConsumeForTest) await this.afterConsumeForTest(client);
      await client.query(
        `INSERT INTO guest_credentials
           (id,clinic_id,session_id,queue_entry_id,bearer_verifier,issued_at,expires_at,
            credential_class)
         VALUES($1,$2,$3,$4,$5,$6,$7,'status')`,
        [
          credentialId,
          row.clinic_id,
          row.session_id,
          row.queue_entry_id,
          verifier(bearerSecret),
          now,
          expiresAt,
        ],
      );
      await appendAuditEvent(client, {
        clinicId: row.clinic_id,
        actorUserId: row.issued_by_user_id,
        entityType: 'queue_entry',
        entityId: row.queue_entry_id,
        action: 'guest_exchange_consumed',
        metadata: {
          sessionId: row.session_id,
          credentialExpiresAt: expiresAt.toISOString(),
        },
      });
      if (!target) throw new GuestAccessRejectedError();
      return { bearer, expiresAt, target };
    });
  }

  private async resolveBearer(
    bearer: string,
    expectedTarget: GuestTarget | undefined,
    now: Date,
    signal?: AbortSignal,
    credentialClass?: GuestCredentialClass,
  ): Promise<AuthorizedBearerRow> {
    const parsed = authenticatedBearer(bearer);
    if (!parsed) throw new GuestAccessRejectedError();

    const result = await abortableQuery<{
      bearer_verifier: string;
      clinic_id: string;
      session_id: string;
      queue_entry_id: string;
      expires_at: Date;
      revoked_at: Date | null;
      entry_state: string;
      session_status: string;
      credential_class: string;
    }>(
      this.pool,
      `SELECT credential.bearer_verifier,credential.clinic_id,credential.session_id,
              credential.queue_entry_id,credential.expires_at,credential.revoked_at,
              credential.credential_class,
              entry.state AS entry_state,session.status AS session_status
         FROM guest_credentials credential
         JOIN queue_entries entry ON entry.id=credential.queue_entry_id
           AND entry.clinic_id=credential.clinic_id
           AND entry.session_id=credential.session_id
         JOIN consultation_sessions session ON session.id=credential.session_id
           AND session.clinic_id=credential.clinic_id
        WHERE credential.id=$1`,
      [parsed.credentialId],
      signal,
    );
    const row = result.rows[0];
    if (!row || !verifierMatches(row.bearer_verifier, parsed.secret))
      throw new GuestAccessRejectedError();

    const target: GuestTarget = {
      clinicId: row.clinic_id,
      sessionId: row.session_id,
      queueEntryId: row.queue_entry_id,
    };
    if (
      row.revoked_at ||
      row.expires_at <= now ||
      (credentialClass !== undefined &&
        row.credential_class !== credentialClass) ||
      (expectedTarget &&
        (expectedTarget.clinicId !== target.clinicId ||
          expectedTarget.sessionId !== target.sessionId ||
          expectedTarget.queueEntryId !== target.queueEntryId))
    )
      throw new GuestAccessRejectedError();

    return {
      target,
      entryState: row.entry_state,
      sessionStatus: row.session_status,
    };
  }

  async authorize(
    bearer: string,
    expectedTarget?: GuestTarget,
    now = new Date(),
    signal?: AbortSignal,
    credentialClass?: GuestCredentialClass,
  ): Promise<GuestTarget> {
    const resolved = await this.resolveBearer(
      bearer,
      expectedTarget,
      now,
      signal,
      credentialClass,
    );
    if (
      !ACTIVE_ENTRY_STATES.includes(resolved.entryState) ||
      !ACTIVE_SESSION_STATES.includes(resolved.sessionStatus)
    )
      throw new GuestAccessRejectedError();
    return resolved.target;
  }

  /**
   * Authenticate a guest capability for privacy-safe read-only status access.
   * Credential validity, expiry, revocation, signature and scope remain strict,
   * while terminal queue/session lifecycle states remain readable.
   */
  async authorizeForStatusRead(
    bearer: string,
    now = new Date(),
    signal?: AbortSignal,
    credentialClass?: GuestCredentialClass,
  ): Promise<GuestTarget> {
    return (
      await this.resolveBearer(bearer, undefined, now, signal, credentialClass)
    ).target;
  }
}
