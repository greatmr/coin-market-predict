import 'reflect-metadata';

import { NestFactory } from '@nestjs/core';
import { appendFileSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { DataSource } from 'typeorm';

import { RedactingLogger } from './common/logging/redacting.logger.js';
import { redact } from './common/security/redact.js';
import { D, sha256 } from './common/utils/decimal.js';
import { slotOf } from './common/utils/time.js';

import { type AppConfig, describeConfig } from './config/index.js';
import { loadConfigOrExit } from './config/load-config.js';

import { buildDataSourceOptions } from './database/typeorm-options.js';

import { USER_ROLES, type UserRole } from './modules/auth/permissions.js';
import { BOOTSTRAP_OWNER, UserError, UsersService } from './modules/auth/users.service.js';
import { LabCheckService } from './modules/backtest-lab/lab-check.service.js';
import { LabForwardService, goldenText } from './modules/backtest-lab/lab-forward.service.js';
import { LabViewService } from './modules/backtest-lab/lab-view.service.js';
import { LAB_GOLDEN_BEFORE, LAB_GOLDEN_STORED_BY } from './modules/backtest-lab/lab.constants.js';
import { parseCmcHistoryCsv } from './modules/daily-metrics/csv-import.js';
import { DailyMetricsService } from './modules/daily-metrics/daily-metrics.service.js';
import { ForwardExportService } from './modules/forward-test/forward-export.service.js';
import {
  type EventView,
  type ForwardEventRow,
  ForwardReadService,
  listStatusJson,
} from './modules/forward-test/forward-read.service.js';
import { ForwardRetirementService } from './modules/forward-test/forward-retirement.service.js';
import { IngestionService } from './modules/ingestion/ingestion.service.js';
import { BackfillService } from './modules/lbank-backfill/backfill.service.js';
import { cadenceReport, renderCadence } from './modules/lbank-observation/cadence-report.js';
import { FuturesCandleService } from './modules/lbank-observation/futures-candle.service.js';
import { FuturesSamplerService } from './modules/lbank-observation/futures-sampler.service.js';
import {
  LBANK_MARKET_SOURCE,
  type LbankMarketSource,
} from './modules/lbank-observation/lbank-market.source.js';
import { ObservationReadService } from './modules/lbank-observation/observation-read.service.js';
import { ObservationService } from './modules/lbank-observation/observation.service.js';
import {
  pricePathAudit,
  renderPricePath,
  renderPricePathAudit,
} from './modules/lbank-observation/price-path-audit.js';
import { PricePathService } from './modules/lbank-observation/price-path.service.js';
import {
  renderTimeToHighAudit,
  timeToHighAudit,
} from './modules/lbank-observation/time-to-high-audit.js';
import { contextQuality } from './modules/market-context/context-quality.js';
import { ContextReadService } from './modules/market-context/context-read.service.js';
import { CONTEXT_SYMBOLS } from './modules/market-context/market-context.constants.js';
import { MarketContextService } from './modules/market-context/market-context.service.js';
import { PipelineService } from './modules/pipeline/pipeline.service.js';
import { ReadModelService } from './modules/read-model/read-model.service.js';
import { isCmcIdProvider } from './modules/sources/cmc-id-providers.js';
import { SourceHealthService } from './modules/sources/source-health.service.js';
import { TIER1_SOURCE, type Tier1Source } from './modules/sources/source.types.js';
import { CutoverError, CutoverService } from './modules/star-events/cutover.service.js';
import { formatTier1Report } from './modules/telegram/format.js';
import { ReportService } from './modules/telegram/report.service.js';
import { TelegramService } from './modules/telegram/telegram.service.js';
import { VenuesService } from './modules/venues/venues.service.js';

import { AppModule } from './app.module.js';

const HELP = `Coins Predicts CLI — Two-Tier VMC strategy (docs/strategy-two-tier-vmc.md)

  config:check                 Validate configuration (secrets shown only as set/not set)
  db:migrate                   Apply pending database migrations (src/database/migrations)
  db:status                    List applied and pending migrations
  db:revert                    Undo the most recently applied migration (asks no question: be sure)
  run-once [--slot ISO] [--force] [--kind manual]
                               Run the hourly pipeline for the current (or given) slot:
                               collect → LBank pairs → daily rows → Tier 1 scan → venues → export → Telegram
  discover                     Run listing discovery now
  tier1:scan [--batch ID] [--no-export]
                               Reprocess a saved crawl batch (default: latest) without crawling,
                               then export it (PDF p.18 dry run over saved data)
  tier1:export [--batch ID]    Re-export a scanned batch (CSV per sheet + manifest)
  tier1:trace --id CMC_ID [--batch ID] [--json]
                               Full calculation trace for one asset (30 daily rows, windows, rules)
  tier1:batches                Recent crawl batches with scan and export status
  lbank:status                 The stored LBank Spot markets list: fetched when, next automatic refresh
  lbank:refresh                Fetch the LBank Spot markets list now (normally every
                               LBANK_PAIRS_REFRESH_DAYS), then recompute and re-export the latest batch
  exchange-lists:status        LBank Spot, LBank Futures and Bithumb markets lists behind the listing
                               attributes (verified / stale / failed, fetched when)
  exchange-lists:refresh       Fetch the LBank Futures and Bithumb lists now (normally every
                               EXCHANGE_LISTS_REFRESH_HOURS); no Tier 1 rule reads them, nothing is rescanned
  daily:import-csv --id CMC_ID --file history.csv
                               Import a CSV downloaded from the coin's CMC "Historical Data" page
                               as completed daily rows (manual source, revisions kept)

  Star Event Forward Test (docs/forward-test.md; events are recorded by the hourly run)
  forward:status [--json]      Star-group report, High coverage, last trigger and daily update
  forward:events [--view active|final|incomplete|all] [--stars 1|2|3] [--json]
                               Events with their latest outcome (provisional or final)
  forward:update               Run the daily High update now (under the pipeline lease), then export
  forward:export               Write the event export and star-group report (CSV + manifest)

  forward:legacy [--json]      The legacy tracker after the cutover: pending events, terminal outcomes
                               (FINAL / INCOMPLETE / DATA_UNAVAILABLE) with reasons, retirement

  LBank Spot Price Observation (docs/lbank-spot-observation.md; its own job, every LBANK_OBSERVATION_CRON)
  observation:cutover [--at ISO] [--note TEXT]
                               Show the cutover, or set it: a future UTC midnight (00:00:00.000Z) after
                               every stored batch. From then on new star events go to the LBank
                               observation only; the legacy forward test takes none
  observation:status [--json]  Cutover, last run, final-only statistics, routing check
  context:run [--backfill N] [--revisions]
                               BTC / ETH market context: one run (newest CMC hour / day, N backfill
                               requests, events, signal links) under its lease
  context:status               BTC / ETH context coverage per series, last fetches, events per type
  context:quality [--sample N] Data-quality report (gaps, nulls, revisions, listing vs hourly rows,
                               daily reference check, table sizes, requests used)

  LBank backfill of the legacy forward-test signals (docs/lbank-backfill.md; DATA ONLY; own client
  and job, LBANK_BACKFILL_ENABLED + LBANK_BACKFILL_CRON; pauses while a live LBank client struggles)
  backfill:status              Plan phase, series downloaded, trade minutes checked, observations
                               per Spot / Futures status, requests used, storage
  backfill:run [--force] [--max-ms N]
                               One tick now under its lease (--force: also while the live gate says
                               pause, and even when switched off)
  backfill:rebuild             Rebuild every backfilled observation from the stored data (no requests)
  backfill:problems            Unsupported / failing series, pairs whose candles start late

  Backtest Lab (docs/backtest-lab.md; PAPER ONLY, no orders; its own job, every LAB_FORWARD_CRON)
  lab:status                   Engine and rule check, worker settings, each strategy's stored paper
                               account (whole and since its freeze), last run, data-through
  lab:run                      One forward run now under its lease, every event simulated again
                               from scratch (the scheduled runs reuse closed trades' results)
  lab:golden [--before ISO] [--stored-by ISO] [--ids FILE] [--golden DIR] [--partial] [--json]
                               PROMPT § 7.2: the snapshot's events from the candle minutes before
                               --before (default 2026-12-10T08:34Z) stored by --stored-by (08:40Z),
                               every rule at once (A, B, C, S, E), row by row and totals, against the
                               Lab's golden files (test/fixtures/backtest-lab/golden, in the image
                               too, or --golden DIR); --partial on an older copy of the data
  lab:check [--golden DIR] [--no-record] [--json]
                               PROMPT § 7.1-7.4, the Lab's acceptance checks: test_sim, the golden
                               check, two runs in a row on the live data, and no look-ahead (each OPEN
                               trade without its last closed candle); prints the report and records
                               it in backtest_check (the tab shows the latest); exit 1 unless passed
  observation:update           Run the observation job now (evidence, LBank candles, results)
  observation:cadence [--from ISO] [--to ISO] [--at ISO] [--json]
                               Read-only: Spot runs (minute cycles, sweeps) and Futures polls in a
                               period (default the last hour), and with --at each open window's Spot
                               data-through at that instant, from when its candles were stored
  observation:futures [--tick] Futures sampled observation: statuses, last snapshot; --tick reads
                               LBank's Futures marketData once and folds it (as the 1-minute job)
  observation:candles [--tick] Futures 1-minute traded-price candles (V3 kline, type market): each
                               contract's read range, bars, last request and error; --tick runs one
                               collection (as the 5-minute job)
  observation:probe [--symbol btc_usdt]
                               Read-only check that this host reaches LBank: one 1-minute kline page
                               (closed bars, server time), one trades page, and the Spot pair and
                               Futures contract lists
  observation:list [--status S] [--json]
                               Observations, newest signal first
  observation:check            Routing check: every post-cutover queue row accounted for, no event in
                               both trackers, none without its observation (exit 1 when not ok)
  observation:time-to-high [--json]
                               Read-only check of each event's time to observed high (Spot and
                               Futures): the same value on every surface (table, Details, overlaps,
                               CSV), resting on the earliest stored evidence of the highest inside
                               its own window; lists the events where it cannot be established
                               (exit 1 when a value is not reliable)
  observation:path (--id OBSERVATION_ID | --latest) [--json]
                               Read-only: one event's Chart data over its whole window: the Spot minute
                               line and the Futures observed quotes from its own start through each
                               venue's data-through, its reference / highest / lowest, and gaps
  observation:path-check [--json]
                               Read-only check of every event's Details price path: which events have a
                               Spot path, a Futures path, both or neither (with reasons), and whether
                               each drawn series agrees with the stored reference, highest, lowest and
                               data-through inside its own window (exit 1 on a disagreement)

  Storage (docs/operator-guide.md § Storage cleanup; take a backup before --apply)
  storage:prune [--apply] [--vacuum]
                               Remove rows stored under the earlier storage policy: scan rows
                               outside the Review Queue, snapshots ranked above 1200 or unranked,
                               and snapshots past RETENTION_DETAIL_DAYS that no queue row, forward
                               test event or benchmark needs. Dry run (counts only) without --apply;
                               --vacuum then rewrites both tables (VACUUM FULL) to return the space
  telegram:preview [--batch ID] [--fake]
                               Print the Telegram summary (latest batch, or a fake-data layout)
  telegram:test [--sample]     Verify bot token + chat and send one test message
  telegram:deliver             Send pending live Telegram deliveries
  source:reset [--provider ID] Clear a suspended/open circuit breaker after you resolved the cause

  Dashboard users (passwords are asked at a hidden prompt, or read from stdin when piped)
  daily:probe --ids 1,2,3 [--date D] [--out F]
                               Read-only: append one UTC date's daily rows (default yesterday) to a JSONL file
  users:list                   Usernames, roles, status and last sign-in
  users:add --username U --role owner|analyzer|reviewer
                               Add a user with a temporary password (changed at first sign-in)
  users:password --username U [--keep]
                               Set a new password and unlock the account (--keep: no forced change)
  users:reset-owner            Recovery: make "owner" an active owner with password "owner"
                               (changed at first sign-in), unlocked, all its sessions ended
`;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const cmd = process.argv[2];
  if (!cmd || cmd === 'help' || cmd === '--help') {
    process.stdout.write(HELP);
    return;
  }
  const cfg = loadConfigOrExit({ ...process.env, SCHEDULER_ENABLED: 'false' });
  if (cmd === 'config:check') {
    process.stdout.write(`${JSON.stringify(describeConfig(cfg), null, 2)}\n`);
    return;
  }
  if (cmd === 'telegram:preview' && process.argv.includes('--fake')) {
    process.stdout.write(
      `${fakePreview(cfg.DISPLAY_TIMEZONE).join('\n\n----- next message -----\n\n')}\n`,
    );
    return;
  }
  if (cmd === 'db:migrate' || cmd === 'db:status' || cmd === 'db:revert') {
    await database(cmd, cfg);
    return;
  }

  const ctx = await NestFactory.createApplicationContext(AppModule.forRoot(cfg, { http: false }), {
    logger: new RedactingLogger(),
  });
  const out = (v: unknown) =>
    process.stdout.write(`${typeof v === 'string' ? v : JSON.stringify(v, null, 2)}\n`);
  try {
    switch (cmd) {
      case 'run-once': {
        const slot = arg('--slot') ? new Date(arg('--slot')!) : undefined;
        const r = await ctx.get(PipelineService).runSlot(slot, {
          force: process.argv.includes('--force'),
          kind: arg('--kind') ?? 'hourly',
        });
        out(r);
        if (r.status === 'failed') process.exitCode = 1;
        break;
      }
      case 'discover': {
        const r = await ctx.get(IngestionService).discover(new Date());
        out({
          status: r.status,
          assetsSeen: r.assetsSeen,
          newAssets: r.newAssets,
          complete: r.coverageComplete,
          sourceTotal: r.sourceTotal,
        });
        break;
      }
      case 'tier1:scan': {
        const r = await ctx
          .get(PipelineService)
          .reprocess(arg('--batch'), { export: !process.argv.includes('--no-export') });
        out(
          r.skipped
            ? r
            : {
                batchId: r.batchId,
                queueStatus: r.scan?.queueStatus,
                counts: r.scan?.counts,
                warnings: r.scan?.warnings,
                export: r.export,
              },
        );
        if (r.skipped || r.export?.status === 'failed') process.exitCode = 1;
        break;
      }
      case 'tier1:export': {
        const batchId = arg('--batch') ?? (await ctx.get(ReadModelService).latestScanBatchId());
        if (!batchId) throw new Error('no scanned batch yet; run `npm run cli -- run-once` first');
        const r = await ctx.get(PipelineService).exportBatch(batchId);
        out(r);
        if ('skipped' in r || r.status === 'failed') process.exitCode = 1;
        break;
      }
      case 'tier1:trace': {
        const id = Number(arg('--id'));
        if (!Number.isSafeInteger(id) || id <= 0)
          throw new Error('usage: tier1:trace --id <CMC id> [--batch <batch id>] [--json]');
        const t = await ctx.get(ReadModelService).assetTrace(id, arg('--batch'));
        if (!t) throw new Error(`no Tier 1 record for CMC id ${id}`);
        out(process.argv.includes('--json') ? t : renderTrace(t));
        break;
      }
      case 'lbank:status': {
        out(
          (await ctx.get(VenuesService).lbankListStatus(cfg.DATA_SOURCE)) ?? {
            list: null,
            note: 'no complete LBank Spot markets list yet; it is fetched by the next run or `lbank:refresh`',
          },
        );
        break;
      }
      case 'lbank:refresh': {
        const r = await ctx.get(PipelineService).refreshLbankPairs();
        out(
          'skipped' in r
            ? r
            : {
                lbank: r.lbank,
                batchId: r.batchId,
                queueStatus: r.scan?.queueStatus ?? null,
                counts: r.scan?.counts ?? null,
                export: r.export?.status ?? null,
              },
        );
        if ('skipped' in r || !r.lbank.usable) process.exitCode = 1;
        break;
      }
      case 'exchange-lists:status': {
        const views = await ctx.get(VenuesService).exchangeListViews(cfg.DATA_SOURCE);
        out(Object.values(views).map(listStatusJson));
        break;
      }
      case 'exchange-lists:refresh': {
        const r = await ctx.get(PipelineService).refreshExchangeLists();
        out(r);
        if ('skipped' in r || r.some((l) => l.status === 'FAILED' || l.status === 'SKIPPED'))
          process.exitCode = 1;
        break;
      }
      case 'storage:prune': {
        const apply = process.argv.includes('--apply');
        const vacuum = process.argv.includes('--vacuum');
        if (vacuum && !apply) throw new Error('--vacuum needs --apply');
        const r = await ctx.get(PipelineService).pruneStorage({
          apply,
          vacuum,
          onProgress: (line) => process.stderr.write(`${line}\n`),
        });
        out(r);
        if ('skipped' in r) process.exitCode = 1;
        else if (!apply)
          process.stderr.write(
            'Dry run: nothing was deleted. Take a backup, then run again with --apply [--vacuum].\n',
          );
        break;
      }
      case 'tier1:batches': {
        const rows = await ctx.get(ReadModelService).batches(24);
        out(
          rows
            .map((b) => {
              const s = b.scan as {
                status?: string;
                queueStatus?: string;
                counts?: Record<string, number>;
                exportStatus?: string;
              } | null;
              return `${String(b.slotTime)}  ${String(b.status).padEnd(10)} collected ${String(b.collected).padStart(5)} stored ${String(b.stored ?? b.collected).padStart(5)}  scan ${s?.status ?? '-'} ${s?.queueStatus ?? ''} queue ${s?.counts?.queue ?? '-'} eligible ${s?.counts?.eligible ?? '-'} export ${s?.exportStatus ?? '-'}  ${String(b.id)}`;
            })
            .join('\n'),
        );
        break;
      }
      case 'daily:import-csv': {
        const file = arg('--file');
        const id = Number(arg('--id'));
        if (!file || !Number.isSafeInteger(id) || id < 1)
          throw new Error('usage: daily:import-csv --id <CMC id> --file <downloaded.csv>');
        if (!isCmcIdProvider(cfg.DATA_SOURCE))
          throw new Error(`DATA_SOURCE=${cfg.DATA_SOURCE} does not use CMC ids`);
        const text = readFileSync(file, 'utf8');
        const parsed = parseCmcHistoryCsv(text, id, new Date());
        // Daily rows reference their provider: make sure the configured source is registered.
        await ctx.get(IngestionService).ensureProvider();
        const counts = await ctx.get(DailyMetricsService).upsertRows(cfg.DATA_SOURCE, parsed.rows, {
          source: 'manual_csv_import',
          params: { file: basename(file), cmcId: String(id) },
          responseSha256: sha256(text),
          retrievedAt: new Date(),
          batchId: null,
        });
        out({
          cmcId: id,
          provider: cfg.DATA_SOURCE,
          rows: parsed.rows.length,
          range: {
            first: parsed.rows[0]?.dateUtc ?? null,
            last: parsed.rows.at(-1)?.dateUtc ?? null,
          },
          skippedIncompleteDay: parsed.skippedIncomplete,
          skippedUnparseable: parsed.skippedUnparseable,
          ...counts,
          note: 'Rows apply from the next scan; run `tier1:scan` to reprocess the latest batch now.',
        });
        break;
      }
      case 'forward:status': {
        const s = await ctx.get(ForwardReadService).summary();
        out(process.argv.includes('--json') ? s : renderForwardSummary(s));
        break;
      }
      case 'forward:events': {
        const view = (arg('--view') ?? 'active') as EventView;
        const stars = arg('--stars') === undefined ? undefined : Number(arg('--stars'));
        if (
          !['active', 'final', 'incomplete', 'all'].includes(view) ||
          (stars !== undefined && ![1, 2, 3].includes(stars))
        )
          throw new Error(
            'usage: forward:events [--view active|final|incomplete|all] [--stars 1|2|3] [--json]',
          );
        const r = await ctx.get(ForwardReadService).events({ view, stars, limit: 500, offset: 0 });
        out(process.argv.includes('--json') ? r : renderForwardEvents(r.rows, r.total));
        break;
      }
      case 'forward:update': {
        const r = await ctx.get(PipelineService).runForwardUpdate();
        out(r);
        if ('skipped' in r || ('status' in r.update && r.update.status === 'failed'))
          process.exitCode = 1;
        break;
      }
      case 'forward:export': {
        const r = await ctx.get(ForwardExportService).write(new Date());
        out({ path: r.path, files: r.files });
        break;
      }
      case 'telegram:preview': {
        const batchId = arg('--batch') ?? (await ctx.get(ReadModelService).latestScanBatchId());
        if (!batchId)
          throw new Error(
            'no scanned batch yet; run `npm run cli -- run-once` first, or use --fake',
          );
        // Same coin links as the running bot uses (needs the bot token; falls back to /coin_<id>).
        await ctx.get(TelegramService).loadBotUsername();
        const parts = await ctx.get(ReportService).build(batchId);
        out(parts.join('\n\n----- next message -----\n\n'));
        break;
      }
      case 'telegram:test': {
        const tg = ctx.get(TelegramService);
        const v = await tg.verify();
        out(v);
        if (!v.ok) {
          process.exitCode = 1;
          break;
        }
        const msgs = process.argv.includes('--sample')
          ? fakePreview(cfg.DISPLAY_TIMEZONE)
          : ['<b>Coins Predicts</b> — test message. Telegram delivery is configured.'];
        for (const m of msgs) {
          const r = await tg.sendTest(m);
          out(r.ok ? { sent: true } : { sent: false, error: r.error });
          if (!r.ok) process.exitCode = 1;
        }
        break;
      }
      case 'telegram:deliver':
        out(await ctx.get(TelegramService).deliverPending());
        break;
      case 'source:reset': {
        const provider = arg('--provider') ?? cfg.DATA_SOURCE;
        if (!['fixture', 'coinmarketcap', 'coinmarketcap_web', 'coingecko'].includes(provider))
          throw new Error('unknown source provider');
        await ctx.get(SourceHealthService).reset(provider);
        out(`circuit reset for ${provider}`);
        break;
      }
      case 'users:list': {
        const users = await ctx.get(UsersService).list();
        if (!users.length)
          out('No users yet. The web server creates "owner" on start, or run users:reset-owner.');
        for (const u of users)
          out(
            `${u.username.padEnd(20)} ${u.role.padEnd(9)} ${u.isActive ? (u.lockedUntil ? 'locked' : 'active') : 'disabled'}${u.mustChangePassword ? ', must change password' : ''}  last sign-in ${u.lastLoginAt ?? 'never'}`,
          );
        break;
      }
      case 'users:add': {
        const username = arg('--username');
        const role = arg('--role') as UserRole | undefined;
        if (!username || !role || !USER_ROLES.includes(role))
          throw new Error(`usage: users:add --username U --role ${USER_ROLES.join('|')}`);
        const password = await readSecret(`Temporary password for ${username}: `);
        const u = await ctx
          .get(UsersService)
          .create({ username, role, password })
          .catch(cliUserError);
        out(`added ${u.username} (${u.role}); they choose their own password at first sign-in`);
        break;
      }
      case 'users:password': {
        const username = arg('--username');
        if (!username) throw new Error('usage: users:password --username U [--keep]');
        const users = ctx.get(UsersService);
        const u = await users.findByUsername(username);
        if (!u) throw new Error(`no user named ${username}`);
        const password = await readSecret(`New password for ${u.username}: `);
        const keep = process.argv.includes('--keep');
        await users.resetPassword(u.id, password, { temporary: !keep }).catch(cliUserError);
        out(
          `password set for ${u.username}, account unlocked, sessions ended${keep ? '' : '; it must be changed at next sign-in'}`,
        );
        break;
      }
      case 'users:reset-owner': {
        const u = await ctx.get(UsersService).resetOwner();
        out(
          `"${u.username}" is an active owner with password "${BOOTSTRAP_OWNER.password}". Sign in and choose a new password: the dashboard asks for it first.`,
        );
        break;
      }
      case 'forward:legacy': {
        const s = await ctx.get(ForwardRetirementService).evaluate(cfg.DATA_SOURCE, new Date(), {
          write: false,
        });
        out(
          process.argv.includes('--json')
            ? s
            : [
                `legacy forward test: ${s.state} (${s.why})`,
                `cutover: ${s.cutoverAt ?? 'not set'}${s.cutoverPassed ? ' (passed)' : ''}`,
                `events ${s.events}: ${s.terminal} terminal, ${s.pending} pending${s.pendingUntil ? ` (terminal by ${s.pendingUntil} at the latest)` : ''}`,
                `terminal outcomes: FINAL ${s.closures.FINAL}, INCOMPLETE ${s.closures.INCOMPLETE}, DATA_UNAVAILABLE ${s.closures.DATA_UNAVAILABLE}`,
                `reasons (INCOMPLETE / DATA_UNAVAILABLE): ${JSON.stringify(s.reasons)}`,
                s.retirement ? `retired ${s.retirement.retiredAt}` : 'not retired',
              ].join('\n'),
        );
        break;
      }
      case 'observation:cutover': {
        const cut = ctx.get(CutoverService);
        const at = arg('--at');
        if (!at) {
          out(await cut.status(cfg.DATA_SOURCE, new Date()));
          break;
        }
        try {
          out(
            await cut.set(cfg.DATA_SOURCE, new Date(at), {
              now: new Date(),
              setBy: `cli:${process.env.USER ?? 'operator'}`,
              note: arg('--note') ?? null,
            }),
          );
        } catch (err) {
          if (err instanceof CutoverError) {
            process.stderr.write(`cutover refused: ${err.message}\n`);
            process.exitCode = 1;
          } else throw err;
        }
        break;
      }
      case 'context:run': {
        const n = arg('--backfill');
        const r = await ctx.get(MarketContextService).tick({
          backfill: n === undefined ? undefined : Number(n),
          revisions: process.argv.includes('--revisions') ? true : undefined,
        });
        out(r);
        if ('skipped' in r || r.errors.length) process.exitCode = 1;
        break;
      }
      case 'context:status': {
        const read = ctx.get(ContextReadService);
        const now = new Date();
        const series: Record<string, unknown> = {};
        for (const s of CONTEXT_SYMBOLS)
          for (const i of ['1h', '1d'] as const) {
            const c = await read.coverage(s, i, now);
            series[`${s} ${i}`] = { ...c, gaps: c.gaps.length, lastGaps: c.gaps.slice(-5) };
          }
        out({
          series,
          events: await ctx.get(DataSource).query(
            `SELECT symbol, type, source, count(*)::int AS n, max(period_start) AS latest
               FROM market_context_event WHERE provider_id = $1 GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`,
            [cfg.DATA_SOURCE],
          ),
          signalsLinked: (
            (await ctx
              .get(DataSource)
              .query(
                `SELECT count(*)::int AS n FROM market_context_signal WHERE provider_id = $1`,
                [cfg.DATA_SOURCE],
              )) as Array<{ n: number }>
          )[0]?.n,
        });
        break;
      }
      case 'backfill:status': {
        out(await ctx.get(BackfillService).status());
        break;
      }
      case 'backfill:run': {
        const maxMs = arg('--max-ms');
        const r = await ctx.get(BackfillService).tick({
          force: process.argv.includes('--force'),
          maxMs: maxMs ? Number(maxMs) : undefined,
        });
        out(r);
        if ('skipped' in r) process.exitCode = 1;
        break;
      }
      case 'backfill:rebuild': {
        out({ rebuilt: await ctx.get(BackfillService).rebuild() });
        break;
      }
      case 'backfill:problems': {
        out(await ctx.get(BackfillService).problems());
        break;
      }
      case 'lab:status': {
        out(await ctx.get(LabViewService).status());
        break;
      }
      case 'lab:run': {
        const r = await ctx.get(LabForwardService).tick({ full: true });
        out(r);
        if ('skipped' in r) process.exitCode = 1;
        break;
      }
      case 'lab:check': {
        const r = await ctx.get(LabCheckService).run({
          goldenDir: arg('--golden'),
          record: !process.argv.includes('--no-record'),
        });
        out(process.argv.includes('--json') ? r.report : r.text);
        if (!r.report.passed) process.exitCode = 1;
        break;
      }
      case 'lab:golden': {
        const r = await ctx.get(LabForwardService).golden({
          at: new Date(arg('--before') ?? LAB_GOLDEN_BEFORE),
          storedBy: new Date(arg('--stored-by') ?? LAB_GOLDEN_STORED_BY),
          idsFile: arg('--ids'),
          goldenDir: arg('--golden'),
          partial: process.argv.includes('--partial'),
        });
        out(process.argv.includes('--json') ? r : goldenText(r));
        if (!r.passed) process.exitCode = 1;
        break;
      }
      case 'context:quality': {
        out(
          await contextQuality(ctx.get(DataSource), cfg.DATA_SOURCE, Number(arg('--sample') ?? 20)),
        );
        break;
      }
      case 'observation:status': {
        const r = ctx.get(ObservationReadService);
        const s = { ...(await r.summary()), routing: await r.routingCheck() };
        out(process.argv.includes('--json') ? s : renderObservationStatus(s));
        break;
      }
      case 'observation:cadence': {
        const at = arg('--at') ? new Date(arg('--at')!) : null;
        const to = arg('--to')
          ? new Date(arg('--to')!)
          : at
            ? new Date(at.getTime() + 600_000)
            : new Date();
        const from = arg('--from')
          ? new Date(arg('--from')!)
          : new Date(to.getTime() - (at ? 7_200_000 : 3_600_000));
        for (const d of [at, from, to])
          if (d && Number.isNaN(d.getTime())) throw new Error('observation:cadence: invalid date');
        const r = await cadenceReport(ctx.get(DataSource), cfg.DATA_SOURCE, { from, to, at });
        out(process.argv.includes('--json') ? r : renderCadence(r));
        break;
      }
      case 'observation:update': {
        const r = await ctx.get(ObservationService).runNow('cli');
        out(r);
        if ('skipped' in r || r.status === 'failed') process.exitCode = 1;
        break;
      }
      case 'observation:futures': {
        const tick = process.argv.includes('--tick')
          ? await ctx.get(FuturesSamplerService).tick()
          : null;
        const db = ctx.get(DataSource);
        out({
          tick,
          byStatus: Object.fromEntries(
            (
              (await db.query(
                `SELECT status, count(*)::int AS n FROM lbank_futures_observation GROUP BY status ORDER BY status`,
              )) as Array<{ status: string; n: number }>
            ).map((r) => [r.status, r.n]),
          ),
          lastPolls: await db.query(
            `SELECT fetched_at, server_at, ok, contracts, stored, error FROM lbank_futures_poll ORDER BY fetched_at DESC LIMIT 3`,
          ),
        });
        break;
      }
      case 'observation:candles': {
        const tick = process.argv.includes('--tick')
          ? await ctx.get(FuturesCandleService).tick()
          : null;
        const db = ctx.get(DataSource);
        out({
          tick,
          contracts: await db.query(
            `SELECT s.contract, s.from_minute, s.synced_until, s.last_fetch_at, s.last_stored_at,
                    s.requests, s.bars, s.last_error, s.last_error_at,
                    (SELECT count(*)::int FROM lbank_futures_candle c WHERE c.contract = s.contract) AS stored
               FROM lbank_futures_candle_sync s ORDER BY s.synced_until, s.contract`,
          ),
        });
        break;
      }
      case 'daily:probe': {
        // Read-only measurement: one UTC date's daily row for fixed coins, appended
        // to a JSONL file. Writes nothing to the pipeline's tables; used to learn when a completed
        // daily row stops changing.
        const src = ctx.get<Tier1Source>(TIER1_SOURCE);
        const ids = (arg('--ids') ?? '')
          .split(',')
          .map((x) => Number(x))
          .filter((x) => Number.isInteger(x) && x > 0);
        if (!ids.length) throw new Error('daily:probe needs --ids 1,2,3');
        const now = new Date();
        const date =
          arg('--date') ?? new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10);
        const file = arg('--out') ?? 'var/daily-probe.jsonl';
        let ok = 0;
        for (const cmcId of ids) {
          const at = new Date();
          let rec: Record<string, unknown>;
          try {
            const r = await src.dailyHistory({ cmcId, slug: null }, date, date, at);
            const row = r.rows.find((x) => x.dateUtc === date) ?? null;
            rec = {
              row: row && {
                volume: row.volume,
                marketCap: row.marketCap,
                close: row.close,
                high: row.high,
                low: row.low,
                sourceCloseAt: row.sourceCloseAt?.toISOString() ?? null,
                invalidReasons: row.invalidReasons,
              },
              incompleteSkipped: r.incompleteSkipped,
              retrievedAt: r.retrievedAt.toISOString(),
              responseSha256: r.responseSha256,
            };
            if (row) ok++;
          } catch (err) {
            rec = { error: redact(err).slice(0, 200) };
          }
          appendFileSync(
            file,
            `${JSON.stringify({ probeAt: at.toISOString(), targetDate: date, cmcId, ...rec })}\n`,
          );
        }
        out({ date, requested: ids.length, withRow: ok, file });
        break;
      }
      case 'observation:probe': {
        const src = ctx.get<LbankMarketSource>(LBANK_MARKET_SOURCE);
        const symbol = (arg('--symbol') ?? 'btc_usdt').toLowerCase();
        const k = await src.klines(symbol, Date.now() - 10 * 60_000, 10);
        const r = k.response;
        // Trades strictly after `time` (ms): one page from ten minutes ago.
        const tr = await src.trades(symbol, Date.now() - 10 * 60_000, 5);
        const trr = tr.response;
        const [spot, fut] = [await src.spotPairs(), await src.futuresContracts()];
        out({
          source: src.id,
          live: src.isLive,
          kline: {
            url: k.url,
            ms: k.durationMs,
            result: r.kind,
            ...(r.kind === 'ok'
              ? {
                  serverTime: new Date(r.serverTsMs).toISOString(),
                  bars: r.bars.length,
                  closed: r.closed.length,
                  lastClosed: r.closed.at(-1)
                    ? new Date(r.closed.at(-1)!.openMs).toISOString()
                    : null,
                }
              : { code: r.code, message: r.message }),
          },
          trades: {
            url: tr.url,
            ms: tr.durationMs,
            result: trr.kind,
            ...(trr.kind === 'ok'
              ? {
                  rows: trr.rows.length,
                  first: trr.rows[0]
                    ? {
                        time: new Date(trr.rows[0].timeMs).toISOString(),
                        price: trr.rows[0].price.toFixed(),
                      }
                    : null,
                }
              : { code: trr.code, message: trr.message }),
          },
          spotPairs: spot.ok
            ? { count: spot.items.length, listed: spot.items.includes(symbol) }
            : { error: spot.error },
          futuresContracts: fut.ok ? { count: fut.items.length } : { error: fut.error },
        });
        if (r.kind !== 'ok' || trr.kind !== 'ok' || !spot.ok || !fut.ok) process.exitCode = 1;
        break;
      }
      case 'observation:list': {
        const status = arg('--status') as never;
        const r = await ctx.get(ObservationReadService).list({ status, limit: 500, offset: 0 });
        out(
          process.argv.includes('--json')
            ? r
            : [
                `${r.total} observations (prices: LBank Spot trades; provisional unless FINAL)`,
                ...r.rows.map(
                  (o) =>
                    `${o.crawlAt}  start ${o.window?.start ?? 'pending'} (${o.window?.source ?? '—'})  ${o.symbol.padEnd(10)} ${o.stars}★  ${(o.pair.symbol ?? '—').padEnd(14)} ${o.status.padEnd(16)} ref ${o.reference.price ?? '—'}${o.reference.delayMs !== null ? ` +${(o.reference.delayMs / 1000).toFixed(3)}s` : ''}  highest ${o.highest?.pct ? `${Number(o.highest.pct).toFixed(3)}%` : '—'}${o.timeToHigh.ms !== null ? ` after ${(o.timeToHigh.ms / 1000).toFixed(3)}s` : ''}  lowest ${o.lowest?.pct ? `${Number(o.lowest.pct).toFixed(3)}%` : '—'}  minutes ${o.coverage.minutesPresent}/${o.coverage.minutesExpected ?? '—'}${o.flags.length ? `  flags ${o.flags.join(',')}` : ''}`,
                ),
              ].join('\n'),
        );
        break;
      }
      case 'observation:check': {
        const c = await ctx.get(ObservationReadService).routingCheck();
        out(c);
        if (!c.ok) process.exitCode = 1;
        break;
      }
      case 'observation:time-to-high': {
        const a = await timeToHighAudit(
          ctx.get(DataSource),
          ctx.get(ObservationReadService),
          cfg.DATA_SOURCE,
        );
        out(process.argv.includes('--json') ? a : renderTimeToHighAudit(a));
        if (!a.ok) process.exitCode = 1;
        break;
      }
      case 'observation:path': {
        const db = ctx.get(DataSource);
        let id = arg('--id');
        if (process.argv.includes('--latest'))
          id = (
            (await db.query(
              `SELECT id FROM lbank_observation WHERE provider_id = $1 AND observation_start IS NOT NULL
                ORDER BY observation_start DESC, id LIMIT 1`,
              [cfg.DATA_SOURCE],
            )) as Array<{ id: string }>
          )[0]?.id;
        if (!id || !/^[0-9a-f-]{36}$/i.test(id)) {
          process.stderr.write(
            'usage: observation:path (--id OBSERVATION_ID | --latest) [--json]\n',
          );
          process.exitCode = 2;
          break;
        }
        const v = await ctx.get(PricePathService).path(id);
        if (!v || 'unchanged' in v) {
          process.stderr.write(`no observation ${id}\n`);
          process.exitCode = 1;
          break;
        }
        if (process.argv.includes('--json')) {
          out(v);
          break;
        }
        const [e] = (await db.query(
          `SELECT e.symbol, e.star_count FROM lbank_observation o JOIN lbank_obs_event e ON e.id = o.event_id
            WHERE o.id = $1`,
          [id],
        )) as Array<{ symbol: string; star_count: number }>;
        out(`observation ${id}\n${renderPricePath(v, e?.symbol ?? '?', e?.star_count ?? 0)}`);
        break;
      }
      case 'observation:path-check': {
        const a = await pricePathAudit(
          ctx.get(DataSource),
          ctx.get(PricePathService),
          ctx.get(ObservationReadService),
          cfg.DATA_SOURCE,
        );
        out(process.argv.includes('--json') ? a : renderPricePathAudit(a));
        if (!a.ok) process.exitCode = 1;
        break;
      }
      default:
        process.stdout.write(HELP);
        process.exitCode = 2;
    }
  } finally {
    await ctx.close();
  }
}

