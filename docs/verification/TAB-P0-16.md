# TAB-P0-16 verification record

Serves issue #1167. Evidence for the owner; it does not change any `PRODUCT.md` status. TAB-P0-16 has no section in `docs/verification/p0-evidence-matrix.md` (the matrix and its checker cover TAB-P0-01..15); the citations below were located by hand on the baseline.

## Scope and baseline

- Row: final P0 synthetic full clinic-day verification after TAB-P0-01..15 have all been individually VERIFIED: bilingual multi-clinic appointment, staff/guest arrival, lifecycle, ETA, secure live status, notification outbox/dead letters, incident recovery and review/rollback acceptance. Exit criterion: complete open/pause/resume/close/cancel and doctor delay declare/update/clear flows, notification escalation and recovery, no unresolved BLOCKER/MAJOR or equivalent Medium+ findings, and TAB-P0-16 itself independently VERIFIED.
- Implementation and contract: `docs/release/bilingual-full-day-clinic-acceptance.md` (WU49), `tests/TEST_MATRIX.md`, `tests/e2e/bilingual-full-day-clinic-acceptance.spec.ts`, `scripts/load/clinic-day.ts`, `scripts/db/rehearse-backup-restore.ts`, `docs/release/deployment-cutover-rollback-runbook.md`.
- Baseline: `main` at `0c8c8182` (merge of #1166).

## Prerequisites (TAB-P0-01..15)

Every prerequisite row has a record in this directory (`TAB-P0-01.md` .. `TAB-P0-15.md`, the last one #1166). None of them is an independent VERIFIED verdict: each says so, and the matrix proposes `VERIFY`, not `VERIFIED`, for all fifteen rows (section "Proposed status per row"). Open items carried by the prerequisites include the TAB-P0-13 external provider and escalation (PARTIAL), the TAB-P0-14 assistive-technology run, and the TAB-P0-15 release-time drills (staging rollback, ciphertext inspection on a release database, dump redaction). PRODUCT.md exit rule 4 therefore blocks a TAB-P0-16 VERIFIED verdict regardless of the evidence below.

## Evidence per criterion

"Same day" means the flow runs inside the one synthetic clinic-day rehearsal (`bilingual-full-day-clinic-acceptance.spec.ts`, real PostgreSQL, two clinics). "Separately" means a requirement-specific test exists, but outside that rehearsal.

| Criterion | Verdict | Test |
| --- | --- | --- |
| Bilingual multi-clinic day, same day | COVERED | `bilingual-full-day-clinic-acceptance.spec.ts` "rehearses one bounded bilingual clinic day without tenant or patient leakage" (two clinics, fr/ltr and ar/rtl reception and waiting-room rendering, keyboard locale switch, private names and the other clinic absent from public output); `release-bilingual-isolation.spec.ts`; `release-clinic-day-isolation.test.ts` "progresses two real clinic queues independently and rejects cross-clinic mutation" |
| Scheduled and walk-in arrival, staff check-in, same day | COVERED | same rehearsal: scheduled entry, two walk-ins, check-in, deterministic order asserted |
| Guest arrival in the day | PARTIAL | guest booking arrival is tested separately (TAB-P0-09 record); the rehearsal has no guest-booked arrival |
| Lifecycle call/start/complete and no-show, same day | COVERED | same rehearsal: appointment-linked `complete_consultation` and queue `call`/`start`/`complete_consultation`, `no_show` |
| Session open, pause, resume, close, cancel | PARTIAL (separately only) | `clinic-scheduling.test.ts` "refuses open on a paused session and resume on a planned one without writing", "allows exactly one cross-clinic open/resume contender"; `appointment-bulk-no-show.test.ts` "keeps normal close explicit and blocked until booked absence is resolved"; `session-cancel-outbox.test.ts` "writes one pending session_cancelled intent per cascaded entry only"; `reception-console-session-bar.spec.ts` (pause banner, rejected close). The rehearsal itself never pauses, resumes, closes or cancels its session |
| Doctor delay declare, update, clear | PARTIAL (separately only) | `clinic-scheduling.test.ts` "validates, versions, updates, clears, and idempotently retries delay declarations"; `session-eta-source-epoch.test.ts` "bumps for delay declare, update and clear, and not for a refused or replayed delay"; `cross-tenant-sessions-queue.test.ts` "session commands and delay are denied across clinics and to a non-owning doctor, changing nothing"; `doctor-view.spec.ts` delay stepper. In the rehearsal a delay appears only as a produced `estimate_changed_materially` notification, not as a delay command |
| ETA after each committed mutation | PARTIAL | ETA inputs are covered by the TAB-P0-10/11 records (`session-eta-source-epoch.test.ts` and the ETA unit suites); the rehearsal asserts order and notification keys but no ETA value or source epoch |
| Secure live status | PARTIAL (separately only) | `public-guest-live-queue-status.test.ts` "keeps a capability scoped to its own booking within the same session", "rejects cross-clinic credential substitution at the database boundary"; TAB-P0-08 and TAB-P0-12 records. The rehearsal reads only the public waiting-room projection |
| Notification outbox in the day | COVERED | rehearsal asserts the outbox event keys and that no private patient name is stored in the rows |
| Dead letters and escalation | PARTIAL (separately only) | `guest-link-failure-escalation.test.ts` "lists only dead-lettered and expired intents of the clinic, newest first, with exact minimal shape"; `notification-delivery-exceptions.spec.ts` (handle a dead letter in fr and ar); TAB-P0-13 record marks external provider and escalation PARTIAL. No dead letter is produced or handled in the rehearsal |
| Incident recovery | PARTIAL | `npm run db:rehearse-recovery` in CI (guarded by `tests/unit/ci-release-gates.test.ts`), `notification-dispatch-worker.test.ts` "two workers on one database never deliver an intent twice"; no restart or worker outage is injected into the clinic day |
| Review and rollback acceptance | MISSING | `deployment-cutover-rollback-runbook.md` exists; no executed rollback drill or clinic-day rollback acceptance is recorded (see TAB-P0-15 record) |
| Load at clinic-day scale | COVERED | `scripts/load/clinic-day.ts` (`npm run db:clinic-day-load`, CI job), safety and threshold tests in `tests/unit/clinic-day-load.test.ts` |

## Not run or still open

- Independent VERIFIED verdicts for TAB-P0-01..15 (prerequisite, not plannable by this record).
- Candidate follow-up slices, each one extension of the clinic-day rehearsal (or a sibling integration test using the same fixture) with its own review:
  1. Session lifecycle inside the day: open, pause (call refused while paused), resume, close blocked while entries are unresolved, then close; plus a cancelled second session with its `session_cancelled` intents.
  2. Doctor delay declare, update and clear inside the day, asserting the session ETA source epoch and the produced notification per committed change.
  3. A guest-booked arrival with its status capability read during the day and refused for the other clinic.
  4. A dead-lettered intent surfaced on the clinic's exceptions read and marked handled, plus a worker restart mid-day that delivers each due intent once.
- Rollback acceptance and the staging drills listed in the TAB-P0-15 record (release time; never run here).
- Nothing was run against a real or staging database. Independent non-author review of an exact head is required before this row can be called VERIFIED; this record is not that verdict.
