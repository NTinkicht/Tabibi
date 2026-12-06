# TAB-P0-01 verification record

Serves issue #1129. Evidence for the owner; it does not change any `PRODUCT.md` status. Criteria and citations live in `docs/verification/p0-evidence-matrix.md` (section "TAB-P0-01"), which `node scripts/verify-p0-evidence-matrix.mjs` machine-checks.

## Scope and commit range

- Baseline of the matrix: `7450a943` (PR #738). Reconciled here against `main` at `673b5409` (PR #1131), so the range is `7450a943..673b5409`.
- Later TAB-P0-01 slices in that range: #1118 (self-service password change), #1120 / #1122 / #1124 / #1126 (password-reset token service, redemption route, operator CLI, reset page) and #1131 (change page).
- CI: latest green `CI` run on `673b5409` is `47642196240`. The run on the head of the PR that adds this file is recorded in that PR body.

## Evidence per exit criterion

| Criterion | Verdict | Test |
| --- | --- | --- |
| Staff sessions store only a verifier, revocable | COVERED | `tests/integration/staff-session-revocation.test.ts` "stores only a SHA-256 verifier of the session identifier" |
| Revoked or expired token rejected, replay is a no-op | COVERED | `tests/integration/staff-session-revocation.test.ts` "treats a replayed revoked token as an idempotent no-op that stays rejected"; `tests/unit/staff-session-claims.test.ts` "rejects an expired token and a token at its exact expiry second" |
| Origin/CSRF check on staff mutations | COVERED | `tests/unit/staff-auth.test.ts` "rejects a cross-site origin even when a Host header is present"; per route in `tests/api/staff-route-boundary-matrix.test.ts` |
| Every staff route enforces an authorization boundary | COVERED | `tests/api/staff-route-boundary-matrix.test.ts` "lists every discovered route module and exported handler" (46 handlers: 31 mutations, 15 reads; a new route fails until listed) |
| Password sign-in: salted hash, uniform 401, lockout | COVERED | `tests/integration/staff-credentials.test.ts`, `tests/integration/staff-sign-in.test.ts` |
| Cross-tenant denial on membership administration | COVERED | `tests/integration/staff-membership-http-api.test.ts` "denies non-admin staff and other clinics" |
| Secure configuration fails fast | COVERED | `tests/unit/env.test.ts` "fails fast when the database URL is absent" |
| Cross-tenant IDOR matrix over all read/write routes | COVERED | `tests/integration/cross-tenant-route-matrix.test.ts` (below) |
| First clinic_admin bootstrap and staff invites | COVERED | `tests/integration/staff-invites.test.ts` "limits grantable roles: clinic_admin and unknown roles are refused" |

## The IDOR matrix

`tests/integration/cross-tenant-route-matrix.test.ts` runs on real PostgreSQL and discovers every `route.ts` under `src/app/api/clinics/` with `import.meta.glob`, so a newly added route is exercised without editing the test.

- For every exported method, a valid session of an admin of clinic B calls the route addressed to clinic A (with a real clinic-A session and schema-valid fixtures) and must get exactly 403. Anonymous callers must get 401. The refusal body may carry only `error`, `message` and `requestId`, and must not contain the clinic-A id, the seeded clinic-A session id or seeded clinic-A names.
- Positive control: the same fixtures from a real admin of the addressed clinic must not be refused as 400/401/403/5xx, so the 403 assertion cannot pass because of an invalid payload.
- Static guard: every route calls `authenticatedClinicScope(` before reading the request body.
- Clinic A is left without audit events or membership changes after the run.
- `tests/api/staff-route-boundary-matrix.test.ts` pins the exact route and method inventory, so a new route also fails there until it is listed.

Falsification: removing the clinic-scope check from a handler makes its exact-403 assertion fail (the foreign caller would receive 200 or a validation error instead of 403).

## Residual gaps

- Review attribution: lines marked `review: not audited` in the matrix predate the per-PR reviewer record (WU1..WU190 era and #600-era PRs). Their implementation and tests are located and run in CI; the independent reviewer of each was not reconstructed.
- The matrix proves the HTTP layer refuses foreign callers; role-versus-resource checks inside a single clinic are covered by the module and route tests named above, not by this matrix.

## Verdict

VERIFIED for implementation and test coverage: no TAB-P0-01 criterion is PARTIAL or MISSING. The residual review-attribution gap above is recorded and does not claim independent review that was not audited.
