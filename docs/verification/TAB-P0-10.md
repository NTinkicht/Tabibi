# TAB-P0-10 verification record

Serves issue #1155. Evidence for the owner; it does not change any `PRODUCT.md` status. Matrix citations are in `docs/verification/p0-evidence-matrix.md` (section "TAB-P0-10").

## Scope and baseline

- Row: deterministic ETA range, uncertainty, work-ahead, ongoing consultations, pause/delay and recomputation, with no guessed exact waiting-patient position.
- Implementation: `src/modules/queue-eta-estimator/` (`index.ts`, `snapshot.ts`, `uncertainty-v1.ts`), consumed by `src/modules/public-guest-live-queue-status/index.ts` and `src/modules/receptionist-dashboard/index.ts`.
- Baseline: `main` at `e4ce24bc` (merge of #1154). Latest green `CI` run on that commit: `47705868133`.

## Added here

One integration test in `tests/integration/public-guest-live-queue-status.test.ts`:

- "never counts an earlier-registered waiting guest ahead of a checked-in guest and publishes no ETA or position for waiting": two bookings in one open session with a declared 10-minute delay. The earlier-registered guest is still `waiting` and gets `eta: null`. The later checked-in guest gets `patientsAhead: 0` and a 10/10 range. Positive control: after the earlier guest checks in, it is checked-in with `patientsAhead: 1`.

Falsification: temporarily ordering `waiting` before `checked_in` in the `ordered` CTE made this test fail (`patientsAhead` 1 instead of 0); the source was restored before commit.

## Evidence per criterion

| Criterion | Verdict | Test |
| --- | --- | --- |
| Exact input/output vectors for range and uncertainty | COVERED | `queue-eta-estimator.test.ts` "keeps the established declared-delay and uncertainty arithmetic"; `eta-uncertainty-vectors.test.ts` per-vector determinism and invalid-input cases; `queue-eta-uncertainty-v1.test.ts` "follows committed acceptance vectors" |
| Sample precedence, clamping, invalid or future timestamps fail closed | COVERED | `queue-eta-estimator.test.ts` "prefers three current-session samples over historical evidence", "fails closed for invalid or future active-consultation timestamps" |
| Ongoing consultation and called work counted once | COVERED | `queue-eta-uncertainty-v1.test.ts` "counts called and active work exactly once"; `public-guest-live-queue-status.test.ts` "excludes terminal entries and orders patientsAhead across live queue states" |
| Pause: evidence only, never an advancing countdown | COVERED | `queue-eta-uncertainty-v1.test.ts` "preserves immutable paused evidence without authorizing a countdown"; `public-guest-live-queue-status.test.ts` "suppresses ETA while paused, restores it after resume ..." |
| Declared delay changes the range and the revision | COVERED | `public-guest-live-queue-status.test.ts` "declares, updates, and clears only the target session delay ..." |
| Checked-in versus waiting provisional behavior; no spurious position | COVERED (new) | the test added here, plus "reads a valid capability's own durably bound booking and queue participation" (waiting `eta: null`) |
| Fail closed on contradictory committed inputs, no legacy fallback | COVERED | `public-guest-live-queue-status.test.ts` "excludes terminal entries ..." (active slot without a start gives `eta: null`) |
| Recompute race assertions | COVERED | `wu68-historical-eta-concurrency.test.ts`, `receptionist-dashboard-concurrency.test.ts`, `public-guest-live-queue-status.test.ts` "keeps queue order, declared delay, and the observed-sample threshold on one committed PostgreSQL snapshot" |

## Not run or still open

- Epoch-fenced publication, claims and audit belong to TAB-P0-11 and are not verified here.
- Browser ETA rendering (`tests/e2e/guest-live-queue-eta.spec.ts`) was not executed in this WU; it relies on the CI browser job.
- Independent non-author review of an exact head is required before this row can be called VERIFIED; this record is not that verdict.
