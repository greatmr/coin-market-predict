# LBank Spot Price Observation

Operator request 2026-11-24, corrected 2026-11-25 (rules **`lbank-spot-obs-2`**,
[ADR-0010](adr/0010-lbank-observation-v2.md)). CMC stays the source of the strategy and of 1/2/3-star
events; **LBank Spot** is the source of the reference price and of every later price. For each CMC
star event detected at or after the cutover, the observation records the first LBank Spot trade after
the signal became usable and how far the LBank Spot price rose and fell over **exactly
`[start, start + 168 h)`**. Decision records: [ADR-0009](adr/0009-lbank-spot-observation.md) (the
tracker), [ADR-0010](adr/0010-lbank-observation-v2.md) (rules v2). The legacy
[Star Event Forward Test](forward-test.md) keeps its own rules for pre-cutover events and then
retires (§ 9).

> An observation, not a trade: no order, stop loss, take profit, leverage, liquidation, fee,
> funding or realized profit is modelled. The _reference price_ is an observed trade, not a claim
> that an order could have been filled at that price or size. _Maximum rise_ and _maximum decline_
> are two independent price extremes, never summed. The _Futures listing_ class is listing evidence
> from snapshots; the separate **Futures sampled observation** (§ 13, rules
> `lbank-futures-sampled-1`) has its own, weaker method and never mixes with Spot.

## 1. Architecture and cutover points

| Piece                                                                                                                           | Before                                                                           | After                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Star-event rule (which published Review Queue rows open an event; key `(provider, CMC id, UTC date, stars)`, first insert wins) | inside the legacy module (`forward-rules.ts`, `ForwardCaptureService.queueRows`) | `modules/star-events/` (`validateTrigger`, `PublishedQueueService`), shared unchanged by both trackers                                                      |
| Routing                                                                                                                         | —                                                                                | `signal_cutover` (one UTC-midnight `cutover_at` per provider) + `workflowFor(cutover, detected_at)`; database triggers refuse an event in the wrong tracker |
| Legacy intake (`forward` stage → `ForwardCaptureService.captureBatch`)                                                          | every published batch                                                            | only batches detected **before** the cutover (`forward_event_legacy_intake_guard` refuses the rest)                                                         |
| Legacy daily High update (`forward` stage, `forward:update`, _Update Highs now_)                                                | every closed UTC day                                                             | unchanged for pre-cutover events; stops when the tracker retires (§ 9)                                                                                      |
| New intake (`observe` stage, right after `scan`)                                                                                | —                                                                                | batches detected **at or after** the cutover → `lbank_obs_event` + `lbank_observation` in one transaction, with the proven start (§ 2a)                     |
| LBank candles, trades, evidence, results                                                                                        | —                                                                                | `lbank-observation` job (own cron `LBANK_OBSERVATION_CRON`, own lease `lbank-observation`), never inside the CMC run                                        |
| Dashboard                                                                                                                       | `/forward`                                                                       | `/lbank-spot` (_LBank Spot price observation_); `/forward` labelled legacy and hidden from navigation once retired (still reachable, exports kept)          |

Pipeline: discover → collect → lbank → daily → scan → **observe** (new intake) → venues → export →
notify → **forward** (legacy) → retention. Since 2026-11-27 the intake runs right after the scan
commit (before: after `forward`, which at 00:07 UTC took 43–131 s); it reads only the committed
Review Queue, and the start is still the scan commit. The CMC signal generator, the crawler, daily rows,
the LBank Spot list, venues, exports and Telegram are untouched; no Tier 1 rule changed
(`RULESET_VERSION`, `RANKING_RULESET_VERSION` unchanged).

## 2. Event identity and routing

- **Same rule, new table.** Events of the new tracker live in `lbank_obs_event`, created by the same
  rule as the legacy `forward_event` (`validateTrigger`, same key, `INSERT … ON CONFLICT DO NOTHING`):
  a star count not yet seen on that UTC date opens an event **whether it is higher or lower**
  (1 → 3 → 2 are three events); the same count again that date is ignored; a new UTC date is a new
  event. The row is the immutable signal snapshot (trigger `lbank_obs_event_immutable`): CMC id, the
  crawl time `detected_at` (t0), the CMC quote time, stars, weighted points, VMC fields, the LBank
  pairs the scanner resolved, and the CMC price **for context only**.
- **The crawl time names the event; it never starts the window.** The key's UTC date and the routing
  use t0, exactly as before the v2 rules; the window starts at the proven publication (§ 2a). A row
  crawled at 23:07 and published after midnight keeps its crawl date and its tracker.
- **One observation per event.** `lbank_observation.event_id` is a unique foreign key
  (`ux_lbank_observation_event`), written in the intake's transaction with its event.
- **The cutover is a UTC midnight.** The event key contains the UTC date, so with `cutover_at` at
  00:00:00.000 UTC no key can straddle the two trackers: a sighting is routed by its crawl time alone
  (`workflowFor`, pure). It can be set only ahead (≥ 2 h) of now and of every stored crawl batch
  (`observation:cutover`), so no batch already routed can change tracker; once passed it can never
  change (trigger `signal_cutover_guard`).
- **Database-enforced.** `forward_event_legacy_intake_guard` refuses a legacy event at or after the
  cutover; `lbank_obs_event_intake_guard` refuses a new-tracker event before it (or without a
  cutover). A sighting can go to neither tracker only by failing the shared rule, in which case it
  is recorded with its reasons (legacy: `forward_trigger_rejection`; new: `lbank_obs_intake_run.details`).
- **No missed row.** Every intake run stores `queue_rows = created + ignored + rejected`;
  `observation:check` / `GET /api/observations/routing-check` verify, after the cutover: every
  published batch has an intake run, every row is accounted for, every event has its observation,
  no legacy event after the cutover, no new event before it, no key in both tables (and reports
  observations still without a start). The job also re-creates a missing observation (`reconcile`).

## 2a. When the window starts (rules v2)

