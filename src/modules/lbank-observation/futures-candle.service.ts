import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { InjectDataSource } from '@nestjs/typeorm';
import { CronJob } from 'cron';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type { DataSource } from 'typeorm';

import { redact } from '../../common/security/redact.js';
import { D } from '../../common/utils/decimal.js';
import { type Clock, systemClock } from '../../common/utils/time.js';

import { APP_CONFIG, type AppConfig } from '../../config/index.js';

import { LeaseService } from '../pipeline/lease.service.js';
import { CutoverService } from '../star-events/cutover.service.js';

import {
  CANDLE_PRICE_TYPE,
  type CandleNeed,
  type CandlePlanOptions,
  type CandleRequest,
  type FuturesBar,
  needIntervals,
  planCandleFetches,
} from './futures-candle.js';
import { LBANK_MARKET_SOURCE, type LbankMarketSource } from './lbank-market.source.js';
import { MINUTE_MS } from './observation.constants.js';

export const CANDLE_LEASE = 'lbank-futures-candles';
const CRON_NAME = 'lbank-futures-candles';
const LEASE_TTL_MS = 10 * 60_000;
/** A requested minute still missing this long after it closed is a gap (LBank serves every minute). */
const SETTLE_MS = 10 * MINUTE_MS;
/** Windows that ended longer ago than this are no longer read (their tail had two days). */
const ENDED_GRACE = '2 days';

export const CANDLE_PLAN: CandlePlanOptions = {
  youngMs: 6 * 3_600_000,
  youngEveryMs: 5 * MINUTE_MS,
  oldEveryMs: 15 * MINUTE_MS,
  backlogMs: 60 * MINUTE_MS,
  unsupportedEveryMs: 60 * MINUTE_MS,
  dueSlackMs: MINUTE_MS,
  maxRequests: 200,
};

export interface CandleTickReport {
  contracts: number;
  requests: number;
  ok: number;
  failed: number;
  unsupported: number;
  barsStored: number;
  /** Contracts still more than an hour behind after this run (a backfill in progress). */
  behind: number;
  errors: string[];
}

interface SyncRow {
  contract: string;
  from_minute: Date;
  synced_until: Date;
  last_fetch_at: Date | null;
  last_error: string | null;
}

/**
 * LBank Futures 1-minute candles of the traded price (docs/lbank-spot-observation.md § 13d,
 * ADR-0017): every LBANK_FUTURES_CANDLE_CRON, the closed V3 `market` bars of the contracts that open
 * Futures windows need, from each window's start minute, stored once per contract and minute. Its own
 * lease and HTTP client; it reads no Spot price and writes no observation row or result.
 */