/** A refused user change as a plain CLI error (its message is written for people). */
function cliUserError(err: unknown): never {
  throw err instanceof UserError ? new Error(err.message) : err;
}

/**
 * A password from a hidden prompt on a terminal, or the first line of stdin when piped
 * (`printf %s "$PASS" | npm run cli -- users:add …`). Never taken from argv, which shell history keeps.
 */
async function readSecret(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    let data = '';
    for await (const chunk of stdin) data += String(chunk);
    const line = data.split(/\r?\n/)[0] ?? '';
    if (!line) throw new Error('no password on stdin');
    return line;
  }
  process.stdout.write(prompt);
  return new Promise((resolve, reject) => {
    let value = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const done = (err?: Error) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off('data', onData);
      process.stdout.write('\n');
      if (err) reject(err);
      else resolve(value);
    };
    const onData = (ch: string) => {
      for (const c of ch) {
        if (c === '\r' || c === '\n')
          return done(value ? undefined : new Error('no password entered'));
        if (c === '\u0003') return done(new Error('cancelled'));
        if (c === '\u007f' || c === '\b') value = value.slice(0, -1);
        else value += c;
      }
    };
    stdin.on('data', onData);
  });
}

/**
 * Schema migrations without booting the application: the same connection options and migration
 * list as the app (`database/typeorm-options.ts`), each migration in its own transaction.
 */
