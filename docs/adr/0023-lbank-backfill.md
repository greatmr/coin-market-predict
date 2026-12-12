# ADR-0023: LBank backfill of the legacy forward-test signals

Status: accepted, 2026-12-12. Request: the operator's developer prompt of 2026-12-12, which follows
the LBank history report of 2026-12-11. Reference: [docs/lbank-backfill.md](../lbank-backfill.md).

## Context

- The 2,373 Star Event Forward Test events (2026-11-10 to 11-24) were measured with CMC daily Highs.
  Signals from the cutover on are measured on LBank (ADR-0009/0010, 0011, 0017). The operator wants
  the old ones measured the same way, so both periods can be compared on one venue.
- The report of 2026-12-11 found that LBank still serves 1-minute Spot candles and trades and V3
  Futures 1-minute MARKET candles for that period. Observed Futures quotes cannot be rebuilt.
- Hard rules of the request:
  - data only: no strategy, backtest, simulation or trade result;
  - the Backtest Lab is untouched and does not see the data;
  - the live pipelines, tables and rules are untouched, and live and backfilled data are never
    mixed;
  - the CMC data is kept (hidden from the main view);
  - the deleted batches stay deleted;
  - public data only;
  - the live jobs come first;
  - Spot and Futures are never used to fill each other's gaps.

## Decision

1. **Own module, tables and job** (`src/modules/lbank-backfill/`, M032 `lbank_bf_*`). Candles,
   trades and trade checks are stored once and are immutable. There is one observation per legacy
   event, keyed by its `forward_event` id (FK, unique), plus one Futures row. Nothing is written to a
   live table, and live code does not read these tables.
2. **The live rules, unchanged.** Spot uses `assess()` (`lbank-spot-obs-2`). The window start uses
   `actionableTiming` (scan commit; never the crawl time). Futures uses `minuteRange`
   (`lbank-futures-candle-1`). The pair uses `resolveSpotPair`, and the contract uses the CMC list by
   URL-pinned CMC id. Rows say which rules made them: `lbank-spot-obs-2-backfill`,
   `lbank-futures-candle-backfill-1`, cohort `legacy-2026-11`, `backfill: true`.
3. **Futures reference.** No quote exists, so the normal reference is empty and
   `reconstructedReference` is the OPEN of the 1-minute MARKET candle containing the start
   (`open_of_start_minute`). The extremes are minute-level, from the window's whole minutes. The
   method and evidence class are `CANDLE_BACKFILL`, and there are no points.
4. **Contract before 2026-11-17 14:06 UTC** (operator decision 2026-12-12). CMC's LBank Futures list
   was not stored yet, so the first list after the signal is used, flagged
   `FUTURES_LIST_AFTER_SIGNAL`. The contract's candles then decide whether LBank served it.
5. **Pacing and priority** (operator decision 2026-12-12). The backfill has its own clients
   (`lbank_spot_backfill`, `lbank_v3_backfill`) at 60 requests a minute each (V3: half the live pace),
   with its own budget and circuit. It never uses the live budget or request lanes. A tick pauses
   while a live LBank client shows contention in `source_health`. It is off by default and run once.
6. **`/pre` for current signals** (operator decision 2026-12-12). The same download reaches up to the
   day it runs. `GET /api/observations/:id/pre` serves the 7 days before a live observation's start
   from it, with a coverage note. No new live job, and live answers are unchanged.
7. **Reading.** `GET /api/legacy-observations` (list, summary, row, `/path`) uses the live JSON shapes,
   plus `pre` and `reconstructedReference` on `/path`. List, `/path` and `/pre` accept a personal API
   token. On `/forward`, the backfill is the default view and the CMC numbers are a one-click archive
   (`?src=cmc`). `/lbank-spot` is unchanged.

## Consequences

- Inputs that did not exist in November are stated, never invented:
  - LBank's own Spot list → `spotListed` unknown;
  - Futures listing snapshots → listing `UNKNOWN` (`FUTURES_SNAPSHOT_MISSING`);
  - observed quotes → `not available for backfill`;
  - the spike-context fetch is not run.
- The rows are a different kind of evidence from live rows. They are labelled everywhere ("LBank
  backfill (rebuilt after the fact)"), kept in their own tables and routes, and never pooled with live
  statistics.
- A rule change in the live observation does not rewrite these rows. `backfill:rebuild` rebuilds them
  from stored data, and their rules version names what made them.

## Addendum 2026-12-12: day archives (M033)

The operator chose compressed day archives over raw rows. Measured on the first 2.36 M Spot candles,
the rows took 325 MB and the gzip took 27 MB. Each pair's and contract's candles are moved into one
immutable gzip-CSV per UTC day with its SHA-256, as soon as that key's download is done. The Spot
archive uses the live `csv-gzip-v1` format, and Futures adds quantity and amount. Raw rows of a day
are deleted only in the same transaction that has read the archive back and found every row in it
with the same digits. Readers merge archives and raw rows, so no served value changes, and the
archives stay inside PostgreSQL and its backups. Total about 350 MB instead of about 4 GB.

## Addendum 2026-12-12: following the present

The operator asked that the downloaded 1-minute data not stop at the run's start (12 Dec 2026 11:09
UTC) and that it stay up to date so no data is missed. After the history, every Spot and Futures
series is topped up whenever it is `LBANK_BACKFILL_FOLLOW_MINUTES` behind (operator's choice: 15
minutes, about 20 Spot and 15 V3 calls a minute on the backfill's own clients; the monthly budget per
client is raised to 1.5 million). New signals' pairs and contracts get a series from 7 days before
their start. The job keeps its own clients, lease and pause rule, so the live jobs still come first.
Archiving changes to whole synced UTC days without an archive, so a series that is still being
filled never has a day sealed early. The legacy observations do not change: their windows ended
before the history's end.
