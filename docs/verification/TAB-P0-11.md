# TAB-P0-11 verification record

Serves issue #1157. Evidence for the owner; it does not change any `PRODUCT.md` status. Matrix citations are in `docs/verification/p0-evidence-matrix.md` (section "TAB-P0-11").

## Scope and baseline

- Row: versioned ETA audit and canonical source epochs with atomic latest-snapshot publication and safe stale-write rejection.
- Implementation: `db/migrations/0042_eta_source_epoch.sql`, `0043_clinic_eta_prior_epoch.sql`, `0044_eta_publication_claims.sql`; `src/modules/queue-eta-estimator/publication-claims.ts`, `receptionist-publication.ts`.
- Baseline: `main` at `73e67a5e` (merge of #1156). Related merged work: #587, #610, #705, #709, #714, #716.

## Added here

In `tests/integration/session-eta-source-epoch.test.ts`:

- "loses no bump when independent source changes commit in parallel": six parallel `check_in` commands on one session advance `eta_source_epoch` by exactly six; the other session stays at 0.
- "neither deadlocks nor loses a bump for opposite-direction transfers": two concurrent `session_id` swaps between two sessions both commit and each session is bumped by exactly two.

In `tests/integration/eta-publication-claim-service.test.ts`:

- "returns the existing claim to a fresh pool and service after a restart": a new pool and service instance retrying a published claim gets `existing` with the original claim id, and exactly one row remains.

## Evidence per criterion

| Criterion | Verdict | Test |
| --- | --- | --- |
| Parallel epoch CAS | COVERED | `eta-publication-claims.test.ts` "converges concurrent identical retries on one row", "blocks a session source change until an in-flight claim commits, then reports stale", "blocks first prior-epoch creation until an in-flight epoch-0 claim commits", "also serializes a direct insert against concurrent source changes"; `eta-publication-claim-service.test.ts` "concurrent identical publishes converge on one claim"; `session-eta-source-epoch.test.ts` the two parallel tests added here |
| Retry, restart, recompute | COVERED | `eta-publication-claim-service.test.ts` "recomputes from a fresh snapshot when a source moves mid-publish", "gives up with a stale error when the source keeps moving, publishing nothing", restart test added here |
| Stale rejection, never relabelled | COVERED | `eta-publication-claims.test.ts` "is stale (zero rows) after any source change, never relabelled", "is stale after a historical prior change from another session"; `eta-current-claim.test.ts` |
| Contract-version persistence and immutability | COVERED | `eta-contract-version-audit.test.ts` (persists exactly `eta-uncertainty/v1`, malformed refused, immutable) |
| Privacy-minimal audit | COVERED | `eta-publication-claims-privacy.test.ts` (allow-listed columns, version token and 64-hex digest only) |
| Rollback and error vectors | COVERED | `session-eta-source-epoch.test.ts` "rolls the epoch back with a rolled-back transaction", "refuses direct writes and decreases of the epoch"; `eta-publication-claims.test.ts` malformed digest, cross-tenant and wrong-session refusals |
| Epoch bump sources (lifecycle, ordering, delay, transfer, prior-epoch samples) | COVERED | `session-eta-source-epoch.test.ts`, `clinic-eta-prior-epoch.test.ts` |

## Not run or still open

- Browser-level ETA rendering and TAB-P0-12 transports are outside this row.
- Independent non-author review of an exact head is required before this row can be called VERIFIED; this record is not that verdict.
