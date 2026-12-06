import { randomBytes } from 'node:crypto';
import type { Queryable } from './index';
import {
  normalizeOperator,
  type PatientAccountOperator,
} from './patient-account-audit';
import {
  inTransaction,
  verifierOf,
  type Connectable,
} from './patient-recovery';
import {
  DEFAULT_PARAMS,
  SALT_LENGTH,
  derive,
  validatePasswordPolicy,
} from './staff-credentials';

// TAB-P0-01 / TAB-P1-07 (#1119). Service layer for staff password recovery,
// mirroring patient recovery: single-use tokens issued by a support operator
// (out of band identity check). Only the SHA-256 verifier is stored and every
// refusal to redeem is the same `{ ok: false }`. Routes and the operator CLI
// are separate slices.

export const STAFF_RESET_TOKEN_TTL_SECONDS = 30 * 60;
const TOKEN_BYTES = 32;
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/u;

export type IssueStaffResetResult = { token: string; expiresAt: Date } | null;

/**
 * Returns a fresh token for an existing staff account, or null when the
 * identifier has no staff credential (the caller answers identically either
 * way). Issuing supersedes every earlier unused token of the account. The
 * operator is stored on the token row; an invalid operator throws first.
 */
export async function issueStaffPasswordReset(
  db: Connectable,
  identifier: string,
  operator: PatientAccountOperator,
  ttlSeconds: number = STAFF_RESET_TOKEN_TTL_SECONDS,
): Promise<IssueStaffResetResult> {
  const by = normalizeOperator(operator);
  const subject = identifier.trim();
  if (subject.length < 1 || subject.length > 320) return null;
  const token = randomBytes(TOKEN_BYTES).toString('base64url');
  const issued = await inTransaction(db, async (tx) => {
    // The lock is its own statement so the supersede and insert below see any
    // issuance that held it first: overlapping issuances are serialized.
    const locked = await tx.query<{ user_id: string }>(
      `SELECT c.user_id
         FROM staff_credentials c JOIN users u ON u.id = c.user_id
        WHERE u.auth_subject = $1
          FOR UPDATE OF c`,
      [subject],
    );
    const userId = locked.rows[0]?.user_id;
    if (!userId) return null;
    await tx.query(
      `UPDATE staff_password_reset_tokens SET used_at = now()
        WHERE user_id = $1 AND used_at IS NULL`,
      [userId],
    );
    return tx.query<{ expires_at: Date }>(
      `INSERT INTO staff_password_reset_tokens
         (verifier, user_id, issued_by, host_user, expires_at)
       VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5::int))
       RETURNING expires_at`,
      [verifierOf(token), userId, by.label, by.hostUser ?? null, ttlSeconds],
    );
  });
  const row = issued?.rows[0];
  return row ? { token, expiresAt: row.expires_at } : null;
}

export type RedeemStaffResetResult =
  | { ok: true; userId: string }
  | { ok: false };

/**
 * Consumes a token and replaces the password in ONE statement: the token is
 * claimed (single use, unexpired), the hash is swapped, the lockout is cleared
 * and every staff session of the account is revoked, or nothing changes. A
 * password-policy failure throws before the token is consumed.
 */
export async function redeemStaffPasswordReset(
  db: Connectable,
  token: string,
  newPassword: string,
): Promise<RedeemStaffResetResult> {
  if (!TOKEN_SHAPE.test(token)) return { ok: false };
  const verifier = verifierOf(token);
  const found = await (db as Queryable).query<{
    auth_subject: string;
    user_id: string;
  }>(
    `SELECT u.auth_subject, t.user_id
       FROM staff_password_reset_tokens t
       JOIN users u ON u.id = t.user_id
      WHERE t.verifier = $1 AND t.used_at IS NULL AND t.expires_at > now()`,
    [verifier],
  );
  const subject = found.rows[0]?.auth_subject;
  const accountId = found.rows[0]?.user_id;
  if (!subject || !accountId) return { ok: false };
  validatePasswordPolicy(newPassword, subject);
  const salt = randomBytes(SALT_LENGTH);
  const hash = await derive(newPassword, salt, DEFAULT_PARAMS);
  const done = await inTransaction(db, async (tx) => {
    // Wait for any in-flight sign-in (it holds a row lock) in its own
    // statement so the statement below takes a fresh snapshot that includes
    // the session that sign-in committed and revokes it too.
    await tx.query(
      `SELECT 1 FROM staff_credentials WHERE user_id = $1 FOR UPDATE`,
      [accountId],
    );
    return tx.query<{ user_id: string }>(
      `WITH claimed AS (
         UPDATE staff_password_reset_tokens SET used_at = now()
          WHERE verifier = $1 AND used_at IS NULL AND expires_at > now()
          RETURNING user_id
       ),
       changed AS (
         UPDATE staff_credentials c
            SET password_hash = $2, salt = $3, scrypt_n = $4, scrypt_r = $5,
                scrypt_p = $6, password_changed_at = now(), failed_attempts = 0,
                locked_until = NULL, updated_at = now()
           FROM claimed WHERE c.user_id = claimed.user_id
          RETURNING c.user_id
       ),
       revoked AS (
         UPDATE staff_sessions SET revoked_at = now()
          WHERE user_id IN (SELECT user_id FROM changed) AND revoked_at IS NULL
          RETURNING 1
       )
       SELECT user_id FROM changed`,
      [
        verifier,
        hash,
        salt,
        DEFAULT_PARAMS.n,
        DEFAULT_PARAMS.r,
        DEFAULT_PARAMS.p,
      ],
    );
  });
  const row = done.rows[0];
  return row ? { ok: true, userId: row.user_id } : { ok: false };
}
