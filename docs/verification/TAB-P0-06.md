# TAB-P0-06 verification record

Serves issue #1147. Evidence for the owner; it does not change any `PRODUCT.md` status. Matrix citations live in `docs/verification/p0-evidence-matrix.md` (section "TAB-P0-06"), machine-checked by `node scripts/verify-p0-evidence-matrix.mjs`. This record adds four matrix lines to that section: linked-queue cancellation, concurrent booking serialization, altered replay ciphertext and unavailable/rotated replay key.

## Scope and commit range

- Row text: book/confirm/reschedule where supported/cancel appointments, atomically create one waiting QueueEntry for the generated session, preserve registration order and appointment/queue terminal synchronization; preserve the WU59 authenticated-encrypted guest booking receipt, separate from the client bearer.
- Implementing and hardening PRs seen in `git log` of the cited tests: #111, #114, #251, #259, #618 (WU59 guest booking, ntk-reviewer APPROVED `1ae9c9463af7`), #623 to #626, #634, #757, #937 and #938 (receipt scrub and retention sweep), #940, plus the patient booking, cancellation and reschedule routes of TAB-P1-04 (#1004 to #1022). Reviewer attribution for most was not retrievable from the review API in this run, so the matrix records them as `review: not audited`.
- Baseline: `main` at `fe493c57`; CI run `47687859673` is green on it. The run on the head of the PR that adds this file is recorded in that PR body.

## Evidence per required item

| Required evidence | Verdict | Test |
| --- | --- | --- |
| booking creates exactly one waiting entry, no orphan or duplicate | COVERED | `tests/integration/appointment-booking.test.ts` "atomically creates one confirmed appointment linked to one waiting queue entry and preserves exact retry after check-in", "rejects a second patient booking for the same session under a different idempotency key without committing another pair"; `public-guest-booking-lifecycle-invariants.test.ts` "books exactly one waiting queue entry per confirmed appointment" |
| idempotency and operation retry | COVERED | `appointment-booking.test.ts` first test above and "rejects conflicting idempotency reuse, foreign patients, terminal sessions and invalid contact preferences without extra queue rows"; `patient-booking.test.ts` "replays an exact retry and rejects the same key for a different request"; `appointment-booking-outbox.test.ts` "keeps a single intent on exact retry" |
| concurrent capacity and registration order | COVERED | `appointment-booking.test.ts` "serializes concurrent walk-in and appointment registration through the shared session lock"; `patient-booking.test.ts` "serializes concurrent identical and distinct-key requests"; `public-guest-booking.test.ts` "converges concurrent equivalents and rolls back every row after a late failure". The appointment model has no numeric per-session booking cap; capacity is bounded by session status and one booking per patient per session, both asserted above |
| cancelled/terminal session rejection | COVERED | `appointment-booking.test.ts` "rejects conflicting idempotency reuse, foreign patients, terminal sessions ..."; `public-guest-booking.test.ts` "fails closed for inactive clinic, terminal session, and doctor-clinic association drift"; `patient-booking.test.ts` "rejects started, terminal and past sessions and tampered selections" |
| advance cancellation and appointment-cancelled linked queue effect | COVERED | `appointment-lifecycle.test.ts` "cancels appointment and linked queue atomically and rejects later resurrection"; `public-guest-booking-cancellation.test.ts` "atomically cancels appointment and queue once and emits one privacy-safe audit"; `patient-visit-cancellation-route.test.ts` "cancels the owner visit atomically with audit and order version bump"; session side: `appointment-booking.test.ts` "synchronizes whole-session cancellation into the linked appointment" |
| reschedule where supported | COVERED | `patient-visit-reschedule-route.test.ts` "moves the owner visit atomically: new waiting tail entry, old cancelled, window, audit, versions", "loses cleanly to a concurrent cancellation: no waiting entry is left behind" |
| terminal synchronization (check-in, no-show, completion vs cancel) | COVERED | `appointment-lifecycle.test.ts` "serializes simultaneous cancel/check-in without split state", "serializes conflicting terminal commands without a mismatched pair", "serializes appointment mutation against session terminalization without split state"; `public-guest-booking-lifecycle-invariants.test.ts` "forces cancellation to win ..." and "forces check-in to win ..." |
| WU59 same key + same fingerprint replays original `guestBearer`, no duplicate rows; different fingerprint generic conflict | COVERED | `public-guest-booking.test.ts` "creates one privacy-safe booking and replays the same usable capability" (identical result, unchanged row counts; changed name rejected with `PublicGuestBookingRejectedError`, counts unchanged) |
| ciphertext alteration fails closed | COVERED | `public-guest-booking.test.ts` "fails closed on an altered stored replay ciphertext and replays again once restored" (added here) |
| key unavailable fails closed | COVERED | `public-guest-booking.test.ts` "fails closed generically when the replay key is unavailable, without new rows" and "... is rotated ..." (added here) |
| authenticated credential ID equals receipt-joined credential ID, incl. authentic ciphertext swap | COVERED | `public-guest-booking.test.ts` "rejects swapping two genuine encrypted replay receipts between bookings" (both reject generically, originals restored, both exact retries succeed without new rows) |
| receipt retention, expiration and revocation audit | COVERED | `public-guest-booking.test.ts` "scrubs replay ciphertext only after the credential expires or is revoked", "scrubs a revoked credential early and rejects half-scrubbed receipt rows", "scrubs through the pool-level function the retention sweep calls"; `tests/unit/retention-sweep.test.ts` "booking_receipt_scrub" |

## Tests added by this record

Three tests in `tests/integration/public-guest-booking.test.ts` (real PostgreSQL): one flips a byte of the stored receipt ciphertext, the other two replay with `GUEST_BEARER_SIGNING_SECRET` removed or replaced. Each asserts `PublicGuestBookingRejectedError` with unchanged receipt, patient, appointment, queue entry, credential and audit counts, then restores the ciphertext or key and asserts the exact retry returns the original result with no new rows (positive control).

Falsification: making the `decryptBearer` catch rethrow the underlying error instead of `PublicGuestBookingRejectedError` fails all three new tests (non-generic error escapes); the code was restored.

## Residual gaps

- Review attribution: most cited PR reviews were not retrievable here, so most lines stay `review: not audited`.
- Check-in versus cancel races for staff and guest check-in are evidenced above, but the row assigns their verification to TAB-P0-07 and TAB-P0-09.
- As the row requires, scope binding is not claimed from the v1 GCM AAD (a constant); binding rests on the credential-ID check.

## Verdict

VERIFIED for implementation and test coverage: every required-evidence item maps to a passing test and none is PARTIAL or MISSING.
