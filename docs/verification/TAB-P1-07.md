# TAB-P1-07 verification record (implemented part)

Serves issue #1217. Evidence for the owner; it does not change any `PRODUCT.md` status and is not an independent VERIFIED verdict.

## Scope and baseline

- Row: clinic onboarding, staff invite/revoke, operational configuration, support and abuse workflows (`PRODUCT.md` row 23, status `PARTIAL` per the 2026-12-06 owner decisions, item 1).
- Implemented: first clinic_admin bootstrap and staff invites (#739), staff invite HTTP API and accept page (#827 `97f3f4f2`), operator clinic provisioning command (#956), open-invite cap per clinic (#987 `4b58a703`), per-actor then shared-ingress budgets on staff and patient routes (#1036–#1096, for example #1062 `7ac70116`, #1086 `d8f8875e`, #1096 `97a44b54`).
- Not implemented (remaining feature slice): the support workflow.
- Baseline: `main` at `88c617d5` (merge of #1212), green `CI` run `49098131513`.

## Clauses (row test column)

| Criterion | Verdict | Evidence |
| --- | --- | --- |
| Tenant provisioning isolation | Covered | `tests/integration/clinic-provisioning.test.ts`: idempotent on tenant key, never overwrites a live clinic, concurrent calls create exactly one clinic, first-admin bootstrap keeps tenants isolated. |
| Duplicate invite and revoke | Covered | `tests/integration/staff-invites.test.ts`: duplicate open invite refused and allowed after revoke, open-invite cap with concurrent creates admitting exactly one, concurrent revokes with one winner and one audit row, revoke racing accept with one outcome, concurrent double accept with one winner. HTTP boundary in `staff-invite-http-api.test.ts`. |
| Least privilege | Covered | `staff-invites.test.ts`: only a clinic_admin of that clinic creates or revokes, clinic_admin and unknown roles are not grantable, staff credentials never attach to a patient account. `staff-membership-http-api.test.ts`: non-admin staff and other clinics denied, never adds a member, doctor role only for an associated doctor. `staff-membership-removal.test.ts`: access ends on the next request. |
| Audit | Covered | `staff-invite-http-api.test.ts` (create, revoke and accept audited with ids and roles only), `staff-invites.test.ts` (accept audited without secrets, refusals at the cap write no audit), `staff-membership-http-api.test.ts` (one audit per role change). |
| Abusive traffic | Covered | 22 `tests/api/*-budget.test.ts` files (per-actor budget consumed before the shared ingress budget, 429 with `retry-after`), `tests/api/patient-actor-budget-first.test.ts`, invite creation budget and invite-id guessing cap in `staff-invite-http-api.test.ts`. |
| Operational configuration | Covered by its routes' tests | Clinic settings, consultation types, schedule templates, closures and doctor configuration each have a budget test in `tests/api/` and their own integration tests; not re-audited clause by clause here. |
| Support boundaries | Not built | No support workflow or support role exists; it needs its own implementation slice and tests. |

## Not run or still open

- Support workflow (and the boundary of what a support operator may see or do) is unbuilt.
- The operator provisioning command was exercised by tests only, not against staging.
- Reviews of the source PRs were not re-audited here. Independent non-author review of an exact head is required before this row can be called VERIFIED; this record is not that verdict.
