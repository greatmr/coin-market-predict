---
paths:
  - "src/modules/backtest-lab/**"
  - "src/modules/dashboard/lab.controller.ts"
  - "src/modules/dashboard/dto/lab.dto.ts"
  - "front/src/features/lab/**"
  - "vendor/backtest-lab/**"
---
# Backtest Lab (docs/backtest-lab.md, docs/adr/0022-backtest-lab.md)

- PAPER ONLY: no order, no exchange key, no order-placement code, and no link to trade-bot or its
  stream. Every number on the tab is labelled paper / not confirmed. Every strategy is NOT RELIABLE.
- Never edit `vendor/backtest-lab/` by hand. A new delivery from the Lab replaces those files and
  their SHA-256 pins (`lab.constants.ts`, `lab-panel.ts`), after reading what changed. Never
  re-implement or patch `sim.js` / `opt.js`: call them as they are.
- Never change a rule. A changed rule is the Lab's new version, with a new hash and `frozenAt`, and
  old rows stay as they were.
- A frozen file whose stated hash does not reproduce is refused, unless `LAB_HASH_NOT_REPRODUCED`
  names that exact file with both hashes. Today that is only `frozen_e.json`, until the Lab answers.
  Its strategy is flagged `hashVerified: false`. Never widen that list or drop the flag.
- A new strategy (as E was) goes through the rule-file list, the frozen-file map, the pins, the key
  list and a migration of the `lab_forward_strategy_key` check (docs/backtest-lab.md § 11).
- Events come from stored data only:
  - the Futures ENTRY reference, and stored MARKET 1-minute candles of closed minutes from the first
    whole minute after `observation_start`, through `synced_until`;
  - no Spot price, no invented or filled minute, never `detected_at` or the crawl time.
  - A row that is not usable is counted by reason, never dropped silently.
- Results are recomputed from scratch and replaced per strategy in one transaction. A change to how
  events are built or stored bumps `LAB_FORWARD_VERSION` and the doc. Keep the field names of
  `GET /api/lab/forward` stable: the Lab reads them.
- Both routes need `lab:read` and stay off the Bearer allowlist.
- The page is served only from the pinned panel files, with its own CSP (inline scripts by hash).
  Never add a third-party origin.
- Checks: `engine.spec.ts` (pins, `test_sim`), `lab-*.spec.ts`, `test/backtest-lab.e2e-spec.ts`, and
  `npm run cli -- lab:golden` (README § 6.2: send the differing event ids to the Lab team).
