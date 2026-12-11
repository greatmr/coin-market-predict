# Backtest Lab: the paper accounts of the Lab's strategies

Added 2026-12-10 from the Lab team's first handoff and its Strategy E add-on; reworked 2026-12-11
from their second handoff ([`backtest-lab/PROMPT_EN.txt`](backtest-lab/PROMPT_EN.txt), "Backtest Lab
tab inside the panel"), which replaces both. The same day the Lab became part of this app's own flow:
its engine is ported to TypeScript, its strategies are code seeded into this database, and its tables
are `backtest_*` (§ 2, § 12). Later still, the Lab's six small fixes (§ 13). Decision record:
[ADR-0022](adr/0022-backtest-lab.md) and its 2026-12-11 addenda.

**Paper only.** There is no order, no exchange key, no order-placement code and no link to
trade-bot. Every number is a paper result: not confirmed, not advice. All five strategies (A, B, C,
S and E) are **NOT RELIABLE**. They were chosen on 14 days (27 Nov to 10 Dec 2026), and those days
contain one big market fall (3–5 Dec). E was found later by a fresh search on the same days and
failed the Lab's hidden-block test; it is there only to show, on new signals, whether it does better
or worse than A.

## 1. The tab (PROMPT § 5)

The **Backtest Lab** page is in the Screen group of the sidebar. It needs permission `lab:read`,
which owners and analyzers have. It is drawn by the dashboard itself: there is no embedded page, no
iframe and no token field (PROMPT § 7.6).

A switch at the top chooses the view:

- **Backtest**: the trades of signals that started at or before each strategy's `frozenAt`;
- **Forward**: the trades of signals that started after it.

Both views have every feature below; only the trades they show differ. Each strategy has ONE
continuous 1000 USDT account from the first usable signal (27 Nov 2026), never reset at the freeze.

- **Banner**: paper only, not confirmed, not advice, same-minute stop and target counted as the
  stop, and the data limits (§ 10).
- **Cards** (one per strategy): name, rule text, hash ("verified"), `frozenAt`; equity, net USDT and
  %, rule trades, positions, win %, max drawdown (USDT and %), worst-case count, open now, skips by
  reason. The Backtest view shows the backtest phase alone (from 1000 USDT to the freeze). The
  Forward view shows the whole continuous account and, under it, the forward phase alone ("since
  freeze"): its net on top of the equity at the freeze, which is the Backtest view's equity, so its
  equity is the account's equity at the same run (§ 6, "Phases").
- **Acceptance checks**: a line under the status names the latest `lab:check` run (§ 8): passed or
  not, when, whether on the engine running now, and each check; it opens the whole report.
- **Comparison** of the five, every column sortable, with the same numbers as the cards.
- **Open positions** of the view (in Forward, live): current price (the last closed candle), the
  unrealized result, the stop now and what set it (starting stop, break-even, trailing) and how often
  it moved, "Targets hit: n of m" with each hit target's time, and the time left to the time exit.
  The latest observed Futures quote is shown for viewing only.
- **Equity curve**: one line from 27 Nov 2026 with a vertical "rule frozen here" line, and a hover
  readout of time and equity. In Backtest the curve ends at `frozenAt`.
- **Profit by day**: the view's positions grouped by the Iran date of the entry (trades, USDT, % of
  1000 USDT). Clicking a day lists its trades at full height, like the trades table; each opens its
  chart.
- **Trades**: filters All rule trades / Taken / Skipped / Open; newest first, with a backtest or
  forward tag; entry (Iran), coin and stars, side, entry price, exit, exit price, reason, result %,
  USDT, and the account (taken with its margin, or the skip reason). Clicking a row opens its chart
  under the row; clicking again closes it.
- **Trade chart** (PROMPT § 5.8, `TradeChart.tsx`, hand-drawn SVG): the event's Futures 1-minute
  candles as the engine used them (each minute's close at the minute's end, and a light high-low
  band); the entry, the starting stop (dashed red, "SL <price>"), each target (dashed green, solid
  with ✓ and a dot when hit), the liquidation price; the moving stop as an orange step line from the
  engine's `stopPath`, always labelled "stop now <price>" on an open trade and "last stop <price>" on
  a closed one, also while it has not moved; ENTRY and EXIT (LAST for an open trade) markers; info
  lines (prices, targets hit, the stop and how often it moved, and for a stop exit the trigger candle
  with "Low crossed the active stop", "High" for a short); Zoom in / Zoom out / Trade view / Whole
  window / Levels in scale; wheel zoom, drag, double-click back to the trade view; a hover readout
  (Iran time of the candle end, close, high, low). The first view (Trade view) runs from 10 minutes
  before the entry to 6 hours after the exit, or to the last candle for an open trade. An entry at
  the window start (B's) has no candle before it, since the engine never reads one: those 10 minutes
  are empty. Whole window shows the window and its candles. A skipped trade says "Skipped by the
  account (reason): the chart shows what the rule would have done". An open trade's chart is loaded
  again when new candles are stored.

Times are shown in Iran time (UTC+3:30) and stored in UTC.

## 2. The engine, the strategies and the golden files (PROMPT § 0, § 1)

**Engine** (`src/modules/backtest-lab/engine/`): `sim.ts` and `opt.ts` are the Lab's `engine/sim.js`
and `engine/opt.js` of the 2026-12-11 delivery, ported to TypeScript line for line: the same
expressions in the same order and the same floating-point steps (the golden files are floats, so no
decimal library here). Left out: the Lab page's file loading and CSV download (sim.js) and the two
helpers that filled its form (`ruleToForm`, `formFor` in opt.js). Its identity is
`LAB_ENGINE_VERSION` (`lab-engine-ts-1`) and `LAB_ENGINE_PORTED_FROM` (the SHA-256 of the three Lab
files); their hash is stored with every result (`engine_sha256`) and served as `engine.sha256` next
to `engine.version`. PROMPT § 0 allows a port when the golden check matches row by row before
anything is shown: § 12 records how this one was checked.

**Strategies** (`strategies.ts`, code): the five strategies of `strategies_5.json`
(`LAB_STRATEGY_SEED`) and the original frozen files their hashes are taken from (`LAB_FROZEN_FILES`,
from the 2026-12-08 and 2026-12-10 deliveries), with every value and key order as delivered. Each
frozen file's own `hash` field is left out: it is not part of the hash, and E's still carried the
value the Lab corrected on 2026-12-11.

**In the database** (`backtest_strategy`, M029, renamed by M030): one row per strategy version (`id`,
`hash`, `label`, `frozen_at`, `text`, `rule`, `account`, `assumptions`, `source_file`), read-only (a
trigger refuses UPDATE and DELETE). `LabStrategyStore` seeds it from the code, insert-only, at the
first run of a process when a row is missing. The worker and the views read the strategies **from
this table only**: per id the newest `frozen_at`, each checked again as below. A changed rule is a
new row with a new hash.

Each strategy (from the code when seeding, from `backtest_strategy` when running) must pass:

- `Opt.hash(JSON.stringify({assumptions, account, [main,] strategies}))` of its original frozen file
  equals its `hash`: A `1dc563ed`, B `0b76e18d`, C `8b8b234e`, S `63bc88a2`, E `2b8e0e07`. All five
  verify; the tab shows "verified" (`hashVerified: true`). A hash that does not verify is refused,
  never shown as unverified;
- its `frozenAt` is the frozen file's, and its rule equals the frozen rule for its side;
- its `assumptions` equal PROMPT § 1.2 (and the frozen file's): fee 0.1 % and slippage 0.05 % per
  side, funding 0, maintenance margin 0.5 % isolated, `gapFill`;
- its `account` is capital 1000, `marginUsdt` = the rule's margin, `maxOpen` = the rule's, one
  position per coin;
- no coin-history stop (`dyn`) and no `prior` selection (both need data the worker does not build).

The Lab's `test_sim.js` is ported check for check (`engine/sim.spec.ts`): passes 64, fails 0.

**Golden files** (`test/fixtures/backtest-lab/golden/`, not in the database): the Lab's answer key
for the 2026-12-10 08:34 UTC snapshot (PROMPT § 1.3, § 7.2): every trade each rule must produce on its
1,667 events, and the totals. Kept byte for byte as delivered, each file's SHA-256 pinned
(`LAB_GOLDEN_SHA256`) and checked whenever it is read. Why they are not a table: § 12.

**The Lab's handoff**: [`backtest-lab/PROMPT_EN.txt`](backtest-lab/PROMPT_EN.txt) as delivered
(SHA-256 `579a4ca8…`).

### Raw data retention (PROMPT § 1.4)

The accounts need every signal and its Futures candles and reference from 27 Nov 2026. Checked on
2026-12-11; nothing deletes them, so no setting was changed:

- `lbank_obs_event`, `lbank_observation`, `lbank_futures_observation`: no job deletes them
  (`RETENTION_DETAIL_DAYS` covers only `market_snapshot` / `scan_result`, `storage:prune` only those).
- `lbank_futures_reference`: a trigger refuses DELETE.
- `lbank_futures_candle`, `lbank_futures_candle_sync`: no job deletes them; candles are immutable
  (UPDATE refused). `LBANK_CANDLE_RETENTION_DAYS` archives only **Spot** candles.
- Only the deleted cohort (crawl batches through 2026-11-27 11:07 UTC, ADR-0014) is gone, by the
  operator's earlier decision of 2026-11-27. The first stored event starts at 2026-11-27 12:07 UTC;
  the Lab's snapshot was taken later from the same data, so the golden ids are all present.

## 3. Events (PROMPT § 3)

The worker reads the `lbank_observation` rows of the configured `DATA_SOURCE` whose
`observation_start` is at or after 2026-11-27 00:00 UTC (`LAB_FIRST_SIGNAL_AT`), sorted by start and
then by id. Each row must pass the checks below, in this order. The first check that fails becomes
the row's skip reason, and skips are counted per strategy under "skipped events".

| Reason                                              | Meaning                                                               |
| --------------------------------------------------- | --------------------------------------------------------------------- |
| `NO_WINDOW`                                         | the observation has no start or end yet                               |
| `NO_FUTURES_ROW`                                    | there is no Futures observation row                                   |
| `FUTURES_OLD_METHOD`                                | the Futures row is from an older method (not `lbank-futures-quote-1`) |
| `NO_FUTURES_CONTRACT`                               | LBank Futures has no contract for the coin                            |
| `FUTURES_MAPPING_AMBIGUOUS`, `_UNKNOWN`, `_PENDING` | the contract is not settled                                           |
| `NO_REFERENCE`                                      | there is no Futures ENTRY reference with a price > 0                  |
| `CANDLES_NOT_READ`                                  | the candle job has not yet read the contract from the start minute    |
| `NO_CANDLES`                                        | the window has no traded 1-minute candle so far                       |

Each event has the shape the engine reads (`SimEvent`; the worker's `LabEvent`):

| Field                            | Value                                                                   |
| -------------------------------- | ----------------------------------------------------------------------- |
| `id`                             | the observation id                                                      |
| `sym`, `cmc` (a string), `stars` | from the star event                                                     |
| `start`                          | `observation_start`, in ms                                              |
| `end`                            | start + 168 h                                                           |
| `atSignal.points`                | the weighted points                                                     |
| `fut.ref`                        | the ENTRY reference: `t` = when its response arrived, `p` = `lastPrice` |
| `fut.status`, `fut.candles`      | the Futures status and the candles described below                      |
| `fut.quotes`, `spot`             | `null`                                                                  |

**Candles.** The worker uses the stored MARKET 1-minute bars (`lbank_futures_candle`,
[ADR-0017](adr/0017-lbank-futures-candles.md)):

- They run from the first whole minute at or after the start to the earliest of three times: the
  window end, the candle job's `synced_until`, and now. Only closed minutes are used.
- `t` is the start of the minute.
- A minute with no stored bar is left out, never invented. A minute with no trade (`qty = 0`) has no
  candle.
- `o` is the close of the previous traded minute. For the first candle it is the candle's own close
  (the convention the golden check needs).
- `h` and `l` include `o` and `c`.
- No Spot price is ever used.

## 4. The worker (PROMPT § 4)

`LabForwardService` has its own job (`LAB_FORWARD_CRON`, every 20 s by default) and its own lease
(`lab-forward`). Each run goes like this:

1. One query reads every event's inputs: the row from § 3, the reference and `synced_until`. If
   nothing changed and the stored results are the ones the worker wrote, the run ends here.
2. Otherwise the worker recomputes every strategy **from scratch**:
   - for each usable event and strategy, it calls
     `Opt.evaluate(rule, [event], {prior: Opt.priorCounts(events)}, COSTS, {futSrc: 'candles'}, 0)`;
   - it sorts the trades of all events by start and id, and passes them to
     `Opt.account(Opt.packTrades(trades), {capital: 1000, marginAmt: rule.margin, maxOpen: rule.maxOpen})`.

   Evaluating one event at a time gives exactly the trades of PROMPT § 4's single call. The golden
   check verifies this for every strategy.

3. A strategy whose result changed has its summary row and all its trade rows replaced in one
   transaction. A strategy whose result did not change only gets a new `checked_at`.

**Costs**: each strategy's stored `assumptions` (PROMPT § 1.2), checked at load.

**Phase.** A trade is `backtest` when its event starts at or before the strategy's `frozenAt`, and
`forward` otherwise. The phase is for display only: both phases use the same account.

**Speed.**

- Some results can no longer change: a closed trade, or a final "no trade". The worker keeps these in
  memory with a fingerprint of their inputs, and does not simulate them again while the inputs stay
  the same.
- The first run of a process, and one run every 6 hours, simulate everything again and log any
  difference (`memoMismatches`). `lab:run` always does such a full run.
- Candles are read up to the longest hold after entry plus 31 minutes. Later candles are read only
  for a trade that is still open at that point.
- A full run of the five strategies takes about 2 s on the 2026-12-10 production copy (2,130 events,
  1,687 usable), and 0.4 to 0.7 s on the 2026-12-03 copy (623 events).

### Update interval

PROMPT § 4 asks for the shortest interval that does not load the server, ideally right after each
1-minute candle closes, and which interval was chosen.

- The worker **checks every 20 s**. Each check is one indexed query, and no candle is read when
  nothing changed. The worker recomputes as soon as its inputs change.
- Its inputs change when the Futures candle job (`LBANK_FUTURES_CANDLE_CRON`, ADR-0017) stores new
  bars, through the last closed minute LBank served. The job runs:
  - **every 5 minutes during a window's first 6 hours**. That covers all of A's, B's and E's 4-hour
    trades and the first half of C's and S's 12-hour trades;
  - **every 15 minutes after that**.

  So a closed candle reaches the tab within about 5 minutes (15 minutes later in a window). Every
  minute in between is evaluated; none is skipped. An open position's "minutes since the last closed
  candle" therefore runs from about 1 to 6 in its window's first 6 hours, and up to about 16 after
  that (C's and S's 12-hour trades). Positions of different ages show different values at the same
  moment (the Lab's question of 2026-12-11 about SUSHI, § 13).

- **Why not after every 1-minute candle:**
  - LBank publishes no Futures history in bulk. A candle exists here only after the candle job asks
    LBank's V3 API for it, with one request per contract.
  - Asking every minute for each contract with an open paper position would cost about
    16 contracts × 1,440 = 23,000 requests a day, or about 690,000 a month.
  - The V3 budget is 400,000 a month (`LBANK_V3_MONTHLY_REQUEST_BUDGET`), and the candle job already
    uses part of it.
  - A faster candle cadence for contracts with an open position is therefore an operator decision.
    It is not done here.
- Between candles, the tab shows the contract's latest observed Futures quote
  (`lbank_futures_sample`, about once a minute) next to each open position. It is labelled "view
  only" and decides nothing.

A trade is OPEN until its exit is known from closed candles. That is at the latest its time exit plus
the entry delay. An open position's numbers use the last closed candle the engine used.

**Data gap** means more than 30 minutes with no stored candle inside an open trade. That can be a hole
in the candles, or the minutes since the last candle. The gap is shown on the trade, never hidden.

## 5. Storage (M027–M031)

**`backtest_strategy`** (M029, M030): the strategies, read-only (§ 2).

**`backtest_account`** has one row per strategy and rules hash, with:

- the name, `frozen_at` and the forward version (`lab-forward-2`);
- the engine's fingerprint (`engine_sha256`: its version and the Lab files it was ported from) and
  the result signature;
- equity, net, open positions and skips (whole, backtest and forward);
- the assembled view: whole, backtest and forward metrics, the curve, the days and the days of each
  phase;
- events checked and usable, and `data_through`;
- `computed_at` (the last change) and `checked_at` (the last run).

**`backtest_trade`** has one row per rule trade, whether the account took it or skipped it, with:

- the observation, symbol, side and phase;
- the entry and exit time and price;
- the last closed candle used (`mark_*`);
- the reason and the status (OPEN or CLOSED);
- the return on margin (%), worst case and liquidated;
- taken or the skip reason;
- the margin and the result (USDT);
- the gap minutes and missing minutes;
- the engine's detail for the chart: legs, targets, stop, `stopPath`, `tpCount`, `tpHits`, the
  result in R (`rMult`, `riskPct`), liquidation distance and price.

These results are derived: when they change they are replaced as a whole, never edited. A new rule,
with a new hash, gets its own rows, and old results stay as they were. M027 created the two result
tables (as `lab_forward_strategy` and `lab_forward_trade`), M028 added `'E'` to the strategy key
check, M029 added the read-only strategy table (and a golden-file table), and M030 gave the tables
their `backtest_*` names, dropped the golden-file table and deleted E's result stored under its
corrected-away hash (§ 12).

**`backtest_check`** (M031) has one row per `lab:check` run (§ 8), insert-only (a trigger refuses
UPDATE and DELETE): when, the engine version and fingerprint, each check's result, `passed` (a check
constraint: the four together), the newest candle minute of the data, a summary and the whole
report. The tab shows the latest.

## 6. API

Both routes need `lab:read` and a cookie session; a Bearer token gets 403. Neither is on the API
token allowlist.

### `GET /api/lab/forward`

Returns the whole view (PROMPT § 6). With `?unless=<sig>`, when nothing changed, it answers
`{unchanged: true, sig, now, lastRun, dataThrough, live}`. `live` holds the latest observed quotes of
the open positions. The tab polls this way every 30 s.

The field names are stable, because the Lab may read them; fields were only added:

| Level                                    | Fields                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Top                                      | `version`, `paperOnly`, `reliable`, `banner`, `limits`, `sig`, `now`, `lastRun`, `dataThrough`, `firstSignalAt`, `capitalUsdt`, `costs`, `displayUtcOffsetMinutes`, `dataGapMinutes`, `worker`, `engine`, `acceptance`, `strategies[]`                                                                                                                                                                                |
| Strategy                                 | `key`, `id` (= key), `name`, `label`, `reliable`, `hash`, `hashVerified`, `frozenAt`, `ruleText`, `text` (= ruleText), `costs`, `side`, `leverage`, `marginUsdt`, `maxOpen`, `holdHours`, `entryDelayMinutes`, `state`, `computedAt`, `lastRun`, `dataThrough`, `eventsChecked`, `eventsUsable`, `whole`, `backtest`, `forward` (plus `since`), `curve`, `curveOpenTail`, `days`, `daysByPhase`, `open[]`, `trades[]` |
| Metrics (`whole`, `backtest`, `forward`) | `capitalUsdt`, `equityUsdt`, `netUsdt`, `netPct`, `realizedUsdt`, `unrealizedUsdt`, `ruleTrades`, `positions`, `closed`, `open`, `wins`, `winPct`, `maxDrawdownUsdt`, `maxDrawdownPct`, `worstCase`, `liquidated`, `dataGaps`, `skips` (`events`, `engine`, `filtered`, `unknown`, `account`)                                                                                                                         |
| Trade                                    | `eventId`, `symbol`, `cmcId`, `stars`, `side`, `phase`, `eventStart`, `entryAt`, `entryPrice`, `exitAt`, `exitPrice`, `markAt`, `markPrice`, `reason`, `status`, `retPct`, `taken`, `skipReason`, `marginUsdt`, `resultUsdt`, `worstCase`, `liquidated`, `gapMinutes`, `missingMinutes`, `dataGap`, `rMult`, `leverage`                                                                                               |
| Open position                            | the trade fields, plus `currentPrice`, `currentAt`, `unrealizedPct`, `unrealizedUsdt`, `stop`, `stopMoves`, `targets`, `liquidationPrice`, `timeExitAt`, `timeLeftMs`, `minutesSinceMark`, `dataGapNow`, `latestQuote`                                                                                                                                                                                                |

**Phases.** `backtest` counts only the trades whose event started at or before `frozenAt`, from
1000 USDT, each position to its exit or, still open, its last price. `forward` counts only the
trades whose event started after `frozenAt`, on top of the backtest phase's equity
(`forward.capitalUsdt` = `backtest.equityUsdt`), so `forward.equityUsdt` = `whole.equityUsdt` at the
same run. Until 2026-12-11 it started from the equity realized at `frozenAt`, which left out the
positions open across the freeze (§ 13). `whole` is the continuous account. `daysByPhase` holds each
view's profit by day.

**`acceptance`**: the latest `lab:check` (`id`, `at`, `passed`, `engineVersion`, `engineSha256`,
`currentEngine`, `testSim`, `golden`, `repeat`, `lookAhead`, `lookAheadTested`, `dataThrough`,
`report`), or null before the first.

### `GET /api/lab/trades/:strategy/:eventId/chart`

One rule trade's chart (PROMPT § 5.8): `{strategy, hash, frozenAt, holdHours, trade, detail, window,
candles, candlesProblem}`. `detail` is the stored engine detail (§ 5). `candles` holds the event's
closed 1-minute candles over the window as the worker builds them (§ 3), with `t` = minute start.
404 `LAB_TRADE_NOT_FOUND` when the strategy has no stored trade for that event; 400 for an unknown
strategy or a malformed id.

## 8. Acceptance (PROMPT § 7) and commands

`npm run cli -- lab:check` runs checks 7.1 to 7.4 on this app's engine and the database it points
at, prints the report, records it in `backtest_check` (§ 5), and the tab shows the latest run
(§ 1). Run it after each deploy. Its golden part needs the 2026-12-10 snapshot's data, which
production and any later copy of it hold.

| Check          | How                                                                                                                                                                                                                                                                                                                                                                  | Status on 2026-12-11                                                                                                                                                                                                                                                                                                      |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 7.1 `test_sim` | `lab:check`, and `engine/sim.spec.ts` in `npm test`: the Lab's `test_sim.js`, ported check for check (`lab-test-sim.ts`)                                                                                                                                                                                                                                             | `passes 64 fails 0`                                                                                                                                                                                                                                                                                                       |
| 7.2 golden     | `lab:check` or `lab:golden`: the golden files (test fixtures, also in the API image) row by row and their totals. Defaults: minutes before 2026-12-10 08:34 UTC (the snapshot's newest candle minute is 08:33), stored by 08:40 UTC. Prints differing ids.                                                                                                           | **PASSED** with the TypeScript engine on the production copy of 2026-12-10 20:40 UTC: all 1,667 events usable; every row equal (A 183, B 410, C 183, S 209, E 366: 1,351 rows) and every total equal (A 183 / 181 / +240.88, B 410 / 401 / +107.86, C 183 / 129 / +1143.06, S 209 / 126 / +785.17, E 366 / 340 / +275.39) |
| 7.3 repeat run | `lab:check`: the worker's whole computation twice in a row from the database, compared by result signature (the account view and every trade row as stored), on inputs that did not change between the runs; e2e: two stored runs replace nothing                                                                                                                    | **PASSED** on the same copy: 2,130 observations, 1,687 usable, identical for all five                                                                                                                                                                                                                                     |
| 7.4 one candle | `lab:check`: for every OPEN trade, its contract's last closed candle is removed in memory from every event that holds it and the engine runs again. Only that minute may change (`lookAheadProblem` in `lab-check.ts`), each account's positions closed before it stay the same, and the full run equals the worker's. e2e: the stored candle deleted, then put back | **PASSED** on the same copy: 3 contracts (JTO, PONS, SUSHI), 21 trades of their events (9 open), every account unchanged                                                                                                                                                                                                  |
| 7.5 continuity | e2e and unit specs                                                                                                                                                                                                                                                                                                                                                   | passes: one account from 27 Nov, never reset; phase tags follow `frozenAt`                                                                                                                                                                                                                                                |
| 7.6 the UI     | `front/` specs and typecheck; e2e: the old page routes answer 404, the chart route needs `lab:read`                                                                                                                                                                                                                                                                  | no embedded page; both views have every feature; all 5 hashes "verified"; the freeze line on every curve; every trade row opens its chart                                                                                                                                                                                 |

Commands:

- `lab:status` shows the engine check, the worker, the latest acceptance check, and each strategy's
  state with its whole, backtest and forward numbers.
- `lab:run` runs one full run now, under the lease.
- `lab:check [--golden DIR] [--no-record] [--json]` runs checks 7.1 to 7.4 (above). It writes only its
  `backtest_check` row (none with `--no-record`): the repeat and look-ahead checks compute in memory.
  The exit code is 1 unless all four pass. A look-ahead check with no open trade at that moment is
  "not tested", which does not pass: run it again later.
- `lab:golden [--before ISO] [--stored-by ISO] [--ids FILE] [--golden DIR] [--partial] [--json]`
  runs the PROMPT § 7.2 check alone against the golden files (`test/fixtures/backtest-lab/golden/` of a
  checkout or of the API image), or of a folder with `--golden` / `--ids`. It needs a database
  holding the snapshot: production, or a copy of it (`npm run db:pull-prod`).
  `--partial` is for an older copy of the data: it compares only the trades that closed before the
  copy's candles end, and skips the totals.

## 9. Open questions for the Lab team

1. **Entry price for the first candle (A, C, S, E).** The first candle's open is its own close. So when
   no traded minute comes before the entry candle inside the window, a 1-minute-delay entry is priced
   at the end of its minute while timed at its start, and still counts that minute's high and low for
   the stop and the targets. This happened to 1 of 66 trades for A and C, 1 of 132 for E and 0 of 56
   for S, on the 12-03 copy. The worker keeps the convention, because the golden check needs it.
2. **Per-minute updates** (§ 4, "Update interval"): faster candles for contracts with an open paper
   position would need about 690,000 LBank V3 requests a month against a budget of 400,000. That is
   the operator's decision.

Answered on 2026-12-11: E's hash is `2b8e0e07` (the content's own hash); B's margin is 10 USDT
(`account.marginUsdt`); events are usable by Futures alone (PROMPT § 3). E's original frozen file
(12-10 delivery) still carried the earlier hash in its own `hash` field: the code leaves that field
out (it is not hashed), M030 deleted the result stored under it, and the value is left only in the
repository's history (the 12-10 vendored file) and in PROMPT § 1.1's own sentence about it.

## 10. Limits shown on the tab

- All 5 strategies are NOT RELIABLE (see the top of this page).
- E was found later by a fresh search on the same 14 days, failed the Lab's hidden-block test and was
  frozen on 10 Dec 2026. It is shown only to see, on new signals, whether it does better or worse
  than A.
- On Futures 1-minute candles, the order of the high and the low inside a minute is unknown. A stop
  and a target in the same minute count as the stop.
- Fees, slippage, funding and maintenance margin are the Lab's assumptions, not exchange data.
- Futures exists for only part of the signals, so the events are a biased subset.
- Overlapping events of one coin share the same price path, so they are not independent.
- Small forward samples mean nothing yet. Judge only after at least 150 closed positions and 21 days.

## 11. Changing anything

- **A new engine from the Lab**: port the change line for line into `engine/` (and any change to
  `test_sim.js` into `engine/sim.spec.ts`), bump `LAB_ENGINE_VERSION` and `LAB_ENGINE_PORTED_FROM`,
  and run the checks in § 8; the golden check must pass row by row before the change is deployed
  (PROMPT § 0). A new version changes the fingerprint, so the next run rewrites every strategy's
  rows (with the same numbers unless the engine changed them).
- **A changed rule** is a new version from the Lab, with a new hash and a new `frozenAt`: its entry
  and frozen file go into `strategies.ts` as delivered (never an edit of the old ones), and the store
  inserts the new row next to the old one (read-only); the newest `frozen_at` per id runs. It gets its
  own result rows, and the old results stay as they were.
- **A new strategy** (as E was): its entry in `LAB_STRATEGY_SEED` and its frozen file in
  `LAB_FROZEN_FILES`; its key in `LAB_STRATEGY_KEYS`, `LAB_DISPLAY_NAMES` and, through a migration
  (as M028 did), in the `backtest_account_strategy_key` and `backtest_strategy_key` checks; its golden
  files in the fixtures and `LAB_GOLDEN_FILES` / `LAB_GOLDEN_SHA256`. The next run computes its whole
  account from stored data.
- **New golden files** (a new snapshot): they replace the fixtures byte for byte, with new pins and
  new `LAB_GOLDEN_BEFORE` / `LAB_GOLDEN_STORED_BY`.
- **A change to how events are built or stored** bumps `LAB_FORWARD_VERSION` and this document.

## 12. Integration of 2026-12-11: the TypeScript port and the golden files

**How the port was checked.** Before anything was shown, the Lab's own `sim.js` and `opt.js` (the
pinned files of the 12-11 delivery) and the port were run side by side on the same inputs, comparing
every output value exactly (`Object.is`: NaN equals NaN, +0 differs from -0): 377,320 comparisons, 0
differences. They covered:

- 150,000 fuzzed simulations (Spot and Futures, candles, quotes and verified-trade tapes, every exit
  kind, the BTC filter), 20,000 each of portfolios, accounts and day spreads, and 10,000 of each
  statistics function;
- 1,500 fuzzed rules through every rule helper, `evaluate`, `evalFull`, `horizons`, `replay` and the
  coin-history stops;
- the five strategies on the 1,688 events the worker builds from the 2026-12-10 production copy
  (1,687 with candles), one event at a time and as one list, with their accounts and days (1,372 rule
  trades);
- 250 random rules on those real events, and the Lab's whole optimizer search on them
  (`DEFAULT_CFG`, 3,852 rules) with its report, choice, verdict, freeze and forward check.

Then, with the port: the ported `test_sim` checks pass 64 of 64; the golden check (PROMPT § 7.2)
PASSED on the same production copy (1,351 rows and every total); and the five accounts recomputed on
that copy are byte for byte the ones the Lab's engine had stored (5 accounts, 1,372 trades, every
float), apart from the fingerprint and the signature.

**Why the golden files are not in the database.** They are the answer key of one check: does this
code produce, trade by trade, what the Lab's engine produced on the 2026-12-10 snapshot? They
verify code, never change, and nothing in the app, the tab or the API reads them. So they live with
the code as test fixtures: byte for byte as delivered, SHA-256 pinned, versioned with every engine
change, and checked before a deploy, where a mismatch can still stop it. In the database they would
be a second copy of fixed files, with its own migration, seed and trigger, in every production
backup, for data the running app never uses; the server runs the code that was checked. PROMPT § 1.3
suggested a table "so the check can be re-run at any time". It still can: from any checkout against a
production copy (`npm run db:pull-prod`, then `lab:golden`), and on the server, where the API image
holds the golden files since 2026-12-11 (`lab:check`, § 8).
The check needs that snapshot's data in any case (its 1,667 events and their candles to 08:34 UTC),
which only a production database holds.

**M030** renamed the tables to `backtest_strategy`, `backtest_account` and `backtest_trade` (with
their constraints, index, trigger, function and identity sequence), dropped the golden-file table,
and deleted E's account stored under the hash the Lab corrected (its trades cascade): the same rule
as E, a result the worker never read again, and PROMPT § 1.1 says that value must not appear
anywhere. The worker recomputes E from scratch under `2b8e0e07`.

## 13. The Lab's small fixes of 2026-12-11

The Lab recomputed the Backtest view and it matched theirs exactly for A, B, C and S; E differed only
by 3 extra signals, as they expected. They asked for six small fixes. None changes a rule, the engine or a
stored trade: `LAB_ENGINE_VERSION` and `LAB_FORWARD_VERSION` stay as they were.

1. **Since-freeze equity** (`lab-forward.ts`). The forward phase started from the equity realized at
   `frozenAt`, so a position of an earlier signal still open at the freeze was counted in neither
   part: B 3 positions, −6.06 USDT; C 2, −12.50; E 1, −1.15; none for A and S. Those are exactly the
   gaps the Lab saw. The forward phase now starts from the backtest phase's equity and ends at the
   account's equity (§ 6, "Phases"); the card shows both. The next run replaces the stored views; the
   trades do not change.
2. **Acceptance checks** (`lab:check`, `LabCheckService`, the pure `lab-check.ts` and
   `lab-test-sim.ts`, M031 `backtest_check`): checks 7.1 to 7.4 on this app's engine and database,
   recorded, and shown on the tab (§ 1, § 8). The golden files are in the API image for it.
3. **Stop label**: the orange stop line is always named, "stop now" or "last stop", also before it
   moves; the starting stop's line is "SL".
4. **First view**: 10 minutes before the entry also for an entry at the window start, and an open
   trade's view ends at its last candle (it ran 6 hours past it). A closed trade's view already ended
   6 hours after its exit.
5. **Profit by day**: an opened day is no longer held in a 420 px scroll box.
6. **Candle lag**: by design, from the Futures candle job's cadence (§ 4, "Update interval").
