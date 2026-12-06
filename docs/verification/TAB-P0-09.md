# TAB-P0-09 verification record

Serves issue #1153. Evidence for the owner; it does not change any `PRODUCT.md` status. Matrix citations are in `docs/verification/p0-evidence-matrix.md` (section "TAB-P0-09").

## Scope and baseline

- Row: capability-bound guest booking arrival confirmation. Implementation: `src/app/api/public/bookings/check-in/route.ts`, `src/modules/public-guest-booking-check-in/index.ts`, `db/migrations/0028_public_guest_check_in_operations.sql`; design in `docs/product/wu65-capability-bound-guest-check-in.md`.
- Baseline: `main` at `07b8b342` (merge of #1152). Review attribution of the original WU65 PRs was not retrievable (`review: not audited` in the matrix).

## Added here

Two route-level regression tests in `tests/integration/public-guest-booking-check-in.test.ts`:

- cookie-only request refused: a live booking credential presented only in `Cookie` (including the real `__Host-tabibi_guest` name) returns 404 `guest_check_in_unavailable`, with the entry still `waiting`, zero audit rows and zero operation rows;
- `no-store` and `no-referrer` plus no echo of bearer or operationId on the 404 and 400 branches (previously asserted on 200 only).

Falsification: temporarily letting the route fall back to the cookie and skipping headers on non-200 responses made both tests fail; the route was restored before commit.

## Evidence per required item

| Required evidence | Verdict | Test |
| --- | --- | --- |
| Authorization-header-only bearer, opaque body `operationId`, 200 `{state,reconciled}` allow-list, no internal IDs | COVERED | `public-guest-booking-check-in.test.ts` "keeps the public route bearer-only, allow-listed, and matching the exact wire schema" |
| Exactly-once booking/queue/audit state, one privacy-safe audit | COVERED | same file, "atomically checks in once, increments the session version, emits one privacy-safe audit, and reconciles a same-operationId replay" |
| Same operationId serialization and lost-response replay | COVERED | "converges concurrent same-operationId check-ins ...", "reuses the same operationId after a simulated ambiguous transport failure ..." |
| Distinct operationId serialization | COVERED | "converges concurrent distinct-operationId races on one eligible booking into exactly one transition" |
| Scope: own booking only, cross-tenant, binding drift | COVERED | "keeps a capability scoped to its own booking within the same session", "rejects cross-clinic credential substitution ...", "rejects immutable patient-association drift ..." |
| 404 anti-oracle for expired, forged, revoked, terminal | COVERED | "fails closed for tampered, expired, revoked, drifted, and terminal bookings with zero check-in audit", "rejects a replayed operationId presented with an invalid capability ...", "returns the generic anti-oracle rejection for a missing or invalid bearer" |
| Terminal bookings rejected | COVERED | "rejects completed and no-show bookings without operational mutation", `wu73-terminal-booking-eta.test.ts` |
| Rollback on late failure, then exactly one execution | COVERED | "rolls back appointment, queue/session, audit, and the idempotency record on a late injected failure ..." |
| Malformed operationId and body rejected before lookup | COVERED | "rejects a malformed operationId before any resource lookup", "returns invalid_request for a missing, non-string, or malformed operationId body" |
| Status-class credential cannot authorize check-in | COVERED | `guest-credential-class-crossover.test.ts`, `tests/api/guest-credential-class-boundary.test.ts` (added with TAB-P0-08) |
| Status cookie cannot authorize check-in | COVERED (new) | "TAB-P0-09: refuses a cookie-only request ..." |
| Security headers and no echo on error branches | COVERED (new) | "TAB-P0-09: sets no-store and no-referrer on every rejection branch ..." |
| Retention of operation rows | COVERED | `guest-check-in-operation-retention.test.ts` |
| Same-document memory-only handoff, header-only polling | COVERED in matrix | `tests/e2e/guest-live-queue.spec.ts` (browser, not run here) |

## Not run or still open

- Arabic/French RTL/LTR browser tests (`tests/e2e/guest-live-queue-check-in.spec.ts`, `guest-live-queue.spec.ts`) were not executed in this WU; they rely on the CI browser job.
- Initial `POST /api/public/bookings` emitting `guestBearer` under `no-store` is owned by the TAB-P0-06 record.
- Independent non-author review of an exact head is required before this row can be called VERIFIED; this record is not that verdict.
