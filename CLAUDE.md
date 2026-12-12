# Coins Predicts — development guide

Hourly crypto **screening for human review** (NestJS + TypeORM + PostgreSQL), implementing the
Two-Tier VMC strategy: a deterministic Tier 1 CoinMarketCap screen → a Tier 2 human chart review
with an optional manual LBank Spot trade plan. Output is a review queue — never trading advice,
never real orders. Spec: `docs/strategy-two-tier-vmc.md`. Purpose and open decisions: @intend.md

## Architecture boundaries

- One NestJS app (`src/main.ts`), CLI (`src/cli.ts`), MCP stdio entry (`src/mcp-stdio.ts`), all
  composing `AppModule`. One module per area in `src/modules/<name>/` (`entities/`, `dto/`);
  shared code in `src/common/`, config in `src/config/`, TypeORM setup and migrations in
  `src/database/` (`docs/adr/0001-typeorm-modular-layout.md`).
- Pipeline (`src/modules/pipeline/pipeline.service.ts`): discover → collect (crawl batch, every
  listed coin) → lbank (LBank Spot pairs) → daily (completed UTC daily rows for screen
  candidates) → scan (Tier 1) → observe (LBank Spot Price Observation intake, right after the
  scan commit since 2026-11-27) → venues (review candidates' CMC Markets rows; LBank Futures and
  Bithumb lists, never Tier 1 inputs: `docs/adr/0007-exchange-listings.md`) → export (CSV)
  → notify (Telegram) → forward (legacy Star Event Forward Test) → retention.
- **The strategy is its own module** (`src/modules/strategy/`, `docs/adr/0002-strategy-module-boundary.md`):
  `strategy.constants.ts` (`RULESET_VERSION`, thresholds, reason codes, status sets), pure
  `tier1/` (eligibility, vmc, lbank, venue-summary, review-queue), `tier2/review-rules.ts`,
  `overrides/`, and `StrategyService`. No I/O; other modules import it only via
  `modules/strategy/index.js` (ESLint-enforced). Any rule change bumps `RULESET_VERSION` and the
  strategy doc. The Review Queue order is the weighted star ranking (`tier1/review-queue.ts`,
  strategy doc § 6a): a weight / cap / sort-key change bumps `RANKING_RULESET_VERSION` instead and
  never rewrites stored scores.
- **Star Event Forward Test** (`src/modules/forward-test/`, `docs/forward-test.md`,
  `docs/adr/0004-forward-test-module.md`): an add-on that reads published Tier 1 results and never
  changes them. One event per (CMC id, UTC date, stars), first insert wins; the detection snapshot
  is immutable (DB trigger); Highs only from the same coin's CMC USD daily OHLC — never Close,
  sampled prices or LBank — and a signal-day High counts only with `time_high` ≥ detection; the
  signal day after detection may come from the same series' hourly OHLC when its hours match the
  daily High (`forward_day0_capture`, rules `star-forward-2`).
  Pure rules in `forward-rules.ts` / `cohort.ts`; a rule change bumps `FORWARD_RULES_VERSION`
  (not `RULESET_VERSION`) and the doc. Reprocessing never creates events.
- **Star events and the cutover** (`src/modules/star-events/`, `docs/adr/0009-lbank-spot-observation.md`):
  the shared event rule (`validateTrigger`, `PublishedQueueService`; key (provider, CMC id, UTC date,
  stars), first insert wins) and `signal_cutover` (one UTC-midnight cutover per provider, set with
  `observation:cutover`, immutable once passed). Before it events go to the legacy forward test,
  at or after it to the LBank observation; database triggers refuse the wrong side. Never route
  by anything but the detection time.
- **LBank Spot Price Observation** (`src/modules/lbank-observation/`, `docs/lbank-spot-observation.md`,
  rules `lbank-spot-obs-2`, `docs/adr/0010-lbank-observation-v2.md`): its own tables
  (`lbank_obs_event`, `lbank_observation` with a unique event FK, shared `lbank_spot_candle`,
  `lbank_spot_trade` and `lbank_spot_trade_minute` per pair, day archives, append-only results and
  rules-change log), its own job and lease (`LBANK_OBSERVATION_CRON`), LBank's public REST API
  (`api.lbkex.com`, provider `lbank_spot`) or the synthetic fixture. Every price is an LBank Spot
  trade (the CMC price is context and a review flag only). The window is exactly
  `[observation_start, +168 h)` from the proven publication (`observation-timing.ts`: scan commit,
  never the crawl time, which only names the event); the reference is the first verified trade at
  or after the start; extremes are verified trades (candles only locate candidates: a candle OPEN is
  the previous close and High / Low can be it); `trades.do` returns trades strictly after `time`.
  No invented thresholds; gaps of every kind are retried until end + 24 h. Pure rules in
  `observation-rules.ts`; a rule change bumps `OBSERVATION_RULES_VERSION` and the doc, and rows move
  only through `lbank_obs_rules_change` (trigger). FINAL only with full verified coverage; the
  legacy tracker retires itself once every pre-cutover event has a terminal closure.
