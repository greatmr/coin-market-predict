# ADR-0020: BTC / ETH market context on the existing Research API

Status: accepted, 2026-12-06 (operator handoff "BTC / ETH market-context data — flow on the EXISTING
Research API (no new API)"; operator decisions: opt-in list kind, opt-in delta kind, Option A, full
depth). Reference: [docs/market-context.md](../market-context.md). Builds on
[ADR-0019](0019-research-api-delta.md).

## Context

- The research client (the Backtest Lab) wants BTC / ETH context next to every LBank observation:
  the benchmarks' values when the signal arrived, and whether they were in a volume or price move.
  It also wants the history, to see the same context over past signals and over time.
- BTC and ETH are already in the hourly CMC listing (`market_snapshot`, since 2026-11-10, kept by
  retention). Those rows are read at about hh:06 and differ from CMC's hourly history rows, which
  close at hh:59:59.999: the rolling-24h volume moves by up to a few percent in the gap. A
  backtest over history can only use the history rows.
- There is no CMC API plan or key. The website collector's history route serves 400 periods per
  request, hourly back to at least 2012-12 and daily back to 2010-07-13. The operator's public
  reference values matched it exactly.
- The handoff requires: no new API; stored point-in-time events, never silently recomputed; live
  and backfill rows never mixed up; existing endpoints unchanged.

## Decision

1. **Own module and tables** (`src/modules/market-context/`, M026):
   - `market_context_row`, insert-only. Revisions are new rows.
   - `market_context_fetch`, holding every request.
   - `market_context_params`, `market_context_event` and `market_context_eval`, insert-only.
   - `market_context_signal`, the per-observation link.

   Immutability is enforced by triggers. A trigger also keeps BTC / ETH `market_snapshot` rows from
   being deleted.

2. **Option A, one series for events.** At hh:02 the job reads the hour that just closed from the
   same history route the backfill walks. Events past and future are therefore computed on one
   series, and `first_seen_at` proves when each was known.
   - The signals' own BTC / ETH values (`btcAtSignal` / `ethAtSignal`) stay the listing snapshots
     stored at or before the signal time: what the system actually held then.
   - **Rejected: Option B**, a daily catch-up. It costs ≈ 120 requests a month, but its events trail
     the market by up to a day.
3. **`live` / `backfill` is decided at insert.** A row is `live` when it was stored within one
   interval of its period's close; revisions are always `backfill` (DB `CHECK`).
   - Every event window records how many of its rows were live and how many were backfill, so
     nothing is mixed up silently.
   - Windows are not split by source: a backfill row and a live row of the same CMC series are the
     same values, only stored at different times.
4. **Point-in-time evaluation.**
   - Each hour is evaluated once per parameter version (`market_context_eval`), only after its 31-day
     lookback is stored or the backfill reached full depth.
   - Medians use rows strictly before the hour. One missing hour makes that window N/A.
   - A parameter change needs a new version. The job refuses a stored version whose parameters
     differ from the code's.
   - Episodes are derived on read, so a running episode's end is never rewritten.
5. **Existing routes only, opt-in where a client could break:**
   - `?kind=market_context` on the list;
   - `ctx-btc` / `ctx-eth` ids on `/:id/path` (`interval`, `since`, `unless`, `view=table|events`);
   - a `context` block on `/version`;
   - `?kinds=market_context` on `/changes`;
   - always on: three additive fields per list row (`btcAtSignal`, `ethAtSignal`, `contextAtSignal`).

   The same allowlist decorators apply, so Bearer access, rate limits and gzip are unchanged.

6. **Delta without the change log.** Context rows and events carry the inserting transaction's id
   (`xid`). `/changes` returns those at or after the cursor's snapshot xmin, on the first page of a
   cursor sequence only.
   - Context is append-only, so a re-sent row is identical and keyed.
   - No `research_change` kind or trigger was added (planned in Step 0, dropped as unnecessary for
     insert-only data).
   - Beyond 5,000 rows a series answers `reload: true`.

## Numbers

|                              |                                                                                        |
| ---------------------------- | -------------------------------------------------------------------------------------- |
| Ongoing requests             | 50 a day, ≈ 1,500 a month (5 % of the 30,000 website budget)                           |
| Full-depth backfill          | ≈ 660 requests once (measured locally); ≈ 17 h at 20 per run, 2 runs an hour; ≈ 330 MB stored |
| Local copy, 4 backfill ticks | 8 requests, 3,196 rows, ≈ 2 MB in all tables; 0 gaps / duplicates / nulls              |
| Daily reference check        | BTC 2026-12-03 and -02: volume, market cap and close equal the operator's values (0 %) |
| Listing vs CMC hourly        | volume −3.0 % … +2.3 %, market cap −0.41 % … +0.35 % (20 pairs)                        |

## Consequences

- No Tier 1 rule, star, score, signal, observation rule or stored result changes. Nothing outside the
  new tables is written. The context is never a rule input.
- **Backtests.** History rows are `backfill` and their events have a `first_seen_at` long after the
  hour. A backtest must treat them as reconstructed context, not as something known at the time.
  `contextAtSignal.source` says which applies to each signal.
- **Base rate.** At 1.2 over a 3-day window, VOLUME_HIGH fires often in a falling market (every hour
  of 2026-12-05). The levels reached are stored per window so a client can filter on 1.5 or 2.
- **Rollback**:
  - `MARKET_CONTEXT_ENABLED=false` stops the job with no code deploy.
  - Reverting the code removes the routes' context branches.
  - `M026.down()` drops the six tables, their triggers and functions, and the snapshot trigger. Use
    `db:revert` only where the data can be rebuilt; otherwise ship a follow-up migration that does
    the same.