async function database(cmd: 'db:migrate' | 'db:status' | 'db:revert', cfg: AppConfig) {
  const dataSource = new DataSource(
    buildDataSourceOptions(
      (key) => cfg[key as keyof AppConfig] as string | number | boolean | undefined,
    ),
  );
  await dataSource.initialize();
  try {
    if (cmd === 'db:migrate') {
      const applied = await dataSource.runMigrations({ transaction: 'each' });
      process.stdout.write(
        applied.length
          ? `applied ${applied.length} migration(s):\n${applied.map((m) => `  ${m.name}`).join('\n')}\n`
          : 'database is up to date\n',
      );
    } else if (cmd === 'db:revert') {
      await dataSource.undoLastMigration({ transaction: 'each' });
      process.stdout.write('reverted the most recent migration\n');
    } else {
      const runner = dataSource.createQueryRunner();
      const executed = new Set(
        (await runner.hasTable('migrations'))
          ? (
              (await dataSource.query(`SELECT name FROM migrations ORDER BY id`)) as Array<{
                name: string;
              }>
            ).map((r) => r.name)
          : [],
      );
      await runner.release();
      const names = dataSource.migrations.map((m) => m.name ?? m.constructor.name);
      for (const name of names)
        process.stdout.write(`  [${executed.has(name) ? 'x' : ' '}] ${name}\n`);
      const pending = names.filter((n) => !executed.has(n)).length;
      process.stdout.write(
        pending ? `${pending} pending: run \`npm run db:migrate\`\n` : 'database is up to date\n',
      );
      if (pending) process.exitCode = 1;
    }
  } finally {
    await dataSource.destroy();
  }
}

