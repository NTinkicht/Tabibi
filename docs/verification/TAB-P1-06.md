# TAB-P1-06 verification record (implemented part)

Serves issue #1213. Evidence for the owner; it does not change any `PRODUCT.md` status and is not an independent VERIFIED verdict.

## Scope and baseline

- Row: staff disruption communication, template management, recovery and escalation UI (`PRODUCT.md` row 22, status `PARTIAL` per the 2026-12-06 owner decisions, item 1).
- Implemented and covered here: dead-letter handling (#872 `c11f056a`, #874 `b446ba46`), read-only template catalogue API (#1024 `528b81a4`), offline recovery of the exceptions page (#1026 `f8ffd880`), template catalogue page (#1028 `c883c5da`).
- Not implemented (remaining feature slices): staff disruption broadcast (bulk message to a session's patients) and the escalation UI.
- Baseline: `main` at `88c617d5` (merge of #1212), green `CI` run `49098131513`.

## Added here

- `tests/integration/notification-template-catalogue-route.test.ts`: the refusal cases previously accepted any of 401/403/404. Three tests now pin the exact status (unauthenticated 401, doctor 403, member of another clinic 403) and follow each refusal with a positive control on the same caller (admin served, the doctor promoted to receptionist served, the other-clinic member served in its own clinic and after joining clinic A). Removing `doctor` from the route's role guard makes both doctor cases fail (checked locally, then reverted).

## Clauses (row test column)

| Criterion | Verdict | Evidence |
| --- | --- | --- |
| Delivery-failure paths: dead letters listed, handled once, idempotent, concurrent first-time requests | Covered | `tests/integration/notification-dead-letter-handled.test.ts`, `notification-dead-letter-api.test.ts`, `notification-dead-letter-observability.test.ts`, `release-clinic-day-notification-recovery.test.ts` (#1211) |
| Delivery-failure paths: tenant isolation and authorization of the handled marker | Covered | `notification-dead-letter-handled.test.ts` (404 for another clinic's intent, 401/403 with positive control), `tests/api/staff-route-boundary-matrix.test.ts` |
| Template management: catalogue content, FR and AR previews, deterministic, operational copy only | Covered (read-only) | `tests/unit/notification-template-catalogue.test.ts`, `notification-templates.test.ts`, `notification-template-boundary.test.ts` |
| Template management: route authorization and abuse budget | Covered | `notification-template-catalogue-route.test.ts` (this record), `tests/api/notification-templates-budget.test.ts` |
| Template page: only allow-listed fields reach the page | Covered | `tests/unit/notification-templates-model.test.ts`, `tests/e2e/notification-templates-page.spec.ts` |
| Offline recovery: failed load offline never shows the empty state and reloads when online | Covered (browser) | `tests/e2e/notification-delivery-exceptions.spec.ts` (offline and slow-failing-load cases) |
| Accessibility: Arabic RTL, localized labels, raw identifiers hidden | Covered (browser) | `notification-delivery-exceptions.spec.ts`, `notification-templates-page.spec.ts` |
| Bulk-message eligibility and consent | Not built | Broadcast slice not implemented; consent suppression for single dispatches is in `notification-consent-dispatch-suppression.test.ts` |
| Queue consistency under a disruption broadcast | Not built | Depends on the broadcast slice |
| Escalation UI | Not built | Remaining feature slice |

## Not run or still open

- Broadcast, bulk-message consent and escalation UI need their own implementation slices and tests before this row can be fully verified.
- Playwright specs were not run locally for this record; the PR's Browser smoke job is the evidence.
- Reviews of the source PRs were not re-audited here. Independent non-author review of an exact head is required before this row can be called VERIFIED; this record is not that verdict.
