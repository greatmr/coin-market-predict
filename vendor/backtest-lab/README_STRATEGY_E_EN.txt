ADD-ON: STRATEGY E (5th strategy) for the "Backtest Lab" tab on predict.jahantalab.com
Date: 2026-12-10

WHEN: please add this AFTER the first 4 strategies (A, B, C, S) are built and pass their acceptance check.
It is the same kind of strategy, run by the same engine, so it should be a small change: one more entry in
the strategy list. Everything in README_FOR_DEVELOPER_EN.txt (the main handoff) applies to E as well:
- paper only;
- the engine is used unchanged;
- one continuous 1000 USDT account from the first signal (27 Nov 2026);
- trades are tagged backtest/forward at frozenAt;
- the same view, endpoint and checks.

FILES
  rules/strategy_E.json             the frozen rule, in exactly the same format as rules/strategies_4.json
                                    (hash 98941b78, frozenAt 2026-12-10T15:38:33.076Z); just add its one
                                    entry to the list of strategies
  rules/original_frozen_files/frozen_e.json   as we saved it (same format as the other frozen files)
  golden/golden_trades_E.csv        reference trades on our snapshot (2026-12-10 08:34 UTC)
  golden/golden_summary_E.json      reference totals (same format as golden_summary.json)

THE RULE (exact JSON in rules/strategy_E.json)
  E  Long 10x, margin 10 USDT. One position per coin, no limit on open positions.
     - Signals: 2 stars or more.
     - Entry: 1 minute after start, and only if the entry price is BELOW the Futures reference (the same
       entry as A).
     - SL 6%. TP 24% (4R), closes 100%.
     - Break-even: once the trade is +9% (1.5R), the stop moves to entry +0.3%.
     - No trailing.
     - Time exit 4 h.
  Costs are the same as A to S:
  - fee 0.1% and slippage 0.05% per side;
  - funding 0;
  - maintenance margin 0.5%.
  Engine call: the same as section 4.3 of the main README, with marginAmt 10 and maxOpen 0 (no limit).

ACCEPTANCE CHECK (same method as section 6.2 of the main README)
  On the events in golden/snapshot_event_ids.txt of the main package (all of them, no frozenAt cut):
  - E has 366 rule trades, 340 positions taken, net +275.39 USDT;
  - the trades must match golden_trades_E.csv row by row.

DISPLAY
  - Name it "E - Long, 2 stars+, wait 1 min, 4 h".
  - Label it NOT RELIABLE, paper, like the others.
  - E is frozen on 2026-12-10, so only signals after 2026-12-10T15:38:33Z are "forward" for E.

PANEL FILES
  The folder panel/ holds the updated backtest page with strategy E added.
  - Replace panel/Backtest_Lab.html of the main package with panel/Backtest_Lab.html from this package.
  - Put panel/opt_v6e.json next to it (same folder as Backtest_Lab.html and the other opt_v6*.json files).
  - The backtest view then shows A, B, C, S and E the same way (own page, Compare all row, live and saved view).
  - Paper research only. The files contain no token and no key.

NOTE
  E was found by a fresh search on the same 14 days. It follows the same pattern as A, but also takes
  2-star signals and has a different target and break-even. It is NOT confirmed, and it failed our
  hidden-block test. It is added only so that new signals can show whether it does better or worse
  than A.

Questions: please ask us before guessing.