/** Human-readable calculation trace (PDF p.20 #2). */
function renderTrace(t: Record<string, unknown>): string {
  const r = t.record as Record<string, unknown>;
  const cur = t.current as { label: string; formula: string; status: string };
  const daily = t.daily as {
    asOfDate: string;
    latestCompletedDate: string;
    used: Array<{
      dateUtc: string;
      volumeUsd: string | null;
      marketCapUsd: string | null;
      vmc: string | null;
      closeUsd: string | null;
      valid: boolean | null;
      revision: number | null;
      invalidReasons: string[];
    }>;
  };
  const windows = t.windows as Array<{
    days: number;
    role: string;
    formula: string;
    comparison: string | null;
  }>;
  const elig = t.eligibility as {
    status: string;
    reasons: string[];
    assetClass: string;
    classSource: string;
  };
  const ranking = t.ranking as {
    version: string | null;
    pointsFormula: string;
    strengthFormula: string;
  };
  const lb = t.lbank as {
    status: string;
    reason: string | null;
    pairs: Array<{ marketPair: string; mapping: string; trading: string }>;
  };
  const batch = t.batch as {
    id: string;
    slotTime: string;
    crawledAt: string;
    status: string;
    isLive: boolean;
  };
  const lines = [
    `${r.symbol} · ${r.name} · CMC id ${r.cmcId}${batch.isLive ? '' : '   [SYNTHETIC fixture data]'}`,
    `batch ${batch.id} · slot ${batch.slotTime} · crawled ${batch.crawledAt} · ${batch.status}`,
    `rank ${r.rank ?? 'n/a'} · cap ${r.capUsd ?? 'n/a'} USD · volume 24h ${r.volume24hUsd ?? 'n/a'} USD · price ${r.priceUsd ?? 'n/a'} USD · age ${r.ageDays ?? 'n/a'} days`,
    '',
    `Current observation (${cur.status}): ${cur.label}`,
    `  ${cur.formula}`,
    '',
    `Completed UTC daily rows used (as-of ${daily.asOfDate}; newest = ${daily.latestCompletedDate}):`,
    '  date        volume_usd            market_cap_usd          vmc                      close        rev',
    ...daily.used.map(
      (d) =>
        `  ${d.dateUtc}  ${(d.volumeUsd ?? '—').padEnd(20)}  ${(d.marketCapUsd ?? '—').padEnd(22)}  ${(d.vmc ?? (d.valid === false ? `invalid: ${d.invalidReasons.join(',')}` : 'missing')).slice(0, 24).padEnd(24)} ${(d.closeUsd ?? '—').slice(0, 12).padEnd(12)} ${d.revision ?? '-'}`,
    ),
    '',
    'Windows:',
    ...windows.flatMap((w) => [
      `  ${w.days}d (${w.role})`,
      `    ${w.formula}`,
      ...(w.comparison ? [`    ${w.comparison}`] : []),
    ]),
    '',
    `Ranking ${ranking.version ?? 'none (scanned before weighted_star_v1)'}: points ${ranking.pointsFormula}; strength ${ranking.strengthFormula}`,
    `Stars ${r.stars} · eligibility ${elig.status}${elig.reasons.length ? ` (${elig.reasons.join(', ')})` : ''} · class ${elig.assetClass} [${elig.classSource}]`,
    `LBank ${lb.status}${lb.reason ? ` (${lb.reason})` : ''}: ${lb.pairs.map((p) => `${p.marketPair} ${p.mapping}/${p.trading}`).join('; ') || 'no pairs'}`,
    `queue ${r.inQueue ? `#${r.queueOrder}` : 'no'} · flags ${[...(r.flags as string[]), ...(r.venueFlags as string[])].join(', ') || 'none'}`,
    `ruleset ${r.rulesetVersion} · config ${r.configVersion} · inputs ${r.inputsHash} · computed ${r.computedAt}`,
  ];
  return lines.join('\n');
}

