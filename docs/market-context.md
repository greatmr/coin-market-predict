# BTC / ETH market context

Operator handoff, 2026-12-06 ("BTC / ETH market-context data — flow on the EXISTING Research API").
Decision record: [ADR-0020](adr/0020-market-context.md). Code: `src/modules/market-context/`,
migration M026.

CoinMarketCap's hourly and daily rows of BTC (CMC id 1) and ETH (1027), stored as they were read, and
three kinds of context event detected on them. The purpose is research context for the LBank
observations: what the two benchmarks were doing when a signal arrived. **Display and research
only.** No Tier 1 rule, star, score, signal time, observation rule or stored result reads this data,
and none of them changed.

## 1. What is stored

| Table                   | What it holds                                                                                                                                                                                                                                                              | Writes                                        |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| `market_context_row`    | One row per (provider, symbol, `granularity` `1h` / `1d`, period start, revision): OHLC, `volume_24h`, `market_cap`, `circulating_supply`, CMC's own `source_timestamp`, our `observed_at`, `source` (`live` / `backfill`), `revised_at`, the fetch that brought it, `xid` | insert only (trigger refuses UPDATE / DELETE) |
| `market_context_fetch`  | Every history request, failed ones too: endpoint, parameters, response SHA-256, requested / retrieved time, rows returned / inserted / revised, redacted error                                                                                                             | insert, then its own counts once              |
| `market_context_params` | Event parameters per version (`market-context-1`, § 4)                                                                                                                                                                                                                     | insert only (trigger)                         |
| `market_context_event`  | One row per (provider, symbol, parameter version, hour, type)                                                                                                                                                                                                              | insert only (trigger)                         |
| `market_context_eval`   | Which hours were evaluated under which version, and when (`computed_at`)                                                                                                                                                                                                   | insert only                                   |
| `market_context_signal` | Per LBank observation: the BTC and ETH listing snapshots stored at or before its signal time                                                                                                                                                                               | insert only                                   |

The existing hourly listing rows of BTC and ETH (`market_snapshot`, stored since 2026-11-10 and already
excluded from retention) are now protected by a `BEFORE DELETE` trigger
(`market_snapshot_keep_benchmark`): they are kept forever.

### Live and backfill

- `live`: the row was first stored at most one interval after its period closed. The hourly job
  reads each closed CMC hour at about hh:02, so its rows are `live`.
- `backfill`: everything else, including every row the history walk brings in.
- Every later revision is `backfill` too (a DB `CHECK`).

A row's `source` is decided once, when the row is inserted, and never changes.

### Revisions

CMC can revise a period after the fact. Once a UTC day (the 00:02 run), the latest 400 periods of
each series are fetched again. A period whose values differ from its latest stored revision gets a
**new row** with `revision + 1` and `revised_at`. Nothing is overwritten. Events always use revision 1,
the values first known; the path serves revisions separately.

## 2. Source and semantics

Source: the CMC website collector's history route, the same one Tier 1 already uses for daily rows:
`/data-api/v3.1/cryptocurrency/historical?id=<1|1027>&convertId=2781&interval=1h|1d&timeEnd=…`.
There is no CMC API plan or key and no credits; requests go through the shared website client, with
its rate limit, monthly budget and circuit breaker. Verified on 2026-12-06:

- **Time.** UTC throughout. A row's `t` is the period start; its values are as of the period's end
  (hh:59:59.999 for an hour, 23:59:59.999 for a day). A daily row equals the 23:00 hourly row of
  that day.
- **Volume** (`volume_24h`) is CMC's rolling 24-hour volume at the period's close. On a daily row that
  is the UTC calendar day. It is never the volume of the hour itself.
- **Market cap** is CMC's circulating market cap (never FDV). It is not exactly close × supply
  (±0.3 %): CMC samples it at a slightly different moment. Supply is updated only rarely (20,119,925
  on 2026-12-01, -02 and -03).
