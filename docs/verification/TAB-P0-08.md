# TAB-P0-08 verification record

Serves issue #1151. Evidence for the owner; it does not change any `PRODUCT.md` status. Matrix citations for this row live in `docs/verification/p0-evidence-matrix.md` (section "TAB-P0-08"). This record maps every required item of the row to a test, and fixes the cross-class gap that the matrix marked PARTIAL.

## Scope and commit range

- Row text: privacy-bound guest status access and encrypted exchange-link creation: short-lived single-use exchange ID, verifier-only persistence, HttpOnly status-only cookie minted only on exchange consumption, no cookie-to-Authorization conversion, privacy-minimal public reads, atomic transfer revocation and reissue, envelope-encrypted link intents with AAD binding and an external key. Provider dispatch, retry, scrub and dead letters are a TAB-P0-13 dependency.
- Implementing PRs seen in the cited tests and matrix: the exchange and credential foundation (migration `0014`), #738 (staff status link), #742 (envelope intents), #765 (credential class boundary), migration `0061` (stored `credential_class`). Reviewer attribution of the older PRs was not retrievable, so the matrix keeps `review: not audited` for them.
- Baseline: `main` at `303e64fd` (merge of #1150). The CI run on the head of the PR that adds this file is recorded in that PR body.

## Defect found and fixed here

Both guest credential classes use the same signed `<credentialId>.<secret>.<signature>` format, and `GuestAccessService.authorize` / `authorizeForStatusRead` never read `guest_credentials.credential_class`. On `303e64fd`:

- a booking-origin `guestBearer` placed in the status cookie was accepted by `GuestStatusService` (routes `guest/status`, `guest/status/stream`, active and terminal-summary paths) and `GuestNotificationInboxService` (`guest/inbox`, `guest/inbox/[itemId]/read`);
- an exchange-origin status bearer sent in `Authorization` was accepted by `PublicGuestBookingStatusService` (`public/bookings/status`) when the entry had an appointment.

This contradicts `SECURITY.md` "Class non-interchangeability is a release requirement". The fix adds an optional required class to `resolveBearer` (`src/modules/guest-access/index.ts`): the cookie-only services pass `'status'`, the booking status read passes `'booking'`, and the terminal-summary query in `src/modules/guest-status/index.ts` filters `credential_class='status'`. `authenticateGuestPush` (accepts both classes by design, `docs/design/pwa-push.md` section 3) keeps calling `authorize` without a class and still checks the class itself. Check-in, cancellation and the WU64 live-queue read already join the completed booking receipt and refused a status credential; a real-PostgreSQL regression for check-in is added.

## Evidence per required item

| Required evidence | Verdict | Test |
| --- | --- | --- |
| one-use exchange, verifier-only persistence, target binding | COVERED | `guest-access.test.ts` "persists only verifiers, then consumes exactly once with target binding and safe audit metadata" |
| no bearer verifier until consumption | COVERED | same test: `guest_credentials` has 0 rows after issuance and 1 after consumption |
| cookie issuance: Secure/HttpOnly, no credential in redirect | COVERED | `tests/api/guest-exchange.test.ts` "sets a hardened bearer cookie and redirects without credentials", "returns indistinguishable hardened rejection responses" |
| expiry | COVERED | `guest-access.test.ts` "rejects expiry and terminal targets without credential side effects"; `guest-exchange-retention.test.ts` "redeeming a purged exchange is rejected like any expired one" |
| rotation and revocation | COVERED | `guest-status-credential-rotation.test.ts` "rejects an old bearer when its exact credential is revoked after authorization"; `guest-status.test.ts` "rejects revoked, expired, and tampered signed credentials but preserves only a bounded terminal summary" |
| resend | COVERED | `guest-push-resend-route.test.ts` "issues a system push exchange and a resend intent for a bound endpoint"; `guest-push-link-sender.test.ts` "delivers a resend only to the binding that asked, never the newest one" |
| replay refusal | COVERED | `guest-access.test.ts` first test (second consumption rejected, credential count stays 1), "rejects a second exchange consumption while a live credential already exists" |
| cross-tenant and binding-drift refusal | COVERED | `guest-access.test.ts` first test (consumption with another clinic rejected), "authorizes issuance against the target clinic membership", "rejects a queue entry from another same-clinic session"; `staff-status-link.test.ts` "denies staff of another clinic (tenant isolation) and issues nothing"; `guest-status.test.ts` "binds each capability strictly to its own queue entry, never substituting a different same-clinic/same-session booking" |
| contact-less in-clinic guest gets no remote secret | COVERED | `guest-access.test.ts` "rejects contact-less issuance"; `walkin-queue.test.ts` "stores optional contact privately but creates no guest remote credential" |
| atomic transfer: old verifier revoked, fresh target exchange | COVERED | `queue-transfer.test.ts` "mints one target-bound single-use exchange and sealed transfer intent, usable once, with old authority dead"; `guest-push-transfer.test.ts` "moves the binding re-sealed to the target and issues a push transfer link to a push-only guest" |
| no leaked identifiers in public reads | COVERED | `guest-status.test.ts` "returns a bounded provisional arrival window for waiting guests without exposing an exact live position", "serves the cookie-authenticated API as no-store and rejects missing credentials generically" |
| authenticated AES-GCM envelope, AAD binding intent/entry/clinic, tamper rejection | COVERED | `tests/unit/guest-link-envelope.test.ts` "round-trips for the exact binding and never stores plaintext", "rejects any AAD binding drift (intent, entry, clinic)", "rejects tampered version, iv, ciphertext and tag segments", "rejects ciphertext swapped between otherwise identical intents" |
| no plaintext link, bearer or exchange ID in DB, audit or errors | COVERED | `guest-link-intents.test.ts` "stores only envelope ciphertext, never the plaintext material"; `guest-access.test.ts` first test (audit has no exchange ID or bearer); `staff-status-link.test.ts` "mints a link for same-clinic staff, stores only a verifier, and audits without link material"; unit "error messages carry no material, binding or secret". No test inspects process logs or metrics: no guest-access code path logs or emits a metric with this material (`git grep -n -e "console\." -e logger -e metric src/modules/guest-access` is empty on the baseline) |
| ciphertext TTL at most the exchange TTL (10 minutes) | COVERED | unit "expires at the TTL boundary and never exceeds the exchange TTL", "caps expiry at the exchange absolute deadline and rejects expired ones"; `guest-link-intents.test.ts` "database rejects ciphertext on terminal rows and TTL above ten minutes" |
| wrong or missing key fails closed, no plaintext fallback | COVERED | unit "fails closed with the wrong key", "refuses a missing or short key without a plaintext fallback"; `guest-link-intents.test.ts` "rejects an entry from another clinic and fails closed on a short secret", "dead-letters a wrong-key envelope without calling the sender" |
| provider retry, restart, scrub, dead letter | TAB-P0-13 | not required for this row; existing coverage in `guest-link-intents.test.ts` is cited by TAB-P0-13 |
| booking bearer refused on cookie-only routes | COVERED | added here, `guest-credential-class-crossover.test.ts` "cookie-only status reads refuse a booking bearer placed in the status cookie", "the terminal summary path also refuses a booking bearer", "the cookie-only guest inbox refuses a booking bearer"; transport level: `tests/api/guest-credential-class-boundary.test.ts` "cookie-only route %s ignores the booking Authorization bearer" |
| status cookie refused on WU63/WU64/WU65 Authorization routes | COVERED | added here, "the Authorization-only booking status read refuses an exchange-origin status bearer", "WU65 explicit check-in refuses an exchange-origin status bearer and writes nothing"; transport level: "Authorization-only route %s ignores the exchange status cookie" |
| terminal summary only, 15-minute grace, live data revoked immediately | COVERED | `guest-status.test.ts` "enforces the 15-minute terminal grace at T0, T0+15m and T0+15m+epsilon", "rejects revoked, expired, and tampered signed credentials but preserves only a bounded terminal summary" |

## Tests added by this record

`tests/integration/guest-credential-class-crossover.test.ts` (5 tests, real PostgreSQL). Each test books through `PublicGuestBookingService`, mints a status credential for the same entry through a real exchange, and asserts that the credential of the right class succeeds (positive control) and the other class is refused with the route's generic rejection.

Falsification: with the four `src/` changes reverted to `303e64fd`, the four status, inbox and booking-status tests fail with "promise resolved instead of rejecting". With only the terminal-summary `credential_class` filter removed, "the terminal summary path also refuses a booking bearer" fails. The check-in test passes on `303e64fd` too: it is a regression guard for the existing receipt join.

## Verdict

VERIFIED for implementation and test coverage once this record's PR merges: every required item maps to a passing test and none is PARTIAL or MISSING. Provider delivery behavior is deferred to TAB-P0-13 as the row states.