/** Display rounding only (the JSON output and exports keep full precision). */
const pct = (v: string | null) => (v === null ? '—' : `${new D(v).toFixed(2)} %`);

/** Star-group report as text (PDF p.9): FINAL events only in the return statistics. */
function renderObservationStatus(
  s: Awaited<ReturnType<ObservationReadService['summary']>> & {
    routing: Awaited<ReturnType<ObservationReadService['routingCheck']>>;
  },
): string {
  const f = s.summary.final;
  const pct = (v: string | null) => (v === null ? '—' : `${Number(v).toFixed(2)} %`);
  return [
    `LBank Spot Price Observation (${s.rulesVersion}); prices: ${s.priceSource}`,
    `cutover: ${s.cutover.cutoverAt ?? 'not set'}${s.cutover.passed ? ' (passed)' : ''}`,
    `last run: ${s.lastRun ? `${s.lastRun.status} ${s.lastRun.startedAt}` : 'none'}; last successful ${s.lastSuccessfulRunAt ?? 'never'}`,
    `observations: ${s.summary.total.events} events on ${s.summary.total.coins} coins; ` +
      Object.entries(s.summary.byStatus)
        .filter(([, c]) => c.events)
        .map(([k, c]) => `${k} ${c.events}`)
        .join(', '),
    `FINAL ${s.rulesVersion} (denominator): ${f.events} events, ${f.coins} coins — highest return median ${pct(f.highest.median)}, mean ${pct(f.highest.mean)}; lowest return median ${pct(f.lowest.median)}, mean ${pct(f.lowest.mean)}; flagged single-trade extremes ${f.flagged.singleTrade.events}, delayed references ${f.flagged.delayedReference.events}`,
    `not in statistics: ACTIVE ${s.summary.provisional.events}, PARTIAL ${s.summary.partial.events}, NO_TRADES ${s.summary.noTrades.events}, UNVERIFIABLE ${s.summary.unverifiable.events}, no measurement ${s.summary.unmeasured.events}`,
    `freshness: ${s.freshness.activeObservations} active; oldest open data through ${s.freshness.oldestOpenDataThrough ?? '—'}${s.freshness.oldestOpenLagMs !== null ? ` (${Math.round(s.freshness.oldestOpenLagMs / 60_000)} min behind)` : ''}; last LBank fetch ${s.freshness.lastSourceFetchAt ?? 'never'}; ${s.freshness.pairsWithFetchErrors} pairs with fetch errors; ${s.freshness.observationsAwaitingVerification} awaiting trade checks`,
    `last run fetched new data: ${s.lastRun?.fetchedNewData ?? '—'} (candles stored ${s.lastRun?.candlesStored ?? '—'}, trade minutes checked ${s.lastRun?.tradeMinutesChecked ?? '—'})`,
    `routing check: ${s.routing.ok ? 'ok' : 'PROBLEM'} (${s.routing.batchesAfterCutover} batches after the cutover, ${s.routing.batchesWithoutIntake.length} without intake, ${s.routing.deletedBatches} deleted, ${s.routing.legacyEventsAfterCutover} legacy events after it, ${s.routing.eventsWithoutObservation} events without observation, ${s.routing.duplicateKeysAcrossTrackers} keys in both, ${s.routing.observationsWithoutStart} without a start yet)`,
    ...s.deletions.map(
      (d) =>
        `deleted cohort ${d.id}: ${d.events} events of ${d.batches} batches through ${d.throughCrawledAt} (batch ${d.throughBatchId}) removed ${d.deletedAt}; kept only in the recovery backup`,
    ),
  ].join('\n');
}

