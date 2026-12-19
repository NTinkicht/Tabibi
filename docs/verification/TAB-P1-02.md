# TAB-P1-02 verification record

Serves issue #1209. Evidence for the owner; it does not change any `PRODUCT.md` status. Row: patient-initiated virtual queue joining, only when a clinic enables it (`PRODUCT.md` row 18; owner decision 3 of 2026-12-06: authenticated patient path first, guest-capability path second). Exit criterion: policy enabled/disabled; unauthorized and multiple joins; duplicate same-session entry; idempotent retries; cross-tenant and guest token abuse; no premature call-eligibility; race with staff check-in, close and cancellation; anonymous public-label privacy.

## Scope and baseline

- Implementation: `src/modules/queue/join.ts`, `src/app/api/patient/queue-joins/**`, clinic policy columns `virtual_queue_join_enabled` and `virtual_queue_join_capacity`.
- Baseline: `main` at `8b9982db`.
- Authenticated patient path. Guest-capability join slice 1 (#1221) adds only the server-side signed single-use ticket join (`src/modules/queue/guest-join.ts`); ticket issuance, the HTTP route and UI are not built.

## Added here

`tests/integration/patient-queue-join-routes.test.ts` gains one test (now 7), "refuses wrong-credential cookies (staff token, garbage) on join, list and withdraw with zero writes". Cookies: `tabibi_patient_session=garbage`, a valid staff token under the patient cookie name, and a valid staff token under `tabibi_staff_session`. Each gets 401 on POST join, GET list and POST withdraw. Afterwards the owner's single waiting entry is unchanged and no row was added. Positive control in the same test: the patient cookie with the same request shapes lists (200) and withdraws (200).

## Evidence per criterion

All files are under `tests/integration/`.

| Criterion | Verdict | Evidence |
| --- | --- | --- |
| Policy enabled/disabled, capacity | COVERED | `clinic-virtual-queue-join-policy.test.ts`; `patient-queue-join-routes.test.ts` "refuses while the clinic policy is disabled and accepts once enabled", "refuses a join once the per-session capacity is reached" |
| Unauthorized joins | COVERED | `patient-queue-join-routes.test.ts` "requires a patient session, same origin, an idempotency key and a strict body" (missing cookie, cross-origin, no key, unknown fields, positive control); wrong-credential cookies added here |
| Duplicate same-session entry, idempotent retries | COVERED | `patient-queue-join-routes.test.ts` "creates a waiting virtual entry ... retries idempotently" (same key returns same entry, new key is 409 `duplicate_entry`); `queue-join.test.ts` |
| Not a check-in, no implicit appointment, no premature call-eligibility | COVERED | same test asserts `state=waiting`, `source=virtual`, null `eligibility_order` and `priority_order`, zero `appointments` |
| Owner isolation (cross-account) | COVERED | `patient-queue-join-routes.test.ts` list and withdraw tests (other account gets 404, own-entries-only list); `queue-join-list.test.ts`; `queue-join-withdrawal.test.ts` |
| Dependent joins | COVERED | `patient-queue-join-dependent-route.test.ts` (TAB-P1-03 record) |
| Race with staff check-in, close, cancellation | COVERED | `queue-join-staff-races.test.ts` |
| Anonymous public-label privacy | COVERED | `queue-join-public-label-privacy.test.ts` |
| Guest token abuse | PARTIAL | wrong-credential and staff tokens refused on every patient join route (added here). Guest slice 1 (#1221): forged, tampered, expired, wrong-clinic, wrong-session, bearer-key-signed and reused tickets refused with zero writes, concurrent first use admits one entry, close race serialised (`tests/unit/guest-queue-join-ticket.test.ts`, `tests/integration/guest-queue-join.test.ts`). No guest join route or ticket issuance exists yet, so route-level abuse remains untested |
| Browser-level policy flow | NOT RUN | no browser spec for virtual join is in `tests/e2e/` as of the baseline; API and real-database tests only |

## Not run or still open

- Guest-capability join path: needs its own implementation slice and tests before the row can be fully verified.
- Browser spec for the join UI, if the UI ships, is not covered here.
- Independent non-author review of an exact head is required before this row can be called VERIFIED; this record is not that verdict.

