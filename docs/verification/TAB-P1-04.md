# TAB-P1-04 verification record

Serves issue #1171. Evidence for the owner; it does not change any `PRODUCT.md` status. Second P1 record, after TAB-P1-01 (#1169).

## Scope and baseline

- Row: saved doctors, operational visit history, patient self-service cancellation and rescheduling. Exit criterion: `PRODUCT.md` row 20 (history minimization/retention, pagination, patient/dependent ownership, logout/revocation, DST/race behavior and guest separation).
- Implementation: `src/modules/patient-visit-history/{index,cancellation,reschedule,reschedule-options}.ts`, `src/app/api/patient/visits/**`, `src/app/api/patient/saved-doctors/**`, merged in #1004 to #1022.
- Baseline: `main` at `fd199a43` (merge of #1170); latest green `CI` run on that commit is `48984679000`.

## Added here

`tests/integration/patient-visit-session-lifecycle.test.ts` (3 tests, real routes and database):

- Logout then reuse: after `POST /api/patient/session/logout`, the same cookie gets 401 from visit history, saved-doctors list, save, remove, reschedule-options, reschedule and cancel, no response body carries the private patient name, and a snapshot of appointments, queue entries, saved doctors and audit row count is byte-identical before and after. Positive control: before logout the same cookie reads history, the saved list and reschedule options (200) and saves a doctor.
- Revocation is per session: logging out one of two live sessions leaves the other reading history (200) while the logged-out cookie gets 401.
- DST: visits at `2027-03-28T00:30Z`, `01:00Z`, `01:30Z` (Europe/Paris spring-forward gap, no 02:xx local time) come back as exact UTC instants in instant order and a `limit=1` keyset walk returns each exactly once, none lost or repeated.

## Evidence per criterion

All test files are under `tests/integration/` unless a directory is given.

| Criterion | Verdict | Evidence |
| --- | --- | --- |
| History minimization | COVERED | `patient-visit-history-route.test.ts` "lists only the signed-in account visits, newest first, with the exact minimized shape" (exact key set, private name absent, other accounts and contact-less records excluded) |
| Retention | COVERED, read-window only | same file "hides visits older than the retention window" (24 months, `VISIT_HISTORY_RETENTION_MONTHS`). The window is applied at read time; no purge job removes older rows, which is a data-retention policy question for the owner, not a defect in the route |
| Pagination | COVERED | "paginates with a stable keyset cursor and no duplicates across equal start times", "rejects malformed limit and cursor values"; DST-straddling walk added here |
| Patient and dependent ownership | COVERED | history "includes owned active dependent visits and excludes archived and other-account dependents"; 404 without mutation for another account, unknown id and archived dependent in `patient-visit-cancellation-route.test.ts`, `patient-visit-reschedule-route.test.ts`, `patient-visit-reschedule-options-route.test.ts`; owner isolation in `patient-saved-doctors-route.test.ts`; reschedule "fails closed with 404 when a dependent archive commits first" |
| Saved doctors | COVERED | `patient-saved-doctors-route.test.ts` (idempotent save, exact shape, cap under concurrency, hidden bookmarks do not count, departed doctor and inactive clinic refused, cascade on account or association delete, cross-origin refused before write) |
| Logout and revocation | COVERED | `tests/api/patient-route-boundary-matrix.test.ts` (every visit and saved-doctor route: no cookie, forged, expired, duplicate, staff-signed and unknown or revoked row refused with positive control; mocked database); real-stack logout then reuse across all seven operations added here |
| Race behavior | COVERED | cancellation "is idempotent and writes a single audit row, including under concurrency" and transfer-between-probe-and-lock conflict; reschedule "is idempotent for the same target, including under concurrency", "loses cleanly to a concurrent cancellation", transfer-between-probe-and-lock conflict; arrived or ended visits 409 |
| DST | PARTIAL | patient routes exchange UTC instants only; handled instants verified across a spring-forward gap here. Wall-clock DST of session generation and clinic closures is TAB-P0-02 (`scheduling-dst-gap.test.ts`, `clinic-timezone-dst.test.ts`). The retention cutoff uses `now() - make_interval(months)` in the database session time zone; `patient-visit-history-route.test.ts` "applies the retention edge under the %s session time zone" (`Africa/Algiers`, `Europe/Paris`, `America/New_York`, added by #1193) lists a visit two minutes inside the zone's cutoff and hides one two minutes outside, and pins the zone effect on fixed instants: no shift for `Africa/Algiers`, one hour for `Europe/Paris` at 2026-03-29 (DST edge), one day for `America/New_York` at 2028-02-29 (leap-day clamp, operationally immaterial). The test fails if the cutoff is shifted by one hour |
| Guest separation | COVERED | patient routes accept only the patient cookie (matrix: staff-signed token refused); a patient cookie on the public booking route is ignored and guests create no account (`patient-guest-booking-separation.test.ts`, TAB-P1-01 record); contact-less records (`account_user_id` null) never appear in history |
| Browser | PARTIAL | `tests/e2e/patient-account.spec.ts` covers saved doctors and visits with mocked APIs only; no end-to-end browser run against the real routes |

## Not run or still open

- Retention is read-time only (see above); a purge policy needs an owner decision if physical deletion is required.
- Retention boundary under a non-UTC database time zone: covered by #1193 at the two-minute edge, with the DST and leap-day effects pinned on fixed instants.
- No real-API browser spec for the visit screens.
- Reviews of the source PRs were not re-audited here. Independent non-author review of an exact head is required before this row can be called VERIFIED, and promotion also needs TAB-P1-01 VERIFIED. This record is not that verdict.
