# TAB-P1-08 verification record (implemented part)

Serves issue #1215. Evidence for the owner; it does not change any `PRODUCT.md` status and is not an independent VERIFIED verdict.

## Scope and baseline

- Row: capacity, reliability, monitoring, backups and disaster recovery rehearsal; operator training/launch readiness (`PRODUCT.md` row 24, status `PARTIAL` per the 2026-12-06 owner decisions, item 1).
- Implemented: PostgreSQL backup/restore rehearsal (#214 `cb983317`, `scripts/db/rehearse-backup-restore.ts`, `npm run db:rehearse-recovery`), bounded clinic-day and burst load rehearsal (WU43, `scripts/load/clinic-day.ts`, `npm run db:clinic-day-load`, `docs/release/clinic-day-load-baseline.md`), recovery objectives and launch readiness (#1030 `f441101a`), monitoring and alerting guide (#1032 `36c06205`), SSE fan-out capacity model (#1034 `21571cac`, `docs/operations/sse-fanout-capacity.md`).
- Baseline: `main` at `88c617d5` (merge of #1212), green `CI` run `49098131513`. The `PostgreSQL integration` job of that workflow runs both rehearsals after the integration suite.

## Clauses (row test column)

| Criterion | Verdict | Evidence |
| --- | --- | --- |
| Synthetic clinic load | Partly covered | `npm run db:clinic-day-load` in CI (seed `wu43-ci-v1`, 12 clinic-day and 6 burst patients, concurrency 4, any operation error fails); guards and aggregation in `tests/unit/clinic-day-load.test.ts`. It times direct service calls on a shared runner, not HTTP peak load, and its 4,000 ms p95 is a regression alarm, not a budget. |
| p95 budgets defined before test | Proposed only | Section 2 of `docs/release/recovery-objectives-and-launch-readiness.md` and the PROPOSED budgets in `sse-fanout-capacity.md`; no peak-load test has been run against them. |
| SSE fan-out | Model only | `docs/operations/sse-fanout-capacity.md` with its contract test `tests/unit/sse-fanout-capacity-doc.test.ts`; the fan-out load test it describes is not built. |
| Recovery-point and recovery-time targets | Defined (PROPOSED) | `recovery-objectives-and-launch-readiness.md` section 1; `tests/unit/recovery-objectives-doc.test.ts` checks an RPO and RTO for every failure class, cited paths and scripts exist, and the checklist stays unticked. |
| Backup and restore drill | Covered on CI database | `npm run db:rehearse-recovery` in CI (migration names, checksums and bounded row counts must match); `tests/unit/recovery-rehearsal.test.ts`. Not run against staging. |
| Worker restart drill | Covered in tests | `tests/integration/release-clinic-day-notification-recovery.test.ts` (#1211): restart mid-day delivers each due intent once. |
| Database unavailable drill (drill 5) | Covered on CI database | `tests/integration/database-unavailable-drill.test.ts`: the real `/api/health` and `/api/ready` handlers and the shared pool behind a TCP relay; with the relay cut, health stays 200, ready is 503 and a pool query fails; with the relay restored on the same port ready returns 200 on the same pool, no restart. Not run against staging. |
| Web restart, cutover/rollback drills | Not run | Drills 3 and 6 of the recovery document are release-time operator work on a non-production target. |
| Monitoring and alerting | Documented | `docs/release/monitoring-and-alerting.md` with `tests/unit/monitoring-and-alerting-doc.test.ts`; alert rules are PROPOSED and not deployed. |
| Operator training and launch readiness | Checklist only | Section 4 of the recovery document, deliberately unticked. |

## Not run or still open

- Remaining feature slices: an HTTP peak-load test against budgets fixed beforehand, the SSE fan-out load test, and the web restart chaos drill on a non-production target.
- Nothing here was run against a real or staging database. Staging drills and alert deployment are release-time work.
- Reviews of the source PRs were not re-audited here. Independent non-author review of an exact head is required before this row can be called VERIFIED; this record is not that verdict.