function renderForwardSummary(s: Awaited<ReturnType<ForwardReadService['summary']>>): string {
  const by = s.counts.byStatus as Record<string, number>;
  const lines = [
    `Star Event Forward Test (${s.rulesVersion}) · ${s.providerName}${s.isLive === false ? '   [SYNTHETIC fixture data]' : ''}`,
    `Horizon: ${s.horizon.rule}`,
    `Events ${s.counts.events} on ${s.counts.watchlistAssets} assets · ${Object.entries(by)
      .map(([k, v]) => `${k} ${v}`)
      .join(' · ')}`,
    `Last trigger ${s.lastTrigger ? `${s.lastTrigger.triggeredAt} (queue ${s.lastTrigger.queueStatus ?? '—'}: ${s.lastTrigger.created} new, ${s.lastTrigger.ignored} already recorded, ${s.lastTrigger.rejected} rejected)` : 'never'}`,
    `Last daily update ${s.lastUpdate ? `${s.lastUpdate.startedAt} for ${s.lastUpdate.updateDate}: ${s.lastUpdate.status}` : 'never'}; last successful ${s.lastSuccessfulUpdate?.finishedAt ?? 'never'}`,
    ...(s.lastUpdate?.checks
      ? [
          `  checked ${s.lastUpdate.checks.checked}: ${s.lastUpdate.checks.newRecord} new highest High, ${s.lastUpdate.checks.unchanged} unchanged, ${s.lastUpdate.checks.dataUnavailable} data unavailable, ${s.lastUpdate.checks.errors} errors, ${s.lastUpdate.checks.notDue} not due`,
        ]
      : []),
    `High coverage: ${s.coverage.coveredDays}/${s.coverage.completedDays} completed days covered, ${s.coverage.missingDays} missing, ${s.coverage.invalidDays} invalid, ${s.coverage.day0Unresolved} events with day 0 unresolved`,
    '',
    'group  events assets  final incompl pending | n    median      mean        p25         p75   (final peak_return_pct)',
    ...s.cohort.map((g) =>
      [
        (g.group === 'all' ? 'all' : `${g.group}★`).padEnd(6),
        String(g.events).padStart(6),
        String(g.distinctAssets).padStart(6),
        String(g.final).padStart(6),
        String(g.incomplete).padStart(7),
        String(g.pending).padStart(7),
        ' |',
        String(g.finalReturns.n).padEnd(4),
        pct(g.finalReturns.median).padStart(10),
        pct(g.finalReturns.mean).padStart(10),
        pct(g.finalReturns.p25).padStart(10),
        pct(g.finalReturns.p75).padStart(10),
      ].join(' '),
    ),
    '',
    '',
    ...forwardGroupTable('By detection-time pass pattern (3d/7d/30d)', s.cohortByPattern),
    '',
    ...forwardGroupTable(
      'By weighted-points band (complete scores; incomplete scores apart)',
      s.cohortByPointsBand,
    ),
    '',
    `Correlated observations (all): ${(() => {
      const c = s.cohort.find((g) => g.group === 'all')!.correlation;
      return `${c.assetsWithMultipleEvents} assets with several events (${c.eventsOnRepeatedAssets} events), ${c.sameAssetOverlaps} overlapping same-asset pairs, ${c.datesWithMultipleEvents} of ${c.detectionDates} detection dates with several events`;
    })()}`,
    ...(s.warnings.length ? ['', ...s.warnings.map((w) => `! ${w}`)] : []),
    '',
    s.notice,
  ];
  return lines.join('\n');
}

