# LBank backfill of the legacy forward-test signals

Rules `lbank-spot-obs-2-backfill` (Spot) and `lbank-futures-candle-backfill-1` (Futures), cohort
`legacy-2026-11`. Decision record: [ADR-0023](adr/0023-lbank-backfill.md). Request: the operator's
developer prompt of 2026-12-12 (answering the report of 2026-12-11).

**DATA ONLY.** This downloads public LBank market data, rebuilds one observation per old signal with
the live observation rules, shows it on the forward-test page and serves it read-only. It runs no
strategy, backtest or simulation and computes no trade result. No orders, no exchange keys. The
Backtest Lab does not read it. The live observation jobs, tables and rules are unchanged.

## 1. What it covers

The 2,373 Star Event Forward Test events (`forward_event`, detected 2026-11-10 19:48 to 2026-11-24
23:07 UTC, 259 coins), measured until now with CMC daily Highs. Their CMC rows stay as they are (the
page keeps them as the **CMC archive**). The batches deleted on 2026-11-27 (ADR-0014) are not part of
this cohort and stay deleted. The backfill never reads or writes them.

## 2. Data downloaded (own tables, `lbank_bf_*`, M032 and M033)

| Data                                                    | Endpoint                                                            | Range                                               | Table                                          |
| ------------------------------------------------------- | ------------------------------------------------------------------- | --------------------------------------------------- | ---------------------------------------------- |
| Spot 1-minute candles                                   | `GET /v2/kline.do` (≤ 2,000 bars from `time`)                       | 2026-11-03 00:00 UTC → the run's last closed minute | `lbank_bf_spot_candle`                         |
| Spot trades, only minutes the Spot rules ask for        | `GET /v2/supplement/trades.do` (≤ 600 trades strictly after `time`) | those minutes                                       | `lbank_bf_spot_trade`, `lbank_bf_trade_minute` |
| Futures 1-minute candles, `type: market` (traded price) | V3 `POST /api/v3/market/kline` (≤ 1,000 bars ending at `startTime`) | same range                                          | `lbank_bf_futures_candle` (MARKET only, CHECK) |

Pairs: every Spot pair of a legacy event (`resolveSpotPair`, the live rule) and every current
observation's pair (for `/pre`). Contracts: every legacy event's mapped contract (§ 3) and every
current observation's contract. The plan (`lbank_bf_plan`) and one row per pair / contract
(`lbank_bf_spot_series`, `lbank_bf_futures_series`) record how far each one was read, its requests,
failures and whether LBank knows it. Candles and trades are immutable once stored (triggers). A page
that fails 4 times is skipped and left as a gap, never filled. `lbank_bf_trade_minute` keeps the live
check of each minute (complete trade list whose quantity reaches the candle volume = VERIFIED).

**Day archives** (M033, operator decision 2026-12-12). As raw rows the full range would be about
4 GB (about 140 bytes a row). As soon as a pair's or contract's download is done, its candles are
moved to `lbank_bf_spot_candle_archive` / `lbank_bf_futures_candle_archive`: one row per key and UTC
day holding a gzip of the canonical CSV with exact digits. Spot uses `open_ms,open,high,low,close,volume`,
the live archive's `csv-gzip-v1`. Futures uses `open_ms,open,high,low,close,qty,amount`
(`futures-csv-gzip-v1`). Each row keeps the SHA-256 of the uncompressed text. That is about 12×
smaller (≈ 350 MB in all). A day's raw rows are deleted only after its archive has been read back
and holds every one of them with the same digits, in the same transaction. Archives are immutable
(no UPDATE or DELETE). Every reader (rebuild, `/path`, `/pre`) merges archives and raw rows, so
archiving never changes a served value. Deleted rows leave space that PostgreSQL reuses for the
download still running. After the run, `VACUUM (FULL) lbank_bf_spot_candle, lbank_bf_futures_candle`
returns it to the disk (both are backfill-only tables).

