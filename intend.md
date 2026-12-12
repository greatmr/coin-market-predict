# Coins Predicts — intent

## Purpose

Implement the **Two-Tier VMC strategy** (LBank Spot developer handoff, 05 Nov 2026;
specification: `docs/strategy-two-tier-vmc.md`). Every hour, Tier 1 screens CoinMarketCap assets
for unusual trading activity — current rolling-24h volume ÷ circulating market cap (VMC) against
each asset's own 3-, 7- and 30-day means of completed daily VMC — and hands a documented Review
Queue to Tier 2, a human TradingView chart review with an optional, manually completed LBank Spot
trade plan. Results go to a dashboard, exports, an MCP server and a Telegram channel. Outputs are
review material, not predictions or trading signals.

Add-on (operator handoff, 10 Nov 2026; `docs/forward-test.md`): the **Star Event Forward Test**
records the first priced 1/2/3-star detection per coin, UTC day and star count and measures the
highest later High until the end of the UTC day containing detection + 168 h, compared by star
group. A descriptive measurement, not a trade, a signal or a profit claim.

(Superseded on 2026-11-05: the momentum "surge screen", Claude agent reviews, paper trading,
backtests and the six-month VMC baseline. See `docs/strategy-two-tier-vmc.md` § 10.)

Added 2026-11-12 (`docs/adr/0005-coin-agent.md`): a live TradingView chart in the coin details,
and an owner-only Claude agent that, on request, reads one coin's stored data and gives its own
view on a pump within 7 days. That view is kept as history and treated as review material, like
everything else here.

Added 2026-11-24 (`docs/lbank-spot-observation.md`, `docs/adr/0009-lbank-spot-observation.md`;
corrected 2026-11-25 by `docs/adr/0010-lbank-observation-v2.md`, rules `lbank-spot-obs-2`): the
**LBank Spot Price Observation** replaces the forward test for star events detected at or after a
persisted UTC-midnight cutover: LBank Spot becomes the source of the reference price and of every
later price. Each event is observed for exactly 168 h from the moment the star signal was proven
usable (the Review Queue's publication, never the crawl time): the first verified LBank Spot trade
after it is the reference, and the highest and lowest verified trades in the window are recorded,
with Spot / Futures evidence around the signal (Futures as listing evidence only). The legacy
forward test finishes its pre-cutover events, records an explicit terminal outcome for each, and
then retires. Observation only: no trades, stops, targets, fees, funding or profit.

Added 2026-11-27 (`docs/adr/0011-lbank-futures-sampled.md`): a separate **LBank Futures sampled
observation** next to the Spot one (same event and start, its own contract, reference and status).
LBank publishes no Futures history, so it samples LBank's official market snapshot every minute: a
Futures value is a real trade price with a time range, extremes are bounds, and only events detected
after that deploy can have one. Spot results are unchanged; the two are never mixed.

Changed 2026-11-27 (`docs/adr/0013-observation-freshness-and-request-lanes.md`): an open page also
refreshes for Futures-only changes; each Futures method's "through" time keeps its own clock; LBank
requests wait in lanes so a publication request never queues behind the Spot job; publication also
records an indicative Spot quote (context only, never the Spot reference); Compare shows each venue's
coverage time; old-method Futures rows carry an evidence class and are never pooled with new ones.

Added 2026-12-01 (`docs/adr/0016-price-path-charts.md`): a Chart button beside Details opens one
event's live LBank Spot and Futures price paths on one zoomable, pannable timeline of its whole window
from t = 0, each on its own price scale with its own reference, highest and lowest as stored; drawn
only from the records behind those values (a Spot point per minute: last verified trade or candle
close; Futures observed quotes), with gaps and missing venues shown as such. Chart review only: no
rule, cadence or stored result changes.

Added 2026-12-01 (`docs/adr/0017-lbank-futures-candles.md`): Futures 1-minute candles of the
contract's traded price from LBank's V3 API (verified to be traded-price, never mark or index), so
both venues answer "how far did the market rise and fall after the signal, including moves inside a
minute": Spot with verified trades (exact times), Futures with the highest high and lowest low of the
window's whole minutes (minute-level, no exact second). The once-a-minute observed quotes stay as
they were, with their source named.

Added 2026-12-03 (`docs/lbank-spot-observation.md` § 8e): an Excel export of the LBank price
observation for the owner's own analysis: one row per event, market and method (Spot verified
trades, Futures observed quotes, Futures 1-minute candles), stored values only, with its own coin,
Asia/Tehran date, market, star and status-group filters. No new rule, status or "success" label.

