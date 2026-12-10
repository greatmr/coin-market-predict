BACKTEST LAB: NEW TAB ON predict.jahantalab.com
Backtest results + live PAPER forward test of 4 strategies (A, B, C, S)
Date: 2026-12-10. Written so you (or Claude, if you build it with Claude) can implement it without guessing.

====================================================================================================
0. HARD RULES (please read first; give this section to Claude as-is)
====================================================================================================
- PAPER ONLY. No real orders, no exchange keys, no order-placement code anywhere in this tab or its worker.
  It is NOT part of your trade-bot; do not connect the two.
- Do NOT re-implement the trade logic. Use engine/sim.js and engine/opt.js as they are (plain JS, no
  packages; they run in Node and in the browser). If you must port them, the golden check (section 6) must
  match row by row before anything is shown.
- Do NOT change any rule in rules/strategies_4.json. A changed rule is a new version with a new hash and a
  new start date; old results stay as they were.
- No look-ahead:
  - an entry is only at or after observation_start;
  - never use detected_at / crawl time;
  - an open position uses only 1-minute candles that have already closed.
- Spot and Futures stay separate. These 4 strategies use Futures data only; never fill a Futures gap
  with Spot prices.
- No token or secret in any frontend file, JSON, log or commit.
- Every number shown is labelled "paper, not confirmed". All 4 strategies are marked NOT RELIABLE. They
  were chosen on 14 days (27 Nov to 10 Dec 2026) that contain one big market fall (3-5 Dec). The forward
  test exists to see whether they hold on new signals.

====================================================================================================
1. WHAT IS IN THIS FOLDER
====================================================================================================
  panel/      Backtest_Lab.html (our full Lab page, one self-contained file) plus the JSON files it loads
              from the same folder: opt_v6.json, opt_v6b.json, opt_v6c.json, opt_v6s.json = saved
              backtest results of A, B, C, S; buy_*.json, hist_*.json = older research views.
              No token inside.
  rules/      strategies_4.json = the 4 frozen rules (rule, hash, frozenAt, account, cost assumptions).
              original_frozen_files/ = as we saved them. For A, use only the "long" entry of
              frozen_v6.json; its old short entry is retired and replaced by S.
  engine/     sim.js (trade simulator), opt.js (rules, filters, account), api.js (our adapter "toEvent"
              from the Research API answer to the event shape below), test_sim.js.
              "node test_sim.js" must print "passes 64 fails 0".
  golden/     Reference results on our snapshot of 2026-12-10 08:34 UTC (1,667 usable signals):
              golden_summary.json, golden_trades_A.csv / _B / _C / _S (one row per trade),
              snapshot_event_ids.txt.

====================================================================================================
2. WHAT TO BUILD
====================================================================================================
A new, separate tab in the predict.jahantalab.com panel, named "Backtest Lab", behind the panel login.
It has three parts.

  2.1 Backtest (results so far)
      Recommended: show panel/Backtest_Lab.html inside the tab (same origin, for example in an iframe or
      a static route). It shows the saved results of A, B, C, S from the opt_v6*.json files with no token
      and no API call. This gives exactly our numbers, with nothing re-implemented. The page's "Data"
      section can also load live data with a Research API Bearer token. If you do not want that inside
      the panel, it is fine to leave it unused.

  2.2 Forward paper test (new signals only): a server worker (section 4) plus a read-only endpoint
      (section 5).

  2.3 Forward view in the tab (section 5): ONE continuous account per strategy (backtest + forward), with
      the freeze moment marked and the after-freeze numbers also shown on their own.

====================================================================================================
3. THE 4 STRATEGIES (exact rules in rules/strategies_4.json)
====================================================================================================
  A  Long 10x, margin 10 USDT. 3 stars or more. Entry 1 minute after start, and only if the entry price
     is BELOW the Futures reference. SL 5%, TP 20%, trailing 5% after +10%, time exit 4 h.
     hash 1dc563ed, frozenAt 2026-12-08T12:58:34.633Z
  B  Long 5x, margin 10 USDT. 3 stars or more. Instant entry at the Futures reference price. SL 10%,
     TPs at 10/20/30/40% (25% each), trailing 10% after +20%, time exit 4 h.
     hash 0b76e18d, frozenAt 2026-12-08T14:03:51.308Z
  C  Long 10x, margin 55 USDT, at most 10 open. 3 stars or more. Entry 1 minute after start, and only if
     the entry price is BELOW the Futures reference. SL 5%, TP 15%, trailing 5% after +10%, time exit 12 h.
     hash 8b8b234e, frozenAt 2026-12-08T15:18:18.309Z
  S  SHORT 10x, margin 55 USDT, at most 10 open. 3 stars or more. Entry 1 minute after start, and only if
     the entry price is ABOVE the Futures reference. SL 6%, TPs at 12/18/24% (40/30/30%), break-even
     after 3%, trailing 10% after +20%, time exit 12 h.
     hash 63bc88a2, frozenAt 2026-12-10T09:44:45.783Z

  Costs (our assumptions, not exchange data):
  - fee 0.1% per side;
  - slippage 0.05% per side;
  - funding 0;
  - maintenance margin 0.5%. This puts isolated liquidation at about 9.5% at 10x and 19.5% at 5x.

  ONE CONTINUOUS ACCOUNT per strategy (owner decision): each strategy has one paper account of 1000 USDT
  that starts at the FIRST usable signal of the data (27 Nov 2026), exactly as in the backtest. New
  trades continue this same account; do NOT start a new 1000 USDT at the freeze. Open positions and locked
  margin carry over across the freeze moment as normal.

