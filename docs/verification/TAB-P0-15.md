# TAB-P0-15 verification record

Serves issue #1165. Evidence for the owner; it does not change any `PRODUCT.md` status. Matrix citations are in `docs/verification/p0-evidence-matrix.md` (section "TAB-P0-15").

## Scope and baseline

- Row: privacy/tenant security, observability, safe schema migration/recovery, production configuration and release assurance. Exit criterion: the list in `PRODUCT.md` row 15 (threat model and penetration checklist through post-terminal scrub, and the WU59 receipt inspected separately).
- Implementation: `docs/release/`, `scripts/db/` (`migrate.ts`, `rehearse-backup-restore.ts`, `inspect-ciphertext.ts`), `.github/workflows/ci.yml`, `.github/gitleaks.toml`, `src/modules/guest-access/link-intents.ts`, `src/modules/public-guest-booking`, `src/modules/maintenance`.
- Baseline: `main` at `7263370c` (merge of #1164); latest green `CI` run on `2a9ac220` was `48959260476`.

## Added here

- `tests/unit/ci-release-gates.test.ts`: the production dependency audit (`npm audit --omit=dev --audit-level=high`) must stay a blocking step, the development audit may stay advisory, and the PostgreSQL backup/restore rehearsal must stay a blocking step with its opt-in. The checks are pure functions over the workflow text. Negative control (in the spec itself): a `continue-on-error`, a `critical` level, a renamed step and a replaced rehearsal command are each detected.
- Reconciled the stale matrix statements: ciphertext inspection (#978) is now cited and the "secret scan MISSING" proposed-status text is replaced.

## Evidence per criterion

| Criterion | Verdict | Evidence |
| --- | --- | --- |
| Threat model, penetration checklist | PARTIAL | `docs/release/release-threat-model-delta.md`, `penetration-checklist.md`; cited paths machine-checked by `tests/unit/penetration-checklist.test.ts`. The checklist is not an executed penetration test |
| Migration forward | COVERED | `tests/integration/migration-chain.test.ts` (full chain through the real migrator, re-run is a no-op; concurrent-index interruption recovery) |
| Migration rollback | PARTIAL | Migrations are forward-only (runbook: "this runbook does not claim every migration is mechanically reversible"). The recovery path is backup and restore: `npm run db:rehearse-recovery` runs in CI (`ci.yml`, now guarded by `ci-release-gates.test.ts`), safety helpers by `tests/unit/recovery-rehearsal.test.ts`. No rehearsal against a staging-sized database is recorded |
| Rate limits | COVERED | `patient-session.test.ts` "rate limits repeated attempts per account with Retry-After"; `public-booking-bearer-rate-limit.test.ts` (credential limit, separate budgets, fresh window, forged bearers); `rate-limit-retention.test.ts` and `guest-rate-limit-retention.test.ts` ("does not weaken throttling") |
| Audit and data retention | COVERED | `retention-sweep.test.ts` (integration and unit), `staff-auth-retention.test.ts`, `patient-auth-retention.test.ts` (account audit rows only after the audit window, #971), `guest-check-in-operation-retention.test.ts`, `queue-command-receipt-retention.test.ts` |
| Secret scan | COVERED | `tests/unit/ci-secret-scan.test.ts` guards the gitleaks tree and history scan in `ci.yml` (#999) |
| Dependency audit | COVERED | blocking production audit in `ci.yml`, guarded by `ci-release-gates.test.ts`. The development audit is advisory by design (`continue-on-error`, braces advisory noted in the workflow) |
| CI and E2E | COVERED | `ci.yml` jobs: format, lint, typecheck, unit and API, build, PostgreSQL integration, recovery rehearsal, clinic-day load, Playwright |
| Staging failure and recovery | PARTIAL | `tests/integration/release-clinic-day-isolation.test.ts` and the CI rehearsal cover a synthetic database only; a staging failure drill is release-time work (open) |
| Ciphertext at rest | PARTIAL | `scripts/db/inspect-ciphertext.ts`, `npm run db:inspect-ciphertext`, `docs/release/ciphertext-at-rest-inspection.md`, executed against a test database in `tests/integration/ciphertext-inspection.test.ts` (clean database, outlived ciphertext, plaintext where an envelope is required, wrong IV/tag length and separators; counts only). No run against a staging or release database is recorded |
| Missing-key / no-plaintext fallback | COVERED | `tests/unit/guest-link-envelope.test.ts` "refuses a missing or short key without a plaintext fallback", "fails closed with the wrong key"; `guest-link-intents.test.ts` "fails closed on a short secret", "dead-letters a wrong-key envelope without calling the sender" |
| Backup and log redaction | PARTIAL | Logs: `guest-link-envelope.test.ts` "error messages carry no material, binding or secret"; `notification-dispatch-worker.test.ts` "result and thrown errors carry counts only"; inspection reports counts only. Backups: `recovery-rehearsal.test.ts` keeps passwords out of command arguments. No inspection of a dump for residual ciphertext or plaintext is recorded |
| Short TTL | COVERED | `guest-link-intents.test.ts` "database rejects ciphertext on terminal rows and TTL above ten minutes"; `guest-link-envelope.test.ts` TTL cap tests |
| Restart retry | COVERED | `guest-link-intents.test.ts` "retries with backoff and a stable idempotency key, then delivers", "concurrent workers send each intent exactly once"; `notification-dispatch-worker.test.ts` "two workers on one database never deliver an intent twice" |
| Post-terminal scrub | COVERED | `guest-link-intents.test.ts` "scrubs ciphertext atomically on delivered and dead_letter, once", "never decrypts or sends an expired intent"; `ciphertext-inspection.test.ts` flags overdue ciphertext |
| WU59 receipt, separately | COVERED | `public-guest-booking.test.ts` replay-receipt scrub after credential expiry or revocation, altered ciphertext fails closed; `ciphertext-inspection.test.ts` "flags replay ciphertext that outlived its dead credential until the scrub runs" (see TAB-P0-06) |

## Not run or still open (release time, never run here)

- Forward and rollback migration drill, backup/restore rehearsal and a failure/recovery drill against a staging database; `npm run db:inspect-ciphertext` against the release candidate database with its output retained.
- Inspection of a real backup dump for residual plaintext or stale ciphertext.
- A manual penetration run of the checklist; the checklist only has machine-checked path citations.
- Reviews of pre-#600 PRs were not audited. Independent non-author review of an exact head is required before this row can be called VERIFIED; this record is not that verdict.