**Following the present** (operator decision 2026-12-12, replacing the first "one download up to the
run"). The history runs from 2026-11-03 to the plan's first minute. Once a series has it, the job keeps
it up to date: whenever a series is `LBANK_BACKFILL_FOLLOW_MINUTES` (15) behind the last closed minute,
that minute becomes its new end and it is downloaded again from where it stopped (≈ 20 Spot and 15 V3
calls a minute, still paused while a live job struggles). The Spot pair and Futures contract of every
signal published later get a series of their own, from 7 days (and an hour) before its window start,
so `/pre` is complete for new signals too. Only whole UTC days a series is synced past are archived,
and a day that already has an archive is never archived again: rows of a day archived before this
rule (12 Dec 2026, up to 11:09 UTC) stay raw after it, and readers merge both.

## 3. Futures contract

The live evidence (ADR-0011 addendum): exactly one LBank perpetual that CMC's LBank Futures list
attributes to the CMC id, pinned by the market URL (`lbankContractFromUrl`), never by ticker alone.
The list used is the newest stored one at or before the signal within `EXCHANGE_LISTS_MAX_AGE_HOURS`.
CMC's LBank Futures list is stored only from 2026-11-17 14:06 UTC, so for the 1,276 events before it
the backfill takes **the first list after the signal** and flags `FUTURES_LIST_AFTER_SIGNAL`
(operator decision 2026-12-12). Whether LBank served the contract at that time is then decided by
its candles. If there are none in the window, the status is `HISTORY_UNAVAILABLE`.

| Mapping                                      | Futures status                            | Reasons                                               |
| -------------------------------------------- | ----------------------------------------- | ----------------------------------------------------- |
| no list stored                               | `MAPPING_UNKNOWN`                         | `FUTURES_LIST_UNKNOWN`, `NO_CMC_FUTURES_LIST`         |
| two or more contracts                        | `MAPPING_AMBIGUOUS`                       | `MULTIPLE_FUTURES_CONTRACTS`                          |
| none                                         | `NO_CONTRACT`                             | `NO_FUTURES_CONTRACT`                                 |
| LBank does not know the contract, no candles | `HISTORY_UNAVAILABLE`                     | `FUTURES_CONTRACT_UNSUPPORTED`                        |
| no candle in the window                      | `HISTORY_UNAVAILABLE`                     | `NO_FUTURES_CANDLES_IN_WINDOW`                        |
| no candle at the start minute                | `NO_REFERENCE` (extremes shown without %) | `NO_CANDLE_AT_START_MINUTE`                           |
| otherwise                                    | `CLOSED`                                  | `FUTURES_CANDLES_INCOMPLETE` when minutes are missing |

`npm run cli -- backfill:problems` lists unsupported and failing pairs and contracts.

## 4. Window start

`window.start` uses the live rule (`actionableTiming`, `observation-timing.ts`) on the event's own
records. It is the scan commit of the pipeline run that published the queue: `pipeline_stage`
(scan) `finished_at`, through the event's `forward_trigger_run`. The event's insert time is the
fallback, and the crawl time is never used. The window is exactly `[start, start + 168 h)`. The
method is stored per event (`start_method`, `start_evidence`). A start that is not the scan commit is
flagged `START_NOT_SCAN_COMMIT`. In the 2026-12-10 data every event has a scan commit, between 4.8 s
and 935.6 s after the crawl (median 13.1 s).

## 5. Values

**Spot** uses the live `assess()` (`lbank-spot-obs-2`) unchanged, on the backfill's own candles and
checks. The reference is the first verified trade at or after the start. The highest and lowest are
verified trades in the window. Candles only locate candidates, and the statuses are the live ones.
Two inputs did not exist in November and are stated as such: LBank's own Spot list was not stored, so
`spotListed` is unknown and the candles are the evidence. No Futures listing snapshots exist near the
signal, so the Futures _listing_ is `UNKNOWN` (`FUTURES_SNAPSHOT_MISSING`) and eligibility follows from
that. The spike-context fetch of the live job is not run.

**Futures.** No observed quote can be rebuilt, so the normal reference is empty. Instead:

- `reconstructedReference = { price, at, method: "open_of_start_minute" }`: the OPEN of the
  1-minute MARKET candle containing `window.start` (the last traded price before that minute), at that
  minute's start.
- Highest / lowest: the live minute-level range (`minuteRange`, `lbank-futures-candle-1`) of the
  window's whole minutes. The start minute is excluded because its bar holds trades from before
  t = 0. The % is against the reconstructed reference. These are minute-level values (the minute,
  never a second).
- `method` and `evidenceClass` = `CANDLE_BACKFILL`, `points` empty, `immediateEntry = false`.

Every row carries `backfill: true`, `cohort`, `label` ("LBank backfill (rebuilt after the fact)"),
`forwardEventId` (the old event id), `rulesVersions` and `notAvailableForBackfill`, which lists the
live-only fields that are `null` here (publication requests, observed quotes, fetch bookkeeping).

## 6. Page

`/forward` shows the backfill by default (Spot / Futures / Compare views, with reference, highest,
lowest and their times, status, data through). Each row opens its details, and the **Chart** button
opens the price path: the Spot minute line, and the Futures 1-minute candle closes with the 1-minute
high / low markers. Every view is labelled "LBank backfill (rebuilt after the fact)". The CMC numbers
stay one click away (**CMC archive**, `?src=cmc`). Nothing was added to `/lbank-spot`.

## 7. API

All read-only and `data:read`. List, `/path` and `/pre` also accept a personal API token, with the
same rate limits and CORS as the live routes ([api-tokens.md](api-tokens.md)).

- `GET /api/legacy-observations?sort=&dir=&limit=&offset=` (also `status`, `futures`, `stars`,
  `cmcId`, `from`, `to`, `search`). `limit` ≤ 500. Returns `{ rows, total }` with rows in the
  `/api/observations` shape (§ 5). Prices are exact decimal strings.
- `GET /api/legacy-observations/summary`: counts per Spot and Futures status.
- `GET /api/legacy-observations/progress`: the run's progress (phase, pause and its reason, Spot pairs and
  Futures contracts downloaded, trade minutes checked, events built, archive sizes). Session only (no
  token). The **Data** page shows it as the "LBank backfill of the legacy signals" panel, refreshed every
  minute until the run is done.