Added 2026-12-04 (`docs/adr/0018-personal-api-tokens.md`): personal read-only API tokens, so an
external research client of the owner's (the Backtest Lab, on another origin) can read the
observation data with `Authorization: Bearer` instead of the session cookie. Created, shown once and
revoked in the panel; GET only on an explicit route allowlist; rate-limited and audited. No write,
export, admin or MCP access, and no change to any rule or stored result.

Added 2026-12-06 (`docs/market-context.md`, `docs/adr/0020-market-context.md`): **BTC / ETH market
context** for research. CMC's hourly and daily BTC / ETH rows (full history, kept forever, revisions
as new rows, live and backfill labelled) and stored point-in-time context events (volume against the
3 / 7 / 14 / 30-day median of earlier rows, 1 / 6 / 24 h price moves), served on the existing
observation routes, with each signal's BTC / ETH values as stored at its signal time and a display-only
dashboard tab. No new API, and no change to any signal, star, score or rule.

Added 2026-12-08 (`docs/adr/0021-signal-stream.md`): a **signal push stream** for the execution
client (trade-bot): one read-only Server-Sent Events route that tells it the moment star events are
published or their Spot listing, reference or status changes, so it does not wait for a poll. It adds
no rule, status or stored value.

Added 2026-12-10 (`docs/backtest-lab.md`, `docs/adr/0022-backtest-lab.md`): a **Backtest Lab** tab
from the Lab team's handoff: their saved backtests (their own page, as delivered), and a live
**paper** forward test of their four frozen Futures strategies (A, B, C, S) on the stored LBank Futures
1-minute candles, one continuous 1000 USDT account per strategy from 27 Nov 2026 with the trades after
each freeze shown on their own. Their engine runs unchanged and pinned; every number is labelled
paper, not confirmed, and all four strategies NOT RELIABLE (chosen on 14 days that contain the 3-5 Dec
fall). No orders, no exchange keys, no link to trade-bot, and no change to any signal, rule or stored
observation. Later the same day the Lab added a fifth strategy, **E** (long, 2 stars or more, frozen
10 Dec 2026 15:38 UTC; it failed their hidden-block test and is there only to compare with A on new
signals). It runs the same way, from 27 Nov, and is also NOT RELIABLE.

Changed 2026-12-11 (the Lab's second handoff, `docs/backtest-lab/PROMPT_EN.txt`; ADR-0022
addendum): the tab is now native, with no embedded page: a Backtest view and a Forward view with the
same features, and a chart for every trade (its candles, levels, moving stop and hit targets). The
Lab's strategies are stored read-only in this database and read from there; E's hash is corrected
and all five verify. No rule, result or signal changes.

Changed 2026-12-11, later (ADR-0022 second addendum): the Lab is part of this app's own flow, since
its events, signals and Futures data are all here. Its engine is ported to TypeScript line for line
(checked equal to theirs, and their golden check passes with it), its five strategies are code that
seeds the read-only strategy table, its tables are `backtest_strategy`, `backtest_account` and
`backtest_trade`, and the separate vendored folder is gone. Their golden files stay files, as the test
answer key of the engine, not a table. No rule, result or signal changes.

