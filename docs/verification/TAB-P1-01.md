# TAB-P1-01 verification record

Serves issue #1169. Evidence for the owner; it does not change any `PRODUCT.md` status. First P1 record, written under owner decision 4 of 2026-12-06 after every P0 row has a record.

## Scope and baseline

- Row: patient account registration, sign-in/out, session authentication, credential recovery and patient-scoped HTTP authorization, separate from staff identities and contact-less guest access. Exit criterion: `PRODUCT.md` row 17 (end-to-end registration/login/logout/recovery; brute-force and session expiry; account takeover and enumeration denial; account-owned route IDOR, cross-tenant/user access and server-side ownership enforcement; guest-without-account unchanged).
- Implementation: `src/modules/identity/patient-credentials.ts`, `src/platform/http/patient-auth.ts`, `src/app/api/patient/**`, `scripts/db/issue-patient-reset.ts`, `src/app/account/**`. Merged in #876 (credentials, slice 1), the session slice (`7ea1b437`), #916 (dependent routes), #960 (account page), #973 (account audit) and the WU69/P1-04 follow-ups listed in `PRODUCT.md` decision 1.
- Baseline: `main` at `1a33f269` (merge of #1168); latest green `CI` run on that commit is `48967539128`.
- Account scope: patient accounts are global users (`auth_subject` `patient:` namespace), not clinic tenants. "Cross-tenant" for this row therefore means patient versus staff identity and one account versus another; clinic tenant isolation of staff routes is TAB-P0-01.

## Added here

- `tests/integration/patient-guest-booking-separation.test.ts` (2 tests) for "guest-without-account unchanged", which had no direct test: a live patient cookie sent to `POST /api/public/bookings` is ignored (201, exact public key set, `account_user_id` stays null, no `set-cookie`, the patient session is still live afterwards), and a guest with no account books without creating any `users` row. Positive control in the spec: the cookie is first shown to be a live session (`GET /api/patient/session` 200). The opposite case, where the account route does link the record, is `patient-booking.test.ts` "books for self, links the account and shows up in visit history".

## Evidence per criterion

All test files are under `tests/integration/` unless a directory is given.

| Criterion | Verdict | Evidence |
| --- | --- | --- |
| Registration | COVERED | `patient-register.test.ts` (account without session, then sign-in; email normalization; origin, body cap, generic 400 without echo); `patient-credentials.test.ts` (salted scrypt only, duplicate case/Unicode variants, one winner of parallel registrations) |
| Sign-in, current account, logout | COVERED | `patient-session.test.ts` "signs in, sets a hardened cookie and the cookie reads the account", "logout revokes server-side, is idempotent and clears the cookie", "a new sign-in revokes the session carried by the request" |
| Recovery | COVERED | `patient-recovery.test.ts` (verifier-only storage, bounded expiry, supersede, single use, concurrent redemption, reset vs. concurrent sign-in); `patient-recovery-route.test.ts` (replay, expired/unknown/superseded identical, policy failure keeps token, origin and body checks). Issuance is an operator script (`scripts/db/issue-patient-reset.ts`), audited by `patient-account-audit.test.ts`; there is no self-service delivery channel by design |
| End to end | COVERED | `tests/e2e/patient-account.spec.ts` against the built server and real database, Arabic and French: "register, sign in, see the name, sign out"; "password change" (wrong current and policy refused, success rotates); "password reset link" (token issued in the database, fragment removed, bad token neutral, policy keeps token, success signs in; `page.route` there only holds a real request to test a superseded link). Dependents, saved doctors and visits specs mock their APIs and belong to TAB-P1-03/04 |
| Brute force | COVERED | `patient-credentials.test.ts` lockout incl. "cannot bypass the lockout with parallel attempts"; `patient-session.test.ts` "rate limits repeated attempts per account with Retry-After", own bucket namespace; `patient-register.test.ts` per-email and shared ingress limits; `patient-recovery-route.test.ts` token-guess limit and #972 budget; `patient-password.test.ts` lockout and 5-attempt limit |
| Session expiry and revocation | COVERED | `patient-session.test.ts` "rejects missing, tampered, duplicated, expired and revoked-by-row sessions", forged/re-signed tokens with positive control; `tests/api/patient-route-boundary-matrix.test.ts` unknown/revoked session row with positive control; `patient-auth-retention.test.ts` purges dead sessions and tokens |
| Account takeover | COVERED | reset replaces the password, clears lockout and revokes every session (`patient-recovery.test.ts`, `patient-recovery-route.test.ts`); password change revokes other sessions and rolls back on failure (`patient-password.test.ts`); patient and staff credentials/sessions non-interchangeable with positive controls (`patient-credentials.test.ts`, `patient-session.test.ts`) |
| Enumeration denial | COVERED | one 401 for unknown/wrong/malformed (`patient-session.test.ts`, `patient-credentials.test.ts`); identical register answer for an existing email (`patient-register.test.ts`); unknown emails issue nothing (`patient-recovery.test.ts`) |
| Account-owned route IDOR and server-side ownership | COVERED | every patient route module classified (`tests/api/patient-route-boundary-matrix.test.ts`); 404 for another account in `patient-dependents-route.test.ts` (also ignores a client-supplied owner), `patient-visit-cancellation-route.test.ts`, `patient-visit-reschedule-route.test.ts`, `patient-visit-reschedule-options-route.test.ts`; owner isolation in `patient-saved-doctors-route.test.ts`, `patient-visit-history-route.test.ts`; foreign dependents refused in `patient-booking.test.ts` and `wu70-dependent-booking-authorization.test.ts` |
| Audit | COVERED | `patient-account-audit.test.ts` (one row per committed transition, rollback leaves none, no email/password/token/verifier/hash in metadata) |
| Guest without account unchanged | COVERED | `patient-guest-booking-separation.test.ts` (added here); guest route suites `public-guest-booking*.test.ts` unchanged |

## Not run or still open

- The reset link in the browser spec is issued by the service in the test, not by the operator script `scripts/db/issue-patient-reset.ts`; running the script end to end on staging is release-time work.
- Manual brute-force throttling confirmation listed in `docs/release/penetration-checklist.md` is not recorded.
- Reviews of the source PRs were not re-audited here. Independent non-author review of an exact head is required before this row can be called VERIFIED; this record is not that verdict.
