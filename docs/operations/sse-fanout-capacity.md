# SSE fan-out capacity model (TAB-P1-08 slice 3)

This page models how much database work the two guest live-status streams create as the number of concurrently open streams grows. It is a planning aid, not a certification: every budget below is `PROPOSED`, and no fan-out load test has been run. It complements `docs/release/clinic-day-load-baseline.md`, which times direct service calls and does not open streams.

## How a stream works today

Both routes are change hints, not data pipes. The server re-reads the guest snapshot from PostgreSQL on a fixed tick, sends a content-free `change` event only when the projection differs, and closes after a bounded number of ticks so the client reconnects (and is re-checked, rate limited and revalidated). There is no in-memory broadcast: **every open stream costs one snapshot refresh per tick (1 to 2 SQL reads)**, on the shared pool created by `src/platform/database/pool.ts` (`max: 10` connections per server process).

## Per-stream figures

| Route | Source | Tick (s) | Ticks per connection | Lifetime (s) | SQL reads per tick | SQL reads per connection | Reads per second per 1000 streams (incl. reconnect) |
|---|---|---|---|---|---|---|---|
| Exchange-origin status cookie | `src/app/api/guest/status/stream/route.ts` | 15 | 8 | 105 | 2 | 16 | 152.4 |
| Booking-origin bearer | `src/app/api/public/bookings/live-queue-stream/route.ts` | 5 | 24 | 115 | 1 | 24 | 208.7 |

Definitions: the connect request performs one snapshot refresh (bootstrap) and each later tick performs one more, so refreshes per connection equal the tick count. A refresh is not one SQL read: the cookie route calls `GuestStatusService.getSnapshot()`, which first runs a credential `SELECT` in `GuestAccessService.resolveBearer()` and then the snapshot query (2 reads), while the booking route runs a single combined query (1 read). SQL reads per connection are refreshes times SQL reads per tick. Lifetime is `(ticks - 1) x tick`. Reads per second per 1000 streams is `1000 x reads / lifetime`: a continuously maintained stream reconnects as soon as it closes, and each reconnect repeats the bootstrap read, so this is higher than `1000 / tick`. It assumes zero reconnect delay; any delay lowers it slightly (the booking client waits 1 s after a successful stream ends, giving 206.9). Terminal snapshots end a stream earlier, so these are upper bounds.

## Connect-rate limits

Both routes allow 3 connections per minute per authenticated credential and 6 per minute on a single shared bucket for unauthenticated or malformed callers (`CREDENTIAL_CONNECT_LIMIT`, `UNTRUSTED_INGRESS_LIMIT`). The routes count connection attempts but neither tracks nor replaces already-open streams, so these limits do not cap concurrent streams per credential. A credential used from several tabs or devices can hold 3 streams from one window and 3 more from the next while the first are still open (lifetimes are 105 s and 115 s against a 60 s window), so plan for up to roughly 6 to 9 overlapping streams per credential, not 1. A well-behaved single client still reconnects at most once per lifetime. These limits bound admitted streams, not database load: each connect attempt, including one rejected with 429, first runs `consumeBucket()`, a `pool.query()` with a cleanup delete and an upsert on the same 10-connection pool. An anonymous flood therefore still costs one bucket query per request and can contend with staff traffic even though only 6 per minute are admitted. The shared unauthenticated bucket bounds admitted anonymous streams but also means an anonymous flood can reject other anonymous callers for the window (a known trade-off, not a patient-data risk).

## Pool budget arithmetic

With `R` = mean SQL read time in seconds, `T` = tick and `q` = SQL reads per tick, one process can sustain roughly `10 x T / (q x R)` concurrent streams before reads queue behind the 10-connection pool, ignoring all other traffic. Example only (the real `R` is unmeasured): at `R = 5 ms`, 10 x 15 / (2 x 0.005) = 15000 cookie-route streams or 10 x 5 / (1 x 0.005) = 10000 booking-route streams per process. Per stream, the booking route costs about 1.4 times the cookie route in SQL reads per second (its tick is three times shorter, but each cookie tick costs two reads). Reception, booking and notification traffic share the same pool, so plan for a fraction of the figure.

## PROPOSED budgets (to be fixed before the load test)

- Snapshot read: define a p95 read-time budget `B` first; capacity above is only meaningful once `B` is measured.
- Pool saturation: alert and fail the test if pool wait time exceeds the p95 budget for ordinary staff requests while streams are open.
- Target concurrency: include overlapping streams per credential (several tabs or devices), then derive from the largest clinic's waiting-room size times the number of clinics per process, with the owner's launch estimate.

## What a fan-out load test must measure

1. Open N streams per route against synthetic data only, never patient data, for at least two full lifetimes.
2. Record snapshot read p50/p95/p99, pool wait time, and `request completed` durations for staff routes at the same time (see `docs/release/monitoring-and-alerting.md`).
3. Open several tabs or devices on one credential and record the overlapping streams it holds across rate-limit windows.
4. Include rejected connection attempts (anonymous and over-limit, answered 429) at a flood rate and record the bucket-query cost on the pool.
5. Confirm streams close at their documented lifetime and reconnect within the connect-rate limits.
6. Repeat after a database restart to confirm clients recover without a thundering herd beyond the documented limits.

## Maintenance

`tests/unit/sse-fanout-capacity-doc.test.ts` recomputes the table from the route constants and fails when a tick, tick count or limit changes without this page.
