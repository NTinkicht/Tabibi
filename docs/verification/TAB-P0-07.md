# TAB-P0-07 verification record

Serves issue #1149. Evidence for the owner; it does not change any `PRODUCT.md` status. Matrix citations for this row live in `docs/verification/p0-evidence-matrix.md` (section "TAB-P0-07"). This record maps every required item of the row to a test and adds the refusal tests the matrix lacked.

## Scope and commit range

- Row text: receptionist guest/contact-less walk-in registration, authorized staff check-in, no-show and bulk close-time resolution, restore, transfer, and permission-gated priority insert or move under the canonical ordering contract (explicit role, nonempty reason, server-side clinic/session eligibility, serialization with call/start/transfer/cancel, immutable registration order).
- Implementing and hardening PRs seen in the cited tests and matrix: #623 to #626, #683 (priority, ntk-reviewer APPROVED `f0b3c3424c4a`), #759 to #763 (restore and priority races), #810 (restore and transfer API), the WU172 to WU182 bulk no-show series, #1044 to #1059 (defer, not part of this row). Reviewer attribution of the older WU-era PRs was not retrievable, so the matrix keeps `review: not audited` for them.
- Baseline: `main` at `6bf59cd0` (merge of #1148). The CI run on the head of the PR that adds this file is recorded in that PR body. Transfer tests (`queue-transfer.test.ts`) are being extended by open PR #1146 for virtual entries; this record cites only titles present on main.

## Evidence per required item

| Required evidence | Verdict | Test |
| --- | --- | --- |
| contact-less registration, no PII exposed | COVERED | `walkin-queue.test.ts` "registers a contact-less patient as waiting without exposing PII in the public representation", "stores optional contact privately but creates no guest remote credential" |
| same/different operation ID replay | COVERED | `walkin-queue.test.ts` "returns the same records on exact retry, rejects key reuse with different content, and reauthorizes retries"; `queue-restore.test.ts` and `queue-transfer.test.ts` "is idempotent and rejects key reuse for a different request"; reorder: `queue-priority.test.ts` "inserts and moves a contiguous priority cohort without rewriting evidence" (exact retry) and, added here, "refuses a closed session, reuse of a key for another request, and replays an exact retry once" |
| registration serialization, contiguous immutable order | COVERED | `walkin-queue.test.ts` "serializes concurrent registrations into distinct contiguous immutable order values"; `queue-priority.test.ts` "inserts and moves a contiguous priority cohort without rewriting evidence" asserts registration and eligibility order unchanged |
| staff check-in | COVERED | `queue-priority.test.ts` setup drives `check_in` for every entry; `queue-command-race-matrix.test.ts` "check-in before call-next: the newly eligible entry stays behind the committed cohort", "call-next before check-in: the call never selects the late entry"; `appointment-lifecycle.test.ts` "checks in appointment and linked queue atomically and makes exact retry side-effect free" |
| staff check-in versus cancellation / bulk no-show | COVERED | `appointment-lifecycle.test.ts` "serializes simultaneous cancel/check-in without split state"; `appointment-bulk-no-show.test.ts` "serializes concurrent appointment check-in against bulk absence", "serializes appointment cancellation against bulk absence with no split pair" |
| no-show and bulk close-time resolution | COVERED | `appointment-bulk-no-show.test.ts` "only resolves an appointment once its clinic-configured grace has expired", "never reclassifies cancelled or arrived appointments and leaves queue revision unchanged", "keeps normal close explicit and blocked until booked absence is resolved", "WU175 completes a mixed clinic day only after explicit resolution, with committed ETA and audit evidence"; `appointment-lifecycle.test.ts` "maps no-show to both records and makes the exact retry side-effect free" |
| restore (cancelled and no-show), no priority carried back | COVERED | `queue-restore.test.ts` "restores a cancelled entry to waiting, keeping identity and label", "restores a no-show and checks in at a fresh eligibility tail", "never carries live priority back", "serializes concurrent restores to exactly one success", "preserves audit history and writes a restore audit event" |
| restore and transfer wrong-role, missing-reason, cross-clinic denial | COVERED | `queue-restore.test.ts` "requires a reason and a receptionist or clinic admin", "refuses a closed session and an entry from another session or clinic"; `queue-transfer.test.ts` "requires a reason and a receptionist or clinic admin" |
| transfer atomic with appointment and queue state, serialized | COVERED | `queue-transfer.test.ts` "keeps a waiting entry waiting at the target and cancels the source", "serializes concurrent transfers of one entry to exactly one success"; `appointment-recovery-race.test.ts` "serializes transfer ahead of a queued cancellation without split state" |
| priority insert 1..N+1 and move 1..N, invalid bounds rejected | COVERED | `queue-priority.test.ts` "supports waiting inserts, enforces insert/move bounds, roles, and tenants" (positions beyond the maximum rejected); pure contract in `queue-lifecycle-contract` (see TAB-P0-04) |
| priority role and tenant denial | COVERED | same test: other-clinic receptionist gets `QueueConflictError`, a doctor without a membership gets `AuthorizationError`. Owner decision #817 allows the owning doctor, receptionist and clinic admin |
| priority requires a nonempty recorded reason | COVERED | added here: "refuses a missing, blank or oversized reason and writes nothing; a valid reason commits" (empty, whitespace and 501 characters raise `QueueValidationError`; receipts, audits, version and priority rows unchanged; the audit metadata carries the reason in `queue-priority.test.ts`) |
| priority eligibility: only waiting or checked_in | COVERED | added here: "refuses called, in-consultation, completed, cancelled and no-show entries; a checked-in entry is the positive control" |
| priority refused outside an open or paused session | COVERED | added here: "refuses a closed session, reuse of a key for another request, and replays an exact retry once" (cancelled session, nothing written) |
| waiting priority cannot be called until checked in | COVERED | `queue-priority.test.ts` "calls checked-in priority entries first and rejects stale reorder after lifecycle mutation"; vector `waiting-priority-not-callable` (TAB-P0-04) |
| contiguous slots after call/transfer/terminal exit | COVERED | `queue-priority.test.ts` "compacts the priority cohort on lifecycle exit and exact-retries once"; `queue-transfer.test.ts` "compacts the source priority queue when a prioritised entry leaves" |
| competing insert/move/call/start/transfer/cancel/restore races | COVERED | `queue-priority.test.ts` "serializes concurrent priority inserts and rejects the stale command"; `queue-priority-race.test.ts` (three held-lock tests); `queue-restore-race.test.ts` (six tests, including priority insert versus transfer); `queue-command-race-matrix.test.ts` (fixed-seed sequence and pairwise call/pause/cancel) |
| one audit event per committed mutation | COVERED | `queue-priority.test.ts` asserts one `queue_entry.reordered` event per commit with previous and resulting version; the added tests assert audit count 1 after one commit and unchanged after each refusal |
| Arabic/French keyboard and recovery UI | COVERED | `tests/e2e/receptionist-bilingual-accessibility.spec.ts` "receptionist queue stays clinic-scoped, private, bilingual, and keyboard operable"; `reception-console-restore-transfer.spec.ts` (both locales: restore, rejected restore, transfer reason and target); `reception-console-keyboard.spec.ts` "keyboard-only check-in, call, start and complete issue one command each" |

## Tests added by this record

`tests/integration/queue-priority-refusals.test.ts` (3 tests, real PostgreSQL): reason validation, entry-state and session-state eligibility, key reuse and exact replay. Every refusal asserts the specific reason text or error class and that receipts, audit rows, `queue_order_version` and priority slots are unchanged; each has a committing positive control.

Falsification: widening the eligibility check in `QueueService.reorder` to accept `called` fails "refuses called, in-consultation, completed, cancelled and no-show entries"; the source was restored.

## Residual gaps

- ETA and notification implications: the row asks for source/ETA/notification stream implications per committed mutation. A reorder bumps `queue_order_version` (asserted); recompute of the ETA source epoch from that version belongs to TAB-P0-10/11 and is evidenced there, not re-derived here.
- Review attribution: most cited PRs stay `review: not audited`; #683 is the only priority PR with a recorded exact-head approval.
- Transfer of virtual-join entries is the subject of PR #1146 and is not claimed here.

## Verdict

VERIFIED for implementation and test coverage of the staff-operation criteria: every required-evidence item maps to a passing test and none is PARTIAL or MISSING. The ETA stream clause is deferred to TAB-P0-10/11 as stated above.
