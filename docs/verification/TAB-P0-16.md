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
| Guest arrival in the day | COVERED (same day, database level) | `release-clinic-day-guest-arrival.test.ts` "lets a guest arrive and follow staff progress in its own clinic without touching the other clinic" (two clinics, one guest booking each; the bearer check-in moves the entry to `checked_in`, staff `call` moves it to `called`, clinic B stays confirmed and waiting). Separate: TAB-P0-09 record. The browser rehearsal still has no guest-booked arrival |
| Lifecycle call/start/complete and no-show, same day | COVERED | same rehearsal: appointment-linked `complete_consultation` and queue `call`/`start`/`complete_consultation`, `no_show` |
| Session open, pause, resume, close, cancel | COVERED (same day) | `release-clinic-day-session-lifecycle.test.ts` "walks open, pause, resume, delay, blocked close, close and cancel with live entries" (call refused while paused with check-in allowed and no call audit, resume, close refused with active entries then allowed, resume on a closed session refused, a second session cancelled with its waiting and checked-in entries cascaded and one locale-only `session_cancelled` intent each, none for the closed session). Separate tests: `clinic-scheduling.test.ts`, `appointment-bulk-no-show.test.ts`, `session-cancel-outbox.test.ts`, `reception-console-session-bar.spec.ts`. The browser rehearsal itself still does not pause or close |
| Doctor delay declare, update, clear | COVERED (same day, database level) | same test: declare 15, update 30, clear against three checked-in entries, each bumping `eta_source_epoch` exactly once, entry states unchanged, stale `expectedVersion` refused with no epoch bump. Separate: `clinic-scheduling.test.ts`, `session-eta-source-epoch.test.ts`, `cross-tenant-sessions-queue.test.ts`, `doctor-view.spec.ts`. The same test asserts the produced notification per delay change (#1203): declare writes one pending `session_delayed` intent per checked-in entry with payload exactly `{locale, delayMinutes}` and no patient name, update supersedes it with version 2, clear leaves no pending or claimable delay intent, and the refused stale update writes none. Separate: `session-delay-outbox.test.ts` |
| ETA after each committed mutation | PARTIAL | ETA inputs are covered by the TAB-P0-10/11 records (`session-eta-source-epoch.test.ts` and the ETA unit suites); the rehearsal asserts order and notification keys but no ETA value or source epoch |
| Secure live status | PARTIAL (database level in the day) | `public-guest-live-queue-status.test.ts` "keeps a capability scoped to its own booking within the same session", "rejects cross-clinic credential substitution at the database boundary"; TAB-P0-08 and TAB-P0-12 records. `release-clinic-day-guest-arrival.test.ts` "keeps each guest capability and each clinic staff scope to its own clinic" reads the live status capability during the day (own state only, forged bearer refused with no effect, no identifier of the other clinic in the payload, cross-clinic staff mutation refused with a positive control). The browser rehearsal reads only the public waiting-room projection |
| Notification outbox in the day | COVERED | rehearsal asserts the outbox event keys and that no private patient name is stored in the rows |
| Dead letters and escalation | PARTIAL (separately only) | `guest-link-failure-escalation.test.ts` "lists only dead-lettered and expired intents of the clinic, newest first, with exact minimal shape"; `notification-delivery-exceptions.spec.ts` (handle a dead letter in fr and ar); TAB-P0-13 record marks external provider and escalation PARTIAL. No dead letter is produced or handled in the rehearsal |
| Incident recovery | PARTIAL | `npm run db:rehearse-recovery` in CI (guarded by `tests/unit/ci-release-gates.test.ts`), `notification-dispatch-worker.test.ts` "two workers on one database never deliver an intent twice"; no restart or worker outage is injected into the clinic day |
| Review and rollback acceptance | MISSING | `deployment-cutover-rollback-runbook.md` exists; no executed rollback drill or clinic-day rollback acceptance is recorded (see TAB-P0-15 record) |
| Load at clinic-day scale | COVERED | `scripts/load/clinic-day.ts` (`npm run db:clinic-day-load`, CI job), safety and threshold tests in `tests/unit/clinic-day-load.test.ts` |

## Not run or still open

- Independent VERIFIED verdicts for TAB-P0-01..15 (prerequisite, not plannable by this record).
- Candidate follow-up slices, each one extension of the clinic-day rehearsal (or a sibling integration test using the same fixture) with its own review:
  1. Done in `release-clinic-day-session-lifecycle.test.ts` (session lifecycle and cancelled second session).
  2. Done there for the ETA source epoch and the produced notification per delay change (#1203).
  3. Done in `release-clinic-day-guest-arrival.test.ts` (guest-booked arrival and status capability read during the day, refused across clinics).
  4. A dead-lettered intent surfaced on the clinic's exceptions read and marked handled, plus a worker restart mid-day that delivers each due intent once.
- Rollback acceptance and the staging drills listed in the TAB-P0-15 record (release time; never run here).
- Nothing was run against a real or staging database. Independent non-author review of an exact head is required before this row can be called VERIFIED; this record is not that verdict.