- **Exact digits.** Every number is stored as CMC sent it (`numeric`), with no rounding.
- **Closed periods only.** The period in progress is never stored.
- **Depth.**
  - Hourly rows reach back at least to 2012-12, the deepest probe. Hourly volume is present in 2012,
    0 in the 2014 and 2018–mid-2020 samples, and present again by 2021-12. A 0 volume is stored
    as 0. Its ratio is N/A (`volume_not_positive`), so every window containing that hour is N/A,
    and no VOLUME_HIGH event is detected on such stretches. Price events still are.
  - Daily BTC starts 2010-07-13, ETH 2015-08-07, with no missing day.
  - **Holes.** CMC's hourly series has holes (BTC and ETH, 2020-02-10 → 02-18). A page whose
    `timeEnd` falls in a hole comes back as `{ quotes: [] }` with no id, even when older hours in
    that window exist. An empty page is therefore a hole to step over, not the start of history.
  - **Full depth** (`coverage.backfill.depthReachedAt`): a daily series reaches it at its first
    empty page. An hourly series reaches it at its symbol's daily start, because hourly data cannot
    be older than daily data.

## 3. Jobs and cadence

`MARKET_CONTEXT_CRON` (default `15 2,32 * * * *`, UTC), under its own lease (`market-context`):

1. **Latest.** For each symbol, the newest closed hour (at hh:02) and the newest closed day (after
   00:00). A series that is already up to date is skipped, so the hh:32 run only retries what hh:02
   missed.
2. **Backfill.** Up to `MARKET_CONTEXT_BACKFILL_PER_TICK` (20) requests walking each series back,
   each symbol's daily series first.
   - Over a hole, the hourly walk (`backfill-walk.ts`) steps back 24, 48, 96 … hours, at most 400.
   - At the first page with rows it bisects back up to the hole's edge. The stored gap is then
     exactly CMC's hole, never wider, and it shows in `coverage.gaps`.
   - The walk's position is kept in `app_state` (`marketContext.walk.<provider>.<symbol>.<interval>`),
     the depth reached in `marketContext.depthDone.…`.
3. **Evaluate.** Every hour not yet evaluated under the current parameter version (§ 4), in chunks of
   20,000 hours.
4. **Link signals.** Each LBank observation without a link gets the BTC / ETH listing snapshots
   stored at or before its signal time (§ 6).

Requests:

|                                                                               | Requests                                                                                |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Each hour (BTC 1h + ETH 1h)                                                   | 2                                                                                       |
| Each day at 00:02 (both dailies; the revision check re-reads all four series) | +2                                                                                      |
| **Per day / month**                                                           | **50 / ≈ 1,500** (5 % of `CMC_WEB_MONTHLY_REQUEST_BUDGET` 30,000)                       |
| Retries                                                                       | the hh:32 run, for a series still behind                                                |
| Full-depth backfill, once                                                     | ≈ 660 measured (BTC 1h 370, ETH 1h 258, both 1d 26, incl. 16 empty pages); at 20 per run, 2 runs an hour, ≈ 17 h |

`MARKET_CONTEXT_ENABLED=false` or an empty cron disables the job. Manual runs:
`context:run [--backfill N] [--revisions]`, `context:status`, `context:quality [--sample N]`.

**Staleness.** A series is `stale` when its newest stored period ended more than two intervals ago
(for hourly: more than 2 h). It is shown in `coverage`, the list rows, `/version` and the tab's status
line.

## 4. Context events (parameters `market-context-1`)

Pure rules: `context-rules.ts`. Exact decimals throughout. For each closed hour `t` of a series:

- `ratio = volume_24h ÷ market_cap` of that row. It is N/A unless both are positive.
- For each window of N days (3, 7, 14, 30): `median` = the median ratio of the rows in `[t − N days, t)`.
  These are rows **strictly before** `t`: never the row itself, never a later row. The window needs
  every hour present (24 × N rows); one missing hour makes that window N/A (`rows_missing`).
  `multiple = ratio ÷ median`.
- `change_h = (close_t ÷ close_{t−h} − 1) × 100` for h = 1, 6 and 24 hours. It needs that earlier row.