====================================================================================================
4. FORWARD WORKER (server side)
====================================================================================================
4.1 Which signals count
    - ALL usable events from the first signal (27 Nov 2026) up to now, backtest period and forward period
      together. Nothing is cut at the freeze, so there is no gap between our snapshot (10 Dec 08:34 UTC)
      and the day the tab goes live: the worker fills it from your DB.
    - Mark each trade with a phase: "backtest" if its event start is at or before the strategy's
      frozenAt, "forward" if it is after. The phase changes nothing in the calculation; it is for
      display only.
    - Usable event = it has Futures 1-minute candles AND a Futures reference price > 0. Others are
      skipped; count the skips by reason.
    - Every event (each star signal) is its own signal, also when a coin has several overlapping events.
      The account (4.4) allows one open position per coin, so a repeat signal of a coin with an open
      position is skipped as SAME_COIN.

4.2 Event object for the engine (the shape sim.js expects; times in UTC epoch ms, prices as Numbers,
    never strings):
    {
      id:     event id (string),
      sym:    symbol, e.g. "CASHCAT",
      cmc:    CoinMarketCap id (string); this identifies "same coin",
      stars:  1..3,
      start:  observation_start (window.start), ms,
      end:    start + 168 h, ms,
      atSignal: { points: <signal points or null> },
      fut: {
        ref: { t: <receipt time of the first valid lastPrice requested at/after start>, p: <that price> },
        status: Futures status (ACTIVE / CLOSED / ...),
        candles: { n, dur: 60000, t: [...], o: [...], h: [...], l: [...], c: [...] },
        quotes: null
      },
      spot: null
    }
    Candle rules:
    - t = the START of the minute (UTC ms).
    - Sorted ascending; one candle per minute that really traded.
    - Do NOT invent candles for missing minutes, and do NOT fill them from Spot.
    - Only CLOSED minutes: never include the current, still-forming minute.
    - Typed arrays (Float64Array) or plain arrays both work.
    api.js toEvent shows how we build this from the Research API answer; with your DB you can build it
    directly.

4.3 Run
      const Sim = require('./sim.js'), Opt = require('./opt.js');
      const COSTS = { mmrPct: 0.5, feePct: 0.1, slipPct: 0.05, fundPct8h: 0, gapFill: true };
      const res  = Opt.evaluate(rule, events, { prior: Opt.priorCounts(events) }, COSTS,
                                { futSrc: 'candles' }, 0);
      const acct = Opt.account(Opt.packTrades(res.trades),
                               { capital: 1000, marginAmt: rule.margin, maxOpen: rule.maxOpen });
    - events = ALL usable events (from 27 Nov 2026), sorted by start, then by id.
    - res.trades has one row per entered trade. status 'OPEN' = not finished yet; it uses only the
      candles given.
    - acct.positions = the trades the account actually took. acct.skipped counts MAX_OPEN, SAME_COIN and
      NO_MARGIN. acct.netPnl and acct.endEquity give the result in USDT.
    - Margin is locked while a position is open. A signal is skipped as NO_MARGIN when cash minus locked
      margin is below the margin. Cash changes only when a position closes.

4.4 Make it simple and safe (recommended):
    - Update speed: as fast as possible without loading the server. Please (or your Claude) check the
      server and pick the shortest safe interval. Our target:
      - recompute right after each 1-minute Futures candle closes and is stored, for example triggered
        by the candle insert, or by a timer a few seconds after each minute;
      - 1 minute is the fastest meaningful step, because the engine decides on closed 1-minute candles.
      - Load should be tiny: tens of events per day, and only strategies with open positions or new
        signals need a recompute. If a full recompute every minute is still too heavy, recompute only
        the strategies with OPEN positions or new events every minute and the rest less often.
      - Please tell us which interval you chose, and why.
    - Each run recomputes each strategy FROM SCRATCH over all events (from 27 Nov 2026), then replaces its
      stored results in one transaction. This avoids double counting, order problems and lost updates.
    - Store per trade:
      - strategy, hash, event_id, symbol, side;
      - entry time and price, exit time and price;
      - exit reason (t.reason), retPct on margin, USDT result, worstCase flag;
      - status (OPEN / CLOSED), taken-or-skipped, skip reason.
    - Store per strategy: equity, net, open count, skips, last run time, data-through time.
    - A trade is final once it exits, at the latest at its time exit plus the entry delay (4 h for A and
      B, 12 h for C and S). Until then it is OPEN.
    - If candles are missing for more than 30 minutes inside an open trade, show "data gap" on that trade.
      Do not hide it.

