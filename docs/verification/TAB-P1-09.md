# TAB-P1-09 verification record

Serves issue #1175. Evidence for the owner; it does not change any `PRODUCT.md` status and is not an independent VERIFIED verdict.

## Scope and baseline

- Row: receptionist-initiated defer (`PRODUCT.md` row 25, status `VERIFY`, #1044-#1059).
- Implementation: `src/modules/queue/defer.ts` (`QueueDeferService`), `src/modules/queue/` defer planning contract (`queue-defer/v1`), the `defer` route under `src/app/api/clinics/[clinicId]/sessions/[sessionId]/queue/[entryId]/`, clinic policy `queue_defer_enabled`.
- Baseline: `main` at `890d2471` (merge of #1174). Green `CI` run on the preceding main commit `9b41f5f6`: `48987305276`. The `CI` run for `890d2471` (`48990967206`) was still in progress when this record was written; the PR's own CI run is the gating evidence for the added test.

## Added here

`tests/integration/queue-defer-state-refusals.test.ts` (real PostgreSQL), one positive control and a five-state refusal matrix:

- Positive control: a `checked_in` entry defers, one `queue_entry.defer` audit row is added and the order version advances by one.
- `waiting`, `in_consultation`, `completed`, `cancelled`, `no_show`: each refuses with `Only checked-in or called entries can be deferred` (the reason is asserted, so the control distinguishes refusal from setup error). A snapshot of every entry's state, eligibility order and priority order, the audit count, the command receipt count, the session order version and the ETA source epoch is unchanged, and a bystander checked-in entry's row is unchanged.

Already covered before this change for entry rows only: `queue-defer.test.ts` "refuses %s" (`waiting`, `in_consultation`, `completed`) and "refuses a cancelled entry". `no_show` was MISSING, and no existing refusal asserted the audit count, receipts or version.

## Evidence per criterion

| Criterion clause | Verdict | Test |
| --- | --- | --- |
| Positive: `checked_in` defers to fresh tail | COVERED | `queue-defer.test.ts` "moves a checked_in entry to a fresh tail, audits it, bumps order version and ETA epoch"; unit "defers a checked_in entry to a fresh tail" |
| Positive: `called` returns to `checked_in` at the tail | COVERED | `queue-defer.test.ts` "returns a called entry to checked_in at the tail so the next entry is called"; unit "returns a called entry to checked_in and clears the called slot" |
| Negative: waiting, active, terminal states | COVERED (new for `no_show`, and for audit/receipt/version/epoch unchanged) | `queue-defer-state-refusals.test.ts`; unit "refuses every state other than checked_in and called" |
| Negative: session not open, policy off, bad reason | COVERED | `queue-defer.test.ts` "refuses a paused (not open) session", "refuses when clinic policy is disabled ...", "refuses empty and over-long reasons"; `clinic-defer-policy.test.ts` |
| Authorized reason and audit | COVERED | "moves a checked_in entry ..." (audit metadata reason/from/to); "refuses a doctor-role actor and an outsider ..."; `cross-tenant-sessions-queue.test.ts` "queue defer is policy gated, denied to other clinics and doctors, allowed to reception" |
| Nonduplicate fresh tail | COVERED | "gives concurrent defers of different entries unique tails" |
| No priority leak | COVERED | "does not preserve priority and compacts the remaining cohort"; unit "never preserves a previous priority slot" |
| Defer vs call, start, close, cancel, transfer on PostgreSQL | COVERED | "serializes defer against a concurrent call ...", "settles defer against start_consultation ...", "never lets a session close succeed while a deferred entry is still active", "settles defer against session cancel coherently ...", "settles defer against transfer so the entry is active in exactly one session" |
| Cross-clinic race and isolation | COVERED (#1185) | "is isolated across clinics" and the HTTP denial in `cross-tenant-sessions-queue.test.ts` cover sequential refusal. `queue-defer-cross-clinic-race.test.ts` (real PostgreSQL) races same-actor, same-key defers in two clinics against a clinic B admin addressing clinic A's entry (through A's session and through B's own): each clinic's defer moves only its own entry, each session version advances by one, receipts and `queue_entry.defer` audit rows stay per clinic, the racers are refused with the not-found errors and leave nothing, and a same-key replay in each clinic returns that clinic's own receipt. Positive control: the same admin defers in its own clinic in the same race |
| Exactly-once retries | COVERED | "replays idempotently and rejects a reused key for a different command", "applies two concurrent same-key defers exactly once" |
| Linked appointment stays checked-in | COVERED | "keeps the linked appointment checked_in for checked_in and called entries" |
| ETA / notification stream version and source epoch recompute | COVERED (stream identity added by #1191) | version and epoch in "moves a checked_in entry ..."; withdrawal of an undelivered `patient_called` intent in "withdraws an undelivered patient_called intent ..."; guest status stream identity (the fields `snapshotVersion` in `src/app/api/guest/status/stream/route.ts` compares before emitting a change event) in `queue-defer-guest-status.test.ts` "changes a bystander guest stream identity after a committed defer and no guest identity after a refused defer": a `waiting` defer refused with its reason leaves both guests' full snapshots equal at a fixed clock (no change event possible), then a committed defer moves the bystander with `queueOrderVersion` exactly +1 and `delayVersion` unchanged. The booking-origin header stream is not exercised by this test |
| Guest status privacy | COVERED | `queue-defer-guest-status.test.ts` (all three tests) |
| Arabic/French staff and browser parity | COVERED in CI only | `reception-console-defer.spec.ts` runs per locale ("defer ${locale}: ..."); not executed in this WU, relies on the CI browser job |

## Not run or still open

- Playwright (`reception-console-defer.spec.ts`) was not run locally.
- Gaps: none against the clause list above. The concurrent cross-clinic defer race was added by #1185 and the guest status stream identity test by #1191.
- Promotion of TAB-P1-09 to VERIFIED needs an independent non-author review of an exact head and TAB-P0-04, 05, 07, 09, 10, 11 and 13 VERIFIED.
