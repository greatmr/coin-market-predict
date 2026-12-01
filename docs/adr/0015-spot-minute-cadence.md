# ADR-0015: Spot minute cadence within the shared LBank request budget

Status: accepted (2026-12-01)

## Context
The operator asked for LBank Spot observation data to advance about once a minute, like the Futures
sample (Change 3). On 30 Nov the panel showed Spot data through 12:14 and Futures observed through
12:55 Tehran. The code explains a lag of that size: Spot candles were fetched only by the 15-minute
job, and each pair at most every `LBANK_SYNC_INTERVAL_MINUTES` (60), so data-through advanced in hourly
steps (0–75 min behind; ADR-0013 measured ~60–75 min). The Futures sampler is a separate 1-minute cron.

Constraints that a cron change alone does not solve:
- LBank has no multi-pair candle route: one `kline.do` request per pair per fetch.
- About 225 pairs are open at today's event volume (source-feasibility); one Spot request per pair per
  minute is ~225 / min, above our 60 / min pace, and ~10 M a month against a 400 000 budget.
- Spot and Futures share one polite client (pace, budget, circuit). Exhausting the budget would stop
  the Futures sampler too.
- The job recomputed every open observation on every run; doing that every minute is wasted work.

## Decision
- **Two schedules, one lease.** The 15-minute full sweep stays (gap re-requests, every observation
  recomputed, archiving). A **minute cycle** (`LBANK_SPOT_MINUTE_CRON`, `7 * * * * *`) fetches only
  newly closed minutes; follow-ups run as minute cycles. A sweep that finds the lease held runs right
  after the holder.
- **Bounded cycles.** Each cycle gets an allowance: min(rate share, monthly budget spread over the
  minutes left, keeping 2 / min for Futures and publication quotes) and stops sending after 45 s.
  Pairs are served reference searches first, then stalest first; due pairs over the allowance are
  deferred and lead the next cycle. One request catches up any number of missed minutes, so the lag
  stays bounded (≈ P / allowance minutes) and never grows into a backlog.
- **Retry backoff in cycles**: a failed trade check is retried 1, 2, 4 … ≤ 30 min after its last
  attempt; the sweep still retries every gap every 15 min until `end + 24 h` (retry semantics unchanged).
- **Recompute only what changed**: a cycle evaluates pairs with new candles or checks, or with a
  clock-driven step (pending reference, ended window). A cycle that did nothing writes no run row.
- **Spot change token on values** (M022): `lbank_observation.values_changed_at`, set by a trigger only
  when a displayed Spot value changes, as M020 did for Futures. The page polls every 15 s.
- **Measured, not assumed**: each cycle records `counts.cadence` (closed-through, allowance, pairs due
  / fetched / deferred, requests, queue wait, send / receive times, Spot and Futures through);
  `observation:cadence [--at]` reads it and reconstructs past data-through from candle storage times
  (`fetched_at`, now the actual storage time).
- Futures requests keep their `prompt` / `immediate` lanes; Spot stays `routine`, so a Spot batch never
  queues Futures behind it (at most one in-flight request ahead).

No rule changes: reference, extremes, gaps, coverage, statuses and `OBSERVATION_RULES_VERSION` are
untouched.

## Consequences
- With the default limits (60 / min, 400 000 / month) the budget share is ≈ 6 requests a minute, so
  ~225 open pairs advance about every 35–40 min each (better and steadier than hourly, reference
  searches first). A true one-minute cadence for P pairs needs `LBANK_REQUESTS_PER_MINUTE` ≥ P + 16
  and a monthly budget ≈ (P + 12) × 43 200: an operator decision about load on LBank's public API.
- An `.env` that still sets `LBANK_SYNC_INTERVAL_MINUTES=60` keeps hourly fetches per pair.
- Rejected: a 1-minute `LBANK_OBSERVATION_CRON` alone (recomputes everything every minute, unbounded
  requests, can exhaust the shared budget); a second LBank client for Spot (splits pace, budget and
  circuit the operator configured); verifying with ticker or Futures prices (not trade evidence).

## Addendum (2026-12-01, after the first production cycles)
- Measured on production: the 30 Nov gap was the hourly interval plus a millisecond comparison
  (08:45:00.044 → 09:45:00.031 is 13 ms short of 60 min, so the pair waited until 10:00).
  The same comparison made the minute cycle skip each pair every other minute. Intervals are now
  compared in whole minutes.
- One request in flight at ~0.45 s per LBank response capped a 45 s cycle at ~100 requests for 113
  pairs. `LBANK_MAX_IN_FLIGHT` (default 1, production 4) lets routine work use N − 1 slots, keeping
  one for Futures samples, and the cycle works N − 1 pairs in parallel. This amends ADR-0013's
  "one request in flight" for configured deployments; pacing, budget, circuit and Retry-After stay
  shared. A pair fetch in progress counts against the allowance before another starts.
- Operator decision (2026-12-01): the extra API load is accepted until a WebSocket source replaces
  polling; production runs at 300 requests / min, a 12 M monthly budget and 4 in flight.

