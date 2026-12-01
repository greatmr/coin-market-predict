# ADR-0017: LBank Futures 1-minute candles of the traded price

Status: accepted, 2026-12-01 (operator request: "after each signal, how far did the market rise and
fall, including moves that happened within a minute?", for Spot and Futures alike).

## Context

- Spot answers it with verified trades (exact trade times, `lbank-spot-obs-2`).
- Futures had only our once-a-minute observed quotes (`lbank-futures-quote-1`): LBank's V2 contract
  API serves one current `marketData` snapshot and no history (ADR-0011). A move inside a minute
  between two samples was invisible, so the Futures high / low were lower / higher than the market's.
- LBank published a V3 API on 2026-11-26 (beta) with a Futures kline route. Its docs offer `type`
  mark / index, "Defaults to mark". Mark or index candles would answer a different question
  (a fair price, not the traded one), and mixing them in silently would be wrong.

Verified on real contracts before any code (2026-12-01; details in docs/lbank-spot-observation.md
§ 13d): the route also takes `type: market` (its own error text lists market, mark, index); its
default bars equal `market`, not `mark`; `market` bars are the contract's traded price (their highs,
lows and closes are the minute's executions, and every stored observed quote lies inside its minute's
`market` bar, 1 822 / 1 822 over 16 h, 296 445 / 296 445 on the production copy, while 1 in 12 falls
outside the `mark` bar); OPEN is the previous close; a bar for every minute; closed bars never change;
months of history; public with an `ex-timestamp` header.

## Decision

- Collect closed V3 `market` 1-minute bars of every contract with a Futures window, from each
  window's start minute, in their own table (`lbank_futures_candle`, `price_type` can only be MARKET,
  values immutable), with their own job, lease, HTTP client, pace, budget and circuit (provider
  `lbank_v3`). `type: market` is always sent explicitly.
- New rule `lbank-futures-candle-1` (pure, applied when read): the highest high and lowest low of the
  window's whole minutes (start and end minutes left out), against § 13a's Futures reference; the
  carried OPEN never brings a price from before t = 0; minute-level only (never a second, no order
  inside a minute); gaps make the values "at least" (INCOMPLETE).
- The observed-quote observation (references, extremes, statuses, results) is unchanged and never
  rewritten; both are shown with their source: Futures · 1-min candles and Futures · minute quotes.
- Chart: a readable path (Spot minute closes, Futures quotes), clear overall markers (Spot verified
  trades; Futures 1-minute extremes as a bar across their minute), and the hovered minute's own
  candle high and low on hover; the observed-quote extremes small and unlabelled beside them.
- `observation:path-check` keeps checking the price type: every stored observed quote must lie
  inside its LBank minute's stored candle.

## Consequences

- ≈ 300 000 V3 requests a month at ≈ 92 contracts (young windows every 5 minutes, the rest every 15);
  ≈ 130 000 candle rows a day (no archive yet: raw rows are kept).
- Every existing open window is backfilled (history reaches back months); events from before the V3
  route existed are covered too, since only candles are added.
- Futures extremes now exist at two resolutions; the summary and the readout name each one's source.
- A beta API can change: the explicit type, the stored price type, the price-type guard in the audit
  and the separate circuit keep a change visible instead of silently mixing prices.
