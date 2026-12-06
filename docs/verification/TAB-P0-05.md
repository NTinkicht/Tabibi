# TAB-P0-05 verification record

Serves issue #1139. Evidence for the owner; it does not change any `PRODUCT.md` status. Matrix citations live in `docs/verification/p0-evidence-matrix.md` (section "TAB-P0-05"), machine-checked by `node scripts/verify-p0-evidence-matrix.mjs`. This record also upgrades the one PARTIAL line in that section (outbox atomicity per transition) to COVERED.

## Scope and commit range

- Row text: PostgreSQL serialized queue/session mutation and doctor-global lock foundation over TAB-P0-04 (#578, #590): version CAS, session open/pause/resume/close/cancel, call/start/complete, immutable event/audit writes, atomic base outbox intents, exact retries.
- Implementing and hardening PRs seen in `git log` of the cited tests: #604 (call-next race), #676 and #680 (cancellation and close preconditions), #917 and #919 (session cancel and delay outbox), #925, #979 (per-transition retry and outbox), #988 (both-order race matrix), plus `ef4dee74` (queue status gate). Reviewer attribution for these was not retrievable from the review API in this run, so the matrix records them as `reviewer not audited`.
- Baseline: `main` at `6187690e`; CI run `47671312601` is green on it. The run on the head of the PR that adds this file is recorded in that PR body.

## Evidence per required item

| Required evidence | Verdict | Test |
| --- | --- | --- |
| open/open one winner | COVERED | `tests/integration/clinic-scheduling.test.ts` "allows exactly one cross-clinic open/open contender" (barrier race, one fulfilled, one `SessionConflictError`) |
| open/resume one winner | COVERED | same file, "allows exactly one cross-clinic open/resume contender" (exactly one open session for the doctor afterwards); also "blocks cross-clinic opening while a paused session still has an active consultation" |
| start/start one winner, no deadlock | COVERED | same file, "allows exactly one concurrent cross-clinic doctor-global consultation transition" (database guard, SQLSTATE 23514) and "serializes a QueueService start against a direct cross-clinic writer without deadlock" (asserts the loser is not 40P01); same-session: `queue-lifecycle.test.ts` "enforces clinic isolation and one called/consulting patient under concurrent commands", `queue-adversarial.test.ts` "serializes concurrent call attempts into exactly one called slot" |
| planned and paused reject call-next/start | COVERED | `queue-session-status-gate.test.ts` per-cell tests `planned session + call`, `planned session + start_consultation`, `paused session + call`, `paused session + start_consultation` (refusal writes nothing; paused still allows complete_consultation; "does not make a paused refusal sticky"); race: `queue-command-race-matrix.test.ts` "pause before call-next: the call is refused and nothing is called" |
| closed/cancelled terminal, deny all further active mutations | COVERED | queue side: `queue-session-status-gate.test.ts` closed and cancelled rows for all six queue commands; session side (added here): `session-command-status-gate.test.ts` closed and cancelled x open/pause/resume/close/cancel, 10 refusal cells; delay: `session-delay-hardening.test.ts` "serializes delay against terminal %s and rejects later delay changes"; `clinic-scheduling.test.ts` "rejects cross-clinic session IDs and terminal-state transitions" |
| cancellation rejects active consultation | COVERED | `walkin-queue.test.ts` "refuses session cancellation while a consultation is active and writes nothing" (same key refused twice, so no receipt is stored; cancels and cascades after completion) |
| cancellation resolves seeded entries atomically | COVERED | same test (waiting and checked_in cascaded with 3 audits); `session-cancel-outbox.test.ts` "writes one pending session_cancelled intent per cascaded entry only", "rolls back status, entries, audit, receipt and outbox on outbox failure"; `queue-command-race-matrix.test.ts` "call-next before whole-session cancel: the called entry is cascaded to cancelled" |
| exact retry | COVERED | `queue-command-outbox-atomicity.test.ts` "exact retry of %s replays the receipt and adds no audit, receipt or intent" for every queue command; `session-cancel-outbox.test.ts` "replays an exact retry without adding intents"; `session-delay-outbox.test.ts` "replays an exact retry without adding intents"; `queue-lifecycle.test.ts` "returns exact retry, rejects conflicting reuse, and reauthorizes receipts" |
| rollback | COVERED | `queue-command-outbox-atomicity.test.ts` "rolls back state, audit, receipt and outbox when the outbox write fails"; session cancel and delay outbox equivalents (each with a positive control that the same command succeeds once the injected failure is removed) |
| delay ordering against close/cancel | COVERED | `session-delay-hardening.test.ts` "serializes delay against terminal %s and rejects later delay changes" (close and cancel, one terminal audit, late delay rejected); "serializes truly concurrent update-delay and clear-delay commands" |
| no deadlock or duplicate mutation | COVERED | deadlock assertion in the mixed start race above; duplicate mutation: `queue-adversarial.test.ts` fixed-seed replay "preserves invariants after every step", one-winner assertions above |

## Test added by this record

`tests/integration/session-command-status-gate.test.ts` (26 tests, real PostgreSQL): every session status x session command cell. Allowed cells assert the target status plus exactly one audit event and one receipt (the positive controls); refused cells assert `SessionConflictError`, an unchanged status, audit and receipt count, and that a retry of the same key is refused again rather than replayed. Before this, only `cancelled -> open` was proven against the database; the other terminal and illegal cells were proven only by the pure 5x5 unit matrix.

Falsification: replacing the `applySessionCommand(...) === null` guard in `SessionService.command` with `false` makes 17 of the 26 tests fail (every refusal cell); the guard was restored.

## Residual gaps

- Review attribution: the cited PR reviews were not retrievable here, so most lines stay `review: not audited`; the matrix does not claim independent review for them.
- Matrix lines cite tests by title prefix; the status-gate cell titles are generated, so those lines cite the stable coverage-guard test of the same file.

## Verdict

VERIFIED for implementation and test coverage: every required-evidence item maps to a passing test and none is PARTIAL or MISSING.