@Injectable()
export class FuturesCandleService
  implements OnApplicationBootstrap, BeforeApplicationShutdown, OnApplicationShutdown
{
  private readonly log = new Logger(FuturesCandleService.name);
  clock: Clock = systemClock;
  private running = false;
  private holder: string | null = null;

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    @Inject(LBANK_MARKET_SOURCE) private readonly source: LbankMarketSource,
    private readonly registry: SchedulerRegistry,
    private readonly leases: LeaseService,
    private readonly cutover: CutoverService,
  ) {}

  get providerId() {
    return this.cfg.DATA_SOURCE;
  }

  onApplicationBootstrap() {
    const c = this.cfg;
    if (
      !c.SCHEDULER_ENABLED ||
      !c.LBANK_OBSERVATION_ENABLED ||
      !c.LBANK_FUTURES_ENABLED ||
      !c.LBANK_FUTURES_CANDLES_ENABLED ||
      !c.LBANK_FUTURES_CANDLE_CRON.trim()
    )
      return;
    const job = CronJob.from({
      cronTime: c.LBANK_FUTURES_CANDLE_CRON,
      timeZone: 'UTC',
      onTick: () => void this.scheduledTick(),
      start: true,
    });
    this.registry.addCronJob(CRON_NAME, job);
    this.log.log(`LBank Futures 1-minute candles "${c.LBANK_FUTURES_CANDLE_CRON}" UTC`);
  }

  async beforeApplicationShutdown() {
    if (this.registry.doesExist('cron', CRON_NAME)) void this.registry.getCronJob(CRON_NAME).stop();
    const holder = this.holder;
    if (holder) await this.leases.release(CANDLE_LEASE, holder).catch(() => undefined);
  }

  onApplicationShutdown() {
    if (this.registry.doesExist('cron', CRON_NAME)) void this.registry.getCronJob(CRON_NAME).stop();
  }

  private async scheduledTick() {
    try {
      if (!(await this.cutover.get(this.providerId))) return;
      const r = await this.tick();
      if ('skipped' in r) return;
      if (r.requests)
        this.log.log(
          `Futures candles: ${r.requests} requests (${r.failed} failed, ${r.unsupported} unsupported), ${r.barsStored} bars, ${r.behind} contracts still behind`,
        );
    } catch (err) {
      this.log.error(`LBank Futures candles failed: ${redact(err)}`);
    }
  }

  /** One collection run under the candle lease (skipped while another holds it). */
  async tick(): Promise<CandleTickReport | { skipped: string }> {
    if (this.running) return { skipped: 'a run is already in progress in this process' };
    const holder = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
    if (!(await this.leases.acquire(CANDLE_LEASE, holder, LEASE_TTL_MS)))
      return { skipped: 'another instance holds the Futures candle lease' };
    this.running = true;
    this.holder = holder;
    try {
      return await this.run();
    } finally {
      this.running = false;
      this.holder = null;
      await this.leases.release(CANDLE_LEASE, holder).catch(() => undefined);
    }
  }

  /** Each contract with a Futures window that has not ended more than two days ago. */
  async needs(): Promise<CandleNeed[]> {
    const rows = (await this.db.query(
      `SELECT f.contract, o.observation_start AS start, o.observation_end AS "end"
         FROM lbank_futures_observation f
         JOIN lbank_observation o ON o.id = f.observation_id
        WHERE o.provider_id = $1 AND f.mapping_status = 'OK' AND f.contract IS NOT NULL
          AND o.observation_start IS NOT NULL AND o.observation_end IS NOT NULL
          AND o.observation_end > now() - interval '${ENDED_GRACE}'`,
      [this.providerId],
    )) as Array<{ contract: string; start: Date; end: Date }>;
    const sync = new Map(
      (
        (await this.db.query(
          `SELECT contract, from_minute, synced_until, last_fetch_at, last_error FROM lbank_futures_candle_sync`,
        )) as SyncRow[]
      ).map((s) => [s.contract, s]),
    );
    const by = new Map<string, Array<{ startMs: number; endMs: number }>>();
    for (const r of rows) {
      const list = by.get(r.contract) ?? [];
      list.push({ startMs: r.start.getTime(), endMs: r.end.getTime() });
      by.set(r.contract, list);
    }
    return [...by].map(([contract, windows]) => {
      const s = sync.get(contract);
      return {
        contract,
        intervals: needIntervals(windows),
        newestStartMs: Math.max(...windows.map((w) => w.startMs)),
        syncFromMs: s ? s.from_minute.getTime() : null,
        syncedUntilMs: s ? s.synced_until.getTime() : null,
        lastFetchMs: s?.last_fetch_at ? s.last_fetch_at.getTime() : null,
        unsupported: s?.last_error === 'UNSUPPORTED',
      };
    });
  }

  private async run(): Promise<CandleTickReport> {
    const needs = await this.needs();
    const plan = planCandleFetches(needs, this.clock.now().getTime(), CANDLE_PLAN);
    const report: CandleTickReport = {
      contracts: needs.length,
      requests: 0,
      ok: 0,
      failed: 0,
      unsupported: 0,
      barsStored: 0,
      behind: 0,
      errors: [],
    };
    const failedContracts = new Set<string>();
    for (const req of plan) {
      // A failed request stops that contract for this run (its later chunks would only repeat it).
      if (failedContracts.has(req.contract)) continue;
      const done = await this.fetchAndStore(
        req,
        needs.find((n) => n.contract === req.contract)!,
      );
      report.requests++;
      if (done.kind === 'ok') {
        report.ok++;
        report.barsStored += done.stored;
      } else if (done.kind === 'unsupported') {
        report.unsupported++;
        failedContracts.add(req.contract);
      } else {
        report.failed++;
        failedContracts.add(req.contract);
        if (report.errors.length < 5) report.errors.push(`${req.contract}: ${done.error}`);
      }
    }
    const closedTo = Math.floor((this.clock.now().getTime() - 5_000) / MINUTE_MS) * MINUTE_MS;
    for (const n of await this.needs()) {
      const until = n.syncedUntilMs ?? n.intervals[0]?.fromMs ?? closedTo;
      if (closedTo - until > CANDLE_PLAN.backlogMs && n.intervals.some((x) => x.toMs > until))
        report.behind++;
    }
    return report;
  }

  /**
   * One request: the closed bars it returned inside [fromMs, toMs) are stored (first write wins); the
   * sync record advances through the last bar received, or through the whole range once it is older
   * than SETTLE_MS (a minute LBank did not serve by then is a gap, never filled).
   */
  private async fetchAndStore(
    req: CandleRequest,
    need: CandleNeed,
  ): Promise<
    { kind: 'ok'; stored: number } | { kind: 'unsupported' } | { kind: 'error'; error: string }
  > {
    const f = await this.source.futuresCandles(req.contract, req.startTimeMs, req.limit);
    const at = f.fetchedAt;
    const r = f.response;
    if (!r || r.kind === 'error') {
      const error = (f.error ?? (r?.kind === 'error' ? `${r.code ?? ''} ${r.message}` : 'failed'))
        .trim()
        .slice(0, 300);
      await this.recordAttempt(req, need, at, { error });
      return { kind: 'error', error };
    }
    if (r.kind === 'unsupported') {
      await this.recordAttempt(req, need, at, { error: 'UNSUPPORTED' });
      return { kind: 'unsupported' };
    }
    const bars = r.closed.filter((b) => b.openMs >= req.fromMs && b.openMs < req.toMs);
    const stored = await this.store(req.contract, bars, at);
    const lastEnd = bars.length ? bars.at(-1)!.openMs + MINUTE_MS : req.fromMs;
    const through = at.getTime() - req.toMs >= SETTLE_MS ? req.toMs : Math.max(req.fromMs, lastEnd);
    await this.recordAttempt(req, need, at, { through, stored });
    return { kind: 'ok', stored };
  }

  /** Inserts closed bars (exact digits, MARKET only); existing minutes are kept as they are. */
  private async store(contract: string, bars: readonly FuturesBar[], at: Date): Promise<number> {
    if (!bars.length) return 0;
    const col = (f: (b: FuturesBar) => string) => bars.map(f);
    const res = (await this.db.query(
      `INSERT INTO lbank_futures_candle
         (contract, open_time, price_type, open, high, low, close, qty, amount, fetched_at)
       SELECT $1, t.open_time, $2, t.open, t.high, t.low, t.close, t.qty, t.amount, $3
         FROM unnest($4::timestamptz[], $5::numeric[], $6::numeric[], $7::numeric[], $8::numeric[],
                     $9::numeric[], $10::numeric[])
              AS t(open_time, open, high, low, close, qty, amount)
       ON CONFLICT (contract, open_time) DO NOTHING
       RETURNING 1`,
      [
        contract,
        CANDLE_PRICE_TYPE,
        at,
        col((b) => new Date(b.openMs).toISOString()),
        col((b) => b.open.toFixed()),
        col((b) => b.high.toFixed()),
        col((b) => b.low.toFixed()),
        col((b) => b.close.toFixed()),
        col((b) => b.qty.toFixed()),
        col((b) => b.amount.toFixed()),
      ],
    )) as unknown[];
    return res.length;
  }

  private async recordAttempt(
    req: CandleRequest,
    need: CandleNeed,
    at: Date,
    o: { through?: number; stored?: number; error?: string },
  ): Promise<void> {
    // A window earlier than the stored range restarts the range at it (docs § 13d).
    const restart = need.syncFromMs === null || need.syncFromMs > req.fromMs;
    const from = new Date(restart ? req.fromMs : need.syncFromMs!);
    const through = new Date(
      o.through ?? (restart ? req.fromMs : (need.syncedUntilMs ?? req.fromMs)),
    );
    await this.db.query(
      `INSERT INTO lbank_futures_candle_sync
         (contract, from_minute, synced_until, last_fetch_at, last_stored_at, requests, bars, last_error, last_error_at)
       VALUES ($1, $2, $3, $4, CASE WHEN $5 > 0 THEN $4::timestamptz END, 1, $5, $6, CASE WHEN $6::text IS NOT NULL THEN $4::timestamptz END)
       ON CONFLICT (contract) DO UPDATE SET
         from_minute = CASE WHEN $7 THEN EXCLUDED.from_minute ELSE lbank_futures_candle_sync.from_minute END,
         synced_until = CASE WHEN $7 THEN EXCLUDED.synced_until
                             ELSE greatest(lbank_futures_candle_sync.synced_until, EXCLUDED.synced_until) END,
         last_fetch_at = EXCLUDED.last_fetch_at,
         last_stored_at = coalesce(EXCLUDED.last_stored_at, lbank_futures_candle_sync.last_stored_at),
         requests = lbank_futures_candle_sync.requests + 1,
         bars = lbank_futures_candle_sync.bars + EXCLUDED.bars,
         last_error = EXCLUDED.last_error,
         last_error_at = coalesce(EXCLUDED.last_error_at, lbank_futures_candle_sync.last_error_at)`,
      [req.contract, from, through, at, o.stored ?? 0, o.error ?? null, restart],
    );
    // The need of this run follows what was recorded, so the next chunk continues from it.
    if (restart) need.syncFromMs = from.getTime();
    need.syncedUntilMs = restart
      ? through.getTime()
      : Math.max(need.syncedUntilMs ?? 0, through.getTime());
    need.lastFetchMs = at.getTime();
  }

  /**
   * The stored bars of a contract with open time in [fromMs, toMs), ascending; `q` = the caller's
   * transaction (the export reads everything in one snapshot).
   */
  async load(
    contract: string,
    fromMs: number,
    toMs: number,
    q: Pick<DataSource, 'query'> = this.db,
  ): Promise<FuturesBar[]> {
    if (toMs <= fromMs) return [];
    const rows = (await q.query(
      `SELECT (extract(epoch FROM open_time) * 1000)::bigint::text AS ms, open::text AS open, high::text AS high,
              low::text AS low, close::text AS close, qty::text AS qty, amount::text AS amount
         FROM lbank_futures_candle
        WHERE contract = $1 AND price_type = $2 AND open_time >= $3 AND open_time < $4
        ORDER BY open_time`,
      [contract, CANDLE_PRICE_TYPE, new Date(fromMs), new Date(toMs)],
    )) as Array<Record<'ms' | 'open' | 'high' | 'low' | 'close' | 'qty' | 'amount', string>>;
    return rows.map((x) => ({
      openMs: Number(x.ms),
      open: new D(x.open),
      high: new D(x.high),
      low: new D(x.low),
      close: new D(x.close),
      qty: new D(x.qty),
      amount: new D(x.amount),
    }));
  }

  /** The exclusive end of the minutes requested for a contract (null: never read). */
  async syncedUntil(contract: string): Promise<{ fromMs: number; untilMs: number } | null> {
    const [s] = (await this.db.query(
      `SELECT from_minute, synced_until FROM lbank_futures_candle_sync WHERE contract = $1`,
      [contract],
    )) as Array<{ from_minute: Date; synced_until: Date }>;
    return s ? { fromMs: s.from_minute.getTime(), untilMs: s.synced_until.getTime() } : null;
  }
}
