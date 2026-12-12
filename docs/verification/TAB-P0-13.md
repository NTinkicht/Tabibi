# TAB-P0-13 verification record

Serves issue #1161. Evidence for the owner; it does not change any `PRODUCT.md` status. Matrix citations are in `docs/verification/p0-evidence-matrix.md` (section "TAB-P0-13").

## Scope and baseline

- Row: durable notification-domain outbox, material-change deduplication, retries and dead letters, staff visibility of failures, and the encrypted guest-link intent worker lifecycle (only-worker decrypt, bounded retry, scrub).
- Implementation: `src/modules/notification-outbox/`, `src/modules/notification-domain/`, `src/modules/queue-eta-estimator/material-change.ts`, `src/modules/guest-access/link-intents.ts`, `db/migrations/0016_notification_outbox_foundation.sql`, `db/migrations/0048_guest_link_intents.sql`.
- Baseline: `main` at `5c104a26` (merge of #1160). Prerequisites P0-05, P0-08, P0-10 and P0-11 have verification records in this directory (none is a reviewer verdict).

## Added here

In `tests/unit/material-estimate-change.test.ts`, four boundary tests that move one dimension at a time so another dimension cannot mask a loosened comparison: midpoint 9 vs 10 minutes, uncertainty 14 vs 15 minutes, queue position 1 vs 2 places (each in both directions), a custom-threshold control, and an unchanged-estimate control. Negative control: changing the three `>=` comparisons in `material-change.ts` to `>` fails 7 tests (the 3 existing threshold tests and the new ones); the source file was restored.

## Evidence per criterion

| Criterion | Verdict | Test |
| --- | --- | --- |
| Versioned outbox, supersede pending only, stale/duplicate rejection, idempotent retry | COVERED | `tests/integration/notification-outbox.test.ts` (enqueue/supersede, stale and duplicate versions, clinic isolation, key-order-insensitive idempotent retry, sensitive payload refusal) |
| Outbox delivery concurrency | COVERED | `notification-outbox.test.ts` "serializes concurrent retries and competing enqueues deterministically"; `notification-dispatch-claim.test.ts` "allows at most one concurrent claimant to win for one pending intent"; `guest-link-intents.test.ts` "concurrent workers send each intent exactly once" |
| Threshold boundary (>=10 min midpoint, >=15 min uncertainty, >=2 positions) | COVERED | `tests/unit/material-estimate-change.test.ts`, per-dimension boundary tests added here |
| Duplicate/retry, restart, expired-claim recovery | COVERED | `notification-retry-recovery.test.ts`, `notification-dispatch-outcomes.test.ts` (token fencing), `notification-expired-claim-completion.test.ts`, `guest-link-intents.test.ts` "lets a restarted worker take over a lapsed lease only" |
| Dead letters without aborting the batch; staff view | COVERED | `notification-dispatch-resilience.test.ts`; `notification-dead-letter-api.test.ts` (authorization, bounded privacy-minimal rows, no-membership denial), `notification-dead-letter-handled.test.ts` |
| Opt-out / missing authorization | COVERED | `notification-consent-dispatch-suppression.test.ts` (terminal suppression, provider never called, revocation, fail closed on unresolved identity) |
| Infrastructure faults never reported delivered | COVERED | `tests/unit/notification-fault-injection.test.ts` |
| Encrypted intent decrypts only at dispatch, scrubs after outcome | COVERED | `guest-link-intents.test.ts` "decrypts only at dispatch and scrubs after delivery", "scrubs ciphertext atomically on delivered and dead_letter, once" |
| Expired link never decrypted or replayed | COVERED | `guest-link-intents.test.ts` "never decrypts or sends an expired intent", "expires and scrubs only past-deadline pending intents" |
| Wrong/missing key fails closed, no plaintext fallback | COVERED | `guest-link-intents.test.ts` "dead-letters a wrong-key envelope without calling the sender", "fails closed on a short secret" |
| Ciphertext TTL <= 10 minutes and no ciphertext on terminal rows (database constraint) | COVERED | `guest-link-intents.test.ts` "database rejects ciphertext on terminal rows and TTL above ten minutes" |
| Stable provider idempotency key across retries | COVERED | `guest-link-intents.test.ts` "retries with backoff and a stable idempotency key, then delivers" |

## Not run or still open

- No real external provider adapter exists (owner decision #730: in-app plus staff-assisted delivery, no paid provider); provider outage is exercised only with fakes.
- Staff escalation beyond the dead-letter list and notifications screen is not located.
- The row's "material-change revision against committed source snapshot" inspection is covered indirectly by `eta-notification-baseline.test.ts` and `clinic-eta-prior-epoch.test.ts`; no new test here.
- PII/secret-free audit metadata is evidenced by payload-refusal and privacy-minimal dead-letter tests, not by an exhaustive log scan.
- Reviews of pre-#600 PRs were not audited. Independent non-author review of an exact head is required before this row can be called VERIFIED; this record is not that verdict.
