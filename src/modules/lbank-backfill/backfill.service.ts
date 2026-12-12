import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { InjectDataSource } from '@nestjs/typeorm';
import { CronJob } from 'cron';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type { DataSource } from 'typeorm';

import { redact } from '../../common/security/redact.js';
import { D } from '../../common/utils/decimal.js';

import { APP_CONFIG, type AppConfig } from '../../config/index.js';

import { V3_KLINE_MAX } from '../lbank-observation/futures-candle.js';
import type { LbankMarketSource } from '../lbank-observation/lbank-market.source.js';
import { type Assessment, assess } from '../lbank-observation/observation-assess.js';
import {
  type Bar,
  type MinuteCheck,
  type PairSync,
  barMap,
  lbankContractFromUrl,
  observationWindow,
  resolveSpotPair,
} from '../lbank-observation/observation-rules.js';
import {
  CLOSED_BAR_MARGIN_MS,
  KLINE_MAX_SIZE,
  SPOT_LOOKBACK_MS,
} from '../lbank-observation/observation.constants.js';
import { LeaseService } from '../pipeline/lease.service.js';
import type { ResolvedPair } from '../strategy/index.js';

import { futuresColumns, spotColumns } from './backfill-columns.js';
import { type LiveHealth, gate } from './backfill-gate.js';
import {
  type CmcFuturesList,
  type LegacyFuturesMapping,
  ceilMin,
  floorMin,
  futuresBackfill,
  legacyFuturesMapping,
  legacyStart,
} from './backfill-rules.js';
import { BACKFILL_SOURCE } from './backfill-source.js';
import { BackfillStoreService } from './backfill-store.service.js';
import {
  BACKFILL_COHORT,
  BACKFILL_FROM,
  BACKFILL_SPOT_RULES_VERSION,
  BF_FLAG,
  LIVE_LBANK_PROVIDERS,
  MAX_ATTEMPTS,
  MINUTE_MS,
  TICK_MAX_MS,
} from './backfill.constants.js';
import { BfFuturesObservation } from './entities/bf-futures-observation.entity.js';
import { BfObservation } from './entities/bf-observation.entity.js';
import { BfPlan } from './entities/bf-plan.entity.js';

export const BACKFILL_LEASE = 'lbank-backfill';
const CRON_NAME = 'lbank-backfill';
const LEASE_TTL_MS = 5 * 60_000;

/** One legacy forward-test event with the records its window start and mapping are read from. */
export interface LegacyEventRow {
  id: string;
  provider_id: string;
  cmc_id: number;
  symbol: string;
  detected_at: Date;
  created_at: Date;
  cmc_price: string;
  source_batch_id: string;
  lbank_pairs: ResolvedPair[];
  triggered_at: Date | null;
  pipeline_run_id: string | null;
  st_status: string | null;
  st_started: Date | null;
  st_finished: Date | null;
  st_attempts: number | null;
  sr_finished: Date | null;
  sr_attempts: number | null;
  sr_queue_status: string | null;
  spot_list_at: Date | null;
}

export interface TickReport {
  phase: string;
  paused: string | null;
  spot: { requests: number; stored: number; seriesDone: number; seriesLeft: number };
  futures: { requests: number; stored: number; seriesDone: number; seriesLeft: number };
  trades: { minutes: number; requests: number; verified: number };
  /** Finished series moved into day archives this tick (M033). */
  archive: { series: number; days: number; deletedRows: number; mismatched: string[] };
  built: number;
  ms: number;
  notes: string[];
}

interface SeriesRow {
  key: string;
  from_minute: Date;
  until_minute: Date;
  synced_until: Date | null;
  unsupported_at: Date | null;
  failures: number;
  last_error: string | null;
  first_bar_at?: Date | null;
}

const errText = (err: unknown) => redact(err).slice(0, 300);
const stopsTick = (err: unknown) => err instanceof Error && err.name === 'SourceUnavailableError';

/**
 * The LBank backfill job (docs/lbank-backfill.md, ADR-0023): DATA ONLY. Under its own lease, each tick
 * (when switched on) first checks the live LBank clients (`backfill-gate.ts`) and pauses on any
 * contention, then advances one phase:
 *  1. plan (once): the fixed range [2026-11-03, the run's first minute) and the series to download —
 *     the Spot pair and Futures contract of every legacy event, and of every current observation;
 *  2. candles: Spot 1-minute candles (2 000 per request) and Futures MARKET 1-minute candles (1 000 per
 *     request) of every series, oldest first, on the backfill's own clients;
 *  3. verify: per legacy pair, the live Spot rules (`assess`) on the stored candles; the trades of
 *     every minute they ask for are read and checked (up to MAX_ATTEMPTS per minute), then each event's
 *     backfilled observation (Spot + Futures) is stored;
 *  4. done.
 * It never writes a live table and never runs a strategy or a simulation.
 */