- **LBank Futures observed quote** (same module, `futures-quote-rules.ts`, `FuturesQuoteService`,
  `FuturesSamplerService`, docs § 13a, ADR-0011 addendum, rules `lbank-futures-quote-1`): one row per
  Spot observation (same start and end), its own contract (URL-pinned by CMC id, never by ticker). A
  `marketData` request fires the moment the Review Queue is published (not awaited); the reference is
  the first valid `lastPrice` from a request SENT at or after the start, timed by its RESPONSE (earliest
  receipt wins, DB-enforced) — an observed quote, never a trade time or a fill; turnover is context only.
  Every request attempt is logged with queue / send / receive / storage times. Older rows keep
  `lbank-futures-sampled-1` (turnover-bracket) with its label; never rewrite them. A rule change bumps
  `FUTURES_QUOTE_RULES_VERSION`; it never writes a Spot row.
- **Observation freshness and request lanes** (docs § 13b, ADR-0013, M020): the shared LBank client
  sends waiting requests in lanes — `immediate` (publication quotes) → `prompt` (minute samples, order
  books) → `routine` (Spot job) — with one pacing, budget, circuit and Retry-After for all. Publication
  also queues an indicative Spot price (`SpotQuoteService`, own immutable tables): never the Spot
  reference or a Spot value. Each Futures method keeps its own "through" clock (`observedThrough` =
  our receipt, `lbankSnapshotThrough` = LBank `lastTime`; never converted). The page's change tokens
  split Spot / Futures; `values_changed_at` (trigger) marks real Futures value changes. Futures
  evidence classes are read-time only; only `IMMEDIATE_QUOTE` is an immediate entry.
- **Spot minute cadence** (docs § 7a, ADR-0015, M022): a minute cycle (`LBANK_SPOT_MINUTE_CRON`)
  fetches only newly closed minutes, stalest pair first, within an allowance (rate share and the
  monthly budget spread per minute); the 15-minute sweep keeps gap retries and full recomputes. The
  Spot change token reads `lbank_observation.values_changed_at` (trigger). Never a rule change.
- **Deleted observation cohort** (docs § 13c, ADR-0014, M021): batches through the 2026-11-27 11:07 UTC
  crawl were deleted by an audited one-time script; `lbank_obs_deleted_batch` / `lbank_obs_deleted_key`
  keep them deleted (intake skips the batches; a deleted key stays taken). Never reinsert those rows
  or free those keys; recovery only from the backups into an isolated database.
- **Futures 1-minute candles** (docs § 13d, ADR-0017, M023, rules `lbank-futures-candle-1`): LBank V3
  kline, always `type: market` (the contract's traded price; the documented default "mark" is not what
  V3 sends), own job (`LBANK_FUTURES_CANDLE_CRON`), lease and client (provider `lbank_v3`);
  `lbank_futures_candle` stores MARKET bars only (immutable). The minute-level highest high / lowest
  low of a window's whole minutes is computed when read (`futures-candle.ts`): never a second or an
  order inside a minute, never the carried open from before t = 0. The observed-quote values stay
  as they are; `observation:path-check` guards the price type.
- **Chart view** (docs § 8a, ADR-0016): a Chart button beside Details opens one event's Spot and
  Futures price paths over its whole window (read-only `GET /api/observations/:id/path`,
  `PricePathService`, pure `price-path.ts`; `unless` / `have` for light live refreshes). Spot = one
  point per minute (last verified trade, else candle close; nothing before the reference minute);
  Futures = the rule's eligible observed quotes; markers = stored values (selectable; the readout
  names a hovered minute close / observed quote, never as an extreme). Never a rule input;
  `observation:path-check` audits it.
  Later published signals of the same CMC id inside the window (actionable_at strictly between
  start and end, µs) are annotation markers (`GET /api/observations/:id/subsequent`, docs § 8b).
  Record high / low milestones (`milestones.ts`, docs § 8c) are derived on read: strictly beyond
  every earlier price since the venue's reference, same-type runs compressed; Spot from verified
  trades only (INCOMPLETE at a minute that could hold a record unverified), Futures "observed
  sampled" from the eligible quotes. Never stored, never a candle price, never a rule input.
