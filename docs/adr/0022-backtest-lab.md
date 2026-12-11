# ADR-0022: Backtest Lab tab and paper forward test

Status: accepted, 2026-12-10. The Lab team's handoff (`vendor/backtest-lab/README_FOR_DEVELOPER_EN.txt`)
asked for a new tab showing their saved backtests and a live **paper** forward test of four frozen
strategies. Reference: [docs/backtest-lab.md](../backtest-lab.md).

## Context

- The Lab (a separate research project) tuned four Futures strategies, A, B, C and S, on the
  LBank observation data, using its own engine: `sim.js` / `opt.js`, plain JS with no packages. It
  froze each rule with a hash and a `frozenAt` time.
- The Lab wants each rule followed forward on new signals:
  - one continuous paper account per strategy from 27 Nov 2026;
  - recomputed as candles arrive;
  - with the trades from after the freeze shown on their own.
- Their hard rules:
  - paper only, and no link to trade-bot;
  - the trade logic is not re-implemented;
  - rules are never changed;
  - no look-ahead;
  - no Spot price;
  - no secret in the frontend;
  - every number labelled "paper, not confirmed", and every strategy NOT RELIABLE.
- The panel already has every input:
  - the Futures ENTRY references (`lbank-futures-quote-1`);
  - the MARKET 1-minute candles of the contract (ADR-0017), read by their own job;
  - the observation windows.

## Decision

1. **The Lab's files are vendored and pinned.**
   - `vendor/backtest-lab/` holds the delivery byte for byte, and the image copies it.
   - The worker runs `sim.js` and `opt.js` through `createRequire`, as they are.
   - SHA-256 pins cover the engine, the rules and the page.
   - Load checks cover each strategy's frozen file, hash, `frozenAt`, rule and costs.
   - On any mismatch nothing is computed or served, and the tab says why.
2. **Events from stored data only.**
   - Each observation from 27 Nov becomes one event in the shape `opt.js` expects (README § 4.2).
   - The reference is the Futures ENTRY reference, timed by its response.
   - The candles are the stored MARKET bars from the first whole minute after the start, up to the
     candle job's `synced_until`, as closed minutes on their own minute start. Missing minutes are
     never filled, and no Spot price is used.
   - A row that is not usable is counted by reason, never dropped silently.
3. **A worker with its own job and lease.**
   - `LabForwardService` checks every 20 s (`LAB_FORWARD_CRON`) with one query, and recomputes every
     strategy from scratch when its inputs change (README § 4.3).
   - It replaces a changed strategy's summary row and trade rows in one transaction (M027).
   - Results that can no longer change are remembered between runs with a fingerprint of their
     inputs. Any difference found by the 6-hourly full run is logged.
   - The update step is the candle job's cadence: 5 minutes in a window's first 6 hours, 15 minutes
     after. Fetching candles every minute for open positions would go over the V3 request budget,
     and that is left to the operator.
4. **Read-only API and tab.**
   - `GET /api/lab/forward` returns the stored view, plus the latest observed quote of each open
     position for viewing only. It also accepts `?unless=` for cheap polling.
   - `GET /api/lab/backtest/:file` serves the Lab's page and its 11 files.
   - Both routes need the new `lab:read` permission (owner, analyzer). They take the cookie session
     only: Bearer tokens get 403.
   - The tab is a React page, with hand-drawn SVG and no inline script.
5. **The Lab's page in a sandboxed same-origin iframe.**
   - The page is served with its own CSP: its inline scripts by hash, requests to this origin only,
     and its Google Fonts tags removed.
   - The dashboard's CSP now allows `frame-src 'self'`.
6. **The golden check is a command.**
   - `lab:golden` rebuilds the README § 6.2 snapshot from rows stored by the snapshot time, and
     compares every trade row.
   - It also checks that the worker's one-event-at-a-time evaluation equals README § 4.3's single
     call.
   - It prints the differing event ids.

## Consequences

- **Nothing in the pipeline changes.** No rule, star, signal, observation row or LBank request
  changes, and the worker writes only its two tables. Turning it off takes `LAB_FORWARD_ENABLED=false`;
  dropping it takes M027's `down`.
- **Freshness is bounded by the candle job.** A closed minute appears within about 5 minutes (15
  minutes later in a window). The tab says so, and shows the latest observed quote between candles,
  marked "view only".
- **The Lab's page is trusted code.** It runs on the dashboard's origin with the viewer's session.
  It was read before it was pinned: it makes GET requests to this origin only, and it never touches
  the parent page. A new version needs the same reading before its pin changes.
- **Questions for the Lab team** are in docs/backtest-lab.md § 9: `api.js` minute alignment, the
  Spot-status skip, the first candle's open, and B's margin. Until they answer, the worker follows
  the README, and the Lab's own conventions where the golden check needs them.
