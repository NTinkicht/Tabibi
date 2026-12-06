# TAB-P0-04 verification record

Serves issue #1138. Evidence for the owner; it does not change any `PRODUCT.md` status. Matrix citations live in `docs/verification/p0-evidence-matrix.md` (section "TAB-P0-04"), machine-checked by `node scripts/verify-p0-evidence-matrix.mjs`. This record adds no matrix edit (kept out to avoid overlapping the open TAB-P0-02 record PR #1136).

## Scope and commit range

- Row text: pure canonical QueueEntry/ConsultationSession state and operation contract (#576), defined before transactional implementations. No DB, booking or notification dependency.
- Implementing PRs, each approved by `ntk-reviewer[bot]` on its exact head (hashes in the matrix): #673 (`queue-lifecycle/v1`), #675 (`session-lifecycle/v4`), #683 (ordering and priority placement). The versioned ordering metadata test is `review: not audited` in the matrix.
- Baseline: `main` at `60087a78`; CI run `47651737603` is green on it. The run on the head of the PR that adds this file is recorded in that PR body.

## Evidence per required item

| Required evidence | Verdict | Test |
| --- | --- | --- |
| planned -> open -> paused -> resume -> closed/cancelled | COVERED | `tests/unit/session-lifecycle-contract.test.ts` "enforces the full 5x5 status transition matrix", "enforces the full 5x5 command x status matrix", "never lets open stand in for resume or resume for open"; composed paths: `tests/unit/queue-session-lifecycle-path.test.ts` "walks planned -> open -> paused -> resume -> closed" (added here) |
| Terminal states stay terminal | COVERED | `session-lifecycle-contract` "treats exactly closed and cancelled as terminal"; `queue-lifecycle-contract` "marks exactly completed, cancelled and no_show as terminal"; `queue-lifecycle-vectors` "keeps terminal outcomes terminal"; added: "keeps closed and cancelled terminal for every command, and no path leaves them" |
| Terminal / no-consultation start | COVERED | `queue-lifecycle-contract` "matches the full state x command matrix" and "gates queue commands on the session status"; added: "starts a consultation only from called and only in an open session", "refuses start with no consultation target in any terminal queue state" |
| Doctor delay finite-positive / clear validation | COVERED | `session-lifecycle-contract` "validates delay minutes as whole numbers in 1..720 except for clear", "decides the full delay command x status x delay x version matrix in check order", "rejects a version ahead of the committed one as stale" |
| Priority and late-arrival ordering | COVERED | `queue-lifecycle-contract` "serves priority slots before normal entries, in slot order", "orders normal entries by check-in, so a late arrival waits its turn"; `queue-ordering-vectors` vectors `late-arrival-after-earlier-registration`, `priority-before-normal`, `priority-slot-order` |
| Tie vectors | COVERED | `queue-lifecycle-contract` "breaks ties by immutable registration order, independent of input order"; `queue-ordering-vectors` `input-order-independent`, `duplicate-*` refusals |
| No-show eligibility | COVERED | `queue-lifecycle-contract` full matrix (waiting, in_consultation and terminal refuse `no_show`); added: "permits no_show only from checked_in or called, in an open or paused session" |
| Idempotent transitions | COVERED | `queue-lifecycle-vectors` "distinguishes exact idempotent replay from conflicting key reuse"; added: "refuses a repeated command, so a replay never advances state twice" (session and queue). Receipt replay over PostgreSQL is TAB-P0-05, not this row |
| Priority insert 1..N+1 | COVERED | `queue-lifecycle-contract` "inserts a new entry at every position 1..N+1" |
| Priority move 1..N, invalid bounds | COVERED | "moves a cohort member to every position 1..N", "refuses out-of-range and non-integer positions with the maximum", "never mutates the input cohort" |
| Waiting priority never call-eligible | COVERED | "never makes a waiting entry with priority call-eligible"; vector `waiting-priority-not-callable`; `queue-ordering-vectors` "is call-eligible only for checked_in entries in an open session" |
| Priority exit compaction | COVERED | "holds priority slots only in waiting and checked_in", "classifies every legal transition of the matrix as cohort exit or not", "keeps check-in inside the cohort and exits on call, cancel and no-show", the `it.each` compaction vectors |
| Session cancellation/close preconditions | COVERED | `session-lifecycle-contract` "blocks whole-session cancellation only on an active consultation (v2)", "blocks closing while any non-terminal queue entry remains (v4)", "cascades session cancellation only to non-started live queue states" |

## Test added by this record

`tests/unit/queue-session-lifecycle-path.test.ts` (8 tests) names the composed lifecycle paths, no-show eligibility, start eligibility and replay refusal as scenarios; the existing tests prove them only as cells of a matrix.

Falsification: allowing `no_show` from `waiting` (queue contract) makes "permits no_show only from checked_in or called" fail; the change was reverted. The replay-refusal tests are guarded by the existing matrices (a repeated command is a `null` cell).

## Residual gaps

- Review attribution: the ordering-metadata test is `review: not audited` in the matrix; the contracts it binds were approved in #673/#683.
- The matrix TAB-P0-04 section does not cite delay, no-show or tie tests; this record does. Folding them into the matrix is deferred until #1136 merges to avoid a file collision.

## Verdict

VERIFIED for implementation and test coverage: every required-evidence item maps to a passing test and none is PARTIAL or MISSING.