- **BTC / ETH market context** (`src/modules/market-context/`, `docs/market-context.md`, ADR-0020,
  M026, params `market-context-1`): CMC hourly / daily rows of BTC (1) and ETH (1027) from the
  website history route (own job `MARKET_CONTEXT_CRON`, hh:02 closed hour + full-depth backfill),
  insert-only (revisions are new rows; `live` / `backfill` decided at insert). Context events
  (VOLUME_HIGH / PRICE_DROP / PRICE_PUMP) are evaluated once per hour and parameter version with
  rows strictly before the hour (pure `context-rules.ts`); a parameter change is a new
  `CONTEXT_PARAMS_VERSION`, never a recompute. Served only on the existing observation routes
  (`?kind=market_context`, `ctx-btc` / `ctx-eth` paths, `/version` block, `?kinds=` on `/changes`,
  additive `btcAtSignal` / `ethAtSignal` / `contextAtSignal`). Never a rule, star, score or signal input.
- **Signal push stream** (`SignalFeedService`, `signal-feed.ts`, `docs/adr/0021-signal-stream.md`):
  `GET /api/research/signals/stream` (SSE, `@BearerStream`) tells an execution client (trade-bot)
  the moment the open-signal token moves (new events via `notePublished` after the intake commit,
  Spot listing / reference decided, observation closed); `signals` in `/version` is the same token.
  No rows in the push; read-only; never a rule input.
- **Backtest Lab** (`src/modules/backtest-lab/`, `docs/backtest-lab.md`, ADR-0022, M027–M031, `lab:read`):
  PAPER ONLY, no orders, keys or trade-bot link. The Lab's handoff is `docs/backtest-lab/PROMPT_EN.txt`
  (2026-12-11). Its engine is a line-for-line TypeScript port (`engine/sim.ts`, `engine/opt.ts`, same
  float steps; `LAB_ENGINE_VERSION`, golden check PASSED): a change to `engine/` is a new version and a
  new golden check. The five strategies and their original frozen files are code (`strategies.ts`, as
  delivered; rules never changed: a new rule is a new hash and `frozenAt`), seeded insert-only into
  read-only `backtest_strategy`; the app reads the strategies from that table only (`LabStrategyStore`),
  each hash verified against its frozen file (one that does not is refused). The golden files are the
  engine check's answer key, kept as test fixtures (`test/fixtures/backtest-lab/golden/`), not a table.
  `LabForwardService` (own job `LAB_FORWARD_CRON`, lease) builds events from stored data only (Futures
  ENTRY reference, MARKET 1-minute candles of closed minutes through `synced_until`, no Spot, no filled
  minute), recomputes A / B / C / S / E from scratch with one continuous 1000 USDT account each (phases
  backtest / forward by `frozenAt`, display only) and replaces a changed strategy in one transaction
  (`backtest_account`, `backtest_trade`). `GET /api/lab/forward` (stable field names; fields only added)
  and `GET /api/lab/trades/:strategy/:eventId/chart`; the tab is native (Backtest / Forward views, SVG
  trade chart), never an embedded page. The forward phase starts from the backtest phase's equity, so
  the phases add up to the account. `lab:check` (PROMPT § 7.1–7.4, after each deploy; the API image
  holds the golden files) records each run in insert-only `backtest_check` (M031); the tab shows the
  latest. Never a rule, signal or observation input.