Traced on all 13 production batches of 2026-11-25 (server records): the crawl starts at t0
(hh:07:00.05); the scan writes the batch's Review Queue rows and `scan_run.status = succeeded` in one
transaction; `/api/scan` serves the newest succeeded scan, so the dashboard shows the row from that
commit (3.1 s – 8 min 32 s after t0; the 00:07 run refreshes the new day's daily rows first); the
observe stage commits the event later (5.4 s – 10 min 47 s); Telegram follows the export.

| Start source (`actionable_source`) | When it applies                                    | Proof                                                                                                                 |
| ---------------------------------- | -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `SCAN_COMMIT`                      | the event's pipeline run recorded its scan stage   | `pipeline_stage(scan).finished_at`, written right after the publishing transaction committed (≈ 4 ms after it)       |
| `EVENT_COMMIT` (uncertain)         | no scan record (an intake outside a pipeline run)  | a time read right after the intake committed (or the observe stage's finish): the LBank Spot page could show the event |
| `JOB_FIRST_SEEN` (uncertain)       | neither recorded                                   | the first observation run that read the event                                                                          |

`observation_start = actionable_at`, `observation_end = observation_start + 168 h` (a database
check), never before t0 (a database check). The evidence (`actionable_evidence`) keeps the crawl and
quote times, the scan stage and scan run records, the intake time and the bounds of the usable
moment. The 85 observations open when v2 shipped got `SCAN_COMMIT` from their stored stage rows.

## 3. Data sources (tested against real data)

**LBank's official public REST API** (`api.lbkex.com`), provider `lbank_spot`, through the polite
client (rate limit `LBANK_REQUESTS_PER_MINUTE`, monthly budget, circuit breaker).

| Endpoint / question               | Evidence                                                                                                                                                                                                                                                                                                                                       |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/v2/kline.do?type=minute1`       | `time` in Unix **seconds**, size 1–2000; the first bar is the one containing `time`; years of history. A bar is stored only once closed (`open + 60 s + 5 s ≤` the response's `ts`); closed bars never changed on re-reads. Before listing: the pair's first bars. Delisted / unknown: error 10008.                                         |
| What a candle is                  | **OPEN = the previous CLOSE** (34 645/34 645 bars): never a trade in the minute. **High / Low may be that carried OPEN** without any trade at that price (30 Highs and 24 Lows of 180 traded minutes on all 60 production pairs, 2026-11-25). Minutes without trades are filled (O = H = L = C = previous close, volume 0). |
| `/v2/supplement/trades.do`        | `time` in **milliseconds**, returns trades **strictly after** `time` (tested: `time = T − 1` includes a trade at T, `time = T` does not), ascending, 1–600 per page (601 and 1000 → 10003); a future `time` → 10003; unknown pair → 10008. Each trade: id (UUID-like, not ordered), ms time, exact price and quantity, side. ≥ 365 days of history. |
| Same millisecond                  | Several trades can share one ms (e.g. a sweep); LBank's order inside it is the same on every request.                                                                                                                                                                                                                                          |
| Trades vs candle                  | Over 542 checked minutes (180 probe + 362 on the production copy) no trade lay outside its candle's [Low, High]; trade quantity equalled the candle volume in 167 of the 180 probe minutes and exceeded it (by one in-range trade the candle missed) in 13; never fewer.                                                                                          |
| `/v2/currencyPairs.do`            | LBank's current Spot pairs (Spot evidence near the signal).                                                                                                                                                                                                                                                                                    |
| `lbkperp.lbank.com/cfd/openApi/v1/pub/instrument`, `…/marketData` | LBank Futures contracts and one current snapshot per contract (last price, 24 h turnover / volume / high / low, `lastTime` in seconds). No kline or trade route in this V2 contract API (tested 2026-11-27: guessed paths → 403); `lastTime` is the snapshot refresh time, not a trade time (§ 13). |
| `openapi.lbank.com/api/v3/market/kline` (V3, `category: linear`) | Futures 1-minute candles (§ 13d, verified 2026-12-01): `type` `market` (the contract's **traded price**), `mark` or `index`; the documented default (mark) is not what the API sends (its default equals `market`), so `type: market` is always explicit. OPEN = previous close; a bar for every minute (flat, qty 0, without trades); `startTime` alone returns ≤ 1000 bars ending at it; months of history; header `ex-timestamp` (ns), no key. |
| Rate limit, errors                | `X-LBank-RateLimit-Limit: 200` per 10 s; 10004 → treated as HTTP 429 (backoff), 10000 → 503 (retried).                                                                                                                                                                                                                                        |

Not used: the WebSocket (collects only from connection time), TradingView (a chart widget), CMC
prices or other exchanges (never an LBank price).

## 4. Pair and evidence at the signal

**Pair** (`resolveSpotPair`): the LBank Spot pairs the scanner resolved for the event's **CMC id**
(CMC's LBank Spot markets list; never by ticker). Exactly one **USDT** pair is required; its LBank
symbol is read from CMC's market URL for that very market (`…/trade/0g_usdt/`), so a reused ticker
cannot substitute another asset. No USDT pair → `NO_USDT_PAIR` (_Spot unavailable_); several, or no
verifiable symbol → _Mapping ambiguous_. The candidates and the time of CMC's list behind the mapping
are kept as evidence. **Review flags, not exclusions:** a reference more than 25 % away from the CMC
price at detection (`PRICE_DEVIATION_FROM_CMC`) and a mapping list older than
`LBANK_PAIRS_REFRESH_DAYS` at the signal (`MAPPING_SNAPSHOT_OLD`). The CMC price never enters a
return, and no other exchange's price replaces missing Spot evidence.

**Spot** (`spotAtSignal`): YES when LBank's candles span the start (a candle in the hour before the
start minute and one at it) and LBank's pair list read within 2 h of t0 does not contradict it; NO
when LBank answered 10008 within 2 h of t0, or its list lacked the pair and no candle exists before;
otherwise UNKNOWN. _Trading_: a traded candle within ±1 h of the start (evidence only).

**Futures** (`futuresAtSignal`) — **listing evidence from two snapshots**, never proof that a contract
was tradable at the signal instant: before t0, CMC's LBank Futures list (latest complete list
fetched at or before t0, ≤ `EXCHANGE_LISTS_MAX_AGE_HOURS` old, by CMC id); after t0, LBank's own
contract list with 24 h volume (read within 2 h of t0). YES = listed in both; NO = in neither (and no
LBank contract on the coin's ticker); otherwise UNKNOWN with its reason. Both snapshot times are
shown. A listing today never answers for an earlier signal; Futures never blocks a Spot result.

| Class (label)                              | Rule                                                       |
| ------------------------------------------ | ---------------------------------------------------------- |
| Spot · Futures listed (snapshots)          | Spot YES, Futures YES                                      |
| Spot · Futures not listed (snapshots)      | Spot YES, Futures NO                                       |
| Spot · Futures unknown                     | Spot YES, Futures UNKNOWN                                  |
| Spot unavailable                           | Spot NO, or no USDT pair                                   |
| Spot unknown                               | Spot UNKNOWN (status ELIGIBILITY_UNKNOWN when it stays so) |
| Mapping ambiguous                          | several pairs or an unverifiable symbol                    |

## 5. Window, reference and extremes (rules v2)

```
start          = observation_start (§ 2a; never the crawl time)
end            = start + 168 h exactly; the window is [start, end)
reference      = the first verified LBank Spot trade with start ≤ time < end
highest        = the highest verified trade in [reference, end)       (first one at that price)
lowest         = the lowest verified trade in [reference, end)        (first one at that price)
max rise %     = 100 × (highest / reference − 1)   ≥ 0
max decline %  = 100 × (lowest / reference − 1)    ≤ 0
```

- **Checked minute.** A minute's complete trade list: read from `time = m − 1`, each next page from
  `last.time − 1`, de-duplicated by trade id; a page that brings no new id (more than 600 trades in one
  millisecond) or the page cap (60 pages) stops as `PAGING_INCOMPLETE`, never an endless loop. It is
  **verified** when every page was read and the trade quantity is at least the candle volume
  (operator decision 2026-11-25; a surplus is the candle's undercount and is stored); fewer trades
  than the candle is `TRADES_BELOW_CANDLE`. Failed, timed-out or rate-limited requests are
  `FETCH_FAILED`; a delisted pair `PAIR_UNSUPPORTED`. Every unverified outcome is retried.
- **Reference.** Minutes are walked from the start minute: a zero-volume candle is a verified quiet
  minute; a traded minute is checked and its first trade with `time ≥ start` (and `< end`) is the
  reference — inclusive at the start. A missing candle or an unverified minute stops the search; it
  is never skipped, so no earlier post-start trade can be missed. Stored: trade id, ms time, price,
  quantity, delay from the start. Several trades in its millisecond: LBank's (stable) order picks
  the first; a different price among them is flagged `REFERENCE_SAME_MS_TIE`.
- **Delayed** (operator rule): at least one whole minute after the start was verified without a
  trade before the reference. The delay is always shown; nothing is excluded or shifted: the window
  still ends at `start + 168 h`.
- **Extremes.** Candles only point to candidates: a candle's High (Low) bounds its minute's trades
  (empirically, § 3), so whole minutes are taken in High (Low) order and checked one by one until no
  remaining candle could hold a higher (lower) price or an equal one earlier — a High that was only
  the carried OPEN is passed over once its trades show it. The reference's own minute (trades at or
  after the reference) and the last partial minute (trades before `end`) come from trades only.
  Ties go to the earliest trade. **Proven** (`extremes_proven`) means for the whole window, so it
  stays false while the window runs; until then the values are exact up to the data freshness
  (`data_through`) whenever no candidate minute awaits a check (`VERIFICATION_PENDING`), and the
  detail view says which of the two holds.
- **Order.** By the extremes' trade times; different trades in one millisecond: `SAME_MS` (unknown).
- **Lowest up to the highest** (descriptive, labelled so): the lowest verified trade from the
  reference through the highest trade, by the same method.
- **Thin-market flag** (operator rule): the highest or lowest price was set in a minute with exactly
  one trade (`SINGLE_TRADE_HIGH` / `SINGLE_TRADE_LOW`); the evidence holds that trade's quantity and
  USDT value, the minute volume and the trades just before and after it. Flagged events stay in every
  count and statistic.
- Exact decimals throughout (prices with the API's own digits in unconstrained `numeric`).

## 5a. Time to observed high (2026-12-01)

Operator request 2026-12-01: for every event, the time from **its own** window start to the evidence
of its highest price, per venue. Derived when read (`time-to-high.ts`, pure) from stored instants in
UTC and never stored, so it changes no reference, extreme, coverage, status, finality or rules
version.

```
time to observed high = evidence − observation_start            (ms, ≥ 0)
Spot     evidence = highest_at: the verified trade that set the highest (ties: the earliest trade)
Futures  evidence = highest_observed_at: our receipt of the response carrying the highest observed
                    lastPrice (ties: the earliest receipt, the reference included; lbank-futures-quote-1)
```

- **Futures is sampled.** Prices are observed about once a minute, so the Futures value is the time
  until **we observed** that high, not the moment the market first reached it. Old-method rows
  (`lbank-futures-sampled-1`) are unavailable: their highest is a turnover-rise bracket timed by
  LBank's snapshot clock, not an observed time.
- **Unavailable, never estimated** (`reason`): `NO_WINDOW_START`, `NO_REFERENCE`, `NO_HIGHEST`,
  `NO_EVIDENCE_TIME`, `EVIDENCE_OUTSIDE_WINDOW` (not in `[start, end)`), `EVIDENCE_BEFORE_REFERENCE`,
  `FUTURES_OLD_METHOD`.
- **Provisional** with its venue's result: while a Spot row is not FINAL, or a Futures row not
  CLOSED, a later, higher price can change both the high and its time. FINAL and CLOSED rows are
  frozen (triggers), so their value no longer changes. A Spot PARTIAL row is frozen too but not
  Final: its time covers only the verified part of the window and is labelled _Partial_.
- **Each event its own.** Overlapping events of one coin share the price path but each is measured
  from its own start against its own highest; Spot and Futures are never mixed.
- **Shown** under each Highest (Spot, Futures and Compare tabs: `2 h 13 m to high`, `*` while
  provisional), in Details (exact span and both instants in the display zone), in the overlap list,
  and in the CSV (`time_to_observed_high_ms|status|reason`, `futures_time_to_observed_high_*`).
  `observation:time-to-high` checks every event against the stored evidence (read-only, § 8).

## 6. Statuses, gaps and retries

| Status              | When                                                                                                                                                                                    |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ACTIVE              | the window runs, or data is still being fetched or verified (values provisional)                                                                                                        |
| FINAL               | the window is over, the reference and every deciding minute verified, every minute of `[start, end)` has a candle, Spot YES                                                              |
| NO_TRADES           | every minute of the window verified and nothing traded (no percentage exists)                                                                                                           |
| PARTIAL             | window over and retries done; the reference is verified but minutes are missing or a deciding minute stayed unverified: values over the covered part, exact gaps listed, never in statistics |
| UNVERIFIABLE        | retries done and no first trade after the start could be proven                                                                                                                          |
| DATA_UNAVAILABLE    | no LBank data for the signal: pair unsupported (10008), no USDT pair, Spot not listed at the signal                                                                                      |
| MAPPING_AMBIGUOUS   | the LBank pair cannot be pinned to the CMC id                                                                                                                                            |
| ELIGIBILITY_UNKNOWN | Spot availability at the signal still unknown after the retries                                                                                                                         |

**Gap states** (`gaps`, with exact ranges): `NO_BAR` (LBank answered without a candle; completeness
not established), `FETCH_FAILED` (request failed, timed out or rate-limited), `NOT_FETCHED`,
`PAIR_UNSUPPORTED`, `TRADES_UNVERIFIED` (a needed minute's trades not verified, with the reason). A
zero-volume candle is not a gap: it is a verified minute without trades. An unavailable source is
never read as a quiet market.

**One retry policy** (`FINALIZE_RETRY_MS`): every gap — the first minutes included — is retried on
every run until `end + 24 h` (`retry_until`); then the status is terminal. Candle gaps: two
re-requests per pair per run; trade checks: up to 40 minutes per pair per run within
`LBANK_OBSERVATION_MAX_MINUTES`.

A terminal status sets `finalized_at`, writes the append-only `lbank_observation_result` (rules
version, all v2 values, the evidence and the SHA-256 of the candles and trades it rests on) and freezes
the observation (trigger `lbank_observation_frozen`). Reasons are stable codes (`OBS_REASON`).

## 7. Collection job, storage and retention

The **full sweep** every `LBANK_OBSERVATION_CRON` (15 min), and in between the **Spot minute cycle**
(§ 7a), under one lease: (1) reconcile events without an
observation; (2) move rows of older rules to the current rules (audit row first, § 12); (3) establish
missing starts from the server records (§ 2a); (4) for new observations, read LBank's Spot pair and
Futures contract lists once and store each one's extract with CMC's Futures list as of t0; (5) per
pair, fetch the missing candles from one hour before the earliest start still needed (at most every
`LBANK_SYNC_INTERVAL_MINUTES`, 1 since 2026-12-01; ≤ 8 pages per pair per run) and, in the sweep,
re-request known gaps; (6) check the trades of the minutes
the rules ask for, in rounds (a carried-OPEN artefact leads to the next candidate), shared by the
pair's observations; (7) recompute every unfinished observation and freeze terminal results; (8)
archive and prune old candles. The run report says whether it fetched new data or only recomputed.

**Follow-up runs (latency, 2026-11-27).** Besides the cron, a run is started as soon as a new
observation's start minute has closed (+ the 5 s closed-bar margin + 1 s), triggered by the pipeline's
`observe` stage, and again every minute while a start younger than one hour still has no reference
(`trigger = follow-up`). Measured before (SOLV, 2026-11-25): start 16:07:06.894, reference trade
16:07:07.554 (+0.660 s), observation committed 16:07:15.598, start minute checkable from 16:08:05, but
the first check only at the 16:15:00 cron tick (run 152.8 s); the page then showed it only after the
next hourly CMC batch or a manual reload (it reloaded on the CMC batch alone). Now the page polls
`GET /api/observations/version` every 15 s (30 s before 2026-12-01) and reloads when a displayed
value changed (Futures token since M020, § 13b; Spot token on `values_changed_at` since M022, § 7a). Trade checks
record the moment the minute was actually read (`checked_at`; before 2026-11-27 it was the run's
start). Which trade qualifies as the reference is unchanged.

| Table                       | Content                                                                                                                  |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `signal_cutover`            | the cutover per provider (UTC midnight; immutable once passed)                                                           |
| `lbank_obs_intake_run`      | each reading of a published queue: created / ignored / rejected with reasons                                              |
| `lbank_obs_event`           | immutable CMC star events at or after the cutover (same key as the legacy rule)                                          |
| `lbank_spot_pair`           | LBank pairs: first bar, `synced_until`, last attempt / last success for candles and trades, `unsupported_since`           |
| `lbank_spot_candle`         | shared closed 1-minute candles per (pair, minute), exact digits, immutable                                               |
| `lbank_spot_trade`          | trades of checked minutes per (pair, trade id), ms time, LBank's same-ms order, exact price / qty, immutable              |
| `lbank_spot_trade_minute`   | each checked minute: status, trade count, quantity vs candle volume, pages, response hashes, attempts (immutable once verified) |
| `lbank_spot_candle_archive` | per (pair, UTC day): gzip of the exact candle CSV, its SHA-256, counts (immutable)                                         |
| `lbank_market_list_fetch`   | each read of LBank's pair / contract list (time, count, hash)                                                            |
| `lbank_observation`         | one per event: pair, evidence, start and its proof, reference, extremes, flags, coverage, gaps, freshness, status; rules-v1 columns as audit |
| `lbank_observation_result`  | terminal results per version and rules version, append-only                                                              |
| `lbank_obs_rules_change`    | the audit trail of every move to new rules (previous values, status, result version), append-only                        |
| `lbank_obs_run`             | job runs: counts (incl. fetched vs recomputed), notes, errors                                                             |

**Retention** (`LBANK_CANDLE_RETENTION_DAYS`, 7 on production): raw candles older than that, which
no unfinished observation needs (its look-back hour through its window end), are archived per pair
and UTC day and then deleted, whole days only; a day whose raw candles are not all in its archive is
kept raw. Archives and trades are never deleted; `loadBars` reads archived days back transparently,
so finished windows stay reproducible (and re-checkable against LBank) without duplicating a series
per overlapping event. Measured on production candles (2026-11-25): 129 bytes per raw candle row,
11.3 bytes per archived candle (≈ 16 KB per pair-day) — at ~230 active pairs ≈ 3.7 MB a day archived
instead of ≈ 43 MB a day raw; trade evidence ≈ 272 bytes per trade, about 4 checked minutes per
observation. `0` keeps every raw candle. One-minute candles cannot establish the order of trades
inside a minute (a future stop / target study needs the trades themselves; not implemented).

## 7a. Spot minute cadence (2026-12-01, M022, ADR-0015)

**Why Spot was ~41 min behind Futures** (operator report, 30 Nov 12:14 vs 12:55 Tehran = 08:44 vs
09:25 UTC). Futures is sampled by its own 1-minute cron on the `prompt` lane. Spot candles were fetched
only by the 15-minute job, and each pair at most every `LBANK_SYNC_INTERVAL_MINUTES` = 60 (sooner only
while a reference was pending), so a pair's data-through moved in hourly steps and the oldest open
window was 0–75 min behind (ADR-0013 measured ~60–75 min). Measured on production (2026-12-01, run
records and candle storage times): at 09:25 UTC, 18 open pairs were through 08:44, stored by the
08:45:00.044 scheduled run; 67 were through ~09:08 (a follow-up run); 2 had no candles (LBank 10008
since 25 / 26 Nov). Futures had polled at 09:25:00.478. The 09:45:00.031 run fetched none of the 18:
13 ms short of 60 min since 08:45:00.044, so they waited for 10:00:00.027 (75 min). The interval is
now compared in whole minutes. `observation:cadence --at <ISO>` reconstructs such an instant.

**Minute cycle** (`LBANK_SPOT_MINUTE_CRON`, `7 * * * * *`: 7 s past each minute, after the minute
that just closed is final under the 5 s closed-bar margin, judged by LBank's own server time in the
response). Each cycle:

1. sizes itself: an **allowance** of LBank requests = the smaller of the rate share
   `(LBANK_REQUESTS_PER_MINUTE − 6) × 45 s / 60 s` and the budget share
   `(LBANK_MONTHLY_REQUEST_BUDGET − used − 2 × minutes left) / minutes left` (the monthly budget is
   spread evenly so it can never run out mid-month and stop the shared Futures sampler);
2. serves pairs **reference searches first, then the stalest** `synced_until`; a pair is due only when
   a whole minute closed since what LBank answered for it (no request otherwise);
3. fetches **only the new minutes** from `synced_until` (one `kline.do` request per pair, shared by all
   of the pair's events; each event applies its own start and end);
4. checks the trades the rules need for those minutes (≤ 8 minutes per pair per cycle); a failed
   check is asked again 1, 2, 4 … ≤ 30 min after its last attempt (the sweep still retries every gap
   every 15 min until `end + 24 h`, unchanged);
5. recomputes only pairs whose stored data changed or whose events have a clock-driven step (a pending
   reference, an ended window, a never-evaluated row), and freezes terminal results the same way;
6. stops sending after the allowance or 45 s; due pairs left are **deferred** and lead the next cycle
   (stalest first), so a busy cycle never builds a growing backlog: one request catches up any number
   of missed minutes (≤ 2000). Nothing is archived or re-requested as a gap in a minute cycle.

A cycle that found nothing due writes no run row; others record `counts.cadence` (closed-through,
allowance and what limited it, pairs due / fetched / deferred / evaluated, requests used, longest
queue wait, first send and last receipt, Spot through over open windows, Futures observed-through,
duration). Sweeps, manual and CLI runs keep their own rows as before; a sweep that finds the lease held
runs right after the cycle that holds it.

**Rules unchanged.** The reference is still the first verified trade at or after the start; extremes
still need verified trades (a candle High / Low only locates candidates); silent minutes are
zero-volume candles; gaps, coverage counters, `[start, end)`, FINAL eligibility and
`OBSERVATION_RULES_VERSION` are untouched. Candles now record the moment they were stored
(`fetched_at`; before 2026-12-01 the run's start).

**Expected difference.** Spot data-through is the exclusive end of the last closed minute fetched
(`…:MM:00`); Futures observed-through is when our latest minute sample's response arrived
(`…:MM:00–02`). Right after a cycle they differ by about 0–2 s; just before the next cycle finishes,
by about 60–70 s (one minute + 5 s margin + 2 s offset + the cycle's own time). More than that means
Spot is a cycle or more behind; the page shows the remaining lag as closed minutes not yet fetched.

**Requests in flight** (`LBANK_MAX_IN_FLIGHT`, default 1; production 4). Measured after the first
deploy (2026-12-01 08:50–08:55, 113 open pairs, 300 / min): one request at a time took ~0.45 s each,
so a 45 s cycle sent only ~100 requests (92–105) and deferred 20–41 pairs; with the cron a few ms
early, every pair was also skipped every other minute (fixed above). With N > 1 the client lets
`routine` work use N − 1 slots (one stays free for the Futures sample; `immediate` may take one more)
and the cycle advances N − 1 pairs in parallel; starts stay paced by `LBANK_REQUESTS_PER_MINUTE`.

**Capacity** (`sustainableCadenceMinutes`): a one-minute cadence needs about one candle request per
active pair per minute plus the trade pages of that minute's candidates. With P open pairs:
≈ (P + 10) requests / min and ≈ (P + 12) × 43 200 a month. With the defaults (60 / min, 400 000 a
month) the budget share is ≈ 6 requests / min: ~6 pairs a minute, so with ~225 open pairs each pair
advances about every 35–40 min, evenly, reference searches first. A true one-minute cadence for every
pair needs `LBANK_REQUESTS_PER_MINUTE` ≥ P + 16 (LBank allows 1 200 / min) and a monthly budget of
≈ (P + 12) × 43 200 (~10 M at 225 pairs). That is an operator decision (load on LBank's public API);
`observation:cadence` shows the measured lag.

**Page.** The Spot change token now moves only when a displayed Spot value changes (trigger-maintained
`lbank_observation.values_changed_at`, M022), so a minute re-evaluation that changes nothing reloads
nothing; the version read (every 15 s) also carries the open windows' Spot data-through and the last
cycle, so the freshness bar updates without a reload. An open Details dialog reloads with the page.

## 8. Surfaces

| Surface   | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dashboard | **LBank Spot price observation** (`/lbank-spot`): filters (search, status, Spot / Futures class, coverage, flags, CMC crawl date from / to, stars) and the sortable table (coin, stars, points, CMC crawl, window start and its proof, pair, reference price + delay + _delayed_, highest and lowest (% · price · trade time), status with reasons, coverage with gaps and data freshness, Spot / Futures evidence, flags, _N overlapping_, _Chart_: the event's Spot and Futures price paths over its whole window (§ 8a), _Details_: every piece of evidence, gaps, flags with context, results and rules history, rules-v1 audit values). Sorting and filtering use the displayed v2 values. The summary (cutover, Final-only statistics with event and coin denominators, flagged counts, data freshness, the last update and whether it fetched data), CSV export and _Update now_ are on the **Data** page, which also shows the dashboard's and the API's build commit; the rules behind the page's **?** button. |
| API       | `GET /api/observations` (filters `status`, `futures`, `eligibility`, `stars`, `coverage`, `flags`, `from`, `to`, `search`, `sort` incl. `futuresHighest` / `futuresLowest`, `dir`, `limit`, `offset`; each row carries `futuresSampled`), `GET /api/observations/version` (Spot and Futures change tokens, § 13b), the detail's `timeline` (crawl → publication → reference trade → verified → stored) and `futuresEvidence`, `GET /api/observations/summary`, `GET /api/observations/:id` (all evidence, result versions, rules changes, v1 audit, the displayed rules version), `GET /api/observations/:id/overlaps`, `GET /api/observations/:id/path` (the Chart view, § 8a), `GET /api/observations/runs`, `GET /api/observations/routing-check` (`health:read`), `GET /api/observations/export.csv` (`exports:read`; `rules_version` per row), `GET /api/observations/export/coins`, `/export/count` and `/export.xlsx` (`exports:read`; the Excel export, § 8e), `POST /api/observations/update` (`scan:operate`); legacy: `GET /api/forward/legacy`, `GET /api/forward/legacy/closures.csv`; `/healthz` names the build |
| CLI       | `observation:cutover [--at ISO] [--note]`, `observation:status`, `observation:update`, `observation:futures [--tick]`, `observation:candles [--tick]` (§ 13d), `observation:probe`, `observation:list`, `observation:check`, `observation:path (--id \| --latest) [--json]` and `observation:path-check [--json]` (§ 8a), `observation:time-to-high [--json]` (§ 5a: the same value on the table, Details, overlap list and CSV, resting on the earliest stored evidence of the highest inside its own window; lists the events where it cannot be established; exit 1 when a value is not reliable), `forward:legacy`                                                                                                                                                                                       |

**Statistics**: FINAL observations of the current rules only; median, mean and 25th–75th percentile
of the highest and lowest return, overall, per star count and per Spot / Futures class; denominators
in events and distinct coins. One coin's overlapping events are correlated (one price path): the
summary reports how many coins have several events and how many windows overlap; no coin-level
weighting is applied (none is defined). Legacy forward-test returns are never mixed in.

## 8a. Chart view: Spot and Futures price paths (2026-12-01, ADR-0016)

Operator requests 2026-12-01 (Change 2, then its refinement): each table row has a **Chart** button
next to **Details** (Spot, Futures and Compare views) that opens that event's own chart dialog: its
LBank Spot and LBank Futures price paths over **one continuous timeline of its whole window**, from its
own t = 0 (`observation_start`, § 2a) to its latest data-through while the window runs (never past it),
the whole window once it has ended. Details keeps the evidence and audit sections only. **Read-only**:
no rule, reference, extreme, status, coverage figure, schedule, retention or stored row changes, and
nothing is collected for it.

| Chart   | Drawn from (each up to its own stored data-through)                                                                                                                                                                                         | Never drawn                                                                                                                                                         |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Spot    | one point per completed minute, plotted at the minute's end (`lbank_spot_candle`, archives read back by `loadBars`; `lbank_spot_trade` of `VERIFIED` `lbank_spot_trade_minute`), from the minute of the first trade at or after t = 0, starting at the reference trade itself | minutes before the first trade after t = 0 (their candle can only carry a price from before t = 0); the minute holding the window end; any price inside a minute    |
| Futures | every eligible observed quote: `lbank_futures_sample` joined to `lbank_futures_poll` with the rule's own eligibility (request sent ≥ start, received < end, `lastPrice` > 0, as `windowValuesSql`) plus the ENTRY `lbank_futures_reference`, at our receipt time | rows of `lbank-futures-sampled-1` (unavailable, with the reason); anything between two observations                                                                 |

- **The Spot point's price** (shown on hover and in the data table, per point): **V** = the price of
  the minute's last verified trade when its trades were read trade by trade; **C** = LBank's 1-minute
  candle close otherwise; **Q** = no trade in the minute (zero-volume candle): the previous point's price
  repeats. Measured on the production copy of 2026-12-01: the close equalled the last verified trade in
  8 503 of 8 515 verified minutes; in the other 12 the candle had missed the minute's final trade (its
  volume short of the trades, the last trade one tick off), hence V wherever trades are verified. A
  line joins consecutive points; it shows no price inside a minute and no order of trades.
- **Markers are the stored values**, never recomputed: Spot reference, highest and lowest at their
  trade times; Futures first observed quote, highest and lowest observed at our receipt times, and
  (§ 13d) the highest high and lowest low of the 1-minute traded-price candles as a bar across their
  minute (the overall Futures ▲ ▼ when present; the observed-quote extremes then small, unlabelled
  △ ▽); the % are the stored returns (the candle ones computed from the stored candles); time to high is § 5a's value, time to low the same measure for the lowest.
  The order is the stored Spot order (`SAME_MS` = unresolved) and, for Futures, the order of our
  observations (labelled "observed"; the market's order between two observations is not known).
  An extreme outside the visible time range is a small edge chip that brings it into view. Each
  marker is a dot at its exact time and price, ▲ above a high and ▼ below a low (so they never cover
  the line there) with the stored %.
- **The readout names what it reads** (amended 2026-12-01, after BLESS, NIL and CASHCAT arrows were
  read against a different number above the chart). The line above each chart is either **one
  plotted point**, "Hovered minute close" (Spot: the minute, then "last verified trade" with its
  time, "LBank candle close" or "no trade (previous close)") or "Hovered observed quote" (Futures:
  received and sent times, what sent the request), "Latest …" with no crosshair, each with its own
  price, followed by the hovered minute's own 1-minute candle high and low (Spot: LBank's Spot candle;
  Futures: the traded-price candle of § 13d; a band across that minute), each with its own
  price and its % against the venue's reference computed exactly as the stored returns (so a point at
  an extreme's price shows the extreme's %); **or a stored marker**: pointing at a marker, Tab-focusing
  it, clicking or tapping it (it stays selected until clicked again, Esc or a click elsewhere), its
  edge chip or a % in the summary shows "▲ Highest verified trade" (etc.), the stored price, the
  stored %, the exact trade or receipt time and the time after t = 0, i.e. what the summary shows. A
  plotted point that is a marker itself (the Spot reference trade, a Futures observation that is the
  reference, highest or lowest) reads as that marker, and a Spot minute whose last verified trade is
  the extreme says so. A Spot extreme is one trade inside its minute, so the minute's close (the
  plotted point) is usually below a high and above a low: the examples were a hovered minute close or
  another observed quote, never a wrong extreme (`docs/adr/0016-price-path-charts.md`, second
  amendment).
- **Navigation.** Wheel or pinch zooms at the pointer, drag or a sideways swipe pans, the − + ‹ ›
  buttons and the keyboard (Shift + arrows pan, + − zoom, 0 fits, arrows step between observations)
  do the same; **Fit whole window** (or a double click) returns to the full available timeline. The
  two charts share the horizontal range and keep their own price scales, rescaled to what is visible
  (Futures: including the visible minutes' 1-minute candle highs and lows, § 13d).
  Long ranges draw, per pixel column, the first, lowest, highest and last point, so no extreme or gap
  is lost; markers are always exact.
- **Gaps are drawn, never filled**: minutes without a candle (with the stored gap state) and spans
  holding a whole minute without a Futures observation break the line; after each venue's data-through
  the chart is greyed. A venue without a path says why in its place (`NO_PAIR`, `PAIR_UNSUPPORTED`
  (10008), `NO_DATA_YET`, `NO_TRADE_YET`, `NO_CONTRACT`, `MAPPING_AMBIGUOUS`, `MAPPING_UNKNOWN`,
  `MAPPING_PENDING`, `NO_OBSERVATION_YET`, `OLD_METHOD`, …); nothing is built from summary values,
  CMC prices or the other venue.
- **API** `GET /api/observations/:id/path` (`data:read`; the table never loads a series): the whole
  window at full resolution — Spot `line` (`m0`, one kind letter per minute, prices of V/C/Q minutes,
  trade times of V minutes), Futures `points` as columns (`t` = receipt − start, `lag` = receipt −
  sent, `p`, `src`). **Live**: an open chart asks again on the page's 15 s change notices with
  `unless=<sig>` (answered `{ unchanged: true }` from one row read while nothing behind it changed) and
  `have=<minutes>.<observations>.<FNV-1a of what it holds>` (when that prefix is unchanged only the new
  tail is sent, otherwise everything). The view keeps the user's zoom and position; at the right edge
  (or fitted) it follows new data.
- **Check** (read-only): `observation:path-check` reads every event's path and reports coverage (both,
  Spot only, Futures only, neither, with reasons), point kinds, and any disagreement between a drawn
  series and the stored reference, highest, lowest, times or data-through, between a venue's time to
  high / low and its marker's time after t = 0, or a Spot extreme whose minute is drawn as a candle
  close or a minute without trades (exit 1);
  `observation:path --id <observation> | --latest` prints one event's chart data. Production of
  2026-12-01 12:08 UTC (389 events, every window still open): both 288, Spot only 93 (no Futures
  contract), Futures only 4 and neither 4 (LBank answers 10008 for the Spot pair); no disagreement;
  365 events share their coin with an overlapping window, each read from its own start.

## 8b. Later published signals on the Chart view (2026-12-02, ADR-0016 amendment 3)

An annotation layer on each event's Chart view, for research and navigation: every **other published
star event of the same CMC id** whose actionable publication falls strictly inside this event's
window is a vertical marker at that publication, the same instant in the Spot and the Futures panel.
It never feeds a reference, an extreme, a %, a status, a price scale or the readout, and nothing is
stored for it (no migration, no new job, no change to any collection cadence).

- **Eligible**: its own `lbank_obs_event` row (only a published Review Queue opens one: unpublished
  candidates, withheld queues and star changes without a new event never appear), same CMC id (never
  the ticker, name or pair), not the event itself, and
  `base.observation_start < signal.actionable_at < base.observation_end`, compared as exact
  microseconds (`subsequent-signals.ts`; SQL narrows by CMC id and inclusive bounds, the strict rule
  runs on `extract(epoch)·10⁶` integers). The marker's time is the signal's `actionable_at` (the proven
  scan commit, equal to its own window start), never the crawl, CMC quote, reference or response time.
  Ordered by publication, then observation id; one marker per event. An event whose publication is not
  proven yet is listed as "not placed" until it is.
- **Each signal shows its own observation** (the same `ObservationRow` as the table): Spot observation
  reference price (status, first verified trade time, trade − publication, trade id, pair, rules);
  Futures sampled observation price (observed-quote method: response received, response / request
  sent / stored − publication, sender, contract, rules; the older turnover-bracket rows are labelled
  as such, with no response time). Pending, No trade, No Futures contract, … stay as they are: no 0,
  no price from the other venue. The Spot reference has no stored "first available" time while an
  observation runs (values update in place until final), so no Spot storage delay is shown. These are
  observation references: no order was placed, and a value recorded after the publication was not
  necessarily available at it.
- **Interaction**: dashed violet lines with a pennant flag (star count, or `n×` when markers are closer
  than a flag's width at the current zoom: visual grouping only, the list keeps each event). Mouse:
  hover shows the information, a click opens that event's Details. Touch: the first tap shows it, a
  second tap (or "Open signal Details") opens it; a drag or pinch never navigates. Keyboard: Tab to a
  flag, Enter. A chip per signal under the toolbar brings it into view. A venue without a price series
  keeps an empty time axis with the markers and says why. The navigable range reaches the latest
  signal, so a signal after the latest stored price stays at its own time. Details opens by
  observation id (keyed, so nothing of the previous event carries over) and has a Chart button that
  opens that event's own window and its own later signals.
- **Live**: re-read on the page's 15 s change notices (a new observation, or a stored value change);
  only the newest answer for the open event is applied; the zoom is kept.
- **API** `GET /api/observations/:id/subsequent` (`data:read`): `base` (ids, CMC id, window with µs),
  `signals[]` (`observationId`, `eventId`, `cmcId`, `stars`, `publishedAt` with µs,
  `sinceBaseStartMs`, `times` (ms, null when an instant is not stored), `row`), `unplaced[]`.
  Three queries per call, whatever the number of signals.

## 8c. Record high / low milestones on the Chart view (2026-12-02, ADR-0016 amendment 4)

A read-time annotation of each venue's observed path, for chart review: when the price first went
beyond every earlier price since the venue's own reference. Derived from the stored evidence on every
read (`milestones.ts`, pure); nothing is stored and nothing changes a reference, the overall High / Low,
a %, a status, coverage or any collection cadence (no migration, no job, no rule version).

- **Rule**: the running maximum and minimum both start at the reference price. Evidence after the
  reference is taken in chronological order; a price strictly above the running maximum is a HIGH
  record, strictly below the running minimum a LOW record. Equal prices are never records; the
  extremes are never reset (crossing back through the reference or an opposite record changes
  nothing). Exact decimals, compared at stored precision.
- **Display compression**: a record of the same type as the last retained milestone replaces it (its
  own price, time and evidence; the replaced records are counted and the run's first one is named); an
  opposite record is appended, so retained milestones alternate. Examples (% vs reference):
  −2.5, +4.25, +1, +6 → LOW −2.5, HIGH +6; −2.5, +4.5, −3, +10 → all four; +3, −2, −1, −4, +5, −6 →
  HIGH +3, LOW −4, HIGH +5, LOW −6; +2, +2, +1, +3, 0, −1, −1, −2 → HIGH +3, LOW −2.
- **Spot evidence**: verified LBank Spot trades only, strictly after the reference trade (time, then
  LBank's same-millisecond order) and before min(window end, data-through); never a candle price.
  Minutes are walked from the reference minute: a zero-volume candle is a minute without trades; a
  minute whose trade list is VERIFIED adds its trades; a traded minute without one is passed only when
  its candle (whose High / Low bound its trades, § 4) cannot hold a record (High ≤ running maximum and
  Low ≥ running minimum). Otherwise (or at a minute with no candle) the sequence is **INCOMPLETE** from
  that minute: the records before it stand, nothing after it is shown, and the chart marks the stop
  ("records ?"). SQL reads only the verified trades that could be a record (beyond the reference and
  every earlier verified trade, a window `max / min` over earlier milliseconds) plus the window's
  trade-check statuses; checked against a full re-derivation from every verified trade on the local
  production copy (402 events, 1.3 M trades: identical).
- **Futures evidence**: the eligible observed quotes of rule `lbank-futures-quote-1` (the chart's
  Futures points), by our response receipt, after the reference quote. Labelled **observed sampled
  record high / low**: about one quote a minute, nothing between two quotes is known, and a receipt time
  is not when the market first traded there. The 1-minute candles (§ 13d) are not used. The older
  turnover-bracket method has no path and no records.
- **Same instant**: points of one instant have no proven order (Spot: one millisecond, as `SAME_MS`;
  Futures: one receipt millisecond). One instant with both a new HIGH and a new LOW makes the sequence
  **AMBIGUOUS** from there (none on the production copy on 2026-12-02); a same-type tie keeps the first
  by LBank's order, flagged "shares its instant".
- **States**: DERIVED (provisional while the observation runs / the Futures row is not CLOSED),
  INCOMPLETE, AMBIGUOUS (each with where and why), UNAVAILABLE (no verified reference / no observed
  reference, no pair or contract, older Futures method). With no record the panel says so explicitly.
  The latest retained records equal the stored highest / lowest whenever the sequence covers the data
  (checked on all 351 DERIVED venue sequences of the production copy). On 2026-12-02 most Spot
  sequences (360 of 410 events) stop INCOMPLETE early, because about 2 % of traded minutes have
  verified trade lists; verifying the minutes whose candle could hold a record would complete them
  (a collection change, not made here).
- **Display**: each milestone is a stem from its exact price and time to a numbered tag at the plot's
  top (H n, record high) or bottom (L n, record low), on both panels, outside the stored ▲ / ▼
  markers; hover (title) / focus names type, price, %, time, t-offset, evidence id and the run it
  replaced; click / tap / Enter selects it. Under the chart, per venue: state, basis, latest (known)
  record high and low, the numbered history (each brings its record into view), counts, evidence
  through, and the stop text. Small moves keep two significant digits (never "+0.00%").
- **API**: `spot.milestones` and `futures.milestones` on `GET /api/observations/:id/path` (sent whole
  on delta answers too): `status`, `reason`, `basis`, `reference`, `knownThrough`, `stop`,
  `milestones[]` (`type`, `price`, `pct`, `at`, `fromStartMs`, `evidenceId`, `sameInstant`,
  `superseded`, `firstOfRun`), `latestHigh`, `latestLow`, `records`. The path signature also covers
  the window's latest trade check, so a newly verified minute refreshes an open chart.

## 8d. Overview: top observed rises after signal (2026-12-02, Task 5)

The event ranking (the Overview's table until Task 5.2; now the basis of the top unique coins below)
ranks events of **one venue at a time** (Spot or Futures) by that
venue's stored highest return vs that same venue's own reference. Read-only and derived when read
(`top-rises.ts`, pure; `GET /api/observations/top-rises?venue=&status=&since=&stars=&limit=`,
`data:read`): no rule, stored value, status, rules version or cadence changes, and no migration.

- **Rankable.** Spot (`lbank-spot-obs-2`): status ACTIVE (provisional) or FINAL, a VERIFIED reference
  trade with a price, a stored highest return and a proven window start. Futures
  (`lbank-futures-quote-1` only): ACTIVE (provisional) or CLOSED (window over, as observed; never
  "Final"), a first observed quote as reference, a stored highest return and a proven start. Partial,
  unavailable, no-trades, ambiguous, no-contract, pending, older-method (turnover-bracket) and
  missing-reference rows are **not ranked**; the response counts them by reason for the same lookback
  and stars.
- **Whole filtered set.** The server reads every candidate of the lookback (on the window start:
  24 h / 7 d / 30 d / all, back from the request time) and stars, applies the status filter
  (all / provisional / the venue's completed status), ranks, and only then cuts to `limit` (at most 50).
- **Order.** Highest return descending (exact decimals); equal values: the earlier window start
  first, then the observation id. Deterministic for any input order.
- **Row values.** Each row is the event's own observation (as the observation page sends it), so its
  Details and Chart open from the Overview; the table shows only the selected venue's reference,
  high, low, time to high (section 5a; Futures labelled "time to observed high": the first sampled
  observation of that high), data / observed through and status. A coin can be in both tabs, each
  with its own result; overlapping events are separate rows.
- **Refresh.** The Overview reads `/observations/version` every 15 s while visible (the observation
  page's cadence) and reloads the ranking and the attention counts when the Spot or the Futures
  change token moves; open Details / Chart dialogs are told to reload. No LBank request is added.

`GET /api/observations/attention` (Overview "Gaps / attention"): open Spot windows; ACTIVE rows with
coverage gaps so far; ACTIVE rows with `VERIFICATION_PENDING`; pairs of open observations whose last
LBank fetch failed or is unsupported (the summary's definitions); open observed-quote Futures rows and
the last Futures request's outcome. Separate counts, never summed into a score. There is no stored
Futures staleness threshold, so the Overview shows the Futures lag and the last request's outcome
without calling a lag healthy or late.

### Top 5 unique coins (2026-12-02, Tasks 5.1 and 5.2)

The Overview shows the ranking only as **Top 5 unique coins by observed rise** (Task 5.2): one row per
CMC id, at most five. The event-level Overview view of Task 5.1 ("All signal events") and its
selector are gone; an old `?view=` parameter is dropped. Every event stays reachable through each
coin's _View N signals_ and the full LBank observation page (_View all LBank observation events_,
with the selected market). `GET /api/observations/top-rises` (event level) is kept for other
consumers. A read-only presentation: no event is merged, removed or rewritten, and no rule, stored
value, cadence or export changes.

`GET /api/observations/top-rises/coins` (same query as `top-rises`) runs `rankTopRiseCoins` over
every candidate of the selected venue, lookback and stars, in this order:

1. **Venue**: Spot or Futures, never both, with the venue's own eligibility, rules and reference.
2. **Filters** on the complete set: lookback (window start, back from the request's `asOf`), stars,
   and status on the venue's own status (`active` = ACTIVE; `final` = Spot FINAL / Futures CLOSED;
   `all` = every status). In Futures, events with no Futures row at all are outside the population
   and counted apart (`noVenueRow`).
3. **Rank-eligible** = the event ranking's own rule (`classifyTopRise`).
4. **Group by CMC id** (the event's stored CMC id, NOT NULL), never by symbol, name, pair or contract.
5. **Representative** = the coin's rank-eligible event with the greatest stored highest return
   (exact decimal). Ties: the earlier window start, then the observation id.
6. **Order** of the representatives: the same comparator (equal values between coins: the earlier
   representative start, then its observation id).
7. **Limit** (5 on the Overview, at most 50): applied only after grouping and ranking.

No step reads a page of events: the candidate query has no `LIMIT` and reads every event of the
venue, lookback and stars (a few light columns), and only the shown representatives' full rows are
loaded. The observation list (`GET /api/observations`) pages at most 500 rows but reports its total
from a separate `count(*)`, so a page is never taken for the total. On 2026-12-02 13:48 UTC both
venues had exactly 500 matching events because the store then held exactly 500 events (all inside
the 7-day lookback, every one with a Futures row); a database test with 516 events, the best coin
after position 500 in detection order, checks the ranking against a plain-SQL reference.

A coin with matching events but none rank-eligible is not listed; it is counted
(`assetsWithoutEligible`), with the not-ranked events by reason. Counts: `matchingEvents` (distinct
events of the venue under every filter), `rankEligibleEvents` (equals the event view's `ranked`),
`eligibleAssets` (distinct CMC ids listed before the limit), the coins shown.

A coin row shows its representative's full row only: signal start, stars, observed high, time to
high, low, data / observed through and status are all one event's (never the group's highest star
or lowest low). The name is that event's stored CMC name; the row's **Signals** = N counts every
matching event of the coin, eligible or not.

**View N signals** opens the coin's history (`GET /api/observations/top-rises/history?venue=&status=
&since=&stars=&cmcId=&asOf=`, with the coins response's `asOf` so the lookback bound and population
are the same): every matching event, never truncated (the page shows 6, then "View all N"),
rank-eligible first by the ranking comparator (the first is the "Representative signal"), then the
unrankable ones by window start (unproven last) with their reason and "Unavailable" in place of a
return. Each row's Details and Chart open that event (Chart unavailable while its start is unproven).
A filter or market change closes the history; an automatic reload refreshes it; an older response
never replaces a newer one.

The representative is chosen in hindsight: overlapping signals may share one market move, so the
coins view is a presentation for variety, not an independent sample, and peaks are never summed or
averaged.

## 8e. Excel export (2026-12-03, Task 6)

Operator request 2026-12-03: the observation results as an Excel workbook for the owner's own
analysis. The workbook holds stored values only: no new calculation, rule, status or stored row.

**Where.** One **Export Excel** button in the page's controls (Spot and Futures tabs; not Compare)
for users with `exports:read`. It opens a dialog with its own filters, all combined with AND: coin (a
name or symbol search; several matching assets must be chosen from by CMC id, never by symbol),
signal-start date range (window start `observation_start`, Asia/Tehran calendar dates, inclusive),
market (All / Spot / Futures), stars (All / 1 / 2 / 3) and status group (All / In progress /
Completed / Unavailable). The table's page, sort and filters are never inherited: the defaults mean
every row. The dialog shows the selected filters and "N rows match" (`GET
/api/observations/export/count`, the same row builder as the file), and offers no download for no
match (the server answers `OBSERVATION_EXPORT_EMPTY` instead of a file).

**Rows.** `GET /api/observations/export.xlsx` reads everything in one read-only REPEATABLE READ
snapshot, through the page's own row read (`ObservationReadService.select` / `toRow`), with no page
size. One sheet row per event, market and method:

| Row                          | Values                                                                                                                                                                                                                                                                                       |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Spot — verified trades       | the stored reference, highest and lowest (§ 5) and their stored %; status = the Spot status                                                                                                                                                                                                  |
| Futures — observed quotes    | the stored first observed quote, highest and lowest (§ 13a) and their stored %; status = the Futures status                                                                                                                                                                                  |
| Futures — 1-minute candles   | only when the candles hold a value: the minute range of § 13d, read exactly as the Chart view reads it (`candleReadThrough` + `minuteRange`), against the first observed quote; status = the Futures status, coverage from the range's status (RUNNING / COMPLETE / INCOMPLETE)                |
| Futures — old sampled method | `lbank-futures-sampled-1` rows: their stored bounds, labelled apart                                                                                                                                                                                                                          |

A row without a value (no contract, mapping ambiguous, data unavailable, no reference) is still one
row with empty cells and its real status; a missing value is never 0. Overlapping events of one coin
stay separate rows. Rows are newest signal first, then Spot, Futures quotes, Futures candles.

**Status groups** (per sheet row, each by its own market's status): In progress = Spot ACTIVE,
Futures ACTIVE and PENDING; Completed = Spot FINAL and Futures CLOSED only; Unavailable = every
other status (Spot DATA_UNAVAILABLE, MAPPING_AMBIGUOUS, PARTIAL, ELIGIBILITY_UNKNOWN, NO_TRADES,
UNVERIFIABLE; Futures NO_REFERENCE, NO_CONTRACT, MAPPING_AMBIGUOUS, HISTORY_UNAVAILABLE,
MAPPING_UNKNOWN). Spot PARTIAL, ELIGIBILITY_UNKNOWN, NO_TRADES and UNVERIFIABLE and Futures PENDING,
HISTORY_UNAVAILABLE and MAPPING_UNKNOWN were placed by closest meaning, pending the owner's decision
(`STATUS_GROUP_UNDECIDED`). The Status column keeps the exact status text.

**Sheet.** "Observations": four note lines (scope "LBank observation events since the cutover
only.", export time in Asia/Tehran, row count, the applied filters, and what the methods mean), then
a real Excel table (header filters, banded rows) with the header frozen. Columns: coin symbol, name,
stars, signal start, market, LBank pair or contract, reference price, reference delay (seconds after
the start: Spot = the reference trade, Futures = the quote's response receipt), highest, max rise %,
lowest, max drop %, status, coverage, flags (the page's labels and "N overlapping"), data through,
method (with its rules version), reason (the stored reason codes), event ID. Prices are numbers
converted once from the exact decimal text; percentages are the stored percentage ÷ 100 shown as
`0.00%`; times are Excel date-times of the Asia/Tehran wall clock (fixed UTC+03:30). Legacy
forward-test events, deleted events and 0-star coins are not in it. The writer is dependency-free
(`common/files/xlsx.ts`).

## 9. Legacy wind-down

Pre-cutover events keep their own rules and daily High update until each has an explicit terminal
outcome (`legacy-closure.ts`, `forward_legacy_closure`): **FINAL** (status FINAL), **INCOMPLETE** (the
window closed and the missing-data retries — `MISSING_DATA_RETRY_DAYS` = 3 days after
`evaluation_end` — are over, with a confirmed lower-bound peak) or **DATA_UNAVAILABLE** (retries
over, no confirmed High, or the last check failed), with reasons. Once the cutover has passed and
every legacy event is terminal, the daily update writes the retirement report (counts per outcome and
reason codes) to `app_state` (`forward.legacy.retirement.<provider>`) and from then on: no daily High
update (hourly, CLI or button), exports stay available. The page stays in the navigation (until
2026-12-10 it left it on retirement; the operator asked to keep it). Nothing is deleted or rewritten. With a cutover at day D the last legacy event becomes
terminal by about D + 11 days (`forward:legacy` shows the date).

## 10. Runbook

The cutover was set on 2026-11-24 to **2026-11-25T00:00:00Z** (passed; immutable). Deploying a rules
change (docs/deployment.md):

```bash
ssh jahantalab && cd /root/jahan/market-predict
alias dc='docker compose -f deploy/docker-compose.prod.yml --env-file .env.prod'
dc exec -T postgres pg_dump -U coins -Fc coins > /root/jahan/backups/coins-pre-<migration>-$(date +%F).dump   # backup
git pull && GIT_COMMIT=$(git rev-parse HEAD) BUILD_TIME=$(date -u +%FT%TZ) dc up -d --build
dc exec api node dist/cli.js db:status          # the new migration applied
curl -fsS http://127.0.0.1:38417/healthz        # build.commit = the pulled commit
dc exec api node dist/cli.js observation:update # or wait for the 15-minute job
dc exec api node dist/cli.js observation:status # rules version, statuses, freshness
dc exec api node dist/cli.js observation:check  # routing ok
```

**After a rules change**: every row of the old rules has one `lbank_obs_rules_change` row and the
new `rules_version`; starts are established (`observationsWithoutStart` 0 on `observation:check`);
references verified within a few runs (the first runs fill the backlog; values are provisional and
marked meanwhile); `observation:status` shows the data freshness.

**Duplicate prevention**: one key per table (unique), one observation per event (unique foreign
key), the UTC-midnight cutover (no key in both tables), and the two intake guards. **No missed
event**: the totality of `workflowFor`, the per-batch ledger and intake check, and `reconcile`.

**Rollback**: redeploy the previous image only before a migration is applied; M015 and M016 only
add tables, columns, values and triggers. After the cutover, do not move or delete it (the database
refuses). To pause the tracker set `LBANK_OBSERVATION_ENABLED=false` (events are still recorded; the
job catches up later — candles and trades are historical). Never `db:revert` on real data.

## 11. Limitations

| Id  | Limitation                                      | Effect                                                                                                                                                            |
| --- | ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| L1  | No historical LBank Futures status              | Futures YES / NO is snapshot evidence before and after the signal, not proof at the instant; otherwise UNKNOWN                                                    |
| L2  | A delisted pair loses its LBank history (10008) | its open observations end DATA_UNAVAILABLE / PARTIAL after the retries; candles, archives and trades stored before stay                                          |
| L3  | Empirical API properties                        | a candle bounding its trades, trade-list completeness (≥ candle volume) and ≥ 365 days of trade history were measured, not guaranteed; every verified minute re-checks them and reports violations |
| L4  | Same-millisecond order                          | LBank's response order (stable) picks the reference among same-ms trades (flagged when prices differ); highest and lowest in one ms: order unknown                |
| L5  | Evidence lists fetched by the job               | if the job is down more than 2 h after a signal, its list evidence is missing (Spot falls back to candles; Futures stays UNKNOWN)                                 |
| L6  | Starts before rules v2                          | events of 2026-11-25 got `SCAN_COMMIT` from their stored pipeline records; an event without such records would get the job's first sighting (labelled)           |
| L7  | One-minute candles                              | cannot order trades inside a minute; only checked minutes have trades stored                                                                                      |
| L8  | No LBank Futures history                        | Futures results exist only for windows sampled from their start (events after 2026-11-27's deploy); earlier ones are `HISTORY_UNAVAILABLE` for good (§ 13)       |
| L9  | Futures snapshots are samples                   | a sampled trade's time is a range; highest / lowest are bounds; a sampler outage leaves a gap (shown as the longest gap) that no source can fill                  |
| L10 | Spot cadence bounded by requests                | one `kline.do` request per pair per minute (no multi-pair candle route); below (P + 16) / min or (P + 12) × 43 200 / month the cadence stretches to ≈ P / allowance min (§ 7a) |

## 12. Rules history

| Version            | From               | Window                                 | Reference                                                   | Extremes                         |
| ------------------ | ------------------ | -------------------------------------- | ----------------------------------------------------------- | -------------------------------- |
| `lbank-spot-obs-1` | 2026-11-24         | crawl time t0 … t0 + 168 h (bars only) | OPEN of the first bar at or after t0 (≤ 2 min, not stale)    | candle High / Low of traded bars |
| `lbank-spot-obs-2` | 2026-11-25 (M016)  | proven start … start + 168 h, exact    | first verified trade at or after the start                  | verified trades                  |
| `lbank-futures-sampled-1` (Futures, § 13) | 2026-11-27 (M017) | the same start and end as Spot | first bracketed Futures trade wholly in the window | bounds from bracketed trades |
| `lbank-futures-quote-1` (Futures, § 13a) | 2026-11-27 (M018) | the same start and end as Spot | first valid `lastPrice` observed from a request sent at or after the start (response receipt) | highest / lowest observed `lastPrice` |

Every v1 row moved to v2 with an `lbank_obs_rules_change` row holding the values it showed; its v1
columns stay unchanged as an audit record; a v1 result row (none existed) would stay and the v2 result
would be the next version. The UI and the CSV show the v2 values and the rules version of each row.

## 13. LBank Futures sampled observation (rules `lbank-futures-sampled-1`)

Operator request 2026-11-27 ([ADR-0011](adr/0011-lbank-futures-sampled.md)): separate Spot and Futures
results, no cross-venue mixing. Same event, same proven start and end as the Spot observation; its own
contract, mapping, reference, bounds, coverage, status, rules version and table
(`lbank_futures_observation`, one per Spot observation). The Spot rows are never written by it.

**What LBank serves (tested 2026-11-27).** The official contract API has `instrument`, `marketData`,
`marketOrder` and `getTime` only: no trade list and no candles (kline / trade paths answer 403). The
website's candle route sits behind a client-signed gateway (unsigned → `10006 not open path`); it is not
used (no evasive access). `marketData` returns every contract's last price, 24 h turnover / volume /
high / low and `lastTime`. `lastTime` is the snapshot's refresh time: it advanced on all 844 contracts
within 5 s, also on 107 whose volume and turnover did not move. So a last price alone can be a trade
from before the window, and nothing in the past can be fetched later.

**Method.** The sampler reads `marketData` once a minute (`LBANK_FUTURES_SAMPLE_CRON`, own lease;
one request for all contracts) and stores the snapshots of the contracts an open observation needs
(`lbank_futures_sample`, immutable; every read in `lbank_futures_poll`, append-only):

```
bracketed trade   = snapshot k whose 24 h turnover > snapshot k−1's: a trade happened in
                    (time(k−1), time(k) + 1 s), and k's last price is such a trade's price
reference         = the first bracketed trade with time(k−1) ≥ start and time(k) + 1 s ≤ end,
                    only if the contract was sampled at the start (a snapshot at or before it)
highest / lowest  = the highest / lowest bracketed trade in the window      (bounds: the true
                    Futures extremes are at least as far out)
rise / decline %  = vs the Futures reference only
```

- **Contract.** CMC's LBank Futures markets list as of the crawl (the same evidence the listing class
  uses) gives the contracts attributed to the CMC id, each pinned by its market URL; exactly one that
  LBank's own contract list has maps (`OK`). Ticker-only matches never map (`AMBIGUOUS`,
  `FUTURES_TICKER_ONLY`: CMC attributes DYDXUSDT to ethDYDX and MONUSDT to MoneyByte); none → `NONE`;
  evidence missing → `UNKNOWN`. A reference more than 25 % from the CMC price is flagged
  (`FUTURES_PRICE_DEVIATION_FROM_CMC`).
- **Statuses.** `PENDING` (no start or mapping yet), `ACTIVE` (sampling; provisional), `CLOSED` (window
  over, values as sampled; never FINAL), `NO_REFERENCE` (window over without a bracketed trade),
  `HISTORY_UNAVAILABLE` (not sampled at the start: every event before this deploy, or a restart that
  lost the in-memory snapshots from before a new contract was mapped), `NO_CONTRACT`,
  `MAPPING_AMBIGUOUS`, `MAPPING_UNKNOWN`. Terminal rows are frozen (trigger).
- **Coverage.** Snapshots in the window, bracketed trades, the longest interval without a snapshot and
  `sampled_through`; no threshold. LBank's rolling 24 h high / low is shown as context only (its
  interval is not the window's).
- **Never**: Spot trades, the listing snapshot, a last price without a bracket, or LBank's 24 h
  figures as a Futures value; the Spot statistics never include Futures numbers.

**Surfaces.** The page's venue switch (Spot / Futures / Compare), the detail's Futures section and
card, the `futures_*` CSV columns (e.g. `futures_highest_return_pct_lower_bound`), the Data page tile,
`observation:futures [--tick]`.

**Rehearsal (production copy, 2026-11-27, live LBank).** 266 observations: 228 with a URL-pinned
contract (BIGTIME → BIGTIMEUSDT, BABY → BABYUSDT) became `HISTORY_UNAVAILABLE` (their starts predate
sampling), 35 `NO_CONTRACT`, 3 `MAPPING_AMBIGUOUS` (DYDX, MON: ticker only). Comparable Spot vs Futures
results exist only for events detected after the deploy.

## 13a. Futures observed quote (rules `lbank-futures-quote-1`, replaces § 13 for new events)

Operator decision 2026-11-27, after the CFG / PONS / THETA timing investigation: the § 13 reference
(first snapshot pair with rising 24 h turnover) showed 2–8 minute delays that came from our sampling,
not the market — rolling 24 h turnover can fall while trades happen, and an old snapshot of a contract
stopped the newest ones from being stored. The Futures reference is now the **first valid Futures
price our system observes after the signal**:

```
request   fired the moment the Review Queue is published (scan stage committed): one marketData
          request for every contract, not awaited by the pipeline; prompt retries (2, 5, 10, 20,
          30 s) while it failed or lacked a mapped contract's price; then the minute sampler
reference = the first successful response received (earliest receipt; ties: earlier send, request id)
            whose request was SENT at or after observation_start and RECEIVED before observation_end,
            carrying a positive lastPrice for the contract — whatever the 24 h turnover or price did
delay     = response receipt − observation_start   (also stored: queue, send and storage times;
            publication → request and request → response delays)
highest / lowest = the highest / lowest lastPrice our requests observed in [start, end), the
            reference included (observed quotes at our sampling times; never LBank's 24 h high/low)
```

- **What it is not.** LBank's `marketData` has no trade time (`lastTime` is the snapshot refresh time,
  stored as `quote_refreshed_at` and labelled so), so the observed price may come from a trade before
  the signal. It is labelled "First Futures price observed after signal": never "first Futures trade
  after the signal", never an execution price; no order is placed.
- **Eligibility.** A response to a request sent before the start, a stored snapshot from before the
  signal, a snapshot of another event and a response received at or after the end never qualify. The
  database enforces `request_started_at ≥ actionable_start` and the earliest receipt
  (`lbank_futures_reference`: an update may only move to an earlier response; no delete), so
  concurrent requests, retries and ticks cannot replace an earlier reference.
- **Mapping at publication.** CMC's LBank Futures list as of the crawl (CMC id, URL-pinned contract)
  and the contract's presence in the eligible response — no wait for the listing job. A contract
  missing from a response keeps the mapping pending (retried; `MAPPING_UNKNOWN` if never present by
  the end). Ticker-only matches never map.
- **Evidence kept.** Every request attempt in `lbank_futures_poll` (trigger PUBLICATION / RETRY / TICK,
  attempt, queue / send / receive / storage times, errors), the raw response of publication and retry
  requests (gzip), each snapshot's request (`lbank_futures_sample.poll_id`), the chosen quote with its
  times and failed attempts before it, and order-book context (`lbank_futures_book`: best bid / ask
  and depth right after the first quote, our times only — never the reference or a fill).
- **Statuses.** PENDING (no valid quote yet; retrying), ACTIVE, CLOSED (a request was sent at or after
  the end), NO_REFERENCE, NO_CONTRACT, MAPPING_AMBIGUOUS, MAPPING_UNKNOWN. Never FINAL.
- **Older events.** Rows of `lbank-futures-sampled-1` keep their method, reference, values and label
  ("old method"). If their window was still open at the fix, the first price observed after the fix is
  stored apart (`POST_FIX`) with its true delay — never as their entry. Details shows a read-only replay
  of what retained records prove about their first observed price after the signal (established only
  when the first eligible response was retained; the poll log lists every request).
- **Snapshot storage fix.** The sampler stores every buffered snapshot newer than the contract's latest
  stored one (before, an older snapshot of the contract stopped the buffered ones being stored).
- **Statistics and exports.** Observed-quote results and older ones are counted apart (summary
  `byMethod`); the CSV has the old-method columns (empty for new rows) and `futures_first_observed_*`,
  `futures_*_observed_*`, `futures_post_fix_*` and `futures_book_*` columns.
- **What these numbers measure.** Data collection only: publication → request and request → response.
  They are not order submission, acknowledgement or fill latency.
- **Equal observed prices (fixed 2026-12-01).** The rule always kept the first observation of a tie,
  the reference included (`windowValues`). The stored `highest_observed_at` / `lowest_observed_at`
  could still name a later observation of the reference's price: when another request had stored the
  same LBank snapshot first (same `(contract, server_at)`, e.g. a minute tick in the same second for an
  overlapping event), the reference's own sample row was missing and the reference replaced the
  sample table's pick only when strictly higher (lower). It now also replaces it on an equal price
  received earlier. Prices, returns and statuses are unchanged (no rules version change); open rows
  take the earlier time at their next minute evaluation. Checked on a production copy (2026-12-01
  10:20 UTC, 284 open rows, none closed yet): no reference lacked its own snapshot row, and
  re-evaluating every open row with the fix changed nothing, so no stored value was affected.

## 13b. Freshness, time bases, publication requests and evidence classes (M020)

Operator review 2026-11-27 of the deployed observed-quote method (ADR-0013). Display, timing and
evidence only: no rule, reference, window, return or status changes; nothing stored is rewritten.

- **Page refresh.** `GET /api/observations/version` returns two tokens, polled every 30 s per open
  page (a few indexed `max` / `count` reads). `spotToken` moves with every observation-job run and
  stored Spot change and reloads the rows and the summary. `futuresToken` moves only when a displayed
  Futures value changes — `lbank_futures_observation.values_changed_at`, set by a trigger when status,
  mapping, contract, reasons, flags, reference, extremes, coverage, data-through or finalization
  differ, not on the minute re-evaluations that change nothing — or when a Futures quote, an order
  book or an indicative Spot quote is stored; it reloads only the visible rows. An open Details or
  overlap list reloads with the page. While a Futures window runs its data-through moves once a
  minute, so the rows reload about once a minute; the tokens are read before the data, so a change
  committed during a load is fetched at the next check.
- **Two time bases for "through".** `sampled_through` keeps each method's own clock and is never
  converted: `lbank-futures-quote-1` = when our latest eligible response was received (API
  `observedThrough`, CSV `futures_observed_through_utc_our_response_received`); old rows
  `lbank-futures-sampled-1` = LBank's snapshot refresh time `lastTime` of the latest folded snapshot
  (API `lbankSnapshotThrough`, CSV `futures_old_method_through_utc_lbank_snapshot_time`) — LBank's
  clock, a few seconds before our receipt, and not a trade time. `throughBasis` /
  `futures_time_basis` names it; the longest gap uses the same base. The former single column
  `futures_sampled_through_utc` is gone.
- **Request lanes (shared LBank client).** Spot and Futures requests share one client and its pacing
  (`LBANK_REQUESTS_PER_MINUTE`, request starts ≥ 60 000 / rpm ms apart), budget, circuit and
  Retry-After. Waiting requests are sent in lane order: `immediate` (the publication requests and their
  prompt retries), `prompt` (minute samples, order-book reads), `routine` (Spot verification, listing
  lists); FIFO within a lane. An `immediate` request may start while one other request awaits its
  response (at most two in flight), so it waits only for the pacing, never behind a routine backlog or
  a slow Spot response; a retry backs off outside the queue; a Retry-After stops every lane. After 8
  urgent grants in a row a waiting routine request goes next (no starvation). Health-record updates
  are serialized in the client (no lost budget or failure counts). Before this change the client was
  one FIFO queue (measured 2026-11-27: minute samples waited up to 1.498 s behind the 11:45 Spot job).
- **Indicative Spot quote at publication.** The publication queues both venues' requests at the same
  moment: the Futures `marketData` request first (its quote is the Futures reference) and LBank's
  all-pairs Spot price request (`GET /v2/supplement/ticker/price.do`) right behind it; each response is
  processed on its own. Every request is logged in `lbank_spot_price_request` (queue, send, receive
  and storage times, failed attempts, LBank's response time `ts`, raw body); each observation of the
  batch with a mapped pair gets one immutable `lbank_spot_indicative_quote` (its pair's price, the
  request's times), only if the request was sent at or after its start. It is context for a
  same-moment comparison only: never the Spot reference (the first verified trade), never in a Spot
  return, extreme, status or coverage, never retried later. The pacing makes the Spot request start
  one interval (1 s at 60 / min) after the Futures one and LBank's Spot endpoint answers in ~1–2.5 s
  from the server (Futures ~0.4 s): the two prices are initiated together but never simultaneous; the
  API (`publicationQuotes`), Details and CSV (`publication_spot_minus_futures_sent_ms`,
  `…_response_ms`) show both requests' times and the difference.
- **Coverage times (Compare, Details).** Each row carries `coverageTimes`: Spot data through (one-minute
  candles fetched; verified trades lie before it), Futures through (its own basis), their difference
  and `differs` = more than one minute apart — a display cue (Spot data is in whole minutes, Futures is
  sampled once a minute), no value depends on it. Compare shows them under "Status · data through"
  (highlighted beyond one minute), heads the extremes "Spot verified · Fut sampled" and never calls
  them time-aligned.
- **Order-book context.** Read once per observation after the first quote (`prompt` lane); its own
  capture time and `afterQuoteMs` (its response − the quote's response) are shown: a later book, not
  the book at the quote's moment, never a fill.
- **Evidence classes.** Read-only, per row (`evidenceClass`, `immediateEntry`, CSV
  `futures_evidence_class`, `futures_immediate_entry`; summary `byEvidence`, `immediateEntries`):
  `IMMEDIATE_QUOTE` (first quote from the publication request or its retry — the only immediate
  Futures entry), `TICK_QUOTE` (from a minute sample after the publication request failed),
  `QUOTE_PENDING`, `NO_QUOTE`, `NO_CONTRACT`, and for old rows `LEGACY_BEFORE_COLLECTION` (the window
  started before the first stored Futures request), `LEGACY_FIRST_RESPONSE_RETAINED` (the first
  response after the start was kept for the contract: the first observed price is establishable, from
  a minute sample whose send time is only bounded by its tick minute), `LEGACY_FIRST_RESPONSE_LOST`
  (not kept — the snapshot storage defect — so it cannot be reconstructed) and `LEGACY_UNRESOLVED`.
  Old and new results are never pooled; a POST_FIX quote never makes an old row immediate.
- **Limits.** One Futures observation a minute can miss a move between samples: observed extremes,
  not proof of the exact high or low. These are data-collection times, not order latency.

## 13c. Deleted cohort (operator request 2026-11-27, M021, ADR-0014)

Every LBank observation, Spot and Futures, of the CMC crawl batches up to and including batch
`67368359-7bc8-4d20-b75b-6e28948a3bc4` (crawled 2026-11-27 11:07:00.066 UTC = 14:37 Asia/Tehran) was
deleted from the active dataset; later batches were kept unchanged. Membership is the crawl batch's
identity and stored crawl time, never a window start, a reference time, a rules version or a label.

- **Deleted (one transaction, `scripts/db/2026-11-27-delete-observation-cohort.sql`).** Events, Spot
  observations, results, rules-change audit rows, Futures rows, references and order books, the
  batches' intake runs; Futures samples no surviving observation can read and Futures requests sent
  before the earliest surviving start; Spot candles, trades and trade-minute checks of the pairs no
  remaining observation uses, with those pairs' `synced_until` reset to never-synced (a missing
  candle before `synced_until` reads as "LBank answered without a candle", so the two go together).
- **Kept.** Every row a surviving observation can read (its pair's series, its contract's samples
  from its start, every request since the earliest surviving start), the pair registry and list
  snapshots, the indicative Spot price requests, the job log, and all CMC source and product data.
- **Recorded, immutable.** `lbank_obs_cohort_deletion` (cutoff, counts, backup), `lbank_obs_deleted_batch`
  (the intake never reopens these batches) and `lbank_obs_deleted_key`: a deleted event's key stays
  taken, so a later sighting of the same coin, UTC date and star count is ignored exactly as the
  original's duplicate would have been (DB trigger; the intake labels it `deletedKey`). New keys and
  later UTC days are unaffected; the routing check counts the deleted batches as accounted for.
- **Recovery.** The full dump taken right before, and a CSV export of exactly the deleted rows written
  inside the deletion transaction; both were restored in an isolated database before the deletion.
  The deleted rows exist only there, not in the active dataset.

## 13d. Futures 1-minute candles of the traded price (rules `lbank-futures-candle-1`, 2026-12-01, ADR-0017, M023)

Operator request 2026-12-01: one consistent answer for both venues to "after each signal, how far did
the market rise and fall, including moves inside a minute?". Spot keeps its verified-trade extremes
(§ 5, exact trade times). Futures keeps its immediate observed quote as the reference and the
once-a-minute observed quotes for the line (§ 13a, unchanged, never rewritten) and adds LBank's
1-minute candles of the contract's **traded price** for the highest high and lowest low reached
between the quote samples, as **minute-level** observations.

**Source, verified on real contracts before use (2026-12-01).** LBank's V3 API (first edition
2026-11-26, marked beta): `POST https://openapi.lbank.com/api/v3/market/kline`, JSON body
`{ category: "linear", symbol, interval: "1m", type: "market", startTime, limit ≤ 1000 }`, header
`ex-timestamp` (nanoseconds; public market data, no key, no signature).

- `type` accepts `market`, `mark` and `index` (the API's own error text: "invalid type, expected
  market, mark or index"). The docs list only mark / index with "Defaults to mark", but the default
  bars equal `market` and differ from `mark`: `type: market` is therefore always sent.
- `market` bars are the contract's traded price. Over 28 minutes on BTC, KSM, CASHCAT, NIL and BLESS
  USDT with complete trade records (V3 recent trades), every High and Low was one of the minute's
  executions or the bar's OPEN (10 of 56), and every Close the minute's last execution (one inside a
  same-millisecond group); every stored `marketData` lastPrice of 4 contracts over 16 h (1 822) lies
  inside the `market` bar of its LBank minute, while 1 in 12 lies outside the `mark` bar (and every
  markedPrice inside its `mark` bar). On the production copy all 296 445 stored observed quotes of
  90 contracts lie inside their minute's stored `market` candle.
- OPEN = the previous close (120 / 120); a bar for every minute (flat, qty 0, without trades; no
  missing minute in 1 000-bar spans of the four thinnest contracts); closed bars never changed on
  re-reads (120 / 120); at least six months of history; `startTime` alone returns `limit` bars
  ending at it; an unknown contract answers code 404 ("symbol not found").
- Not used: mark and index candles (never stored: `price_type` can only be `MARKET`), V3 recent
  trades (the last 100 only), the WebSocket (no documented V3 URL; it only collects from connection).

**Collection.** `FuturesCandleService` (own lease; `LBANK_FUTURES_CANDLE_CRON`, every 5 minutes at
40 s) reads, for every contract with a mapped Futures window that has not ended more than two days
ago, the closed minutes of its windows from each window's start minute (overlapping windows merged,
minutes between windows never read): contracts with a window younger than 6 h every 5 minutes, the
others every 15, a backlog (more than an hour behind) every run; ≤ 1000 minutes per request,
≤ 200 requests per run, stalest first. Its own client (provider `lbank_v3`:
`LBANK_V3_REQUESTS_PER_MINUTE`, `LBANK_V3_MONTHLY_REQUEST_BUDGET`, circuit, Retry-After), so the
beta gateway never slows or trips the Spot and V2 Futures collection; ≈ 92 contracts → ≈ 300 000
requests a month. Each closed bar is stored once per contract and minute (`lbank_futures_candle`,
exact digits, values immutable by trigger, `price_type = 'MARKET'` enforced by a check);
`lbank_futures_candle_sync` records how far each contract was read. A requested minute still without
a bar 10 minutes after it closed is a gap, never filled.

**Rule** (pure `futures-candle.ts`, applied when read; nothing but the candles is stored). Over the
window's whole minutes — from the first whole minute after t = 0 to the last minute before the end
(the start minute's bar holds trades from before t = 0, the end minute's after the end):

```
highest high / lowest low  = the highest HIGH and lowest LOW of those bars, each with the earliest
                             minute reaching it; until the window's first bar with trades, flat bars
                             are skipped, and in that bar a HIGH (LOW) equal to its OPEN (the last
                             price before it, possibly before t = 0) is replaced by its CLOSE
rise / drop %              = 100 × (price / the Futures reference − 1), the reference being § 13a's
                             first observed quote; rounded as stored returns are
order                      = HIGH_MINUTE_FIRST / LOW_MINUTE_FIRST by minute; SAME_MINUTE: unknown
status                     = RUNNING (not yet read to the end), COMPLETE (every whole minute has a
                             bar), INCOMPLETE (gaps: the values are "at least"), NO_DATA
```

Never an exact second, never an order inside one minute. The observed-quote values of § 13a stay as
they are and are labelled as such wherever both appear.

**Shown and checked.** Chart view (§ 8a): summary rows *Futures · 1-min candles* (highest and lowest
with their minute as a span after t = 0, order by minute, read-through and status) and *Futures ·
minute quotes* (§ 13a); on the Futures chart ▲ ▼ are a bar across the extreme's minute at its price
(no dot: the second is not known) and the observed-quote extremes are small and unlabelled (△ ▽);
hovering shows the minute under the crosshair with its own candle high and low (a band across that
minute). API: `futures.candles`, `futures.minuteRange`, `futures.candleReason` on
`GET /api/observations/:id/path`; the page's Futures change token moves when candles are stored.
`observation:candles [--tick]` shows each contract's read range; `observation:path-check` recomputes
each range from the candles the chart is sent and runs the price-type guard: every stored observed
quote must lie inside its LBank minute's stored candle (a mark or index series would not hold them).