Added 2026-12-12 (`docs/lbank-backfill.md`, `docs/adr/0023-lbank-backfill.md`): an **LBank
backfill** of the 2,373 old forward-test signals (10–24 Nov 2026). Their LBank Spot and Futures
1-minute history is downloaded once, at a low pace and paused whenever the live LBank jobs struggle.
Each signal is rebuilt as an observation with today's rules: Spot from verified trades, and Futures
from 1-minute candles with a reconstructed reference, because no quote can be rebuilt. These are
shown on the forward-test page, labelled "rebuilt after the fact", with the CMC numbers kept as an
archive one click away. They are served read-only through the Research API, with the 7 days before
each start. Data only: no strategy, simulation or trade result. It does not appear in the Backtest
Lab, and no live job, table or rule changes. Later the same day: the downloaded 1-minute data is
kept up to date (topped up every 15 minutes, new signals' pairs included), so nothing is missed after
the run; the progress is on the Data page.

Changed 2026-11-24 (`docs/adr/0008-storage-scope.md`, D4): the Eligible, Needs review and Excluded
pages and exports are gone. Every coin is still screened each hour and kept in the coin registry,
but only what the strategy found (the Review Queue) is stored per coin; everything else is counted
per run and traced on request. Missing or ambiguous data fails closed.

Added 2026-11-17 (`docs/adr/0007-exchange-listings.md`): on the forward-test tab, each coin's
Average Return over all its stored events (a peak return, never profit; a lower bound while any
Return is), and whether the coin is listed now on LBank Spot, LBank Futures and Bithumb, each from
that exchange's own markets list on CMC by CMC id (Unknown when the list is not verified), with
filters. Descriptive attributes: no Tier 1 rule, star or point reads them.

## Requirements

1. **Sources**: no paid market-data subscriptions. Use the existing, explicitly selected CMC
   website collector (no new API client, PDF p.2); no CAPTCHA bypass or evasive proxies. Free
   official APIs only as an explicit, opt-in alternative.
2. **Universe**: every coin the selected source lists, every hour; canonical identity by CMC id
   and chain + contract (never symbol alone); honest coverage reporting.
3. **Tier 1 rules** (p.3–19): rank 101–1200, circulating cap ≥ $15M, listed ≥ 60 days, not a
   stablecoin or tokenized asset, a verified LBank Spot pair; daily VMC means over exactly the
   last 3 / 7 / 14 / 30 completed UTC days; YES iff current ≥ 1.5 × mean (14d context only);
   stars = YES count; queue ranked by stars, then weighted points (3d 60 · 7d 25 · 30d 15;
   Weighted Star Ranking Addendum, D3, `weighted_star_v1`). Exact decimal arithmetic; missing or ambiguous inputs
   give N/A or NEEDS_REVIEW with a reason, never a guess.
4. **Semantics**: UTC storage; USD values; circulating market cap (never FDV); rolling-24h volume
   kept separate from daily volume; provider update, crawl and scan times kept apart; nulls carry
   reasons; daily revisions preserved.
5. **Pipeline**: hourly, non-overlapping across instances, bounded retries, idempotent writes,
   restart recovery, no backfill of missed hours, Telegram retries independent of collection.
6. **Outputs**: Review Queue and Run Metadata as CSV (All Eligible, Needs Review and Excluded
   removed on 2026-11-24, D4: those coins are counted in Run Metadata, not listed)
   with checksums (p.17); queue withheld when the batch is incomplete or the LBank feed is
   unavailable (p.18); dashboard with per-coin calculation traces; read-only MCP; Telegram
   compact summary with dry-run mode.
7. **Human review** (p.15, p.24–27): venue decision, event day, LBank verification, chart review
   fields, final decision, manual trade plan validation; append-only revisions.
8. **Coin details extras** (2026-11-12): a live TradingView 1D chart (a proxy for the LBank Spot
   pair, which TradingView does not carry) that fills the Tier 2 chart fields on request; and the
   Claude coin agent for owners only, at most 5 runs per rolling 12 hours, authenticated with the
   operator's subscription OAuth token, with every run and its inputs stored.
9. **Forward test** (add-on): automatic events from the published Review Queue (no approval),
   unique per (CMC id, UTC date, stars), immutable reference price, daily Highs of the same
   coin's CMC USD series only, never a pre-signal High or Close, FINAL only after the final day's
   High; versioned outcomes and a star-group report on FINAL events.

## Assumptions

- Single operator, personal research use; one deployment.
- Hourly cadence is acceptable; minute-scale moves are out of reach.
- Implementation assumptions A1–A20 are listed with reasons in `docs/strategy-two-tier-vmc.md` § 9.
- Display timezone Asia/Tehran (configurable).

## Constraints

- The CMC website collector uses website JSON endpoints with no supported API contract. It is
  explicitly selected by the operator and may break if CMC changes access.
- CMC's LBank markets data has no trading status. Operator decision (2026-11-05): a pair in the
  Markets section of CMC's LBank page counts as tradable; the list is fetched once and refreshed
  every 30 days or on demand (strategy document, D1, D2).
- Free official API tiers supply listings only (no daily history or LBank pairs).

## Non-goals

- Real order placement, brokerage integration, position sizing or portfolio management.
- Automatic buy/sell signals, predicted returns, profit claims or calibrated probabilities. The
  coin agent's outlook is an on-request qualitative opinion with a confidence level, not a
  probability, price target or signal.
- Intrahour monitoring, order-book trading, or minute-level signals.
- Multi-tenant SaaS.

## Acceptance criteria

- `npm test` and `npm run test:db` pass offline, including the PDF's acceptance cases (p.19:
  A exact 1.5 boundary, B ranks / cap / age boundaries, C mean of ratios, D missing day,
  E zero / stale / unverified inputs; F queue order, superseded by the weighted star ranking's own
  acceptance cases); fixture mode runs end to end (fixture crawl
  → PostgreSQL → Tier 1 scan → exports → dashboard / MCP → Telegram dry run).
