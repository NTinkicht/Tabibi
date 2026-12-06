# TAB-P0-03 verification record

Serves issue #1137. Evidence for the owner; it does not change any `PRODUCT.md` status. Criteria and matrix citations live in `docs/verification/p0-evidence-matrix.md` (section "TAB-P0-03"), which `node scripts/verify-p0-evidence-matrix.mjs` machine-checks. This record adds no matrix edit.

## Scope and commit range

- Row text: discover active doctors/clinics by specialty, location and available sessions; operationally correct public profile, filters and privacy-minimal responses. Required evidence: API contract, search pagination, filter and empty/error scenarios; no hidden contacts, private patients or tenant data.
- Matrix baseline `7450a943`; reconciled against `main` at `be7bf600` (PR #1134). Implementing PRs, each approved by `ntk-reviewer[bot]` on its exact head (hashes in the matrix): #671 (bookable sessions), #691 (discovery projection and filters), #693, #695, #697 (availability, language and pagination filters), #698 (landing page location and specialties).
- CI: latest green `CI` run on `be7bf600` is `47651737603`. The run on the head of the PR that adds this file is recorded in that PR body.

## Evidence per required item

| Required evidence | Verdict | Test |
| --- | --- | --- |
| API contract: allow-list shape, no-store, no-referrer | COVERED | `tests/api/public-discovery.test.ts` "returns only the public discovery allow-list and no-store headers" |
| Filters: wilaya, specialty, availability, language | COVERED | `tests/integration/public-discovery.test.ts` "filters by wilaya and never matches a clinic without a location", "filters by specialty at the clinic, listing only the matching doctors", "combines both filters", "lists only the available doctors of a clinic and composes with wilaya and specialty", "composes with wilaya and specialty filters, through both query paths" |
| Available sessions inside the horizon | COVERED | `tests/integration/public-discovery.test.ts` "matches planned, open and paused sessions inside the horizon", "ignores closed and cancelled, past and beyond-horizon sessions", "excludes a session starting exactly now or exactly at the horizon" |
| Pagination | COVERED | `tests/integration/public-discovery.test.ts` "splits 41 clinics into 20, 20 and 1 with stable ordering", "never splits a clinic with many doctors across pages", "refuses pages outside 1..500 before querying"; `tests/api/public-discovery.test.ts` "rejects malformed, repeated or out-of-range pages without querying" |
| Invalid filters are refused, nothing queried | COVERED | `tests/api/public-discovery.test.ts` "rejects unknown, repeated, empty or uncontrolled filters without querying"; `tests/integration/public-discovery.test.ts` "refuses uncontrolled filter values without querying and leaks no identifiers" |
| Empty result | COVERED | `tests/api/public-discovery.test.ts` "returns a successful empty discovery result"; `tests/integration/public-discovery.test.ts` "returns an empty first page without hasMore when nothing matches" |
| Error scenarios: stalled query, ingress budget, backend failure | COVERED | `tests/api/public-discovery.test.ts` "bounds a stalled discovery query and returns a retryable privacy-safe error"; `tests/api/public-read-budget.test.ts` "returns 429 with retry-after and reads nothing when exhausted", "fails closed when the budget backend errors" |
| No hidden contacts, private patients or tenant data in responses | COVERED | `tests/api/public-discovery.test.ts` "never serializes sensitive fields added by the discovery service"; `tests/integration/public-discovery.test.ts` "keeps the projection allow-list and leaks no identifier or session time", "keeps doctors attached only to their associated active clinic", "never matches an inactive clinic and scopes availability to the clinic of the session", "serializes no identifier, count or tenant key in a page" |
| Query touches no patient, queue, user or contact data | COVERED (added here) | `tests/unit/public-discovery-sql-surface.test.ts` (two tests, below) |

## Test added by this record

`tests/unit/public-discovery-sql-surface.test.ts` captures the SQL that `PublicDiscoveryService` sends and asserts that it reads only `clinics`, `doctor_clinics`, `doctor_profiles` and `consultation_sessions`, selects only the public columns, and never mentions patient, queue, user, contact, tenant key, notes or password terms. The existing tests prove the response shape; this one pins the query so a join to private data fails before any value is serialized.

Falsification: adding `LEFT JOIN users u ON u.id = doctor.user_id` to the discovery query makes both tests fail; the change was reverted.

## Residual gaps

- Review attribution: the matrix marks no TAB-P0-03 line `review: not audited`; every cited PR has a recorded `ntk-reviewer[bot]` approval on its merged head.
- Browser rendering of the find-doctor page is covered by `tests/e2e/find-doctor.spec.ts` in the full CI Playwright suite; this record cites it but does not re-derive it.

## Verdict

VERIFIED for implementation and test coverage: every TAB-P0-03 required-evidence item maps to a passing test and no item is PARTIAL or MISSING.