function forwardGroupTable(
  title: string,
  groups: Awaited<ReturnType<ForwardReadService['summary']>>['cohortByPattern'],
): string[] {
  return [
    `${title}:`,
    `  ${'group'.padEnd(44)} events  coins  final  incompl  pending |  n   median     mean`,
    ...groups.map(
      (g) =>
        `  ${g.group.padEnd(44)} ${String(g.events).padStart(6)} ${String(g.distinctAssets).padStart(6)} ${String(g.final).padStart(6)} ${String(g.incomplete).padStart(8)} ${String(g.pending).padStart(8)} | ${String(g.finalReturns.n).padStart(3)} ${pct(g.finalReturns.median).padStart(9)} ${pct(g.finalReturns.mean).padStart(9)}`,
    ),
  ];
}

function renderForwardEvents(rows: ForwardEventRow[], total: number): string {
  if (!rows.length) return 'No events in this view.';
  return [
    `${rows.length} of ${total} events (newest first)`,
    'detected (UTC)     ★ symbol      cmc_id   ref price      status              peak High      return       peak at / interval        checked through   last check        flags',
    ...rows.map((e) => {
      const o = e.outcome;
      const ret = o?.peakReturnPct
        ? `${o.peakKind === 'EXACT' ? '' : '≥'}${pct(o.peakReturnPct)}`
        : '—';
      return [
        e.detectedAt.slice(0, 16).replace('T', ' '),
        String(e.starCount),
        e.symbol.slice(0, 10).padEnd(10),
        String(e.cmcId).padStart(7),
        new D(e.referencePriceUsd).toSignificantDigits(8).toFixed().padStart(13),
        e.status.padEnd(19),
        (o?.peakHighUsd ? new D(o.peakHighUsd).toSignificantDigits(8).toFixed() : '—').padStart(13),
        ret.padStart(11),
        (o?.peakAt ? o.peakAt.slice(0, 16).replace('T', ' ') : (o?.peakDate ?? '—')).padEnd(24),
        (e.check.checkedThrough ?? '—').padEnd(16),
        e.check.status.padEnd(16),
        e.qualityFlags.join(',') || '',
      ].join('  ');
    }),
    '',
    '≥ = provisional lower bound (window open, final day pending or coverage incomplete).',
  ].join('\n');
}

