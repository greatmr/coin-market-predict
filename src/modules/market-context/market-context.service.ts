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
import { isDeepStrictEqual } from 'node:util';
import type { DataSource, EntityManager } from 'typeorm';

import { redact } from '../../common/security/redact.js';
import { D, type DValue } from '../../common/utils/decimal.js';
import { type Clock, systemClock } from '../../common/utils/time.js';

import { APP_CONFIG, type AppConfig } from '../../config/index.js';

import { AppStateService } from '../app-state/app-state.service.js';
import { LeaseService } from '../pipeline/lease.service.js';
import { BENCHMARK_IDS } from '../sources/benchmarks.js';
import { type ContextFetch, TIER1_SOURCE, type Tier1Source } from '../sources/source.types.js';

import { WALK, type WalkState, afterPage, isWalkState, nextEnd } from './backfill-walk.js';
import { type ContextPoint, detectEvents, evaluateSeries } from './context-rules.js';
import {
  BACKFILL_FLOOR,
  CONTEXT_PARAMS,
  CONTEXT_PARAMS_VERSION,
  CONTEXT_SYMBOLS,
  type ContextInterval,
  type ContextSymbol,
  HOUR_MS,
  LOOKBACK_MS,
  sourceOf,
  stepOf,
} from './market-context.constants.js';

export const CONTEXT_LEASE = 'market-context';
const CRON_NAME = 'market-context';
const LEASE_TTL_MS = 20 * 60_000;
/** Hours evaluated per series and tick (the first backfill catches up over a few ticks). */
const EVAL_CHUNK = 20_000;
const INSERT_CHUNK = 500;

export interface ContextTickReport {
  requests: number;
  failed: number;
  rowsInserted: number;
  revisions: number;
  backfillRequests: number;
  /** Backfill pages CMC answered with no rows (a hole in its series, or before its start). */
  emptyPages: number;
  depthDone: string[];
  hoursEvaluated: number;
  eventsStored: number;
  signalsLinked: number;
  errors: string[];
}

interface FetchResult {
  ok: boolean;
  rows: number;
  inserted: number;
  revisions: number;
}

const depthKey = (provider: string, s: ContextSymbol, i: ContextInterval) =>
  `marketContext.depthDone.${provider}.${s}.${i}`;
const walkKey = (provider: string, s: ContextSymbol, i: ContextInterval) =>
  `marketContext.walk.${provider}.${s}.${i}`;

const same = (a: DValue | null, b: string | null) =>
  a === null || b === null ? a === null && b === null : a.eq(new D(b));

/**
 * The BTC / ETH market context job (docs/market-context.md, ADR-0020): every MARKET_CONTEXT_CRON it
 * stores the newest closed CMC hour (and day) of both benchmarks, walks the history back within a
 * request allowance, evaluates the context events of the hours not evaluated yet, and links new
 * LBank observations to the listing snapshots stored at or before their signal time. Its own lease;
 * the shared CMC website client (queue, budget, circuit). Never writes a Tier 1, observation or
 * signal row.
 */