- Fixture data is labelled synthetic everywhere it appears (DB flag, dashboard, exports, Telegram).
- A batch is never COMPLETE unless every listed coin was read and ranks 1–1200 are contiguous
  (ranks 1–1200 are stored as snapshots; the rest is counted, D4).
- Only the Review Queue is stored per coin: a 0-star eligible coin is screened every hour and is
  stored from the hour it reaches a star; missing or ambiguous data never becomes a signal.
- Every displayed or exported number traces to stored inputs (trace view, inputs hash, revision ids).
- Telegram live delivery only with `TELEGRAM_MODE=live` and valid credentials.

## Unresolved decisions (owner: operator)

1. **Live data source.** Implemented choices: fixture, the CMC website collector
   (`DATA_SOURCE=coinmarketcap_web`, no key — the only live source with daily rows and LBank
   pairs), or official keyed APIs (listings only). Website routes verified 2026-11-03 / 2026-11-05.
2. **Request budget.** `CMC_WEB_MONTHLY_REQUEST_BUDGET=30000` covers the hourly listing, LBank
   pairs and about one daily-history request per screen candidate per UTC day; confirm this is an
   acceptable load for the website.
3. **Redistribution in Telegram.** Summary rows are lower-risk than bulk data tables (the full
   Excel workbook attachment was removed on 2026-11-24 with the XLSX export). Confirm the
   provider's terms for the recipients (private members vs a public channel).
4. **LBank list cadence.** Decided: listed pairs count as tradable, list refreshed every 30 days
   or manually (D1, D2). Revisit if suspended LBank pairs keep reaching the queue
   (`LBANK_REQUIRE_MANUAL_VERIFICATION=true` restores a human check per pair).
5. **Storage retention.** Decided 2026-11-24 (D4, `docs/adr/0008-storage-scope.md`): store per
   coin only the Review Queue, and snapshots of ranks 1–1200 for `RETENTION_DETAIL_DAYS` (default
   7); afterwards only queue inputs, forward-test snapshots and BTC/ETH stay. Earlier rows are
   removed once with `storage:prune` after a backup. Set `0` to keep all hourly detail.
6. **Intraday High for the signal day.** Decided 2026-11-18 (rules `star-forward-2`): the signal
   day after detection is measured with the same CMC history route's hourly OHLC (`interval=1h`,
   assessed in `docs/source-feasibility.md`; used only when its hours match the daily High). Still
   open: the minutes between detection and the end of its hour when that hour's High came first —
   no sub-hourly source with true Highs is verified (`15m` is coarser, `5m` not served), so such
   events stay `INCOMPLETE_DAY0` (lower bound) unless a later High settles them.