function fakePreview(tz: string): string[] {
  const now = new Date();
  return formatTier1Report({
    generatedAt: now,
    slotTime: slotOf(now),
    crawledAt: now,
    timezone: tz,
    providerName: 'Fake preview data (NOT real)',
    isLive: false,
    attribution: null,
    batchStatus: 'COMPLETE',
    batchReasons: [],
    queueStatus: 'PUBLISHED',
    counts: { assets: 8041, screened: 1200, eligible: 212, queue: 2 },
    rows: [
      {
        order: 1,
        cmcId: 990001,
        symbol: 'FAKE1',
        stars: 2,
        pass: { d3: 'YES', d7: 'NO', d30: 'YES' },
        multiple: { d3: 2, d7: 1.333, d30: 4 },
        currentVmc: 0.2,
        capUsd: 1e8,
        lbankPairs: ['FAKE1/USDT'],
      },
      {
        order: 2,
        cmcId: 990002,
        symbol: 'FAKE2',
        stars: 1,
        pass: { d3: 'NO', d7: 'N/A', d30: 'YES' },
        multiple: { d3: 1.2, d7: null, d30: 1.9 },
        currentVmc: 0.031,
        capUsd: 4e7,
        lbankPairs: ['FAKE2/USDT', 'FAKE2/BTC'],
      },
    ],
    warnings: [],
  });
}

main().catch((err) => {
  process.stderr.write(`${redact(err instanceof Error ? err.message : String(err))}\n`);
  process.exit(1);
});
