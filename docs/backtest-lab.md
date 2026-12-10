# Backtest Lab: saved backtests and the paper forward test

Added 2026-12-10 from the Lab team's handoff (`vendor/backtest-lab/README_FOR_DEVELOPER_EN.txt`,
"Backtest Lab: new tab on predict.jahantalab.com") and, the same day, its Strategy E add-on
(`vendor/backtest-lab/README_STRATEGY_E_EN.txt`). Decision record:
[ADR-0022](adr/0022-backtest-lab.md).

**Paper only.** There is no order, no exchange key, no order-placement code and no link to
trade-bot. Every number is a paper result: not confirmed, not advice. All five strategies (A, B, C,
S and E) are **NOT RELIABLE**. They were chosen on 14 days (27 Nov to 10 Dec 2026), and those days
contain one big market fall (3–5 Dec). E was found later by a fresh search on the same days and
failed the Lab's hidden-block test; it is there only to show, on new signals, whether it does better
or worse than A.

## 1. The tab

The **Backtest Lab** page is in the Screen group of the sidebar. It needs permission `lab:read`,
which owners and analyzers have. It has two tabs:

- **Forward test (paper)** shows the five frozen strategies A, B, C, S and E. Each has ONE continuous
  1000 USDT account that starts at the first usable signal (27 Nov 2026) and is never reset at the
  strategy's freeze. For each strategy the tab shows:
  - a card with the numbers for the whole period, and the same numbers "since freeze";
  - a sortable comparison table of the five;
  - the rule text and the skips, by reason;
  - the open positions, live;
  - the equity curve, with a line where the rule was frozen;
  - profit by the Iran date of entry;
  - every trade, newest first, with OPEN marked and a backtest or forward tag.
- **Backtest results** shows the Lab's own page (`panel/Backtest_Lab.html`) and its saved results as
  delivered, in a sandboxed iframe (§ 7).

Times are shown in Iran time (UTC+3:30) and stored in UTC.

## 2. Files (`vendor/backtest-lab/`)