- `GET /api/legacy-observations/:id`: one row. `:id` is the backfill id or the old forward event id.
- `GET /api/legacy-observations/:id/path`: the `/path` shape, plus
  `reconstructedReference` and `pre` = `{ from, to, spot, futures }`. Each venue has `{ key, candles:
{ m0, kinds, opens, highs, lows, closes, volumes }, startMinute, coverage, note }`, covering the 7
  days of 1-minute candles before the start minute. `kinds` has one letter per minute: T traded,
  Z no trade, M no stored bar. `startMinute` is the candle containing the start.
- `GET /api/observations/:id/pre`: the same `pre` block for a current (live) observation, from the
  backfill's download. `note` is `NOT_DOWNLOADED`, `BEFORE_DOWNLOAD_START`,
  `NOT_DOWNLOADED_THROUGH_START`, `UNSUPPORTED` or `NO_KEY` when the 7 days are not all there. Every
  other live answer is unchanged.

## 8. Running it

The job is off by default (`LBANK_BACKFILL_ENABLED=false`). It has its own cron
(`LBANK_BACKFILL_CRON`, every minute at :30), lease (`lbank-backfill`) and two clients of its own
(providers `lbank_spot_backfill`, `lbank_v3_backfill`), each with its own pace
(`LBANK_BACKFILL_SPOT_REQUESTS_PER_MINUTE` = 60, `LBANK_BACKFILL_V3_REQUESTS_PER_MINUTE` = 60, half of
the live V3 pace), budget and circuit. It never spends the live budget or queues in front of a live
request. A tick pauses (`paused_reason` on the plan) while a live LBank client shows contention in its
stored health: a Retry-After still running, an open or suspended circuit, a 429 within 5 minutes, or
failures within 5 minutes that have not recovered.

Phases: `plan` → `candles` (Spot and Futures in parallel, legacy pairs first; whole synced days are
archived beside them) → `verify` (every series follows the present; the trade checks the Spot rules ask
for run once the Spot series are caught up, then each pair's events are built) → `done` (the series keep
following the present: the job keeps running).

```bash
npm run cli -- backfill:status        # phase, series, trade minutes, observations by status, storage
npm run cli -- backfill:run [--force] [--max-ms N]   # one tick now (--force: ignore the gate / switch)
npm run cli -- backfill:problems      # unsupported or failing pairs / contracts, late first candles
npm run cli -- backfill:rebuild       # rebuild every observation from stored data (no requests)
```

The same progress is on the dashboard's **Data** page (§ 7, `/progress`).

Leave the job on after `done`: it keeps the 1-minute data up to date. `LBANK_BACKFILL_ENABLED=false`
stops it (data stops at that minute; switching it on again catches up), and
`LBANK_BACKFILL_FOLLOW_MINUTES=0` stops only the following.