4.5 Fill rules, all already inside sim.js (do not change them):
    - Entry "1 min after start" = the OPEN of the first candle whose minute starts at or after
      start + 1 min.
    - Entry "instant" (B) = the reference price at its receipt time.
    - Stop and liquidation fill at their level, or at the minute's OPEN if the price gapped through.
    - Targets fill at their level.
    - Stop and target in the same minute = the stop first; the trade is flagged worstCase. Count and show
      these.
    - Trailing and break-even move from the next minute.
    - Time exit fills at the open of the minute that reaches the hold time.

====================================================================================================
5. ENDPOINT AND FORWARD VIEW
====================================================================================================
5.1 GET /api/lab/forward (read-only, behind the panel login). It returns per strategy:
    - name, hash, frozenAt, rule text;
    - the same numbers twice: for the whole continuous account, and for the forward phase only;
    - capital, equity, net USDT and net %;
    - trades, win %, max drawdown (USDT and %), worstCase count, open positions, skips by reason;
    - the trade rows;
    - lastRun and dataThrough.
    Please keep the field names stable. We may read this endpoint from our Lab later.

5.2 The view in the tab (English UI, simple):
    - A banner: "Paper trading only - not confirmed - not advice. Futures 1-minute candles; same-minute
      stop/target counted as stop first."
    - One card per strategy (A, B, C, S): equity, net USDT and %, trades, win %, drawdown, open now,
      worstCase. Show the whole account, and under it the forward phase alone: "since freeze <frozenAt>"
      with its trades and USDT result.
    - A table comparing all 4, with sortable columns.
    - Per strategy:
      - trades table: newest first, symbol, side, entry and exit time and price, reason, result in % and
        USDT, OPEN marked;
      - profit by day: grouped by the Iran date (UTC+3:30) of the ENTRY, with USDT and % of starting
        capital;
      - equity curve.
    - Open positions, live: for each one show
      - the current price, unrealized result in % and USDT;
      - where the stop is now (after trailing or break-even);
      - which targets have already filled;
      - the time left to the time exit.
      Between closed minutes, you may show the latest Futures price for viewing only. Stops, targets and
      exits are decided ONLY on closed 1-minute candles by the engine, so the forward results stay
      comparable with the backtest.
    - Show times in Iran time (UTC+3:30), and store them in UTC.
    - Equity curve: one continuous line from 27 Nov 2026, with a vertical line at frozenAt ("rule
      frozen here"). Trades in tables carry a small "backtest" or "forward" tag.
    - Late data: when late candles arrive, the from-scratch recompute fills them in automatically.
      Results of older trades may then change slightly; that is expected.

====================================================================================================
6. ACCEPTANCE CHECKS (before showing the forward view)
====================================================================================================
  6.1 "node engine/test_sim.js" -> passes 64 fails 0.

  6.2 Golden check:
      - Build events for the ids in golden/snapshot_event_ids.txt, using only data up to
        2026-12-10 08:34 UTC.
      - Run section 4.3 with ALL these events (no frozenAt cut).
      - The trades must match golden_trades_*.csv row by row: event_id, entry time and price, exit time,
        reason, ret_pct_on_margin to 4 decimals.
      - The totals must match golden_summary.json:
          A  183 rule trades, 181 positions taken, net +240.88 USDT
          B  410 rule trades, 401 positions taken, net +107.86 USDT
          C  183 rule trades, 129 positions taken, net +1143.06 USDT
          S  209 rule trades, 126 positions taken, net +785.17 USDT
      - If a row differs, the usual causes are:
        - candle time is the minute END instead of the START;
        - prices still strings;
        - the current unfinished minute included;
        - the wrong reference (not the first valid lastPrice at/after start);
        - events not sorted;
        - late candles added after the snapshot.
        Please send us the differing event ids, and we will check them with you.

  6.3 Idempotency: running the worker twice in a row gives identical stored results.

  6.4 No look-ahead: for an OPEN trade, delete the last closed candle and run again. The result may
      change only for that minute, never for earlier exits.

  6.5 Continuity:
      - the account starts at 1000 USDT at the first signal (27 Nov 2026) and is never reset;
      - every trade whose event start is after frozenAt is tagged "forward", every other trade
        "backtest";
      - the trades up to the snapshot time match the golden check (6.2), apart from late-data changes.

====================================================================================================
7. DATA LIMITS TO SHOW (in the tab's banner or info box)
====================================================================================================
  - Futures 1-minute candles: the order of high and low inside a minute is unknown, so same-minute
    stop/target is counted as a stop.
  - Fees, slippage, funding and maintenance margin are our assumptions, not exchange data.
  - Futures exists only for part of the signals (a biased subset).
  - Overlapping events of one coin share the same price path, so they are not independent.
  - Small forward samples mean nothing yet: we will judge only after at least 150 closed positions
    and 21 days.

Questions or anything unclear: please ask us before guessing. Thank you.
