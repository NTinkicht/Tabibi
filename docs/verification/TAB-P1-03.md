# TAB-P1-03 verification record

Serves issue #1205. Evidence for the owner; it does not change any `PRODUCT.md` status. Row: family and dependent profiles and permitted delegated booking and access (nonclinical only), exit criterion in `PRODUCT.md` row 19 (account ownership, delegation/consent/revocation, minors, cross-account IDOR, unsafe shared-device access, guest account-boundary regression).

## Scope and baseline

- Implementation: `src/modules/account-dependent/index.ts` (WU69, migration `0029_account_owned_dependents.sql`), `src/app/api/patient/dependents/**`, dependent booking in `src/app/api/patient/bookings/route.ts`, dependent queue join in `src/app/api/patient/queue-joins/route.ts` and `src/modules/queue/join.ts`, UI `src/app/account/dependents-section.tsx`.
- Baseline: `main` at `b36ade8`.
- Design record: `docs/product/wu69-account-owned-dependent-foundation.md` (dependent is operational identity data owned by exactly one account; no clinical data, no sharing between accounts).

## Added here

`tests/integration/patient-queue-join-dependent-route.test.ts` (3 tests, real route handlers and database). Before this, the dependent queue join was tested only at service level (`queue-join.test.ts`); no test went through `POST /api/patient/queue-joins`.

- Owned dependent: 201, `subjectKind` is `dependent`, the response text contains neither the dependent name, the dependent id nor the owner id, the row stores `dependent_id` with source `virtual`, no appointment is created; self may still join the same session; the same dependent under a new idempotency key is a 409 `duplicate_entry`.
- Foreign, archived, unknown and malformed dependent ids all return the identical `400 {"error":"rejected"}` with zero queue rows (no existence oracle). Positive control: an owned active dependent with the same request shape returns 201.
- Dependent entry is listed for its owner (`subjectKind: dependent`) and not for another account; after logout the same cookie gets 401 on join and list and no row is written.

## Evidence per criterion

| Criterion | Verdict | Evidence |
| --- | --- | --- |
| Account ownership | COVERED | `account-dependent.test.ts` (owner-scoped create/list, NFC Arabic/French names, schema free of clinical/contact fields); `account-dependent-migration.test.ts`; `patient-dependents-route.test.ts` "ignores a client-supplied owner and refuses unknown body fields" |
| Cross-account IDOR | COVERED | `patient-dependents-route.test.ts` "answers 404 for another account, unknown and malformed ids alike"; `account-dependent.test.ts` cross-account reads and mutations; `wu70-dependent-booking-authorization.test.ts` and `patient-booking.test.ts` (foreign, archived and unknown refused identically, zero writes); queue join added here |
| Revocation (archive) | COVERED | archive idempotent and excluded from active operations (`account-dependent.test.ts`); booking "fails closed when archive wins the row race" (`wu70-dependent-booking-authorization.test.ts`); queue-join-list and withdrawal archived-dependent cases (`queue-join-list.test.ts`, `queue-join-withdrawal.test.ts`) |
| Shared-device and session | COVERED | logged-out, garbage and staff tokens refused on all dependent routes (`patient-dependents-route.test.ts`, `tests/api/patient-route-boundary-matrix.test.ts` rows `dependents`, `dependents/[dependentId]`, `.../archive`); logout reuse on queue join added here; cross-origin mutation refused without write; per-account rate limit with `Retry-After` |
| Privacy of responses | COVERED | `wu70-dependent-booking-authorization.test.ts` "keeps the successful HTTP response free of dependent and owner identity"; public label privacy `queue-join-public-label-privacy.test.ts`; queue join response added here |
| Guest account-boundary regression | COVERED | guest booking tests unchanged; `patient-guest-booking-separation.test.ts` (TAB-P1-04 record); dependent routes accept only the patient cookie |
| Minors | NOT APPLICABLE AS BUILT | the model stores a display name only, no age, no date of birth, no independent contact; there is no minor-specific policy to verify |
| Delegation and consent between accounts | NOT IMPLEMENTED | WU69 non-goals exclude guardian delegation and sharing; no route, table or test exists. This criterion cannot be met by the current code and needs a product decision before a feature slice |
| Browser | PARTIAL | `tests/e2e/patient-account.spec.ts` dependents flow (add, rename, archive, signed out on 401, Arabic and French) uses mocked APIs only |

## Not run or still open

- Delegation and consent revocation between accounts: not built (see above).
- No real-API browser spec for the dependents section.
- Reviews of the source PRs were not re-audited here. Independent non-author review of an exact head is required before this row can be called VERIFIED, and promotion also needs TAB-P1-01 VERIFIED. This record is not that verdict.
