---
paths:
  - "src/modules/backtest-lab/**"
  - "src/modules/dashboard/lab.controller.ts"
  - "src/modules/dashboard/dto/lab.dto.ts"
  - "front/src/features/lab/**"
  - "test/fixtures/backtest-lab/**"
---
# Backtest Lab (docs/backtest-lab.md, docs/adr/0022-backtest-lab.md)

- PAPER ONLY: no order, no exchange key, no order-placement code, and no link to trade-bot or its
  stream. Every number on the tab is labelled paper / not confirmed. Every strategy is NOT RELIABLE.
- `engine/sim.ts` and `engine/opt.ts` are a line-for-line port of the Lab's `sim.js` / `opt.js`
  (2026-12-11): keep the same expressions, operation order and floats (no decimal library, no
  "cleanup" that reorders arithmetic). Any change to `engine/` bumps `LAB_ENGINE_VERSION` (and
  `LAB_ENGINE_PORTED_FROM` for a new Lab delivery) and must pass `engine/*.spec.ts` and
  `npm run cli -- lab:golden` row by row on a production copy before it is deployed (PROMPT § 0).
- Never change a rule. The strategies and frozen files in `strategies.ts` are exactly as delivered;
  a changed rule is the Lab's new version, with a new hash and `frozenAt`, added next to the old one,
  and old rows stay as they were.
- `backtest_strategy` (M029 / M030) is read-only by trigger and seeded insert-only from the code.
  The app reads the strategies from it only. Every strategy's hash must equal `Opt.hash` of its
  original frozen file; one that does not verify is refused (no exceptions). Never update or delete
  those rows.
- The golden files (`test/fixtures/backtest-lab/golden/`) are the Lab's answer key: never edit them;
  a new snapshot from the Lab replaces them with new pins (`LAB_GOLDEN_SHA256`).
- A new strategy (as E was) goes through `strategies.ts`, the key list, the display names and a
  migration of the `backtest_account_strategy_key` and `backtest_strategy_key` checks
  (docs/backtest-lab.md § 11).
- Events come from stored data only:
  - the Futures ENTRY reference, and stored MARKET 1-minute candles of closed minutes from the first
    whole minute after `observation_start`, through `synced_until`;
  - no Spot price, no invented or filled minute, never `detected_at` or the crawl time.
  - A row that is not usable is counted by reason, never dropped silently.
- Results are recomputed from scratch and replaced per strategy in one transaction
  (`backtest_account`, `backtest_trade`). A change to how events are built or stored bumps
  `LAB_FORWARD_VERSION` and the doc. Keep the field names of `GET /api/lab/forward` stable: the Lab
  reads them.
- Both routes (`/api/lab/forward`, `/api/lab/trades/:strategy/:eventId/chart`) need `lab:read` and
  stay off the Bearer allowlist.
- The tab is native (PROMPT § 7.6): no embedded page, no iframe, no `frame-src 'self'`. Charts are
  hand-drawn SVG.
- Checks: `engine/sim.spec.ts` (the Lab's `test_sim`, 64 / 0, from `lab-test-sim.ts`),
  `engine/opt.spec.ts`, `lab-*.spec.ts`, `test/backtest-lab.e2e-spec.ts`, `npm run cli -- lab:golden`
  (PROMPT § 7.2, from the golden fixtures: send the differing event ids to the Lab team), and
  `npm run cli -- lab:check` after each deploy (PROMPT § 7.1–7.4 on the database; the image holds the
  golden fixtures). `backtest_check` (M031) is insert-only by trigger: never update or delete a row.
- The forward phase starts from the backtest phase's equity (`forward.equityUsdt` = the whole
  account's): keep the phases adding up.
