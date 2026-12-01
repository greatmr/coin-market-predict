# ADR-0016: Spot and Futures price-path charts in the observation Details

Status: accepted (2026-12-01)

## Context

Operator request 2026-12-01 (Change 2): when Details is opened for an LBank observation event, show how
its LBank Spot and LBank Futures prices moved after the signal became usable — whether the price first
rose or fell from t = 0, when the observed highs and lows came, and what happened afterwards — live
while the window runs, for every event already stored, without a new collection cadence, a rule
change or a rewritten result.

What is stored (checked on the production copy of 2026-12-01, 378 events, all windows open):

- **Spot**: closed 1-minute LBank candles per pair (`lbank_spot_candle`, archived per UTC day once
  older than the retention and no unfinished window needs them; `loadBars` reads both), and the
  complete trade lists of the minutes the rules check (`lbank_spot_trade` of `VERIFIED`
  `lbank_spot_trade_minute`: the reference minute and the candidate minutes of the extremes). A
  candle's OPEN is the previous close and its High / Low may be that carried price; it never orders its
  trades.
- **Futures**: our observed `lastPrice` snapshots (`lbank_futures_sample`, keyed by contract and
  LBank's snapshot second, each linked to the request that stored it in `lbank_futures_poll`) and the
  ENTRY reference (`lbank_futures_reference`), about one a minute. No Futures trade history exists.
- Five events' start-minute candles reach beyond their own verified extremes: the start minute also
  holds trades from before t = 0.

## Decision

- **A read-only path per event**: `GET /api/observations/:id/path?range=15m|1h|24h|all`
  (`PricePathService`, pure helpers in `price-path.ts`, `data:read`). It returns the event's own
  `[start, end)` series up to each venue's **stored** data-through, with the stored reference, highest,
  lowest, order and status beside it, so drawn series and values rest on the same records. Nothing is
  written or computed into a rule.
- **Spot honesty rules**: candles only for whole minutes after the minute of the first trade at or
  after t = 0 (the reference minute; while it is unknown, the first whole minute with trades), so no
  candle can carry a price from before t = 0; that minute and the start minute are shown by their
  verified trades (exact times, at or after t = 0). The partial last minute shows trades only.
- **Futures honesty rules**: exactly the observations the rule uses (request sent ≥ start, received
  < end), the ENTRY reference included when another request stored its snapshot first; points at our
  receipt time; a dashed connector labelled as a visual aid; spans with a whole minute without an
  observation drawn as gaps. Old-method rows are unavailable with their reason.
- **Bounded**: one-minute detail up to 6 h (every observation, verified trades up to 3 000, else
  counted); longer ranges in 2–60 minute intervals (≤ 360) with exact per-interval values. The
  observation table never loads a series.
- **UI**: hand-drawn SVG (CSP), two charts on one time axis from t = 0, independent price scales, a
  crosshair synced across both with exact instants (display zone and UTC) and keyboard access, marker
  chips with the stored % and times, a table view of the plotted values, explicit unavailable states.
  The charts read the path again when this event's displayed values change (the dialog already
  reloads with the page's 15 s change check).
- **Check**: `observation:path-check` (read-only) audits every event's path against its stored values
  and reports the coverage classes with reasons; `observation:path` prints one event's chart data.

## Consequences

- No migration, no rules version, no collection schedule change; old results are untouched.
- Spot charts start at the reference trade, not exactly at t = 0, when the first minute after t = 0 is
  quiet: those minutes show as "no trade" ticks, never as the price carried from before t = 0.
- Futures between two observations stay unknown on the chart; the observed order of the Futures
  extremes is not the market's order.
- Events without a contract, without a Spot pair or with an unsupported pair show why there is no
  path instead of a chart.
