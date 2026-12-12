# TAB-P1-05 verification record

Serves issue #1173. Evidence for the owner; it does not change any `PRODUCT.md` status. Third P1 record, after TAB-P1-01 (#1169) and TAB-P1-04 (#1171).

## Scope and baseline

- Row: clinic/doctor operational statistics, delay trends and throughput, no clinical inference. Exit criterion: `PRODUCT.md` row 21 (correct time windows, reconciled aggregates, tenant isolation, privacy-safe small cohorts, performance).
- Implementation: `src/modules/clinic-statistics/index.ts`, `src/app/api/clinics/[clinicId]/statistics/route.ts`, `src/app/operations/[clinicId]/statistics/**`, merged in #864, #866, #868, #870, #946; per-actor and ingress read budget in #1082.
- Baseline: `main` at `9b41f5f6` (merge of #1172); latest green `CI` run on that commit is `48987305276`.

## Added here

`tests/integration/clinic-statistics-boundaries.test.ts` (4 tests, real database; one through the real route):

- Window edges: sessions on 08-31, 09-01, 09-30 and 10-01 plus one in another clinic. The window 09-01..09-30 counts exactly the two edge days (totals, doctor row and trend dates), a one-day window counts one, and widening by one day on either side (31 days, the cap; positive control) adds exactly that neighbour. A session whose clinic service date is 09-01 but whose start is 08-31 23:30 UTC counts on 09-01: windows are by clinic service date, not UTC instant.
- Consultation cohort: 4 timed completions plus 2 completions without timestamps give `completed` 6 and a withheld (null) average; the fifth timed completion shows the average (660 s). Untimed completions never fill the cohort.
- Start-delay cohort: 4 opened late sessions plus one never-opened session give a null average; the fifth opened session shows it (12 min).
- Cross-clinic HTTP: a `clinic_admin` of clinic O gets 403 on clinic C's statistics, and the body carries no doctor name, date or doctor id from clinic C. Positive controls: the same token reads clinic O (200, only O's trend), and C's admin reads C (200).

## Evidence per criterion

All test files are under `tests/integration/` unless a directory is given.

| Criterion | Verdict | Evidence |
| --- | --- | --- |
| Correct time windows | COVERED | `clinic-statistics.test.ts` "rejects malformed, reversed and oversized windows" (impossible date, reversed, 32 days refused, 31 days accepted); out-of-window session excluded with positive control in "counts per doctor inside the window..."; inclusive edges, one-day window and service-date semantics added here; `tests/unit/statistics-model.test.ts` client window validation and default seven local days |
| Reconciled aggregates | COVERED | `clinic-statistics.test.ts` "reconciles clinic totals with doctor rows and the daily trend, tenant-scoped"; totals are summed from the returned doctor rows in `forWindow`, so they reconcile by construction |
| Tenant isolation | COVERED | every query filters `clinic_id = $1` and joins queue entries on `(session_id, clinic_id)`; other-clinic sessions of a shared doctor excluded in the three repository tests; route role scoping in `clinic-statistics-http-api.test.ts` (admin positive control, doctor own row only ignoring `doctorId`, receptionist and profile-less doctor 403); `tests/api/staff-route-boundary-matrix.test.ts` lists `statistics: ['GET']`; cross-clinic admin 403 with positive control added here |
| Privacy-safe small cohorts | COVERED | `MIN_COHORT_FOR_AVERAGE` = 5 for both averages; exact 4-versus-5 boundary for both averages added here; trend rows carry counts only; no patient identifier is selected by any statistics query |
| No clinical inference | COVERED by inspection | figures are session and queue-state counts and durations only; no diagnosis, reason or clinical field is read |
| Abuse bound | COVERED | `tests/api/clinic-statistics-budget.test.ts` (per-actor 60 and ingress 600, no budget consumed by unauthenticated or wrong-role callers) |
| Browser | PARTIAL | `tests/e2e/clinic-statistics-page.spec.ts` (French totals and withheld averages, Arabic RTL and empty window, error and over-long window, retry) uses a mocked statistics API only |
| Performance | PARTIAL | window capped at 31 days; queries use `consultation_sessions_clinic_date_idx (clinic_id, service_date)`. No timed or load test exists, and the row's p95 budget is not defined; synthetic peak load belongs to TAB-P1-08 |

## Not run or still open

- No performance budget or measured latency for the statistics read.
- Per-doctor delay subqueries are correlated (three per doctor row); fine at the 31-day cap and clinic scale, not measured.
- No real-API browser spec for the statistics page.
- Reviews of the source PRs were not re-audited here. Independent non-author review of an exact head is required before this row can be called VERIFIED. This record is not that verdict.
