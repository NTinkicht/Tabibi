# TAB-P0-12 verification record

Serves issue #1159. Evidence for the owner; it does not change any `PRODUCT.md` status. Matrix citations are in `docs/verification/p0-evidence-matrix.md` (section "TAB-P0-12").

## Scope and baseline

- Row: two non-interchangeable live status transports (exchange-origin status cookie with SSE and 30-second polling fallback; booking-origin memory-only `guestBearer` with Authorization-header-only polling and WU95/WU119 `fetch()` change hints), privacy-minimal canonical snapshots, terminal contract with 15-minute summary grace.
- Implementation: `src/modules/guest-status/`, `src/modules/public-guest-live-queue-status/`, `src/app/api/public/bookings/live-queue-stream/route.ts`, `src/app/guest/live-queue/[selectionReference]/GuestLiveQueueHostClient.tsx`.
- Baseline: `main` at `0a53ee5b` (merge of #1158). Related merged work: #748 (terminal grace), #1152 (credential class enforcement, TAB-P0-08), #1154 (TAB-P0-09 header tests).

## Added here

In `tests/e2e/guest-live-queue-hint-cadence.spec.ts`:

- "hints during an in-flight read coalesce into one follow-up read and reads never overlap": three hints in one chunk while a held canonical read is in flight produce exactly one follow-up read (3 reads, not 2 or 4), at most one status request is ever in flight, the next timer read comes only after 30 seconds, and no stream URL has a query or the bearer. Negative control: with the client's `hintPending` assignment disabled the test fails with 2 reads instead of 3.
- "a mid-interval hint refresh resets the 30-second timer and the stream URL carries no token": a hint delivered about 15 seconds after the initial read refreshes immediately, no read happens at the original 30-second tick (checked up to hint + 28 s), the next timer read follows 30 seconds after the hint refresh, failed stream reconnects never cause status reads, and every stream request carries the bearer only in `Authorization`.

## Evidence per criterion

| Criterion | Verdict | Test |
| --- | --- | --- |
| Hint refresh before 30 s, timer reads >= 30 s apart | COVERED | `tests/e2e/guest-live-queue.spec.ts` "a bearer-authenticated change hint may refresh before 30 seconds while periodic polling stays bounded", "active states keep polling on the 30-second cadence"; both tests added here |
| Coalesced in-flight hints never overlap | COVERED | added here |
| Successful hint refresh resets the periodic timer | COVERED | added here |
| No token in stream URL, header-only bearer | COVERED | `tests/api/public-guest-live-queue-stream.test.ts` "accepts the bearer only from the Authorization header"; `tests/e2e/guest-status-sse-lifecycle.spec.ts` "guest SSE change and error paths canonical-refetch without credential-bearing URLs"; both tests added here |
| Content-free, advisory change hints | COVERED | `tests/api/public-guest-live-queue-stream.test.ts` "emits an exact content-free hint when the authorized snapshot changes", "formats the only permitted event payload exactly"; `tests/e2e/guest-live-queue.spec.ts` "optional stream rejection never invalidates an authorized guest snapshot" |
| Cross-class negative vectors | COVERED | `tests/integration/guest-credential-class-crossover.test.ts` (booking bearer refused as status cookie, on terminal summary and inbox; exchange bearer refused on Authorization status read and WU65 check-in); `tests/api/guest-credential-class-boundary.test.ts` |
| Terminal contract and 15-minute grace | COVERED | `tests/integration/guest-status.test.ts` "enforces the 15-minute terminal grace at T0, T0+15m and T0+15m+epsilon"; `tests/api/guest-status-stream.test.ts`; `tests/e2e/guest-status-sse-terminal.spec.ts`; `tests/e2e/guest-live-queue.spec.ts` terminal-state tests |
| Retry, visibility, no hidden polling or persistence | COVERED | `tests/e2e/guest-live-queue.spec.ts` retry-sequence, hidden-view, reload and storage tests |
| Rate limits and stream cancellation | COVERED | `tests/api/public-guest-live-queue-stream.test.ts` hashed rate buckets and reader cancellation tests |

## Not run or still open

- Offline/low-bandwidth behaviour is exercised only through the retry and stalled-response tests, not a network-throttled browser profile.
- The matrix notes that reviews of pre-#600 PRs were not audited.
- Independent non-author review of an exact head is required before this row can be called VERIFIED; this record is not that verdict.