| Folder    | Contents                                                                                                                                                                                 | Checked                                                      |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `engine/` | `sim.js` and `opt.js` (the trade logic, used as they are); `api.js` (used only by the golden check's `--lab-adapter`); `test_sim.js`. `package.json` marks them as CommonJS.             | SHA-256 pins in `lab.constants.ts`                           |
| `rules/`  | `strategies_4.json` (A, B, C, S) and `strategy_E.json` (the add-on, same format; read after it, `LAB_RULE_FILES`), and the five `original_frozen_files/frozen_v6*.json`, `frozen_e.json` | SHA-256 pins, plus the load checks below                     |
| `golden/` | `snapshot_event_ids.txt` (1,667 ids), `golden_trades_{A,B,C,S,E}.csv`, `golden_summary.json` and `golden_summary_E.json`                                                                 | read only by `lab:golden`                                    |
| `panel/`  | `Backtest_Lab.html` (the add-on's version, which also shows E) and its 11 JSON files (with `opt_v6e.json`)                                                                               | SHA-256 pins in `lab-panel.ts`; a changed file is not served |

`loadLabEngine()` refuses to run, and the tab says why, unless every pinned file matches. Each
strategy must also pass these checks:

- the hash of its frozen file verifies (or the file is the one acknowledged below) and equals the
  entry's `hash`;
- its `frozenAt` is the frozen file's;
- its rule equals the frozen rule for its side;
- its costs equal README § 3;
- it has no coin-history stop (`dyn`) and no `prior` selection. Both would need data the worker does
  not build;
- its margin is greater than 0.

`test_sim.js` must print `passes 64 fails 0`, and a unit spec runs it.

**E's frozen file.** `frozen_e.json` states hash `98941b78`.

- For the other four frozen files, `Opt.hash` of the fields other than `kind`, `frozenAt`, `hash`,
  `note`, `label` and `replaces` gives exactly their stated hash. For `frozen_e.json` it gives
  `2b8e0e07`.
- Its `text` is worded by hand, while the other frozen files carry the engine's `Opt.ruleText`. It
  may have been reworded after the hash was taken, but no variant tried gives `98941b78`.
- Its rule is the same as in `strategy_E.json` and in the Lab's saved report (`opt_v6e.json`, whose
  `frozenHash` is `98941b78`). E's partial golden check matches row by row (§ 8).

So the worker accepts the file under its stated hash, only as delivered:

- `LAB_HASH_NOT_REPRODUCED` names the file with both hashes, and its bytes are pinned;
- the API marks E with `hashVerified: false`, and the tab shows "hash not verified" until the Lab
  answers (§ 9);
- any other frozen file whose hash does not verify is refused.

## 3. Events (README § 4.1–4.2)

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

Each event has the shape `opt.js` expects:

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
- `o` is the close of the previous traded minute. For the first candle it is the candle's own close.
  This is how the Lab's `api.js` builds it.
- `h` and `l` include `o` and `c`.
- No Spot price is ever used.

## 4. The worker (README § 4.3–4.4)

`LabForwardService` has its own job (`LAB_FORWARD_CRON`, every 20 s by default) and its own lease
(`lab-forward`). Each run goes like this:

1. One query reads every event's inputs: the row from § 3, the reference and `synced_until`. If
   nothing changed and the stored results are the ones the worker wrote, the run ends here.
2. Otherwise the worker recomputes every strategy **from scratch**:
   - for each usable event and strategy, it calls
     `Opt.evaluate(rule, [event], {prior: Opt.priorCounts(events)}, COSTS, {futSrc: 'candles'}, 0)`;
   - it sorts the trades of all events by start and id, and passes them to
     `Opt.account(Opt.packTrades(trades), {capital: 1000, marginAmt: rule.margin, maxOpen: rule.maxOpen})`.

   Evaluating one event at a time gives exactly the trades of README § 4.3's single call. The golden
   check verifies this for every strategy.

3. A strategy whose result changed has its summary row and all its trade rows replaced in one
   transaction. A strategy whose result did not change only gets a new `checked_at`.

**Costs** (README § 3): fee 0.1 % per side, slippage 0.05 % per side, funding 0, maintenance margin
0.5 %, `gapFill` true.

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

README § 4.4 asks which interval was chosen, and why.

- The worker **checks every 20 s**. Each check is one indexed query, and no candle is read when
  nothing changed. The worker recomputes as soon as its inputs change.
- Its inputs change when the Futures candle job (`LBANK_FUTURES_CANDLE_CRON`, ADR-0017) stores new
  bars, through the last closed minute LBank served. The job runs:
  - **every 5 minutes during a window's first 6 hours**. That covers all of A's, B's and E's 4-hour
    trades and the first half of C's and S's 12-hour trades;
  - **every 15 minutes after that**.

  So a closed candle reaches the tab within about 5 minutes (15 minutes later in a window). Every
  minute in between is evaluated; none is skipped.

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

## 5. Storage (M027, M028)

**`lab_forward_strategy`** has one row per strategy and rules hash, with:

- the name, `frozen_at` and the forward version (`lab-forward-1`);
- the SHA-256 of the engine files and the result signature;
- equity, net, open positions and skips;
- the assembled view: whole and forward metrics, the curve and the days;
- events checked and usable, and `data_through`;
- `computed_at` (the last change) and `checked_at` (the last run).

**`lab_forward_trade`** has one row per rule trade, whether the account took it or skipped it, with:

- the observation, symbol, side and phase;
- the entry and exit time and price;
- the last closed candle used (`mark_*`);
- the reason and the status (OPEN or CLOSED);
- the return on margin (%), worst case and liquidated;
- taken or the skip reason;
- the margin and the result (USDT);
- the gap minutes and missing minutes;
- the engine's detail: legs, targets, stop and liquidation.

These results are derived: when they change they are replaced as a whole, never edited. A new rule,
with a new hash, gets its own rows, and old results stay as they were.

M028 adds `'E'` to the strategy key check (`lab_forward_strategy_key`). It changes no row: the next
run stores E's whole account from stored data, like the others.

## 6. API

### `GET /api/lab/forward`

Returns the whole view. It needs `lab:read` and a cookie session; a Bearer token gets 403.

With `?unless=<sig>`, when nothing changed, it answers `{unchanged: true, sig, now, lastRun,
dataThrough, live}`. `live` holds the latest observed quotes of the open positions. The tab polls
this way every 30 s.

The field names are stable, because the Lab may read them:

| Level                        | Fields                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Top                          | `version`, `paperOnly`, `reliable`, `banner`, `limits`, `sig`, `now`, `lastRun`, `dataThrough`, `firstSignalAt`, `capitalUsdt`, `costs`, `displayUtcOffsetMinutes`, `dataGapMinutes`, `worker`, `engine`, `strategies[]`                                                                                                                       |
| Strategy                     | `key`, `name`, `label`, `reliable`, `hash`, `hashVerified`, `frozenAt`, `ruleText`, `side`, `leverage`, `marginUsdt`, `maxOpen`, `holdHours`, `entryDelayMinutes`, `state`, `computedAt`, `lastRun`, `dataThrough`, `eventsChecked`, `eventsUsable`, `whole`, `forward` (plus `since`), `curve`, `curveOpenTail`, `days`, `open[]`, `trades[]` |
| Metrics (`whole`, `forward`) | `capitalUsdt`, `equityUsdt`, `netUsdt`, `netPct`, `realizedUsdt`, `unrealizedUsdt`, `ruleTrades`, `positions`, `closed`, `open`, `wins`, `winPct`, `maxDrawdownUsdt`, `maxDrawdownPct`, `worstCase`, `liquidated`, `dataGaps`, `skips` (`events`, `engine`, `filtered`, `unknown`, `account`)                                                  |
| Trade                        | `eventId`, `symbol`, `cmcId`, `stars`, `side`, `phase`, `eventStart`, `entryAt`, `entryPrice`, `exitAt`, `exitPrice`, `markAt`, `markPrice`, `reason`, `status`, `retPct`, `taken`, `skipReason`, `marginUsdt`, `resultUsdt`, `worstCase`, `liquidated`, `gapMinutes`, `missingMinutes`, `dataGap`                                             |
| Open position                | the trade fields, plus `currentPrice`, `currentAt`, `unrealizedPct`, `unrealizedUsdt`, `stop`, `targets`, `liquidationPrice`, `timeExitAt`, `timeLeftMs`, `minutesSinceMark`, `dataGapNow`, `latestQuote`                                                                                                                                      |

**Since freeze.** The forward numbers start from the account's realized equity at `frozenAt`, and
count only the trades whose event started after `frozenAt`.

`hashVerified` was added with E. It is false when the Lab's frozen file does not reproduce `hash`
(§ 2). No other field changed.

### `GET /api/lab/backtest/:file`

Serves the 12 panel files and nothing else; any other name answers 404. It needs `lab:read`.

## 7. The Lab's page (Backtest results tab)

**Iframe.** The page is in an iframe with `sandbox="allow-scripts allow-same-origin allow-downloads
allow-modals"`:

- the page saves its exports as downloads;
- it asks for one confirmation with `confirm()`;
- it loads its JSON files from the same origin.

**Page CSP.** The API serves the page with its own CSP:

- its 6 inline scripts are allowed by hash, and styles inline;
- requests go to this origin only;
- `frame-ancestors 'self'`;
- its three Google Fonts tags are left out, so it uses system fonts and contacts no third party.

The JSON files carry `frame-ancestors 'none'`.

**Session and token.** The page runs on the dashboard's origin, with the viewer's session. It is
pinned, and it was read before it was pinned:

- it requests only its own JSON files;
- its optional Data section can also send GET requests with a personal API token the viewer types
  (`credentials: 'omit'`), to this origin only.

That section remembers the token in this origin's localStorage (`cp_bt_token`) unless "remember" is
unticked. Untick it, or do not use the section: the saved results need no token.

**Dashboard CSP.** The dashboard's pages allow `frame-src 'self'` (`front/nginx/`). When the API runs
on a different origin from the dashboard (`API_BASE_URL`), the browser cannot frame the page, and the
tab shows a link instead.

## 8. Acceptance (README § 6) and commands

| Check          | How                                                                                                                                                                                                                                                                                      | Status on 2026-12-10                                                                                                                                                                                                                                                                                                                                                   |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 6.1 `test_sim` | `node vendor/backtest-lab/engine/test_sim.js`, also run by `engine.spec.ts`                                                                                                                                                                                                              | `passes 64 fails 0`                                                                                                                                                                                                                                                                                                                                                    |
| 6.2 golden     | `npm run cli -- lab:golden`. Defaults: minutes before 2026-12-10 08:34 UTC (the snapshot's newest candle minute is 08:33, as the Lab's saved reports say), stored by 08:40 UTC. It prints the differing event ids. E is checked the same way, on the same ids, against its add-on files. | **PASSED** on the production copy of 2026-12-10 20:40 UTC: all 1,667 events usable; every row equal (A 183, B 410, C 183, S 209, E 366: 1,351 rows) and every total equal (A 183 / 181 / +240.88, B 410 / 401 / +107.86, C 183 / 129 / +1143.06, S 209 / 126 / +785.17, E 366 / 340 / +275.39), with both event builders. A later store-time cut gives the same result |
| 6.3 idempotent | e2e (`test/backtest-lab.e2e-spec.ts`), and two `lab:run` on the 12-03 and 12-10 copies                                                                                                                                                                                                   | passes: the second run replaces nothing                                                                                                                                                                                                                                                                                                                                |
| 6.4 one candle | e2e: delete the last closed candle of an OPEN trade, then put it back                                                                                                                                                                                                                    | passes: only that trade's last minute changes, and putting the candle back restores it                                                                                                                                                                                                                                                                                 |
| 6.5 continuity | e2e and unit specs                                                                                                                                                                                                                                                                       | passes: one account from 27 Nov, the freeze marked, never reset                                                                                                                                                                                                                                                                                                        |

Commands:

- `lab:status` shows the engine check, the worker, and each strategy's state with its whole and
  forward numbers.
- `lab:run` runs one full run now, under the lease.
- `lab:golden [--before ISO] [--stored-by ISO] [--ids FILE] [--golden DIR] [--partial]
[--lab-adapter] [--json]` runs the README § 6.2 check:
  - `--partial` is for an older copy of the data. It compares only the trades that closed before the
    copy's candles end, and skips the totals.
  - `--lab-adapter` builds the events with the Lab's own `api.js` instead of the worker's
    minute-aligned builder.

## 9. Open questions for the Lab team

1. **`api.js` and missing minutes.** `toEvent` reads `highs` / `lows` / `closes` by minute index. The
   research API leaves out minutes that have no candle, so after such a minute every later candle
   gets the next minute's values. The worker keeps each candle on its own minute. On the data so far
   both builders give the same trades.
2. **Usable events.** The page's own loader leaves out events by their Spot status. README § 4.1
   defines a usable event by Futures alone, and the golden ids include events whose Spot is
   `DATA_UNAVAILABLE`. The worker follows the README.
3. **Entry price for the first candle (A, C, S, E).** The first candle's open is its own close, as
   `api.js` builds it. So when no traded minute comes before the entry candle inside the window, a
   1-minute-delay entry:
   - is priced at the end of its minute, while it is timed at the start;
   - still counts that minute's high and low for the stop and the targets.

   This happened to 1 of 66 trades for A and C, 1 of 132 for E and 0 of 56 for S, on the 12-03 copy. The worker
   keeps the Lab's convention, because the golden check needs it. A change would be a new rule
   version.

4. **Strategy B's margin.** B's `account.riskPerTradeUsdt` is 5, but `rule.margin` is 10. README § 4.3
   passes `rule.margin`, and so does the worker.
5. **E's frozen hash.** `frozen_e.json` does not reproduce its stated hash `98941b78`; its content
   gives `2b8e0e07` (§ 2). Which content was hashed? If only the text was reworded afterwards, a copy
   with the original text would settle it. If the rule itself differs, E is a new version with a new
   hash. Until the Lab answers, E runs as delivered and is marked "hash not verified".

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

- **A new delivery from the Lab** (engine, rules or page): replace the files, update the SHA-256
  pins (`lab.constants.ts`, `lab-panel.ts`) and run the checks in § 8.
- **A changed rule** is a new version, with a new hash and a new `frozenAt`. It gets its own rows,
  and the old results stay as they were.
- **A new strategy** (as E was):
  - its rule file goes in `LAB_RULE_FILES` and its frozen file in `LAB_FROZEN_FILES`, both pinned;
  - its key goes in `LAB_STRATEGY_KEYS` and, through a migration (as M028 did), in the
    `lab_forward_strategy_key` check;
  - its golden files go in `golden/` (`LAB_GOLDEN_SUMMARY_FILES`), and its panel files in
    `LAB_PANEL_FILES` with their pins.

  The next run computes its whole account from stored data. A new pinned file changes the engine
  fingerprint, so that run also rewrites every other strategy's rows, with the same numbers.

- **A change to how events are built or stored** bumps `LAB_FORWARD_VERSION` and this document.