@Injectable()
export class BackfillService implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly log = new Logger(BackfillService.name);
  private running = false;
  private holder: string | null = null;

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    @Inject(BACKFILL_SOURCE) private readonly source: LbankMarketSource,
    private readonly store: BackfillStoreService,
    private readonly registry: SchedulerRegistry,
    private readonly leases: LeaseService,
  ) {}

  get providerId() {
    return this.cfg.DATA_SOURCE;
  }

  onApplicationBootstrap() {
    const c = this.cfg;
    if (!c.SCHEDULER_ENABLED || !c.LBANK_BACKFILL_ENABLED || !c.LBANK_BACKFILL_CRON.trim()) return;
    const job = CronJob.from({
      cronTime: c.LBANK_BACKFILL_CRON,
      timeZone: 'UTC',
      onTick: () => void this.scheduledTick(),
      start: true,
    });
    this.registry.addCronJob(CRON_NAME, job);
    this.log.log(`LBank backfill "${c.LBANK_BACKFILL_CRON}" UTC (data only)`);
  }

  async beforeApplicationShutdown() {
    if (this.registry.doesExist('cron', CRON_NAME)) void this.registry.getCronJob(CRON_NAME).stop();
    const holder = this.holder;
    if (holder) await this.leases.release(BACKFILL_LEASE, holder).catch(() => undefined);
  }

  private async scheduledTick() {
    try {
      const r = await this.tick();
      if ('skipped' in r) return;
      if (r.phase === 'done' && !r.built && !this.cfg.LBANK_BACKFILL_FOLLOW_MINUTES) {
        // Nothing left: stop asking every minute.
        if (this.registry.doesExist('cron', CRON_NAME))
          void this.registry.getCronJob(CRON_NAME).stop();
        this.log.log('LBank backfill done; its job stops until the next restart');
        return;
      }
      if (r.paused) this.log.log(`LBank backfill paused: ${r.paused}`);
      else if (r.phase === 'done' && !r.built && !r.spot.requests && !r.futures.requests) return;
      else
        this.log.log(
          `LBank backfill ${r.phase}: Spot ${r.spot.requests} req (${r.spot.seriesLeft} series left), Futures ${r.futures.requests} req (${r.futures.seriesLeft} left), trades ${r.trades.requests} req / ${r.trades.minutes} min, ${r.built} built`,
        );
    } catch (err) {
      this.log.error(`LBank backfill failed: ${redact(err)}`);
    }
  }

  /** One tick under the backfill lease (`force` skips the live-contention check: CLI only). */
  async tick(
    opts: { force?: boolean; maxMs?: number } = {},
  ): Promise<TickReport | { skipped: string }> {
    if (this.running) return { skipped: 'a backfill tick is already running in this process' };
    const holder = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
    if (!(await this.leases.acquire(BACKFILL_LEASE, holder, LEASE_TTL_MS)))
      return { skipped: 'another instance holds the backfill lease' };
    this.running = true;
    this.holder = holder;
    try {
      return await this.run(opts);
    } finally {
      this.running = false;
      this.holder = null;
      await this.leases.release(BACKFILL_LEASE, holder).catch(() => undefined);
    }
  }

  private async run(opts: { force?: boolean; maxMs?: number }): Promise<TickReport> {
    const started = Date.now();
    const deadline = started + (opts.maxMs ?? TICK_MAX_MS);
    const now = new Date();
    const plan = await this.ensurePlan(now);
    const report: TickReport = {
      phase: plan.phase,
      paused: null,
      spot: { requests: 0, stored: 0, seriesDone: 0, seriesLeft: 0 },
      futures: { requests: 0, stored: 0, seriesDone: 0, seriesLeft: 0 },
      trades: { minutes: 0, requests: 0, verified: 0 },
      archive: { series: 0, days: 0, deletedRows: 0, mismatched: [] },
      built: 0,
      ms: 0,
      notes: [],
    };
    const plans = this.db.getRepository(BfPlan);
    // The live jobs come first, also while following the present after the history is done.
    if (!opts.force) {
      const g = gate(await this.liveHealth(), now.getTime());
      if (!g.run) {
        report.paused = g.reason;
        await plans.update(
          { cohort: BACKFILL_COHORT },
          { pausedReason: g.reason, pausedAt: now, lastTickAt: now, ticks: plan.ticks + 1 },
        );
        report.ms = Date.now() - started;
        return report;
      }
    }
    // Pairs and contracts of signals published since the plan get their own series (7 days before).
    await this.addCurrentSeries(now);
    if (plan.phase === 'candles') {
      // Archiving is database work only: it runs beside the downloads, never in front of them.
      const [s, f] = await Promise.all([
        this.spotCandles(plan, deadline, report),
        this.futuresCandles(plan, deadline, report),
        this.archiveDone(deadline, report),
      ]);
      if (s && f) await this.setPhase('verify', now);
    } else {
      // After the history: every series follows the present (LBANK_BACKFILL_FOLLOW_MINUTES), and the
      // Spot trade checks run once the Spot series are caught up (they share the Spot client).
      await this.reopenForFollow(now);
      const [s] = await Promise.all([
        this.spotCandles(plan, deadline, report),
        this.futuresCandles(plan, deadline, report),
        this.archiveDone(deadline, report),
      ]);
      if (s && (plan.phase === 'verify' || plan.phase === 'build')) {
        const done = await this.verifyAndBuild(deadline, report);
        if (done) await this.setPhase('done', new Date());
      }
    }
    await this.db.query(
      `UPDATE lbank_bf_plan SET paused_reason = NULL, paused_at = NULL, last_tick_at = $2, ticks = ticks + 1,
              spot_requests = spot_requests + $3, v3_requests = v3_requests + $4
        WHERE cohort = $1`,
      [
        BACKFILL_COHORT,
        now,
        report.spot.requests + report.trades.requests,
        report.futures.requests,
      ],
    );
    report.phase = (await plans.findOneByOrFail({ cohort: BACKFILL_COHORT })).phase;
    report.ms = Date.now() - started;
    return report;
  }

  /**
   * Moves the raw candles of every finished series into day archives (BackfillStoreService.archiveSeries),
   * until the deadline. Readers merge archives and raw rows, so this never changes a value.
   */
  private async archiveDone(deadline: number, r: TickReport): Promise<void> {
    for (const [venue, series, raw, archive, col] of [
      [
        'spot',
        'lbank_bf_spot_series',
        'lbank_bf_spot_candle',
        'lbank_bf_spot_candle_archive',
        'pair_symbol',
      ],
      [
        'futures',
        'lbank_bf_futures_series',
        'lbank_bf_futures_candle',
        'lbank_bf_futures_candle_archive',
        'contract',
      ],
    ] as const) {
      // Whole UTC days a series is synced past, whether its download is still running or it follows
      // the present: those days can no longer change.
      const keys = (await this.db.query(
        `SELECT s.${col} AS key, s.synced_until FROM ${series} s
          WHERE s.synced_until IS NOT NULL
            AND EXISTS (SELECT 1 FROM ${raw} c WHERE c.${col} = s.${col}
                           AND c.open_time < date_trunc('day', s.synced_until AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
                           AND NOT EXISTS (SELECT 1 FROM ${archive} a WHERE a.${col} = c.${col}
                                              AND a.utc_date = (c.open_time AT TIME ZONE 'UTC')::date))
          ORDER BY s.synced_until`,
      )) as Array<{ key: string; synced_until: Date }>;
      for (const { key, synced_until } of keys) {
        if (Date.now() >= deadline) return;
        const a = await this.store.archiveSeries(
          venue,
          key,
          deadline,
          new Date(),
          synced_until.getTime(),
        );
        r.archive.days += a.days;
        r.archive.deletedRows += a.deleted;
        r.archive.mismatched.push(...a.mismatched);
        if (a.finished) r.archive.series++;
      }
    }
  }

  /**
   * Follow the present (operator decision 2026-12-12): a series whose download is done and that is at
   * least LBANK_BACKFILL_FOLLOW_MINUTES behind the last closed minute gets that minute as its new end
   * and is downloaded again from where it stopped. Unsupported series are left alone.
   */
  private async reopenForFollow(now: Date): Promise<void> {
    const lag = this.cfg.LBANK_BACKFILL_FOLLOW_MINUTES;
    if (!lag) return;
    const closed = new Date(floorMin(now.getTime() - CLOSED_BAR_MARGIN_MS));
    const behind = new Date(closed.getTime() - lag * MINUTE_MS);
    for (const table of ['lbank_bf_spot_series', 'lbank_bf_futures_series'])
      await this.db.query(
        `UPDATE ${table} SET until_minute = $1, done_at = NULL
          WHERE done_at IS NOT NULL AND unsupported_at IS NULL AND synced_until IS NOT NULL
            AND synced_until <= $2 AND until_minute < $1`,
        [closed, behind],
      );
  }

  /**
   * A series for every Spot pair and Futures contract of a current observation that has none yet,
   * from 7 days (and an hour) before its first window start, so `/pre` has its 7 days. Reads the live
   * tables, never writes them.
   */
  private async addCurrentSeries(now: Date): Promise<void> {
    const closed = new Date(floorMin(now.getTime() - CLOSED_BAR_MARGIN_MS));
    const back = `interval '7 days 1 hour'`;
    await this.db.query(
      `INSERT INTO lbank_bf_spot_series (pair_symbol, roles, from_minute, until_minute)
       SELECT o.pair_symbol, '{current}', date_trunc('minute', min(o.observation_start)) - ${back}, $2
         FROM lbank_observation o
        WHERE o.provider_id = $1 AND o.observation_start IS NOT NULL AND o.pair_symbol IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM lbank_bf_spot_series s WHERE s.pair_symbol = o.pair_symbol)
        GROUP BY o.pair_symbol
       HAVING date_trunc('minute', min(o.observation_start)) - ${back} < $2
       ON CONFLICT (pair_symbol) DO NOTHING`,
      [this.providerId, closed],
    );
    await this.db.query(
      `INSERT INTO lbank_bf_futures_series (contract, roles, from_minute, until_minute)
       SELECT f.contract, '{current}', date_trunc('minute', min(o.observation_start)) - ${back}, $2
         FROM lbank_futures_observation f JOIN lbank_observation o ON o.id = f.observation_id
        WHERE o.provider_id = $1 AND o.observation_start IS NOT NULL AND f.contract IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM lbank_bf_futures_series s WHERE s.contract = f.contract)
        GROUP BY f.contract
       HAVING date_trunc('minute', min(o.observation_start)) - ${back} < $2
       ON CONFLICT (contract) DO NOTHING`,
      [this.providerId, closed],
    );
  }

  private async setPhase(phase: string, at: Date) {
    await this.db.getRepository(BfPlan).update({ cohort: BACKFILL_COHORT }, { phase, phaseAt: at });
  }

  private async liveHealth(): Promise<LiveHealth[]> {
    const rows = (await this.db.query(
      `SELECT provider_id, state::text AS state, retry_after_until, suspended_reason, consecutive_failures,
              last_failure_at, last_status_code
         FROM source_health WHERE provider_id = ANY($1)`,
      [[...LIVE_LBANK_PROVIDERS]],
    )) as Array<{
      provider_id: string;
      state: string | null;
      retry_after_until: Date | null;
      suspended_reason: string | null;
      consecutive_failures: number;
      last_failure_at: Date | null;
      last_status_code: number | null;
    }>;
    return rows.map((r) => ({
      providerId: r.provider_id,
      state: r.state,
      retryAfterUntil: r.retry_after_until,
      suspendedReason: r.suspended_reason,
      consecutiveFailures: r.consecutive_failures,
      lastFailureAt: r.last_failure_at,
      lastStatusCode: r.last_status_code,
    }));
  }

  // ── Plan ────────────────────────────────────────────────────────────────────────────────────

  /** The plan row, made once: the fixed range and every series to download (with its roles). */
  async ensurePlan(now: Date): Promise<BfPlan> {
    const plans = this.db.getRepository(BfPlan);
    const existing = await plans.findOneBy({ cohort: BACKFILL_COHORT });
    if (existing) return existing;
    const from = new Date(BACKFILL_FROM);
    // Through the run's first closed minute: every signal published by then has its 7 days before.
    const until = new Date(floorMin(now.getTime() - CLOSED_BAR_MARGIN_MS));
    const targets = await this.targets();
    await this.db.transaction(async (m) => {
      await m.query(
        `INSERT INTO lbank_bf_plan (cohort, from_minute, until_minute, phase, phase_at, notes)
         VALUES ($1, $2, $3, 'candles', $4, $5) ON CONFLICT (cohort) DO NOTHING`,
        [BACKFILL_COHORT, from, until, now, JSON.stringify(targets.notes)],
      );
      for (const [table, key, map] of [
        ['lbank_bf_spot_series', 'pair_symbol', targets.pairs],
        ['lbank_bf_futures_series', 'contract', targets.contracts],
      ] as const)
        for (const [k, roles] of map)
          await m.query(
            `INSERT INTO ${table} (${key}, roles, from_minute, until_minute) VALUES ($1, $2, $3, $4)
             ON CONFLICT (${key}) DO UPDATE SET roles = (SELECT array_agg(DISTINCT r) FROM unnest(${table}.roles || EXCLUDED.roles) r)`,
            [k, [...roles].sort(), from, until],
          );
    });
    this.log.log(
      `LBank backfill planned: ${targets.pairs.size} Spot pairs, ${targets.contracts.size} Futures contracts, ${from.toISOString()} → ${until.toISOString()}`,
    );
    return plans.findOneByOrFail({ cohort: BACKFILL_COHORT });
  }

  /** The Spot pairs and Futures contracts of the legacy events and of the current observations. */
  async targets() {
    const pairs = new Map<string, Set<string>>();
    const contracts = new Map<string, Set<string>>();
    const add = (m: Map<string, Set<string>>, k: string, role: string) =>
      m.set(k, (m.get(k) ?? new Set()).add(role));
    const lists = await this.futuresLists();
    const events = await this.legacyEvents();
    let spotNone = 0;
    let futuresNone = 0;
    for (const e of events) {
      const sp = resolveSpotPair(e.lbank_pairs);
      if (sp.status === 'OK' && sp.symbol) add(pairs, sp.symbol, 'legacy');
      else spotNone++;
      const fm = this.futuresMapping(e, lists);
      if (fm.status === 'OK' && fm.contract) add(contracts, fm.contract, 'legacy');
      else futuresNone++;
    }
    const current = (await this.db.query(
      `SELECT o.pair_symbol, f.contract FROM lbank_observation o
         LEFT JOIN lbank_futures_observation f ON f.observation_id = o.id
        WHERE o.provider_id = $1 AND o.observation_start IS NOT NULL`,
      [this.providerId],
    )) as Array<{ pair_symbol: string | null; contract: string | null }>;
    for (const c of current) {
      if (c.pair_symbol) add(pairs, c.pair_symbol, 'current');
      if (c.contract) add(contracts, c.contract, 'current');
    }
    return {
      pairs,
      contracts,
      notes: {
        legacyEvents: events.length,
        legacyWithoutSpotPair: spotNone,
        legacyWithoutFuturesContract: futuresNone,
        currentObservations: current.length,
      },
    };
  }

  async legacyEvents(ids?: readonly string[]): Promise<LegacyEventRow[]> {
    return (await this.db.query(
      `SELECT e.id, e.provider_id, e.cmc_id, e.symbol, e.detected_at, e.created_at,
              e.snapshot_price_usd::text AS cmc_price, e.source_batch_id, e.lbank_pairs,
              tr.triggered_at, tr.pipeline_run_id,
              st.status::text AS st_status, st.started_at AS st_started, st.finished_at AS st_finished,
              st.attempts AS st_attempts,
              sr.finished_at AS sr_finished, sr.attempts AS sr_attempts, sr.queue_status::text AS sr_queue_status,
              vc.finished_at AS spot_list_at
         FROM forward_event e
         LEFT JOIN forward_trigger_run tr ON tr.id = e.trigger_run_id
         LEFT JOIN pipeline_stage st ON st.run_id = tr.pipeline_run_id AND st.stage = 'scan'
         LEFT JOIN scan_run sr ON sr.batch_id = e.source_batch_id
         LEFT JOIN venue_crawl vc ON vc.id = sr.lbank_crawl_id
        WHERE e.provider_id = $1 ${ids ? 'AND e.id = ANY($2)' : ''}
        ORDER BY e.detected_at, e.id`,
      ids ? [this.providerId, ids] : [this.providerId],
    )) as LegacyEventRow[];
  }

  /** Every complete CMC LBank Futures list, with its contracts by CMC id (from each market URL). */
  async futuresLists(): Promise<CmcFuturesList[]> {
    const rows = (await this.db.query(
      `SELECT id, finished_at, pairs FROM venue_crawl
        WHERE provider_id = $1 AND kind = 'lbank_futures_pairs' AND status = 'COMPLETE'
        ORDER BY finished_at`,
      [this.providerId],
    )) as Array<{
      id: string;
      finished_at: Date;
      pairs: Array<{ baseCurrencyId?: number; marketUrl?: string | null }>;
    }>;
    return rows.map((r) => {
      const by = new Map<number, string[]>();
      for (const p of r.pairs ?? []) {
        const c = lbankContractFromUrl(p.marketUrl ?? null);
        if (!c || typeof p.baseCurrencyId !== 'number') continue;
        by.set(p.baseCurrencyId, [...(by.get(p.baseCurrencyId) ?? []), c]);
      }
      return { id: r.id, finishedAtMs: r.finished_at.getTime(), contractsByCmcId: by };
    });
  }

  futuresMapping(e: LegacyEventRow, lists: readonly CmcFuturesList[]): LegacyFuturesMapping {
    return legacyFuturesMapping({
      cmcId: e.cmc_id,
      t0Ms: e.detected_at.getTime(),
      lists,
      maxAgeMs: this.cfg.EXCHANGE_LISTS_MAX_AGE_HOURS * 3_600_000,
    });
  }

  startOf(e: LegacyEventRow) {
    return legacyStart({
      crawlAt: e.detected_at,
      cmcQuoteAt: null,
      pipelineRunId: e.pipeline_run_id,
      scanStage: e.st_status
        ? {
            status: e.st_status,
            startedAt: e.st_started,
            finishedAt: e.st_finished,
            attempts: e.st_attempts ?? 0,
          }
        : null,
      scanRun: e.sr_queue_status
        ? {
            finishedAt: e.sr_finished,
            attempts: e.sr_attempts ?? 0,
            queueStatus: e.sr_queue_status,
          }
        : null,
      intakeAt: e.triggered_at,
      eventCommittedAt: e.created_at,
      jobSeenAt: null,
    });
  }

  // ── Candles ─────────────────────────────────────────────────────────────────────────────────

  private async seriesLeft(table: string, key: string): Promise<SeriesRow[]> {
    return (await this.db.query(
      `SELECT ${key} AS key, from_minute, until_minute, synced_until, unsupported_at, failures, last_error
         FROM ${table} WHERE done_at IS NULL ORDER BY (NOT ('legacy' = ANY(roles))), ${key}`,
    )) as SeriesRow[];
  }

  /** Spot candles until the deadline; true when every series is done. */
  private async spotCandles(plan: BfPlan, deadline: number, r: TickReport): Promise<boolean> {
    const left = await this.seriesLeft('lbank_bf_spot_series', 'pair_symbol');
    r.spot.seriesLeft = left.length;
    for (const s of left) {
      while (Date.now() < deadline) {
        const at = new Date();
        const from = (s.synced_until ?? s.from_minute).getTime();
        const until = s.until_minute.getTime();
        if (from >= until) {
          await this.finishSeries('lbank_bf_spot_series', 'pair_symbol', s.key, at);
          r.spot.seriesDone++;
          break;
        }
        const size = Math.min(KLINE_MAX_SIZE, Math.ceil((until - from) / MINUTE_MS));
        let fetch;
        try {
          r.spot.requests++;
          fetch = await this.source.klines(s.key, from, size);
        } catch (err) {
          if (stopsTick(err)) {
            r.notes.push(`Spot client: ${errText(err)}`);
            return false;
          }
          await this.seriesFailure(
            'lbank_bf_spot_series',
            'pair_symbol',
            s,
            from,
            size,
            errText(err),
            at,
            r,
          );
          break;
        }
        const res = fetch.response;
        if (res.kind === 'unsupported') {
          await this.db.query(
            `UPDATE lbank_bf_spot_series SET unsupported_at = $2, done_at = $2, requests = requests + 1,
                    last_error = $3, last_attempt_at = $2 WHERE pair_symbol = $1`,
            [s.key, at, `${res.code} ${res.message}`],
          );
          r.spot.seriesDone++;
          break;
        }
        if (res.kind === 'error') {
          await this.seriesFailure(
            'lbank_bf_spot_series',
            'pair_symbol',
            s,
            from,
            size,
            `${res.code ?? 'no code'} ${res.message}`,
            at,
            r,
          );
          break;
        }
        const closed = res.closed.filter((b) => b.openMs >= from && b.openMs < until);
        const stored = closed.length ? await this.store.insertSpotBars(s.key, closed, at) : 0;
        r.spot.stored += stored;
        // As the live sync: every minute up to the last closed bar's end was answered (LBank serves a
        // bar for every minute from the pair's first trade, starting there when `time` is earlier); a
        // bar at or past `until` answers the whole range; no bar at all answers the page's minutes.
        const next = res.closed.some((b) => b.openMs >= until)
          ? until
          : closed.length
            ? closed.at(-1)!.openMs + MINUTE_MS
            : Math.min(until, from + size * MINUTE_MS);
        s.synced_until = new Date(Math.max(next, from + MINUTE_MS));
        await this.db.query(
          `UPDATE lbank_bf_spot_series SET synced_until = $2, requests = requests + 1, bars = bars + $3,
                  failures = 0, last_error = NULL, last_attempt_at = $4,
                  first_bar_at = coalesce(first_bar_at, $5) WHERE pair_symbol = $1`,
          [s.key, s.synced_until, stored, at, closed[0] ? new Date(closed[0].openMs) : null],
        );
      }
      if (Date.now() >= deadline) return false;
    }
    return (await this.seriesLeft('lbank_bf_spot_series', 'pair_symbol')).length === 0 && !!plan;
  }

  /** Futures candles until the deadline; true when every series is done. */
  private async futuresCandles(plan: BfPlan, deadline: number, r: TickReport): Promise<boolean> {
    const left = await this.seriesLeft('lbank_bf_futures_series', 'contract');
    r.futures.seriesLeft = left.length;
    for (const s of left) {
      while (Date.now() < deadline) {
        const at = new Date();
        const from = (s.synced_until ?? s.from_minute).getTime();
        const until = s.until_minute.getTime();
        if (from >= until) {
          await this.finishSeries('lbank_bf_futures_series', 'contract', s.key, at);
          r.futures.seriesDone++;
          break;
        }
        // V3 returns `limit` bars ENDING at startTime: ask for the page [from, last].
        const last = Math.min(from + (V3_KLINE_MAX - 1) * MINUTE_MS, until - MINUTE_MS);
        const limit = (last - from) / MINUTE_MS + 1;
        r.futures.requests++;
        const fetch = await this.source.futuresCandles(s.key, last, limit);
        const res = fetch.response;
        if (!res) {
          if (fetch.error && /unavailable|circuit|budget|Retry-After/i.test(fetch.error)) {
            r.notes.push(`V3 client: ${fetch.error.slice(0, 200)}`);
            return false;
          }
          await this.seriesFailure(
            'lbank_bf_futures_series',
            'contract',
            s,
            from,
            limit,
            fetch.error ?? 'no response',
            at,
            r,
          );
          break;
        }
        if (res.kind === 'unsupported') {
          await this.db.query(
            `UPDATE lbank_bf_futures_series SET unsupported_at = $2, done_at = $2, requests = requests + 1,
                    last_error = $3, last_attempt_at = $2 WHERE contract = $1`,
            [s.key, at, `${res.code} ${res.message}`],
          );
          r.futures.seriesDone++;
          break;
        }
        if (res.kind === 'error') {
          await this.seriesFailure(
            'lbank_bf_futures_series',
            'contract',
            s,
            from,
            limit,
            `${res.code ?? 'no code'} ${res.message}`,
            at,
            r,
          );
          break;
        }
        const closed = res.closed.filter((b) => b.openMs >= from && b.openMs <= last);
        const stored = closed.length ? await this.store.insertFuturesBars(s.key, closed, at) : 0;
        r.futures.stored += stored;
        s.synced_until = new Date(last + MINUTE_MS);
        await this.db.query(
          `UPDATE lbank_bf_futures_series SET synced_until = $2, requests = requests + 1, bars = bars + $3,
                  failures = 0, last_error = NULL, last_attempt_at = $4 WHERE contract = $1`,
          [s.key, s.synced_until, stored, at],
        );
      }
      if (Date.now() >= deadline) return false;
    }
    return (await this.seriesLeft('lbank_bf_futures_series', 'contract')).length === 0 && !!plan;
  }

  private async finishSeries(table: string, key: string, k: string, at: Date) {
    await this.db.query(`UPDATE ${table} SET done_at = $2 WHERE ${key} = $1`, [k, at]);
  }

  /**
   * A failed page: counted; after MAX_ATTEMPTS failures in a row the page is skipped (its minutes
   * stay missing, a gap in every window touching them: never filled) and the series moves on.
   */
  private async seriesFailure(
    table: string,
    key: string,
    s: SeriesRow,
    from: number,
    minutes: number,
    error: string,
    at: Date,
    r: TickReport,
  ) {
    const failures = s.failures + 1;
    const skip = failures >= MAX_ATTEMPTS;
    const next = skip
      ? new Date(Math.min(s.until_minute.getTime(), from + minutes * MINUTE_MS))
      : s.synced_until;
    await this.db.query(
      `UPDATE ${table} SET failures = $2, last_error = $3, last_attempt_at = $4, requests = requests + 1,
              synced_until = $5 WHERE ${key} = $1`,
      [s.key, skip ? 0 : failures, error, at, next],
    );
    s.failures = skip ? 0 : failures;
    s.synced_until = next;
    if (r.notes.length < 20)
      r.notes.push(
        `${s.key} ${new Date(from).toISOString()}: ${error}${skip ? ' (page skipped: a gap)' : ''}`,
      );
  }

  // ── Verify and build ────────────────────────────────────────────────────────────────────────

  /** Checks the trades the Spot rules ask for, pair by pair, and stores each pair's observations. */
  private async verifyAndBuild(deadline: number, r: TickReport): Promise<boolean> {
    const built = new Set(
      (
        (await this.db.query(`SELECT forward_event_id FROM lbank_bf_observation`)) as Array<{
          forward_event_id: string;
        }>
      ).map((x) => x.forward_event_id),
    );
    const events = (await this.legacyEvents()).filter((e) => !built.has(e.id));
    if (!events.length) return true;
    const lists = await this.futuresLists();
    const byPair = new Map<string, LegacyEventRow[]>();
    for (const e of events) {
      const sp = resolveSpotPair(e.lbank_pairs);
      const k = sp.status === 'OK' && sp.symbol ? sp.symbol : '';
      byPair.set(k, [...(byPair.get(k) ?? []), e]);
    }
    for (const [symbol, list] of byPair) {
      if (Date.now() >= deadline) return false;
      const finished = await this.verifyPair(symbol || null, list, deadline, r);
      if (!finished) return false;
      r.built += await this.buildEvents(symbol || null, list, lists, new Date());
    }
    return false;
  }

  /** Pair data for a set of windows: bars from 1 h before the first start, checks, sync state. */
  private async pairData(symbol: string, list: readonly LegacyEventRow[]) {
    const starts = list
      .map((e) => this.startOf(e))
      .filter((s): s is NonNullable<typeof s> => !!s)
      .map((s) => observationWindow(s.at));
    if (!starts.length) return null;
    const from = Math.min(...starts.map((w) => w.startMinuteMs)) - SPOT_LOOKBACK_MS;
    const to = Math.max(...starts.map((w) => w.endMinuteExclusiveMs));
    const [series] = (await this.db.query(
      `SELECT synced_until, unsupported_at, failures, last_error, done_at FROM lbank_bf_spot_series WHERE pair_symbol = $1`,
      [symbol],
    )) as Array<{
      synced_until: Date | null;
      unsupported_at: Date | null;
      failures: number;
      last_error: string | null;
      done_at: Date | null;
    }>;
    const bars = await this.store.spotBars(symbol, from, to);
    const checks = await this.store.loadChecks(symbol, from, to);
    const now = Date.now();
    const sync: PairSync = {
      syncedUntilMs: series?.synced_until?.getTime() ?? null,
      unsupported: !!series?.unsupported_at,
      lastFetchFailed: (series?.failures ?? 0) > 0,
      closedNowMs: floorMin(now - CLOSED_BAR_MARGIN_MS),
    };
    return { bars, barsByMinute: barMap(bars), checks, sync, series: series ?? null };
  }

  private assessEvent(
    e: LegacyEventRow,
    data: Awaited<ReturnType<BackfillService['pairData']>>,
    now: Date,
  ): Assessment {
    const sp = resolveSpotPair(e.lbank_pairs);
    const start = this.startOf(e);
    const t0 = e.detected_at;
    return assess({
      now,
      t0,
      start: start?.at ?? null,
      cmcPrice: new D(e.cmc_price),
      mapping: sp.status,
      mappingReasons: sp.reasons,
      bars: data?.bars ?? [],
      barsByMinute: data?.barsByMinute ?? new Map(),
      checks: data?.checks ?? new Map(),
      sync: data?.sync ?? {
        syncedUntilMs: null,
        unsupported: false,
        lastFetchFailed: false,
        closedNowMs: floorMin(now.getTime()),
      },
      unsupportedSince: data?.series?.unsupported_at ?? null,
      // LBank's own Spot list was not stored before 2026-11-24: the candles are the evidence.
      spotListed: null,
      // Futures LISTING evidence needs LBank's contract list near the signal: none stored then.
      futures: { status: 'UNKNOWN', reasons: ['FUTURES_SNAPSHOT_MISSING'] },
      fetchError: data?.series && data.series.failures > 0 ? data.series.last_error : null,
      mappingSnapshotOld:
        !!e.spot_list_at &&
        t0.getTime() - e.spot_list_at.getTime() > this.cfg.LBANK_PAIRS_REFRESH_DAYS * 86_400_000,
    });
  }

  /** Trade checks of one pair's windows until no attemptable minute is asked for; false at the deadline. */
  private async verifyPair(
    symbol: string | null,
    list: readonly LegacyEventRow[],
    deadline: number,
    r: TickReport,
  ): Promise<boolean> {
    if (!symbol) return true;
    const data = await this.pairData(symbol, list);
    if (!data) return true;
    const now = new Date();
    const attempted = new Set<number>();
    for (let round = 0; round < 64; round++) {
      const needs = new Set<number>();
      for (const e of list) {
        let a: Assessment;
        try {
          a = this.assessEvent(e, data, now);
        } catch {
          continue; // reported when built
        }
        for (const m of a.needs) {
          const bar = data.barsByMinute.get(m);
          const c = data.checks.get(m);
          if (
            !attempted.has(m) &&
            bar?.volume.gt(0) &&
            c?.status !== 'VERIFIED' &&
            c?.status !== 'PAIR_UNSUPPORTED' &&
            (c?.attempts ?? 0) < MAX_ATTEMPTS
          )
            needs.add(m);
        }
      }
      if (!needs.size) return true;
      for (const m of [...needs].sort((a, b) => a - b)) {
        if (Date.now() >= deadline) return false;
        attempted.add(m);
        const rep = await this.store.checkMinute(symbol, data.barsByMinute.get(m)!);
        r.trades.minutes++;
        r.trades.requests += rep.requests;
        if (rep.check.status === 'VERIFIED') r.trades.verified++;
        data.checks.set(m, rep.check);
        if (
          rep.check.status === 'FETCH_FAILED' &&
          /circuit|budget|Retry-After|unavailable/i.test(rep.check.error ?? '')
        )
          return false;
      }
    }
    return true;
  }

  /** Stores the backfilled observation (Spot + Futures) of each event; returns how many. */
  async buildEvents(
    symbol: string | null,
    list: readonly LegacyEventRow[],
    lists: readonly CmcFuturesList[],
    now: Date,
  ): Promise<number> {
    const data = symbol ? await this.pairData(symbol, list) : null;
    let n = 0;
    for (const e of list) {
      const sp = resolveSpotPair(e.lbank_pairs);
      const start = this.startOf(e);
      const a = this.assessEvent(e, data, now);
      const cols = spotColumns(a);
      const fm = this.futuresMapping(e, lists);
      const w = start
        ? { startMs: start.at.getTime(), endMs: start.at.getTime() + 168 * 3_600_000 }
        : null;
      let fBars: Awaited<ReturnType<BackfillStoreService['futuresBars']>> = [];
      let fThrough: number | null = null;
      let fUnsupported = false;
      if (fm.status === 'OK' && fm.contract && w) {
        const [fs] = (await this.db.query(
          `SELECT synced_until, unsupported_at FROM lbank_bf_futures_series WHERE contract = $1`,
          [fm.contract],
        )) as Array<{ synced_until: Date | null; unsupported_at: Date | null }>;
        fThrough = fs?.synced_until?.getTime() ?? null;
        fUnsupported = !!fs?.unsupported_at;
        fBars = await this.store.futuresBars(fm.contract, floorMin(w.startMs), ceilMin(w.endMs));
      }
      const fut = futuresBackfill({
        mapping: fm,
        window: w,
        bars: fBars,
        throughMs: fThrough,
        unsupported: fUnsupported,
      });
      const flags = [
        ...cols.flags,
        ...(start && start.method !== 'SCAN_COMMIT' ? [BF_FLAG.startNotScanCommit] : []),
      ];
      await this.db.transaction(async (m) => {
        await m.getRepository(BfObservation).upsert(
          {
            cohort: BACKFILL_COHORT,
            providerId: e.provider_id,
            forwardEventId: e.id,
            cmcId: e.cmc_id,
            t0: e.detected_at,
            startMethod: start?.method ?? null,
            startUncertain: start?.uncertain ?? null,
            startEvidence: (start?.evidence ?? null) as never,
            observationStart: start?.at ?? null,
            observationEnd: start ? new Date(start.at.getTime() + 168 * 3_600_000) : null,
            pairSymbol: sp.symbol,
            quoteAsset: sp.quote,
            mappingStatus: sp.status,
            mappingReasons: sp.reasons,
            mappingEvidence: sp.evidence as never,
            ...cols,
            referencePrice: cols.referencePrice as never,
            referenceQty: cols.referenceQty as never,
            highestPrice: cols.highestPrice as never,
            highestReturnPct: cols.highestReturnPct as never,
            lowestPrice: cols.lowestPrice as never,
            lowestReturnPct: cols.lowestReturnPct as never,
            lowBeforeHighestPrice: cols.lowBeforeHighestPrice as never,
            flags,
            flagsEvidence: {
              ...a.flagsEvidence,
              mappingSnapshot: {
                cmcLbankSpotListFetchedAt: e.spot_list_at?.toISOString() ?? null,
                refreshDays: this.cfg.LBANK_PAIRS_REFRESH_DAYS,
              },
            },
            rulesVersion: BACKFILL_SPOT_RULES_VERSION,
            builtAt: now,
          },
          { conflictPaths: ['forwardEventId'] },
        );
        const [{ id } = { id: '' }] = (await m.query(
          `SELECT id FROM lbank_bf_observation WHERE forward_event_id = $1`,
          [e.id],
        )) as Array<{ id: string }>;
        const fc = futuresColumns(fm, fut);
        await m.getRepository(BfFuturesObservation).upsert(
          {
            observationId: id,
            ...fc,
            mappingEvidence: fc.mappingEvidence as never,
            reconstructedReferencePrice: fc.reconstructedReferencePrice as never,
            highestPrice: fc.highestPrice as never,
            highestReturnPct: fc.highestReturnPct as never,
            lowestPrice: fc.lowestPrice as never,
            lowestReturnPct: fc.lowestReturnPct as never,
            builtAt: now,
          },
          { conflictPaths: ['observationId'] },
        );
      });
      n++;
    }
    return n;
  }

  /** Rebuild every stored observation from the stored data (no LBank request). */
  async rebuild(): Promise<number> {
    const events = await this.legacyEvents();
    const lists = await this.futuresLists();
    const byPair = new Map<string, LegacyEventRow[]>();
    for (const e of events) {
      const sp = resolveSpotPair(e.lbank_pairs);
      const k = sp.status === 'OK' && sp.symbol ? sp.symbol : '';
      byPair.set(k, [...(byPair.get(k) ?? []), e]);
    }
    let n = 0;
    for (const [symbol, list] of byPair)
      n += await this.buildEvents(symbol || null, list, lists, new Date());
    return n;
  }

  // ── Status ──────────────────────────────────────────────────────────────────────────────────

  async status() {
    const plan = await this.db.getRepository(BfPlan).findOneBy({ cohort: BACKFILL_COHORT });
    const series = async (table: string) =>
      (
        (await this.db.query(
          `SELECT count(*)::int AS total, count(*) FILTER (WHERE done_at IS NOT NULL)::int AS done,
                count(*) FILTER (WHERE unsupported_at IS NOT NULL)::int AS unsupported,
                coalesce(sum(requests), 0)::int AS requests, coalesce(sum(bars), 0)::bigint::text AS bars
           FROM ${table}`,
        )) as Array<Record<string, unknown>>
      )[0];
    const [trades] = (await this.db.query(
      `SELECT count(*)::int AS minutes, count(*) FILTER (WHERE status = 'VERIFIED')::int AS verified,
              coalesce(sum(pages), 0)::int AS pages FROM lbank_bf_trade_minute`,
    )) as Array<Record<string, unknown>>;
    const byStatus = await this.db.query(
      `SELECT o.status::text AS spot, f.status::text AS futures, count(*)::int AS n
         FROM lbank_bf_observation o LEFT JOIN lbank_bf_futures_observation f ON f.observation_id = o.id
        GROUP BY 1, 2 ORDER BY 1, 2`,
    );
    const archives = async (archive: string, raw: string) =>
      (
        (await this.db.query(
          `SELECT (SELECT count(*)::int FROM ${archive}) AS days,
                  (SELECT coalesce(sum(bars), 0)::bigint::text FROM ${archive}) AS bars,
                  (SELECT pg_size_pretty(coalesce(sum(length(content)), 0)) FROM ${archive}) AS compressed,
                  (SELECT pg_size_pretty(coalesce(sum(raw_bytes), 0)::bigint) FROM ${archive}) AS uncompressed,
                  (SELECT count(*)::bigint::text FROM ${raw}) AS raw_rows_left`,
        )) as Array<Record<string, unknown>>
      )[0];
    const [size] = (await this.db.query(
      `SELECT pg_size_pretty(sum(pg_total_relation_size(c.oid))) AS total
         FROM pg_class c WHERE c.relkind = 'r' AND c.relname LIKE 'lbank_bf_%'`,
    )) as Array<{ total: string | null }>;
    return {
      cohort: BACKFILL_COHORT,
      enabled: this.cfg.LBANK_BACKFILL_ENABLED,
      plan,
      spotSeries: await series('lbank_bf_spot_series'),
      futuresSeries: await series('lbank_bf_futures_series'),
      tradeMinutes: trades,
      archive: {
        spot: await archives('lbank_bf_spot_candle_archive', 'lbank_bf_spot_candle'),
        futures: await archives('lbank_bf_futures_candle_archive', 'lbank_bf_futures_candle'),
      },
      observations: byStatus,
      storage: size?.total ?? null,
    };
  }

  /**
   * The run's progress for the Data page (`GET /api/legacy-observations/progress`): phase, pause,
   * series downloaded, trade checks and events built, archives. Cheap queries only (the archive
   * sizes come from the stored sizes, never from reading the archives).
   */
  async progress() {
    const plan = await this.db.getRepository(BfPlan).findOneBy({ cohort: BACKFILL_COHORT });
    // History done = synced through the plan's end (following the present clears done_at again).
    // Through = how far the supported series reach now: the least and the most advanced one.
    const series = async (table: string) => {
      const [x] = (await this.db.query(
        `SELECT count(*)::int AS total,
                count(*) FILTER (WHERE unsupported_at IS NOT NULL OR done_at IS NOT NULL
                                    OR synced_until >= $1)::int AS done,
                count(*) FILTER (WHERE unsupported_at IS NOT NULL)::int AS unsupported,
                count(*) FILTER (WHERE last_error IS NOT NULL AND done_at IS NULL)::int AS failing,
                min(synced_until) FILTER (WHERE unsupported_at IS NULL) AS oldest,
                max(synced_until) FILTER (WHERE unsupported_at IS NULL) AS newest
           FROM ${table}`,
        [plan?.untilMinute ?? new Date(0)],
      )) as Array<{
        total: number;
        done: number;
        unsupported: number;
        failing: number;
        oldest: Date | null;
        newest: Date | null;
      }>;
      return {
        total: x?.total ?? 0,
        done: x?.done ?? 0,
        unsupported: x?.unsupported ?? 0,
        failing: x?.failing ?? 0,
        through: {
          oldest: x?.oldest?.toISOString() ?? null,
          newest: x?.newest?.toISOString() ?? null,
        },
      };
    };
    const archive = async (table: string) => {
      const [x] = (await this.db.query(
        `SELECT count(*)::int AS days, coalesce(sum(bars), 0)::bigint::text AS bars,
                coalesce(sum(pg_column_size(content)), 0)::bigint::text AS bytes,
                coalesce(sum(raw_bytes), 0)::bigint::text AS raw_bytes
           FROM ${table}`,
      )) as Array<{ days: number; bars: string; bytes: string; raw_bytes: string }>;
      return {
        days: x?.days ?? 0,
        bars: Number(x?.bars ?? 0),
        compressedBytes: Number(x?.bytes ?? 0),
        uncompressedBytes: Number(x?.raw_bytes ?? 0),
      };
    };
    const [trades] = (await this.db.query(
      `SELECT count(*)::int AS minutes, count(*) FILTER (WHERE status = 'VERIFIED')::int AS verified
         FROM lbank_bf_trade_minute`,
    )) as Array<{ minutes: number; verified: number }>;
    const [built] = (await this.db.query(
      `SELECT count(*)::int AS n FROM lbank_bf_observation`,
    )) as Array<{ n: number }>;
    const [size] = (await this.db.query(
      `SELECT coalesce(sum(pg_total_relation_size(c.oid)), 0)::bigint::text AS bytes
         FROM pg_class c WHERE c.relkind = 'r' AND c.relname LIKE 'lbank_bf_%'`,
    )) as Array<{ bytes: string }>;
    const notes = (plan?.notes ?? {}) as { legacyEvents?: number };
    return {
      cohort: BACKFILL_COHORT,
      enabled: this.cfg.LBANK_BACKFILL_ENABLED,
      followMinutes: this.cfg.LBANK_BACKFILL_FOLLOW_MINUTES,
      started: !!plan,
      phase: plan?.phase ?? null,
      phaseAt: plan?.phaseAt?.toISOString() ?? null,
      pausedReason: plan?.pausedReason ?? null,
      pausedAt: plan?.pausedAt?.toISOString() ?? null,
      lastTickAt: plan?.lastTickAt?.toISOString() ?? null,
      createdAt: plan?.createdAt?.toISOString() ?? null,
      range: plan
        ? { from: plan.fromMinute.toISOString(), until: plan.untilMinute.toISOString() }
        : null,
      requests: { spot: plan?.spotRequests ?? 0, futures: plan?.v3Requests ?? 0 },
      spot: await series('lbank_bf_spot_series'),
      futures: await series('lbank_bf_futures_series'),
      trades: { minutes: trades?.minutes ?? 0, verified: trades?.verified ?? 0 },
      events: { total: notes.legacyEvents ?? null, built: built?.n ?? 0 },
      archive: {
        spot: await archive('lbank_bf_spot_candle_archive'),
        futures: await archive('lbank_bf_futures_candle_archive'),
      },
      storageBytes: Number(size?.bytes ?? 0),
    };
  }

  /** Series that answered "unsupported", or that ended with a gap error (the mapping report). */
  async problems() {
    return {
      spot: await this.db.query(
        `SELECT pair_symbol, roles, unsupported_at, last_error, first_bar_at FROM lbank_bf_spot_series
          WHERE unsupported_at IS NOT NULL OR last_error IS NOT NULL OR first_bar_at > from_minute ORDER BY pair_symbol`,
      ),
      futures: await this.db.query(
        `SELECT contract, roles, unsupported_at, last_error FROM lbank_bf_futures_series
          WHERE unsupported_at IS NOT NULL OR last_error IS NOT NULL ORDER BY contract`,
      ),
    };
  }
}

export type { Bar, MinuteCheck };
