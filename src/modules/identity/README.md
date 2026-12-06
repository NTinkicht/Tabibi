# identity

This directory owns authentication identities and clinic-scoped authorization. Its
public contract defines the `doctor`, `receptionist`, and `clinic_admin` membership
roles and requires an explicit actor and clinic for every protected operation.
`platform_admin` is an identity-level role only and receives no implicit clinic-data
access. Patient identities are intentionally outside this slice.

## Staff credentials (TAB-P0-01, #723)

`staff-credentials.ts` stores one salted scrypt hash per staff user in
`staff_credentials`, together with the scrypt parameters so they can be raised
later. `setStaffPassword` enforces the password policy (12 to 256 characters, not
equal to the user's `auth_subject` or its local part). `verifyStaffPassword`
returns `{ ok: true, userId }` or `{ ok: false }`; unknown users, wrong passwords
and locked accounts run the same scrypt path and return the same shape. Failed
attempts increment and lock in one atomic statement (default 5 failures, 900 s),
and a correct password never succeeds while the lock is active. No password, hash,
salt or parameter is returned, thrown or logged. The HTTP sign-in route, UI,
invites and password reset are separate work units.

## Bootstrap and staff invites (#727)

`npm run db:bootstrap-admin -- --clinic-id <uuid> --email <email> --display-name <name>`
creates the first `clinic_admin` of a clinic (operator-only script, password from
stdin only, idempotent, refuses weak passwords and existing accounts).
`StaffInviteService` creates, revokes and accepts single-use invites: clinic
admins may invite `doctor` or `receptionist` only, the token is stored as a
SHA-256 verifier, a second open invite for the same clinic and email is refused,
and accepting never changes an existing account password or membership.

HTTP surface (G-18, #824). Clinic admins only, same-origin for mutations:
`POST /api/clinics/{clinicId}/staff-invites` with `{ email, role, ttlSeconds? }`
→ 201 `{ invite: { inviteId, token, expiresAt } }` (the only response that ever
carries the token; `no-store`), `GET …/staff-invites` → open invites
(`status: pending | expired`; an expired one blocks a new invite for that email
until it is revoked), `DELETE …/staff-invites/{inviteId}` → 200, or 404 for
unknown, malformed, other-clinic, revoked and accepted invites
(`InviteNotFoundError`). The admin UI builds the one-time link
`/staff/invite#<token>`: the token sits in the URL fragment, which never
reaches the server. The public page reads it, removes it from the address bar
and posts it to `POST /api/staff/invites/preview` (clinic name, role, email,
expiry) and `POST /api/staff/invites/accept` with
`{ token, displayName, password }`. Both are same-origin, size-bounded,
rate-limited (one ingress bucket plus 20 attempts per invite id per 15
minutes), answer every unusable token with the one 400 `invite_invalid`,
password-policy failures with 400 `password_policy` and its `code`, and any
malformed body with a generic 400 that echoes nothing. Accepting does not sign
the person in. A doctor invited back after leaving clears the departure marker
(G-19).

## Patient credentials (TAB-P1-01 slice 1, #875)

`patient-credentials.ts` registers a patient account as a `users` row with the
namespaced subject `patient:<normalized email>` plus a `patient_credentials` row
(same scrypt hardening and atomic lockout as staff), created in one statement.
`registerPatientAccount` returns `{ ok: true, userId }` or one uniform
`{ ok: false }` for an existing account; `verifyPatientPassword` returns the same
`{ ok: false }` for unknown, wrong and locked. Patient and staff credentials live in
separate tables and never authenticate each other. Identity
verification, registration routes and recovery are later slices.

### Patient sessions (slice 2)

`POST /api/patient/session` `{ email, password }` signs in (same-origin, bounded
strict body, 10 attempts per account and one ingress bucket per 15 minutes,
uniform 401) and sets the HttpOnly `tabibi_patient_session` cookie; `GET` returns
`{ account: { displayName } }`; `POST /api/patient/session/logout` revokes the
server-side `patient_sessions` row (verifier only). The token is signed with a key
derived from `STAFF_SESSION_SECRET` under a patient-only context and the row lives
in its own table, so patient and staff sessions never verify on each other's
routes.

### Patient registration (slice 3)

`POST /api/patient/register` `{ email, displayName, password }` (same-origin,
bounded strict body, 5 attempts per email and one ingress bucket per 15 minutes)
creates the account and answers `202 { status: "accepted" }` for a new and an
already-registered email alike, with no session or cookie, so it cannot enumerate
or take over accounts; the patient then signs in. Invalid input is one generic 400.
Identity verification and recovery are later slices.

### Patient password change (slice 4)

`POST /api/patient/password` `{ currentPassword, newPassword }` requires a patient
session (a staff cookie never authorizes it), then same-origin, a bounded strict
body, 5 attempts per account and one ingress bucket per 15 minutes. The current
password is checked through the lockout-aware `verifyPatientPassword` (a wrong
one is the single 403 `current_password_invalid` and counts toward the lockout);
the new one must pass the shared policy (400 `password_policy` with its `code`,
nothing changed). The hash is replaced with a compare-and-set on the hash that
was read, and every other session of the account is revoked while the calling
session stays valid.

### Patient recovery redemption (slice 6)

`POST /api/patient/recovery/redeem` `{ token, newPassword }` (same-origin, bounded
strict body, 5 attempts per token and a shared ingress bucket of 600 per 15
minutes, high enough that one client spending junk tokens cannot block other
patients, #972) redeems
a slice-5 reset token: it replaces the password, clears the lockout and revokes
every session of the account, then answers `200 { status: "changed" }` with no
cookie. Malformed, unknown, superseded, expired and replayed tokens are one 400
`invalid_token`; a policy failure is 400 `password_policy` and leaves a valid
token unconsumed. Requesting a reset (and delivering the token) is a later slice
because it needs an approved delivery channel.

### Staff recovery redemption (TAB-P0-01 slice 2)

`POST /api/staff/recovery/redeem` `{ token, newPassword }` mirrors the patient route
(same-origin, bounded strict body, 5 attempts per token, shared ingress bucket of
600 per 15 minutes) and redeems a slice-1 staff reset token: it replaces the
password, clears the lockout and revokes every staff session of the account, then
answers `200 { status: "changed" }` with no cookie. Malformed, unknown,
superseded, expired and replayed tokens are one 400 `invalid_token`; a policy
failure is 400 `password_policy` and leaves a valid token unconsumed. The reset
page is `/staff/reset#<token>` (slice 4).

### Operator-issued staff reset (TAB-P0-01 slice 3)

After verifying the staff member out of band, support runs
`printf '%s\n' '<sign-in identifier>' | PUBLIC_ORIGIN=https://<site> npm run db:issue-staff-reset -- --operator '<name>'`.
The identifier is read from stdin only (`--email` and `--subject` are refused).
The command refuses without `--operator` or an https `PUBLIC_ORIGIN`, prints the
single-use token once with the redeem endpoint and expiry, and exits 1 without
printing a token for an unknown account. The operator name and host user are
stored on the token row; a new issuance supersedes every earlier unused token.

### Staff reset page (TAB-P0-01 slice 4)

The operator hands the staff member `<origin>/staff/reset#<token>`. The token is
in the URL fragment (never sent to the server or logged), is moved into memory
and stripped from the address bar on load, and is sent only in the POST body to
`/api/staff/recovery/redeem`. Fr/ar, RTL, focus on the error summary; an invalid
or missing token shows one neutral message and no form, a policy failure keeps
the form and the token usable, and success links to staff sign-in.

### Staff password change page (TAB-P0-01 slice 5)

`/operations/password` (behind the `/operations` session middleware) posts the
current and new password to `POST /api/staff/password`. Both are read only at
submit and never stored, logged or placed in the URL. Fr/ar, RTL, focus on the
error summary: a wrong current password and a policy failure keep the form, 429
and other failures are neutral, success clears the form and says other devices
were signed out, and a 401 returns to staff sign-in.

### Operator-issued password reset (#963, #971, #972)

After verifying the patient out of band, support runs
`printf '%s\n' '<e-mail>' | PUBLIC_ORIGIN=https://<site> npm run db:issue-patient-reset -- --operator '<name>'`.
The e-mail is read from stdin only (`--email` is refused) so it stays out of
shell history and the process list. The command refuses to run without
`--operator` or without an https `PUBLIC_ORIGIN` (no path; plain http only for
localhost), prints the full single-use link once, and says the issuance was
audited.

### Patient account audit (#971)

`patient_account_audit_events` (migration 0062) is the append-only audit log for
patient accounts, which are platform-level and so cannot use the clinic-scoped
`audit_events`. Each row is written by the same SQL statement as the change it
records, so rolled-back work leaves no row:

| Action                    | Actor                                   | Written by                                                                 | Metadata                                    |
| ------------------------- | --------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------- |
| `account_registered`      | patient                                 | `registerPatientAccount`                                                   | none                                        |
| `signed_in`               | patient                                 | `createPatientSessionToken`                                                | none                                        |
| `signed_out`              | patient                                 | `revokePatientSession` (only when a live session was revoked)              | none                                        |
| `sessions_revoked`        | patient                                 | `revokeOtherPatientSessions` (only when the count is above 0)              | `count`                                     |
| `account_locked`          | system                                  | trigger on `patient_credentials`, only on the move from unlocked to locked | `lockedUntil`, `failedAttempts`             |
| `password_changed`        | patient                                 | `changePatientPassword`                                                    | none                                        |
| `password_reset_issued`   | operator (`actor_label` = `--operator`) | `issuePatientPasswordReset`                                                | `expiresAt`, `hostUser`, `supersededTokens` |
| `password_reset_redeemed` | patient                                 | `redeemPatientPasswordReset`                                               | `sessionsRevoked`                           |

Metadata never holds tokens, verifiers, passwords, hashes, salts or e-mail
addresses; `user_id` identifies the account. Application code only inserts.
Rows are deleted by the retention sweep after 365 days
(`PATIENT_ACCOUNT_AUDIT_RETENTION_MS`), and with the account if a user row is
ever deleted.

### Patient dependent routes (slice 7)

First account-owned routes behind the patient session, wiring the WU69
`AccountDependentService`: `GET|POST /api/patient/dependents`,
`GET|PATCH /api/patient/dependents/{id}` and
`POST /api/patient/dependents/{id}/archive`. The owner is only ever the
authenticated patient (a staff token, garbage cookie or logged-out session is
401, and owner fields in a body or query are refused as unknown). Another
account's, unknown, malformed and (for rename) archived ids are one 404.
Mutations are same-origin, strict-bodied (2 KiB) and limited to 30 per account
and one ingress bucket per 15 minutes. Dependent booking, delegation and UI
stay with TAB-P1-03.

### Patient auth retention (TAB-P0-15)

`purgeExpiredPatientAuthArtifacts(pool, now)` deletes `patient_sessions` and
`patient_password_reset_tokens` rows that expired, were revoked or were used more
than 7 days ago (verifiers only, one bounded batch of 500 per kind per call,
locked rows skipped), and `patient_account_audit_events` rows older than 365
days. Live and recently ended rows are never touched. The sweep runs via `npm run worker:retention` (see below).

### Staff auth retention (TAB-P0-15)

`purgeExpiredStaffAuthArtifacts(pool, now)` deletes `staff_sessions` that expired or
were revoked more than 7 days ago, and never-accepted `staff_invites` that expired or
were revoked more than 7 days ago (verifiers only, one bounded batch of 500 per kind
per call, locked rows skipped). Live and recently ended rows and accepted invites are
never touched. The sweep runs via `npm run worker:retention`.

### Sign-in rate-limit bucket retention (TAB-P0-15)

`purgeStaleSignInRateLimitBuckets(pool, now)` deletes `staff_sign_in_rate_limit_buckets`
rows whose 15 minute window began more than 24 hours ago (digested keys only, one
bounded batch of 500 per call, locked rows skipped). Buckets inside the grace, including
exhausted ones that are still throttling, are never touched. The sweep runs via `npm run worker:retention`.

### Retention sweep runner (TAB-P0-15)

`runRetentionSweep(pool, now)` (`src/modules/maintenance/retention-sweep.ts`) runs the
patient auth, staff auth, sign-in rate-limit and guest exchange purges and the WU59
booking-receipt ciphertext scrub (`scrubExpiredBookingReceipts`) and the visit-patient notification inbox purge with one shared
clock. A failing task never stops the others and is reported by task name only.
`npm run worker:retention` is a one-shot entry point for an external scheduler: it logs
counts and failed task names and exits non-zero if any task failed. Scheduler
configuration itself is deployment-owned and not part of this repository slice.