- **Not done:** a faster candle cadence for open positions. The full README § 6.2 check passed on
  2026-12-10 (see the addendum).

## Addendum 2026-12-10 (later): Strategy E

The Lab sent a fifth strategy the same day (`vendor/backtest-lab/README_STRATEGY_E_EN.txt`): E, a
long rule with 2 stars or more, frozen at 2026-12-10 15:38:33 UTC (its stated hash was corrected by
the Lab on 2026-12-11 to `2b8e0e07`, see the next addendum). It was found by
a fresh search on the same 14 days and failed the Lab's hidden-block test. It is shown only to see,
on new signals, whether it does better or worse than A.

- **Same path as A to S.** Its rule file (`rules/strategy_E.json`, same format) is read after
  `strategies_4.json`, and its frozen file, golden files, updated page and `opt_v6e.json` are pinned
  like the others. The engine, the event build, the account and the view are unchanged, so
  `LAB_FORWARD_VERSION` stays `lab-forward-1`.
- **M028** adds `'E'` to the strategy key check. The next run computes E's whole account from stored
  data. The new pins change the engine fingerprint, so that run also rewrites A to S with the same
  numbers.
- **The frozen hash does not reproduce.** `frozen_e.json`'s content hashes to `2b8e0e07` with the
  method that reproduces the other four files' hashes, and its text is worded by hand. Its rule is
  the same in all three of the Lab's files, and E's partial golden check matches. So E runs under
  its stated hash, through an exception that names this file and both hashes (its bytes are pinned).
  It is flagged `hashVerified: false` (the API field is additive), and the question is with the Lab
  (docs/backtest-lab.md § 9). Any other unverifiable frozen file is still refused.
- **Checks on the 2026-12-03 copy:** the partial golden check matches 123 of 123 of E's closed trades
  row by row, with both event builders, and A to S are unchanged (413 of 413 in all). A second run
  replaces nothing.
- **Full § 6.2 check, 2026-12-10:** PASSED on a production copy of 2026-12-10 20:40 UTC, for all five
  strategies and with both event builders. All 1,667 events are usable, all 1,351 rows are equal,
  and every total is equal (E: 366 rule trades, 340 taken, +275.39 USDT). One fix was needed: the
  default cut is now the minutes before 08:34 (the snapshot's newest candle minute is 08:33, as the
  Lab's saved reports say). With minutes before 08:35, the one trade still open (T) was marked a
  minute later than the Lab marked it.

## Addendum 2026-12-11: native tab, the Lab's data in the database

The Lab's second handoff (`docs/backtest-lab/PROMPT_EN.txt`) replaces the 12-10 handoff and the E
add-on. Decisions:

- **No embedded page** (PROMPT § 7.6). The Lab's page, its JSON files, `GET /api/lab/backtest/:file`,
  its own CSP and the token field are removed, and the dashboard's CSP is back to
  `frame-src https://www.tradingview-widget.com` only. Point 5 above no longer applies.
- **Two views with the same features**: Backtest (signals up to each `frozenAt`) and Forward (after
  it), on the same continuous account. The API adds `backtest` metrics and `daysByPhase` per
  strategy, `id` / `text` / `costs` per strategy, and `rMult` / `leverage` per trade, and
  `stopMoves` per open position; no field was renamed or removed.
- **A native trade chart** (PROMPT § 5.8): `GET /api/lab/trades/:strategy/:eventId/chart` returns
  the stored trade, its engine detail (now with `stopPath`, `tpCount`, `tpHits`, `rMult`, `riskPct`)
  and the event's closed candles; the dashboard draws it as SVG. This changes what is stored per
  trade, so `LAB_FORWARD_VERSION` is `lab-forward-2`.
- **The Lab's data in the database** (M029): `lab_strategy` (the five strategies from
  `data/strategies_5.json`) and `lab_golden` (the golden files), both read-only by trigger and filled
  insert-only from pinned files. The worker and the views read the strategies from `lab_strategy`
  only, checked against the original frozen files each time; the golden check reads `lab_golden`.
- **E's hash is `2b8e0e07`** (the Lab's correction, which its frozen file's content reproduces). The
  exception for an unverified hash is removed: every hash verifies, every strategy is
  `hashVerified: true`, and an unverifiable one is refused. The rule and `frozenAt` of E did not
  change, so its results do not change.
- **Removed from the delivery**: `engine/api.js` (and `lab:golden --lab-adapter`), the panel files
  and the two READMEs. The rules, texts and freeze times of A, B, C and S are byte-for-byte the same.
- **Retention** (PROMPT § 1.4): checked, nothing deletes the Lab's inputs; no setting changed
  (docs/backtest-lab.md § 2).