- **LBank backfill of the legacy signals** (`src/modules/lbank-backfill/`, `docs/lbank-backfill.md`,
  ADR-0023, M032, rules `lbank-spot-obs-2-backfill` / `lbank-futures-candle-backfill-1`, cohort
  `legacy-2026-11`): DATA ONLY. The 2,373 forward-test events are rebuilt with the live rules
  (`assess`, `actionableTiming`, `minuteRange`) on LBank data downloaded once into `lbank_bf_*`
  (immutable candles / trades; whole synced days moved into gzip day archives, M033), then kept up to
  date (`LBANK_BACKFILL_FOLLOW_MINUTES`, 15; new signals' pairs from 7 days before). Futures has no quote: `reconstructedReference` = OPEN of the start
  minute's MARKET candle. Own job (`LBANK_BACKFILL_*`, off by default), lease and clients
  (`lbank_spot_backfill`, `lbank_v3_backfill`). It pauses while a live LBank client shows contention.
  Read-only `GET /api/legacy-observations` (+ `/:id/path` with `pre`) and
  `GET /api/observations/:id/pre`. Shown only on `/forward` (CMC numbers = `?src=cmc` archive). Never
  write a live table from it, never pool it with live rows, never feed the Backtest Lab.
- **Storage scope** (`docs/adr/0008-storage-scope.md`, D4): every coin is screened hourly and kept
  in the registry, but only ranks 1–1200 are stored as snapshots and only Review Queue rows as
  `scan_result`; other coins are counted on `scan_run.counts` and traced on request
  (`ScanService.evaluateCoins`, writes nothing). NEEDS_REVIEW fails closed (no windows or stars).
  Never prune queue rows, daily rows or forward-test data; earlier rows go only via `storage:prune`.
- **Deterministic code owns all numbers**: exact decimals (`common/utils/decimal.ts`), no rounding
  before comparisons, no invented thresholds. Missing or ambiguous inputs → N/A or NEEDS_REVIEW
  with a reason code, never silently eligible.
- **PostgreSQL is the source of truth.** snake_case tables, enum types, named constraints and
  foreign keys, created only by the raw-SQL migrations in `src/database/migrations/` (never
  `synchronize`). Dashboard reads `/api/*` (REST, `{ data, errors }` envelope). MCP (`/mcp`,
  stdio) exposes read-only tools. Telegram reads from the DB via `ReportService`.
- Market data only via `MarketDataSource` / `Tier1Source` adapters (`src/modules/sources/`).
  Default is the synthetic fixture (`FixtureCmcMarket`, ids ≥ 990001). The CMC website collector
  is the only live source with daily rows and LBank pairs (no website scraping beyond its JSON
  routes — see `docs/source-feasibility.md`).
- Reviews and LBank decisions are append-only; reviewer decisions never change stored source data.
- **Dashboard users** (`src/modules/auth/`, `docs/adr/0003-dashboard-users.md`): owner / analyzer /
  reviewer. Every `/api` route needs a session and the route's permission (`AuthGuard`, default
  `data:read`); give any new route that is not plain market data a `@RequirePermission(...)`. The
  role table is `modules/auth/permissions.ts`. Never weaken the last-active-owner rules in
  `UsersService`. An empty database gets `owner` / `owner` (must change) on server start.
- **Personal API tokens** (`modules/auth/api-token*.ts`, `docs/adr/0018-personal-api-tokens.md`,
  M024): owner-created read-only Bearer tokens for external research clients, hashed at rest, shown
  once. Bearer works only on GET / HEAD of routes marked `@AllowBearer` (`@BearerStream` for
  streaming), with scope AND the user's current role; everything else answers 403
  `BEARER_NOT_ALLOWED`. Their browser origins are `API_TOKEN_CORS_ORIGINS` (never credentials), not
  the dashboard's `CORS_ORIGINS`. Never put a write, export, admin or MCP route on the allowlist.
- **Research delta and bulk** (`ResearchService`, `research-cursor.ts`, `docs/adr/0019-research-api-delta.md`,
  M025): `GET /api/observations/changes` (opaque snapshot-xmin cursor over `research_change`, a log
  written only by insert-only triggers; items replace a series from an offset) and
  `GET /api/research/paths` (each item exactly `/path`), both `@BearerBulk`. A table that feeds a
  path needs a change-log trigger, or the delta silently misses its changes. Never a rule input.
- **Dashboard** (`front/`, `docs/adr/0006-react-dashboard.md`): React 19 + strict TypeScript + Vite +
  React Router, its own package and container (`front/Dockerfile`: nginx serves the build and
  proxies `/api`, `/mcp`, `/healthz` to the `api` container). The NestJS app is API-only; another
  dashboard host needs `CORS_ORIGINS`. Pages are paths, list state is query params
  (`useQueryState`, `lib/routes.ts`), a coin is `/coins/:cmcId`. API calls only through
  `lib/api.ts` (cookie session, `apiUrl()` for links). Keep it CSP-clean (`front/nginx/`): no
  inline scripts or styles (React `style` props are fine), no `dangerouslySetInnerHTML`, charts as
  hand-drawn SVG, TradingView only as the sandboxed iframe. Shared pieces in
  `front/src/{lib,components,state,types}`, one folder per page in `front/src/features/`.