@Injectable()
export class MarketContextService
  implements OnApplicationBootstrap, BeforeApplicationShutdown, OnApplicationShutdown
{
  private readonly log = new Logger(MarketContextService.name);
  clock: Clock = systemClock;
  private running = false;
  private holder: string | null = null;

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    @Inject(TIER1_SOURCE) private readonly source: Tier1Source | null,
    private readonly registry: SchedulerRegistry,
    private readonly leases: LeaseService,
    private readonly state: AppStateService,
  ) {}

  get providerId() {
    return this.cfg.DATA_SOURCE;
  }

  cmcIdOf(s: ContextSymbol): number | null {
    const ids = BENCHMARK_IDS[this.providerId];
    const id = ids ? Number(s === 'BTC' ? ids.btc : ids.eth) : NaN;
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  }

  onApplicationBootstrap() {
    const c = this.cfg;
    if (!c.SCHEDULER_ENABLED || !c.MARKET_CONTEXT_ENABLED || !c.MARKET_CONTEXT_CRON.trim()) return;
    if (!this.source?.contextHistory) return;
    const job = CronJob.from({
      cronTime: c.MARKET_CONTEXT_CRON,
      timeZone: 'UTC',
      onTick: () => void this.scheduledTick(),
      start: true,
    });
    this.registry.addCronJob(CRON_NAME, job);
    this.log.log(`BTC / ETH market context "${c.MARKET_CONTEXT_CRON}" UTC`);
  }

  async beforeApplicationShutdown() {
    if (this.registry.doesExist('cron', CRON_NAME)) void this.registry.getCronJob(CRON_NAME).stop();
    const holder = this.holder;
    if (holder) await this.leases.release(CONTEXT_LEASE, holder).catch(() => undefined);
  }

  onApplicationShutdown() {
    if (this.registry.doesExist('cron', CRON_NAME)) void this.registry.getCronJob(CRON_NAME).stop();
  }

  private async scheduledTick() {
    try {
      const r = await this.tick();
      if ('skipped' in r) return;
      if (r.requests || r.eventsStored || r.signalsLinked || r.errors.length)
        this.log.log(
          `Market context: ${r.requests} requests (${r.failed} failed, ${r.backfillRequests} backfill), ${r.rowsInserted} rows, ${r.revisions} revisions, ${r.hoursEvaluated} hours evaluated, ${r.eventsStored} events, ${r.signalsLinked} signals linked`,
        );
    } catch (err) {
      this.log.error(`Market context failed: ${redact(err)}`);
    }
  }

  /** One run under the context lease (skipped while another holds it). */
  async tick(
    opts: { backfill?: number; revisions?: boolean } = {},
  ): Promise<ContextTickReport | { skipped: string }> {
    if (!this.source?.contextHistory) return { skipped: 'the data source has no context history' };
    if (this.running) return { skipped: 'a run is already in progress in this process' };
    const holder = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
    if (!(await this.leases.acquire(CONTEXT_LEASE, holder, LEASE_TTL_MS)))
      return { skipped: 'another instance holds the market context lease' };
    this.running = true;
    this.holder = holder;
    try {
      return await this.run(opts);
    } finally {
      this.running = false;
      this.holder = null;
      await this.leases.release(CONTEXT_LEASE, holder).catch(() => undefined);
    }
  }

  private async run(opts: { backfill?: number; revisions?: boolean }): Promise<ContextTickReport> {
    const now = this.clock.now();
    const r: ContextTickReport = {
      requests: 0,
      failed: 0,
      rowsInserted: 0,
      revisions: 0,
      backfillRequests: 0,
      emptyPages: 0,
      depthDone: [],
      hoursEvaluated: 0,
      eventsStored: 0,
      signalsLinked: 0,
      errors: [],
    };
    const count = (f: FetchResult) => {
      r.requests++;
      if (!f.ok) r.failed++;
      r.rowsInserted += f.inserted;
      r.revisions += f.revisions;
    };
    // Revisions are checked once a UTC day (the first run after midnight), on the latest 400 periods.
    const revisions = opts.revisions ?? (now.getUTCHours() === 0 && now.getUTCMinutes() < 30);
    for (const s of CONTEXT_SYMBOLS) {
      if (!this.cmcIdOf(s)) continue;
      for (const i of ['1h', '1d'] as const) {
        const closed = floorTo(now, stepOf(i));
        const newest = await this.newestEnd(s, i);
        if (newest && newest >= closed && !revisions) continue;
        count(await this.fetchAndStore(s, i, now, 'latest', now, revisions));
      }
    }
    // Backfill: each symbol's daily series first (its start bounds the hourly one), then hourly.
    // An empty daily page is the start of the series; an empty hourly page is a hole in CMC's
    // series that the walk steps over (backfill-walk.ts), until the daily start.
    let budget = opts.backfill ?? this.cfg.MARKET_CONTEXT_BACKFILL_PER_TICK;
    const series = CONTEXT_SYMBOLS.filter((s) => this.cmcIdOf(s)).flatMap((s) =>
      (['1d', '1h'] as const).map((i) => ({ s, i })),
    );
    let progressed = true;
    while (budget > 0 && progressed) {
      progressed = false;
      for (const { s, i } of series) {
        if (budget <= 0) break;
        if (await this.state.get(depthKey(this.providerId, s, i))) continue;
        const oldest = await this.oldestStart(s, i);
        if (!oldest) continue; // nothing stored yet: the latest fetch comes first
        let floor = BACKFILL_FLOOR;
        if (i === '1h') {
          if (!(await this.state.get(depthKey(this.providerId, s, '1d')))) continue;
          floor = (await this.oldestStart(s, '1d')) ?? BACKFILL_FLOOR;
        }
        const step = stepOf(i);
        const saved = await this.state.get<unknown>(walkKey(this.providerId, s, i));
        const walk: WalkState = isWalkState(saved) ? saved : WALK;
        const end = nextEnd(walk, oldest.getTime(), step);
        if (end < floor.getTime()) {
          await this.markDepth(s, i, now, r);
          continue;
        }
        const f = await this.fetchAndStore(s, i, new Date(end), 'backfill', now, false);
        count(f);
        r.backfillRequests++;
        budget--;
        if (!f.ok) continue;
        progressed = true;
        if (!f.rows) r.emptyPages++;
        if (i === '1d' && !f.rows) {
          await this.markDepth(s, i, now, r);
          continue;
        }
        const next = afterPage(walk, end, f.rows > 0, step);
        if (next.mode !== walk.mode || next.mode !== 'walk')
          await this.state.set(walkKey(this.providerId, s, i), next);
      }
    }
    for (const s of CONTEXT_SYMBOLS) {
      if (!this.cmcIdOf(s)) continue;
      const e = await this.evaluate(s, now);
      r.hoursEvaluated += e.hours;
      r.eventsStored += e.events;
    }
    r.signalsLinked = await this.linkSignals(now);
    return r;
  }

  private async markDepth(s: ContextSymbol, i: ContextInterval, now: Date, r: ContextTickReport) {
    await this.state.set(depthKey(this.providerId, s, i), now.toISOString());
    r.depthDone.push(`${s} ${i}`);
  }

  async depthDone(s: ContextSymbol, i: ContextInterval): Promise<string | null> {
    const v = await this.state.get<string>(depthKey(this.providerId, s, i));
    return v ? String(v) : null;
  }

  private async newestEnd(s: ContextSymbol, i: ContextInterval): Promise<Date | null> {
    const [x] = (await this.db.query(
      `SELECT max(period_end) AS t FROM market_context_row WHERE provider_id = $1 AND symbol = $2 AND granularity = $3`,
      [this.providerId, s, i],
    )) as Array<{ t: Date | null }>;
    return x?.t ?? null;
  }

  private async oldestStart(s: ContextSymbol, i: ContextInterval): Promise<Date | null> {
    const [x] = (await this.db.query(
      `SELECT min(period_start) AS t FROM market_context_row WHERE provider_id = $1 AND symbol = $2 AND granularity = $3`,
      [this.providerId, s, i],
    )) as Array<{ t: Date | null }>;
    return x?.t ?? null;
  }

  /**
   * One history request, recorded in `market_context_fetch` (also when it fails). New periods are
   * inserted as revision 1; with `revisions`, a period whose values differ from its latest stored
   * revision gets a new revision (never an overwrite).
   */
  async fetchAndStore(
    s: ContextSymbol,
    i: ContextInterval,
    timeEnd: Date,
    purpose: 'latest' | 'backfill',
    now: Date,
    revisions: boolean,
  ): Promise<FetchResult> {
    const cmcId = this.cmcIdOf(s)!;
    let f: ContextFetch;
    try {
      f = await this.source!.contextHistory!(cmcId, i, timeEnd, now);
    } catch (err) {
      await this.db.query(
        `INSERT INTO market_context_fetch (provider_id, symbol, granularity, purpose, endpoint, params,
           response_sha256, requested_at, retrieved_at, rows_returned, rows_inserted, revisions, error)
         VALUES ($1, $2, $3, $4, $5, $6, NULL, $7, NULL, 0, 0, 0, $8)`,
        [
          this.providerId,
          s,
          i,
          purpose,
          'history',
          JSON.stringify({ id: String(cmcId), interval: i, timeEnd: timeEnd.toISOString() }),
          now,
          redact(err).slice(0, 2000),
        ],
      );
      return { ok: false, rows: 0, inserted: 0, revisions: 0 };
    }
    return this.db.transaction(async (m) => {
      const [fetch] = (await m.query(
        `INSERT INTO market_context_fetch (provider_id, symbol, granularity, purpose, endpoint, params,
           response_sha256, requested_at, retrieved_at, rows_returned, rows_inserted, revisions, error)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 0, 0, NULL) RETURNING id::text AS id`,
        [
          this.providerId,
          s,
          i,
          purpose,
          f.endpoint,
          JSON.stringify(f.params),
          f.responseSha256,
          now,
          f.retrievedAt,
          f.rows.length,
        ],
      )) as Array<{ id: string }>;
      const counts = await this.storeRows(m, s, i, f, fetch!.id, revisions);
      await m.query(
        `UPDATE market_context_fetch SET rows_inserted = $2, revisions = $3 WHERE id = $1`,
        [fetch!.id, counts.inserted, counts.revisions],
      );
      return {
        ok: true,
        rows: f.rows.length,
        inserted: counts.inserted,
        revisions: counts.revisions,
      };
    });
  }

  private async storeRows(
    m: EntityManager,
    s: ContextSymbol,
    i: ContextInterval,
    f: ContextFetch,
    fetchId: string,
    revisions: boolean,
  ): Promise<{ inserted: number; revisions: number }> {
    if (!f.rows.length) return { inserted: 0, revisions: 0 };
    const latest = new Map<
      number,
      {
        revision: number;
        open: DValue | null;
        high: DValue | null;
        low: DValue | null;
        close: DValue | null;
        volume: DValue | null;
        cap: DValue | null;
        supply: DValue | null;
      }
    >();
    const dec = (v: string | null | undefined) => (v === null || v === undefined ? null : new D(v));
    for (const x of (await m.query(
      `SELECT DISTINCT ON (period_start) period_start, revision, open::text AS open, high::text AS high,
              low::text AS low, close::text AS close, volume_24h::text AS volume,
              market_cap::text AS cap, circulating_supply::text AS supply
         FROM market_context_row
        WHERE provider_id = $1 AND symbol = $2 AND granularity = $3
          AND period_start BETWEEN $4 AND $5
        ORDER BY period_start, revision DESC`,
      [this.providerId, s, i, f.rows[0]!.periodStart, f.rows.at(-1)!.periodStart],
    )) as Array<Record<string, string | null> & { period_start: Date; revision: number }>)
      latest.set(x.period_start.getTime(), {
        revision: x.revision,
        open: dec(x.open),
        high: dec(x.high),
        low: dec(x.low),
        close: dec(x.close),
        volume: dec(x.volume),
        cap: dec(x.cap),
        supply: dec(x.supply),
      });
    const toInsert: unknown[][] = [];
    let revised = 0;
    for (const row of f.rows) {
      const prev = latest.get(row.periodStart.getTime());
      let revision = 1;
      let source = sourceOf(row.periodEnd, f.retrievedAt, i);
      let revisedAt: Date | null = null;
      if (prev) {
        if (!revisions) continue;
        if (
          same(prev.open, row.open) &&
          same(prev.high, row.high) &&
          same(prev.low, row.low) &&
          same(prev.close, row.close) &&
          same(prev.volume, row.volume) &&
          same(prev.cap, row.marketCap) &&
          same(prev.supply, row.circulatingSupply)
        )
          continue;
        revision = prev.revision + 1;
        source = 'backfill';
        revisedAt = f.retrievedAt;
      }
      toInsert.push([
        row.periodStart,
        row.periodEnd,
        revision,
        source,
        row.open,
        row.high,
        row.low,
        row.close,
        row.volume,
        row.marketCap,
        row.circulatingSupply,
        row.sourceTimestamp,
        revisedAt,
      ]);
    }
    let inserted = 0;
    for (let k = 0; k < toInsert.length; k += INSERT_CHUNK) {
      const chunk = toInsert.slice(k, k + INSERT_CHUNK);
      const cols = 13;
      const values = chunk
        .map(
          (_, j) =>
            `($1, $2, $3, ${Array.from({ length: cols }, (_x, c) => `$${6 + j * cols + c}`).join(', ')}, $4, $5, pg_current_xact_id()::text::bigint)`,
        )
        .join(',\n');
      const res = (await m.query(
        `INSERT INTO market_context_row (provider_id, symbol, granularity, period_start, period_end,
           revision, source, open, high, low, close, volume_24h, market_cap, circulating_supply,
           source_timestamp, revised_at, observed_at, fetch_id, xid)
         VALUES ${values}
         ON CONFLICT ON CONSTRAINT ux_market_context_row_period DO NOTHING RETURNING revision`,
        [this.providerId, s, i, f.retrievedAt, fetchId, ...chunk.flat()],
      )) as Array<{ revision: number }>;
      inserted += res.filter((x) => x.revision === 1).length;
      revised += res.filter((x) => x.revision > 1).length;
    }
    return { inserted, revisions: revised };
  }

  /** Stores the code's parameter version once and refuses a stored one that differs. */
  async ensureParams(now: Date): Promise<void> {
    await this.db.query(
      `INSERT INTO market_context_params (version, params, created_at) VALUES ($1, $2, $3)
       ON CONFLICT (version) DO NOTHING`,
      [CONTEXT_PARAMS_VERSION, JSON.stringify(CONTEXT_PARAMS), now],
    );
    const [p] = (await this.db.query(
      `SELECT params FROM market_context_params WHERE version = $1`,
      [CONTEXT_PARAMS_VERSION],
    )) as Array<{ params: unknown }>;
    if (!isDeepStrictEqual(p?.params, JSON.parse(JSON.stringify(CONTEXT_PARAMS))))
      throw new Error(
        `market context parameters changed without a new version (${CONTEXT_PARAMS_VERSION})`,
      );
  }

  /** The first stored values (revision 1) of one hourly series in [from, to]. */
  async points(
    s: ContextSymbol,
    i: ContextInterval,
    from: Date,
    to: Date,
  ): Promise<ContextPoint[]> {
    const rows = (await this.db.query(
      `SELECT id::text AS id, period_start, source, close::text AS close, volume_24h::text AS volume,
              market_cap::text AS cap
         FROM market_context_row
        WHERE provider_id = $1 AND symbol = $2 AND granularity = $3 AND revision = 1
          AND period_start BETWEEN $4 AND $5
        ORDER BY period_start`,
      [this.providerId, s, i, from, to],
    )) as Array<{
      id: string;
      period_start: Date;
      source: 'live' | 'backfill';
      close: string | null;
      volume: string | null;
      cap: string | null;
    }>;
    return rows.map((x) => ({
      t: x.period_start.getTime(),
      close: x.close === null ? null : new D(x.close),
      volume: x.volume === null ? null : new D(x.volume),
      marketCap: x.cap === null ? null : new D(x.cap),
      source: x.source,
      rowId: Number(x.id),
    }));
  }

  /**
   * Evaluates the hours of one series not evaluated yet under the current parameter version,
   * whose whole lookback (31 days) is already stored or known not to exist. Each hour is stored
   * once with the numbers known now; nothing earlier is recomputed.
   */
  async evaluate(s: ContextSymbol, now: Date): Promise<{ hours: number; events: number }> {
    await this.ensureParams(now);
    const done = await this.depthDone(s, '1h');
    const oldest = await this.oldestStart(s, '1h');
    if (!oldest) return { hours: 0, events: 0 };
    const from = done ? new Date(0) : new Date(oldest.getTime() + LOOKBACK_MS);
    const pending = (
      (await this.db.query(
        `SELECT r.period_start FROM market_context_row r
          WHERE r.provider_id = $1 AND r.symbol = $2 AND r.granularity = '1h' AND r.revision = 1
            AND r.period_start >= $3
            AND NOT EXISTS (SELECT 1 FROM market_context_eval e
                             WHERE e.provider_id = r.provider_id AND e.symbol = r.symbol
                               AND e.params_version = $4 AND e.period_start = r.period_start)
          ORDER BY r.period_start LIMIT ${EVAL_CHUNK}`,
        [this.providerId, s, from, CONTEXT_PARAMS_VERSION],
      )) as Array<{ period_start: Date }>
    ).map((x) => x.period_start.getTime());
    if (!pending.length) return { hours: 0, events: 0 };
    const first = pending[0]!;
    const last = pending.at(-1)!;
    const points = await this.points(s, '1h', new Date(first - LOOKBACK_MS), new Date(last));
    const evals = evaluateSeries(points, pending, {
      step: HOUR_MS,
      windowsDays: CONTEXT_PARAMS.windowsDays,
      levels: CONTEXT_PARAMS.volumeLevels,
      horizons: CONTEXT_PARAMS.priceHorizonsHours,
    });
    const str = (v: DValue | null) => (v === null ? null : v.toDecimalPlaces(30).toFixed());
    const events: unknown[][] = [];
    for (const e of evals)
      for (const ev of detectEvents(e, CONTEXT_PARAMS))
        events.push([
          ev.type,
          new Date(e.t),
          e.rowId,
          e.source,
          str(e.price),
          str(e.volume),
          str(e.marketCap),
          str(e.ratio),
          str(e.changes['1'] ?? null),
          str(e.changes['6'] ?? null),
          str(e.changes['24'] ?? null),
          JSON.stringify(
            e.windows.map((w) => ({
              days: w.days,
              medianRatio: str(w.medianRatio),
              multiple: str(w.multiple),
              levels: w.levels,
              rows: w.rows,
              live: w.live,
              backfill: w.backfill,
              missing: w.missing,
              naReason: w.naReason,
            })),
          ),
          JSON.stringify(ev.hits),
        ]);
    let stored = 0;
    await this.db.transaction(async (m) => {
      for (let k = 0; k < events.length; k += INSERT_CHUNK) {
        const chunk = events.slice(k, k + INSERT_CHUNK);
        const cols = 13;
        const values = chunk
          .map(
            (_, j) =>
              `($1, $2, $3, $4, ${Array.from({ length: cols }, (_x, c) => `$${5 + j * cols + c}`).join(', ')}, pg_current_xact_id()::text::bigint)`,
          )
          .join(',\n');
        const res = (await m.query(
          `INSERT INTO market_context_event (provider_id, symbol, params_version, first_seen_at, type,
             period_start, row_id, source, price, volume_24h, market_cap, ratio, change_1h, change_6h,
             change_24h, windows, hits, xid)
           VALUES ${values}
           ON CONFLICT ON CONSTRAINT ux_market_context_event_hour DO NOTHING RETURNING id`,
          [this.providerId, s, CONTEXT_PARAMS_VERSION, now, ...chunk.flat()],
        )) as unknown[];
        stored += res.length;
      }
      const hours = evals.map((e) => new Date(e.t));
      for (let k = 0; k < hours.length; k += 5000)
        await m.query(
          `INSERT INTO market_context_eval (provider_id, symbol, params_version, period_start, computed_at)
           SELECT $1, $2, $3, t, $4 FROM unnest($5::timestamptz[]) AS t
           ON CONFLICT DO NOTHING`,
          [this.providerId, s, CONTEXT_PARAMS_VERSION, now, hours.slice(k, k + 5000)],
        );
    });
    return { hours: evals.length, events: stored };
  }

  /**
   * Links each observation with a signal time to the BTC / ETH listing snapshots stored (collected)
   * at or before it: the values as recorded at the signal, never a later one.
   */
  async linkSignals(now: Date): Promise<number> {
    const btc = this.cmcIdOf('BTC');
    const eth = this.cmcIdOf('ETH');
    if (!btc || !eth) return 0;
    const pick = `(SELECT s.id FROM market_snapshot s
                    WHERE s.provider_id = o.provider_id AND s.provider_asset_id = $X
                      AND s.quote_currency = 'USD' AND s.slot_time <= o.observation_start
                      AND s.collected_at <= o.observation_start
                    ORDER BY s.slot_time DESC LIMIT 1)`;
    const res = (await this.db.query(
      `INSERT INTO market_context_signal (observation_id, provider_id, signal_at, btc_snapshot_id, eth_snapshot_id, linked_at)
       SELECT o.id, o.provider_id, o.observation_start, ${pick.replace('$X', '$2')}, ${pick.replace('$X', '$3')}, $4
         FROM lbank_observation o
        WHERE o.provider_id = $1 AND o.observation_start IS NOT NULL AND o.observation_start <= $4
          AND NOT EXISTS (SELECT 1 FROM market_context_signal m WHERE m.observation_id = o.id)
       ON CONFLICT DO NOTHING RETURNING id`,
      [this.providerId, String(btc), String(eth), now],
    )) as unknown[];
    return res.length;
  }
}

/** The start of the period containing `d` (= the end of the last closed one). */
export function floorTo(d: Date, step: number): Date {
  return new Date(Math.floor(d.getTime() / step) * step);
}