- **Interval** (PROMPT § 4): unchanged, a 20 s check that recomputes when the candle job stores new
  candles (every 5 minutes in a window's first 6 hours, 15 after); faster candles are the operator's
  decision (V3 budget).
- **Checks, 2026-12-11:** `test_sim` 64 / 0; the full § 7.2 golden check PASSED again on the
  2026-12-10 production copy, reading the golden files from `lab_golden` (1,351 of 1,351 rows, all
  totals); two `lab:run` give identical results.

## Addendum 2026-12-11 (later): part of the app's own flow

The operator asked for the Lab to be part of this project rather than a separate vendored folder:
its events, signals and Futures data are all in this database already. Decisions (they replace
point 1 above and the `lab_golden` part of the addendum before):

- **The engine is TypeScript** (`src/modules/backtest-lab/engine/sim.ts`, `opt.ts`): the Lab's
  `sim.js` and `opt.js` ported line for line, with the same floating-point steps; `test_sim.js` is
  ported check for check (`engine/sim.spec.ts`). PROMPT § 0 allows a port "if the golden check
  matches row by row before anything is shown". Before anything was shown: 377,320 side-by-side
  comparisons with the Lab's files gave 0 differences (fuzzed inputs, every real event of the
  2026-12-10 production copy, the Lab's whole optimizer search on it), the golden check PASSED with
  the port (1,351 of 1,351 rows, all totals), and the five recomputed accounts equal the stored
  ones byte for byte. `LAB_ENGINE_VERSION` (`lab-engine-ts-1`) and the SHA-256 of the files it was
  ported from (`LAB_ENGINE_PORTED_FROM`) are the engine's fingerprint; any change to `engine/` is a
  new version and a new golden check.
- **The strategies are code** (`strategies.ts`): the five entries of `strategies_5.json` and the
  original frozen files, every value and key order as delivered, without each frozen file's own
  `hash` field (not hashed; E's held the corrected-away value). The code is the seed of the
  read-only `backtest_strategy` table, which the app still reads them from (PROMPT § 1.1), each row
  checked against its frozen file.
- **The golden files stay files**, byte for byte, as test fixtures (`test/fixtures/backtest-lab/golden/`),
  not a table: they are the answer key that verifies the engine code against one fixed snapshot,
  nothing in the app reads them, and they never change. The check runs from a checkout against a
  production copy (or with `--golden DIR`), before a deploy. This departs from PROMPT § 1.3's
  "store them in a table"; its purpose, re-running the check at any time, is kept
  (docs/backtest-lab.md § 12).
- **Own tables** (M030): `lab_strategy` → `backtest_strategy`, `lab_forward_strategy` →
  `backtest_account`, `lab_forward_trade` → `backtest_trade`, with their constraints, index, trigger,
  function and sequence; `lab_golden` dropped; E's account stored under the corrected-away hash
  deleted (its trades cascade), since PROMPT § 1.1 says that value must not appear anywhere.
- **`vendor/backtest-lab/` is gone** (and the image no longer copies it). The handoff itself is kept
  as `docs/backtest-lab/PROMPT_EN.txt`; the delivered JS files stay in the repository's history.
- Unchanged: paper only, no rule change, the events, the worker, `LAB_FORWARD_VERSION`
  (`lab-forward-2`), the routes and their field names (the view's `engine` block gains `version`).

## Addendum 2026-12-11 (latest): the Lab's small fixes

The Lab checked the tab against their own recomputation (the Backtest view matched) and asked for six
small fixes that change no rule, engine code or stored trade (docs/backtest-lab.md § 13):

- **The forward phase starts from the backtest phase's equity**, not from the equity realized at
  `frozenAt`. Positions of earlier signals still open at the freeze were counted in neither phase
  (B −6.06, C −12.50, E −1.15 USDT); now `forward.equityUsdt` equals the whole account's equity at
  the same run. A display fix: the trades, the engine and `LAB_FORWARD_VERSION` are unchanged; the
  worker replaces the stored views on its next run because their signature changed.
- **`lab:check`** runs PROMPT § 7.1–7.4 on this app's engine and database: the ported `test_sim`
  (`lab-test-sim.ts`, shared with `engine/sim.spec.ts`), the golden check, the worker's whole
  computation twice in a row, and the look-ahead check (every OPEN trade's last closed candle removed
  in memory). Each run is recorded in **`backtest_check`** (M031, insert-only by trigger, `passed` =
  the four together by constraint); `GET /api/lab/forward` gains `acceptance` (the latest run) and the
  tab shows it with its report.
- **The API image holds the golden files** (`test/fixtures/backtest-lab/golden/`), so the check runs
  on the server after a deploy. This replaces "the check runs from a checkout" above; the files are
  still the engine's answer key, byte for byte and pinned, not a table.
- The trade chart always names the orange stop line and starts 10 minutes before every entry; an
  open trade's first view ends at its last candle; an opened day of Profit by day is full height.
