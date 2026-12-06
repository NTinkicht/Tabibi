# TAB-P0-02 verification record

Serves issue #1135. Evidence for the owner; it does not change any `PRODUCT.md` status. Criteria and citations live in `docs/verification/p0-evidence-matrix.md` (section "TAB-P0-02"), which `node scripts/verify-p0-evidence-matrix.mjs` machine-checks.

## Scope and commit range

- Matrix baseline `7450a943`; reconciled against `main` at `be7bf600` (PR #1134). Latest green `CI` run on that commit: `47651737603`. The run on the head of the PR that adds this file is recorded in that PR body.
- Row text: clinic locations, staff assignments, doctor availability, consultation types/durations, schedules, holidays, deterministic generated planned sessions, schedule-level doctor collision validation. Live cross-clinic open/resume exclusivity belongs to TAB-P0-05 and is only cross-referenced.

## Evidence per clause

| Clause | Verdict | Test |
| --- | --- | --- |
| Clinic locations | COVERED | `tests/integration/clinic-settings-http-api.test.ts` "lets the clinic admin set the location and every staff role read it back" |
| Staff assignments | COVERED | `tests/integration/staff-assignment-integrity.test.ts` "serializes concurrent mutual demotion so exactly one admin remains" |
| Doctor availability (absences) | COVERED | `tests/integration/doctor-absences.test.ts` "skips only that doctor in that clinic during generation" |
| Consultation types and durations | COVERED | `tests/integration/consultation-types.test.ts` "accepts the duration bounds and the longest code and label" |
| Schedules and deterministic generation | COVERED | `tests/integration/clinic-scheduling.test.ts` "generates seven days idempotently and prevents concurrent duplicates" |
| Holidays (closures) | COVERED | `tests/integration/clinic-closures.test.ts` "skips a closure day during generation and keeps other days and clinics" |
| Timezone and DST | COVERED | `tests/integration/clinic-timezone-dst.test.ts`, `tests/integration/scheduling-dst-gap.test.ts` |
| Schedule-level doctor collision | COVERED | `tests/integration/schedule-template-collision.test.ts`, `tests/integration/doctor-session-overlap.test.ts` (including a session spanning midnight) |

Each race-sensitive clause (closure, absence, template create/reactivate, manual session versus generation, demotion) has a concurrent test asserting exactly one winner and no partial write.

## Local execution

Twelve integration files run together on real PostgreSQL 16: 12 files passed, 199 tests passed, 0 skipped, 0 failed. Files: clinic-closures, clinic-closure-removal, doctor-absences, schedule-template-collision, schedule-template-activation, staff-assignment-integrity, consultation-types, clinic-settings-http-api, doctor-session-overlap, clinic-timezone-dst, scheduling-dst-gap, clinic-scheduling.

## Residual gaps

- Review attribution: lines marked `review: not audited` predate the per-PR reviewer record. Implementation and tests are located and run in CI; the independent reviewer of each was not reconstructed.
- Test bodies were located and executed, not re-derived line by line.

## Verdict

VERIFIED for implementation and test coverage: no TAB-P0-02 clause is PARTIAL or MISSING. The residual review-attribution gap is recorded and does not claim independent review that was not audited.