- **The only LLM is the Claude coin agent** (`src/modules/agent/`, `docs/adr/0005-coin-agent.md`):
  it runs on an owner's request for one coin (`agent:use`), at most `AGENT_MAX_RUNS` (5) per
  rolling `AGENT_WINDOW_HOURS` (12), with read-only tools bound to that coin, and stores its view
  in `agent_analysis` (immutable once finished). It never feeds the pipeline, Tier 1 results,
  exports, Telegram or MCP. Auth is the subscription OAuth token only, via `buildAgentEnv()`.
- **Claude chat** (`src/modules/agent/chat/`, `docs/adr/0012-owner-chat.md`; **switched off since
  2026-12-08**, `CLAUDE_CHAT_ENABLED` in `modules/auth/permissions.ts`): an owner-only,
  read-only conversation with the analyst desk (risk manager, pro trader, market data analyst). Its
  prompt is rebuilt from the strategy constants on every message, so it follows strategy updates;
  `CHAT_MAX_MESSAGES` (10) owner messages per conversation; model and effort chosen per message.
- The live chart in the coin details is TradingView widgets in sandboxed cross-origin iframes
  (CSP `frame-src https://www.tradingview-widget.com`);
  never load third-party scripts into the dashboard.

## Commands

```bash
npm ci && cp .env.example .env         # first time
docker compose up -d postgres           # DB on 127.0.0.1:5433
npm run db:migrate                      # build + apply committed migrations (db:status lists them)
npm run db:pull-prod                    # replace the local DB with production's (backs up local first), then migrate
npm run cli -- run-once                 # one pipeline run (fixture source by default)
npm run cli -- tier1:trace --id 990001  # calculation trace for one coin
npm run cli -- forward:status           # forward test: star groups, coverage, warnings
npm run cli -- observation:status       # LBank Spot observation: cutover, final-only stats, routing check
npm run cli -- observation:cutover      # show (or --at <future UTC midnight> set) the cutover
npm run cli -- context:status          # BTC / ETH context: coverage, staleness, events (context:run, context:quality)
npm run cli -- lab:status              # Backtest Lab paper accounts: engine, worker, A/B/C/S/E (lab:run, lab:golden)
npm run cli -- lab:check               # Backtest Lab acceptance checks PROMPT § 7.1–7.4 (after each deploy; shown on the tab)
npm run cli -- backfill:status         # LBank backfill of the legacy signals (backfill:run, :rebuild, :problems)
npm run cli -- storage:prune            # dry run of the one-time D4 cleanup (--apply [--vacuum] after a backup)
npm start                               # API http://127.0.0.1:3000 + scheduler (no pages)
npm run front:install && npm run front:dev  # dashboard http://127.0.0.1:5173, proxies /api to :3000 (sign in: owner / owner first)
npm run front:typecheck && npm run front:build  # strict TS check; production bundle (front/dist)
docker compose --profile app up -d --build  # api :3000 + web :8080 in containers
npm run cli -- users:reset-owner        # recover the owner sign-in (owner / owner, must change)
npm test                                # unit specs, src/**/*.spec.ts (no DB, no network)
npm run test:e2e                        # DB tests, test/**/*.e2e-spec.ts (coins_test; alias test:db)
npm run lint && npm run format:check    # ESLint (incl. strategy boundary) + Prettier
npm run migration:generate -- src/database/migrations/<Name>  # draft from entity changes; review, then register in migrations/index.ts
```

## Rules of thumb

- Read `.claude/rules/` before editing the matching area; they are short.
- Never print, grep, or cat `.env` / `secrets/` values. Check secrets by name and length only.
- Tests use fixtures (`test/fixtures/`, `FixtureCmcMarket`); never hit live endpoints in `npm test`.
- Telegram may be live in `.env`: run verification pipelines with `TELEGRAM_MODE=dry_run`.
- Keep docs in `docs/` in sync when behaviour changes (strategy, architecture, source
  feasibility, operator guide, ADRs in `docs/adr/`).