| Event         | Fires when                                         | Recorded                                                    |
| ------------- | -------------------------------------------------- | ----------------------------------------------------------- |
| `VOLUME_HIGH` | any window's multiple ≥ 1.2                        | per window, the levels reached among 1.2 / 1.5 / 2 (`hits`) |
| `PRICE_DROP`  | change ≤ −2 % (1 h), ≤ −3 % (6 h) or ≤ −5 % (24 h) | the horizons that hit                                       |
| `PRICE_PUMP`  | change ≥ +2 % (1 h), ≥ +3 % (6 h) or ≥ +5 % (24 h) | the horizons that hit                                       |

Boundaries are inclusive (exactly 1.2 fires; 1.19999999 does not). Each event stores:

- the hour, price, volume, market cap and ratio;
- the three changes;
- per window: the median, multiple, levels, rows, how many of them were live / backfill / missing,
  and the N/A reason;
- `source` (that of the hour's row);
- `first_seen_at` (when it was computed);
- the parameter version.

**Point in time, never recomputed.** An hour is evaluated once per parameter version, with what was
stored when it was evaluated. It is evaluated only once the series reaches back 31 days before it, or
the backfill reached full depth, so a backfill in progress cannot leave a window N/A that a few more
requests would have filled.

A parameter change is a new `CONTEXT_PARAMS_VERSION`, which evaluates every hour again under the new
version, next to the old rows. Changing the parameters without a new version stops the job: the
stored parameters of a version must equal the code's.

**Episodes** (derived on read, never stored): consecutive hours with the same symbol and type.

- `startTs` and `lastTs`.
- `endTs`: the exclusive end. It is `null` while the episode's last hour is the latest evaluated hour,
  that is, while it is still running.
- `durationHours`.
- `peakMultiple`.
- `peakPriceChange`: the lowest change for a drop, the highest for a pump.
- `minPriceChange` and `maxPriceChange`.

Base rate: on the first 55 evaluated hours of each symbol (2026-12-04 08:00 → 12-06 14:00 UTC, the
early-December fall and rebound), every hour of 12-05 fired VOLUME_HIGH and PRICE_DROP or PUMP for
both symbols. A falling market cap with rising 24-hour volume keeps the 30-day multiple above 2 for
days. These events mark context; they are not rare by design.

## 5. Dashboard: "BTC / ETH context" (`/btc-eth-context`, group Screen, after LBank)

Display only. It reads only the routes in § 6.

A **BTC / ETH tab** (`?sym=`, default BTC) shows one benchmark at a time. A benchmark is loaded when
its tab is first opened and then kept; its daily table is loaded when scrolled near. Each table has a
fixed height and loads more as its end is reached.

- **Status line**, per series: last success, last error (shown for 24 h), rows added in the last 24 h, STALE, gaps,
  backfill depth.
- **Chart**: price and ratio over the first loaded rows (hand-drawn SVG).
- **Hourly table**, newest first: timestamp UTC | price | volume_24h | market_cap | ratio | change
  1h / 6h / 24h | median and multiple per window | same hour 7 days earlier (ratio and multiple) |
  source | observedAt. Older rows load on scroll (_Rows per load_, default 100; or _Older rows_).
- **Editable**: the windows (default 3, 7, 14, 30), the levels (1.2, 1.5, 2) and the highlight
  level (default 1.5). These are computed on read by the same pure rules (`view=table`) and are never
  stored. Changing them never changes a stored event.
- **Events**: list, episodes and a per-day count over a chosen period, filtered by type and level
  reached. Each event shows its source (live / backfill). A period longer than one answer (§ 6) is
  read page by page.
- **Daily table** (the `1d` rows).

## 6. API (existing routes only)

Same session / Bearer auth, the same `@AllowBearer` / `@BearerBulk` allowlist, CORS, rate limits,
`X-RateLimit-*` headers and nginx gzip as before. GET only. Reference: [api-tokens.md](api-tokens.md).

### `GET /api/observations` — unchanged, plus three fields per row

- `btcAtSignal` and `ethAtSignal`: the BTC / ETH **listing** snapshot (the hourly `market_snapshot`
  row) whose slot **and** collection time are at or before the row's signal time (`window.start`),
  never a later one. They come from the stored `market_context_signal` link, or, before the link
  exists, from the same rule on read. `ts` is CMC's update time and `recordedAt` when we stored it.
- `contextAtSignal`, per symbol:
  - `asOfTs`: the last hour closed before the signal.
  - `source`:
    - `live`: hours already evaluated at or before the signal time, and events whose
      `first_seen_at` is at or before it, exactly what was known then;
    - `backfill`: the hour was evaluated later, by the backfill;
    - `null`: nothing was evaluated for that time.
  - `active`: the episodes still running at `asOfTs`, each with its last event.

```json
{ "id": "1f04ab0a-…", "window": { "start": "2026-12-01T18:07:05.870Z", … }, "pathSig": "…",
  "btcAtSignal": { "ts": "2026-12-01T18:06:48.026Z", "recordedAt": "2026-12-01T18:07:00.071Z",
                   "price": "60344.915310744866", "volume24h": "32568183939.0456",
                   "marketCap": "1214130040865.737", "source": "live" },
  "ethAtSignal": { "ts": "2026-12-01T18:06:48.209Z", "recordedAt": "2026-12-01T18:07:00.071Z",
                   "price": "1678.3287012316787", "volume24h": "12208178699.6095",
                   "marketCap": "205206752674.147", "source": "live" },
  "contextAtSignal": { "BTC": { "asOfTs": null, "source": null, "active": [] },
                       "ETH": { "asOfTs": null, "source": null, "active": [] } } }
```

(Local copy: that signal predates the first evaluated hour, so `contextAtSignal` is empty. A signal
during an episode lists it under `active` with `source: "live"` or `"backfill"`.)

### `GET /api/observations?kind=market_context` — opt-in

The two context series instead of the observations. Without `kind` the list is unchanged.

```json
{ "rows": [
    { "id": "ctx-btc", "kind": "market_context", "symbol": "BTC", "cmcId": 1, "interval": "1h",
      "parameterVersion": "market-context-1",
      "coverage": { "firstTs": "2026-11-03T08:00:00.000Z", "lastTs": "2026-12-06T14:00:00.000Z",
                    "rows": 799, "lastSuccessAt": "2026-12-06T15:04:40.965Z", "stale": false },
      "pathSig": "2b51532ea8c58aee" },
    { "id": "ctx-eth", "kind": "market_context", "symbol": "ETH", "cmcId": 1027, … } ],
  "total": 2 }
```

### `GET /api/observations/ctx-btc/path` (and `ctx-eth`)

Query parameters:

- `interval`: `1h` (default) or `1d`.
- `since`: ISO time or epoch ms; rows and events from that period start on.
- `unless=<sig>`: answers `{ id, sig, unchanged: true }` when nothing changed.
- `view=table`: the tab's computed rows. Takes `windows`, `levels`, `limit` (1–2000, default 200)
  and `before`.
- `view=events`: coverage, events and episodes only. Without `since`, it covers the last 90 days.
- **Paging.** One answer covers at most 2,000 periods (`CONTEXT_PAGE_ROWS`), from `since` or from the
  series' first period. `page: { rows, maxRows, nextSince, hasMore }`: while `hasMore`, ask again
  with `since=<nextSince>`.
  - Events, revisions and listing snapshots are those of the page's periods.
  - Episodes are computed with 30 days on either side, so an episode that crosses the page edge is
    not cut short.
  - A full-depth BTC hourly history is about 72 pages. Unpaged it would be about 130 MB; one page is
    at most about 5 MB raw (2010, when nearly every hour has an event), and a recent page about
    1–2 MB.

An observation UUID on this route is parsed exactly as before.

```json
{ "id": "ctx-btc", "kind": "market_context", "sig": "2b51532ea8c58aee", "symbol": "BTC",
  "interval": "1h", "now": "2026-12-06T15:07:19.359Z", "since": "2026-12-06T12:07:19.359Z",
  "series": { "t": ["2026-12-06T13:00:00.000Z", "2026-12-06T14:00:00.000Z"],
              "price": ["46016.9402632728", "45956.9294208688"],
              "volume24h": ["47333383263.16", "48130591704.08"],
              "marketCap": ["925696525814.11", "924078941217.17"],
              "supply": ["20119925", "20119925"],
              "source": ["backfill", "live"],
              "observedAt": ["2026-12-06T15:04:42.214Z", "2026-12-06T15:04:42.214Z"] },
  "revisions": [],
  "listing": { "slot": [ … ], "ts": [ … ], "collectedAt": [ … ], "price": [ … ], "volume24h": [ … ],
               "marketCap": [ … ], "supply": [ … ], "source": "live" },
  "parameters": { "version": "market-context-1", "windowsDays": [3, 7, 14, 30],
                  "volumeLevels": ["1.2", "1.5", "2"], "priceHorizonsHours": [1, 6, 24],
                  "dropPct": { "1": "-2", "6": "-3", "24": "-5" },
                  "pumpPct": { "1": "2", "6": "3", "24": "5" } },
  "events": [ { "id": "96", "symbol": "BTC", "type": "PRICE_PUMP", "ts": "2026-12-06T13:00:00.000Z",
                "firstSeenAt": "2026-12-06T15:04:40.965Z", "source": "backfill", "backfilled": true,
                "parameterVersion": "market-context-1", "price": "46016.9402632728",
                "volume24h": "47333383263.16", "marketCap": "925696525814.11",
                "ratio": "0.051132722164569365277246162325",
                "priceChange1h": "-0.953659780899744004275738491099",
                "priceChange6h": "4.700155716915004493141639796223",
                "priceChange24h": "9.003998122057302687188608093621",
                "windows": [ { "baselineWindowDays": 30,
                               "baselineMedianRatio": "0.02478039240225157048136222199",
                               "multiple": "2.063434724299337429450712787285",
                               "levels": ["1.2", "1.5", "2"], "rows": 720, "live": 0,
                               "backfill": 720, "missing": 0, "naReason": null }, … ],
                "hits": { "horizons": ["6", "24"] } }, … ],
  "episodes": [ { "symbol": "BTC", "type": "PRICE_PUMP", "startTs": "2026-12-06T12:00:00.000Z",
                  "lastTs": "2026-12-06T14:00:00.000Z", "endTs": null, "durationHours": 3,
                  "peakMultiple": "2.315056928072705516361510101245",
                  "peakPriceChange": "12.582063492122052234710292096302", … } ],
  "coverage": { "firstTs": "2026-11-03T08:00:00.000Z", "lastTs": "2026-12-06T14:00:00.000Z",
                "rows": 799, "gaps": [], "lastSuccessAt": "2026-12-06T15:04:40.965Z",
                "lastError": null, "rowsAdded24h": 799, "stale": false,
                "backfill": { "oldestTs": "2026-11-03T08:00:00.000Z", "depthReachedAt": null } } }
```

Numbers are strings with every stored digit. `series` holds revision 1 of each period; later
revisions are under `revisions` (`t`, `revision`, `revisedAt` and the values). `listing` holds the
hourly listing snapshots: the values the signals use.

### `GET /api/observations/version` — plus a `context` block

```json
{ …the existing fields…,
  "context": { "ctx-btc": { "sig": "2b51532ea8c58aee", "lastTs": "2026-12-06T14:00:00.000Z", "stale": false },
               "ctx-eth": { "sig": "7a44c5800c2505d8", "lastTs": "2026-12-06T14:00:00.000Z", "stale": false } } }
```

### `GET /api/observations/changes?since=<cursor>&kinds=market_context` — opt-in

The answer is the same page as before, plus `context`. It carries the context rows and events
written by transactions at or after the cursor's snapshot. These come on the first page of a cursor
sequence only: pages 2+ of one poll carry `context: []`, so nothing is sent twice in one sequence.
Context is append-only:

- add rows keyed by (`t`, `revision`) per interval;
- add events keyed by `id`.

A row the client already holds can come again after a concurrent write, identical; skip it by its
key. Beyond 5,000 rows or events of a series the item says `reload: true`: load that series' path
again. A `full: true` answer carries no context; load the paths.

```json
{ "full": false, "reset": null, "items": [ … ], "removed": [], "nextCursor": "…", "hasMore": false,
  "context": [ { "id": "ctx-btc", "kind": "market_context", "symbol": "BTC", "sig": "…", "reload": false,
                 "rows": { "1h": { "t": [ … ], "price": [ … ], "volume24h": [ … ], "marketCap": [ … ],
                                   "supply": [ … ], "source": [ … ], "observedAt": [ … ],
                                   "revision": [ … ], "revisedAt": [ … ] },
                           "1d": { … } },
                 "events": [ … ] } ] }
```

Without `kinds` the answer is exactly as before (no `context` key).

## 7. Signal values (`btcAtSignal`, `ethAtSignal`)

The signal time is the observation's `observation_start`: the proven publication, the same instant
its window starts. The snapshot used is the latest BTC / ETH `market_snapshot` with
`slot_time ≤ signal` and `collected_at ≤ signal`, so the value had been **stored** before the signal,
not merely timed before it.

The job stores that choice in `market_context_signal` on its next run. Signals before 2026-12-06 got
the same rule applied to the listing rows stored since 2026-11-10, all of which are real live reads.
Nothing was reconstructed, so every value is `source: "live"`. The values are never changed.

## 8. Data quality (`context:quality`)

The report covers:

- per series: rows, range, live / backfill, revisions, null and zero counts, gaps and missing periods;
- duplicates;
- 20 random listing snapshots against the CMC hourly row that closed just before each;
- the operator's daily reference values;
- events per type and source;
- requests per purpose;
- table sizes.

Full-depth backfill of the local copy of production (2026-12-06): 659 requests, of which 657
backfill and 2 failed, both before the hole fix. 16 pages came back empty.

| Series | Rows | From | Gaps (missing periods) | Zero volume |
| --- | --- | --- | --- | --- |
| BTC 1h | 143,513 | 2010-07-13 00:00 | 39 (262 h) | 64,789 h |
| ETH 1h | 99,161 | 2015-08-07 14:00 | 13 (176 h) | 44,742 h (volume from 2020-08-13) |
| BTC 1d | 5,990 | 2010-07-13 | 0 | 248 d |
| ETH 1d | 4,139 | 2015-08-07 | 0 | 0 |

- **Integrity.** 0 duplicates, 0 null prices or market caps, 0 revisions.
  - The largest gap is CMC's hole of 2020-02-12 00:00 → 02-18 08:00, the same for both coins.
  - The rest are single hours or short runs that CMC lacks inside pages.
- **Events** (`market-context-1`, 242,674 hours evaluated):

  | Event | BTC | ETH |
  | --- | --- | --- |
  | VOLUME_HIGH | 32,766 | 20,925 |
  | PRICE_DROP | 23,683 | 12,994 |
  | PRICE_PUMP | 26,366 | 15,671 |

  VOLUME_HIGH events reaching 2× in some window: 8,834 (BTC) and 2,968 (ETH).
- **Size.** ≈ 330 MB in all: `market_context_event` 198 MB, `_row` 84 MB, `_eval` 48 MB.
- **Evaluation time.** 1–3 s per run of up to 20,000 hours per symbol.
- **Daily reference.**
  - BTC 2026-12-03: volume 137,902,486,078.97, market cap 1,064,781,216,261.84 and close
    52,760.8892728281, which are the operator's values to the unit (0 % difference).
  - BTC 2026-12-02: volume 23,911,390,137.74 and market cap 1,185,228,529,959.46 (0 %).
- **Listing vs CMC hourly.** The listing is read 5–7 minutes after the hour closes, so the rolling
  volume has moved:
  - volume differs by −3.0 % to +2.3 % (median ≈ −0.6 %);
  - market cap differs by −0.41 % to +0.35 %.

  They are different reads of a moving value, which is why events use the CMC hourly series and the
  signal values use the listing.

Run `context:quality` on production once its backfill has reached full depth.

## 9. Rollback

- **Code**: revert the commit. The context routes are opt-in (`kind`, `kinds`, `ctx-*` ids). The
  three added list fields and the `version` block are additive.
- **Job only**: `MARKET_CONTEXT_ENABLED=false` (no deploy of code).
- **Schema**: `M026.down()` drops the six tables, their triggers and functions, and the
  `market_snapshot_keep_benchmark` trigger. No existing row or column is touched. Use `db:revert`
  only where the data can be rebuilt; otherwise ship a follow-up migration that does the same.
