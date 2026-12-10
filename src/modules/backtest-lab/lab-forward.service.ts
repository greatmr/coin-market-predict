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
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import type { DataSource } from 'typeorm';

import { redact } from '../../common/security/redact.js';
import { type Clock, systemClock } from '../../common/utils/time.js';

import { APP_CONFIG, type AppConfig } from '../../config/index.js';

import { CANDLE_PRICE_TYPE } from '../lbank-observation/futures-candle.js';
import { LeaseService } from '../pipeline/lease.service.js';

import {
  type LabEngine,
  type LabEvent,
  type LabStrategy,
  type SimTrade,
  loadLabEngine,
  requireLabAdapter,
} from './engine.js';
import {
  type LabBar,
  type LabEventPlan,
  type LabEventSkip,
  type LabObsRow,
  buildCandles,
  byStartThenId,
  ceilMin,
  floorMin,
  planEvent,
  toLabEvent,
} from './lab-events.js';
import {
  type LabOutcome,
  type LabStrategyResult,
  type LabTradeRow,
  assembleStrategy,
  exitOf,
  outcomeOf,
  tradeDetail,
  tradeGap,
} from './lab-forward.js';
import {
  type GoldenComparison,
  type GoldenTotals,
  compareGolden,
  parseGoldenCsv,
  totalsMatch,
} from './lab-golden.js';
import {
  HOUR_MS,
  LAB_COSTS,
  LAB_DIR,
  LAB_FIRST_SIGNAL_AT,
  LAB_FORWARD_VERSION,
  LAB_GOLDEN_SUMMARY_FILES,
  MINUTE_MS,
} from './lab.constants.js';

export const LAB_LEASE = 'lab-forward';
const CRON_NAME = 'lab-forward';
const LEASE_TTL_MS = 10 * 60_000;
/** Events whose candles are read in one query. */
const CHUNK = 200;
/** Events read in one query when their whole window is needed. */
const FULL_CHUNK = 20;
/** A from-scratch run without any remembered result, besides the first one of the process. */
const FULL_EVERY_MS = 6 * HOUR_MS;
/** Unchanged results: `checked_at` is written at most this often. */
const TOUCH_EVERY_MS = 60_000;

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const iso = (ms: number) => new Date(ms).toISOString();

interface RawRow {
  id: string;
  symbol: string;
  cmc_id: string;
  stars: number;
  points: string | null;
  start_at: Date | null;
  start_us: string | null;
  end_at: Date | null;
  f_status: string | null;
  f_rules: string | null;
  f_mapping: string | null;
  contract: string | null;
  r_poll: string | null;
  r_sent: Date | null;
  r_at: Date | null;
  r_price: string | null;
  c_from: Date | null;
  c_until: Date | null;
}

const ms = (d: Date | null) => (d ? d.getTime() : null);

/** One strategy's stored result as the worker writes it. */
export interface ComputedStrategy {
  strategy: LabStrategy;
  result: LabStrategyResult;
  view: Record<string, unknown>;
  trades: Array<Record<string, unknown>>;
  resultSig: string;
  dataThroughMs: number | null;
  engineSha256: string;
}

export interface LabRunReport {
  /** Strategies whose stored result was replaced. */
  replaced: string[];
  unchanged: boolean;
  events: number;
  usable: number;
  simulated: number;
  fullReads: number;
  full: boolean;
  ms: number;
  memoMismatches: number;
}

export interface LabGoldenStrategy {
  key: string;
  hash: string;
  comparison: GoldenComparison;
  totals: { mine: GoldenTotals; golden: GoldenTotals | null; problems: string[] };
  /** The worker's one-event-at-a-time evaluation gave exactly the same trades as README § 4.3. */
  perEventEqual: boolean;
}

export interface LabGoldenReport {
  at: string;
  storedBy: string;
  mode: 'aligned' | 'lab-adapter';
  partial: boolean;
  ids: number;
  found: number;
  usable: number;
  unusable: Partial<Record<LabEventSkip, number>>;
  dataThrough: string | null;
  coverageEnd: string | null;
  strategies: LabGoldenStrategy[];
  passed: boolean;
}

/**
 * Backtest Lab forward paper test worker (README § 4, docs/backtest-lab.md). PAPER ONLY: it places no
 * order, holds no exchange key and has no connection to the trade-bot. Every LAB_FORWARD_CRON it reads
 * the observations' Futures inputs; when they changed it recomputes every strategy from scratch
 * (every event, the continuous 1000 USDT account) and replaces a strategy's stored result in one
 * transaction when it changed. An event whose result can no longer change (a closed trade, a final
 * skip) is not simulated again while its inputs stay the same; every FULL_EVERY_MS a run simulates
 * everything again and reports any difference.
 */
@Injectable()
export class LabForwardService
  implements OnApplicationBootstrap, BeforeApplicationShutdown, OnApplicationShutdown
{
  private readonly log = new Logger(LabForwardService.name);
  clock: Clock = systemClock;
  private running = false;
  private holder: string | null = null;
  /** Final outcomes per strategy version and observation, with the inputs they were computed from. */
  private readonly memo = new Map<string, { fp: string; outcome: LabOutcome }>();
  private last: { inputSig: string; sigs: Map<string, string> } | null = null;
  private lastFullAt = 0;
  private lastTouchAt = 0;

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    private readonly registry: SchedulerRegistry,
    private readonly leases: LeaseService,
  ) {}

  onApplicationBootstrap() {
    const c = this.cfg;
    if (!c.SCHEDULER_ENABLED || !c.LAB_FORWARD_ENABLED || !c.LAB_FORWARD_CRON.trim()) return;
    try {
      loadLabEngine();
    } catch (err) {
      this.log.error(`Backtest Lab forward worker not started: ${redact(err)}`);
      return;
    }
    const job = CronJob.from({
      cronTime: c.LAB_FORWARD_CRON,
      timeZone: 'UTC',
      onTick: () => void this.scheduledTick(),
      start: true,
    });
    this.registry.addCronJob(CRON_NAME, job);
    this.log.log(`Backtest Lab forward paper test "${c.LAB_FORWARD_CRON}" UTC (paper only)`);
  }

  async beforeApplicationShutdown() {
    if (this.registry.doesExist('cron', CRON_NAME)) void this.registry.getCronJob(CRON_NAME).stop();
    const holder = this.holder;
    if (holder) await this.leases.release(LAB_LEASE, holder).catch(() => undefined);
  }

  onApplicationShutdown() {
    if (this.registry.doesExist('cron', CRON_NAME)) void this.registry.getCronJob(CRON_NAME).stop();
  }

  private async scheduledTick() {
    try {
      const r = await this.tick();
      if ('skipped' in r) return;
      if (r.replaced.length || r.memoMismatches)
        this.log.log(
          `Backtest Lab: ${r.replaced.join(', ') || 'nothing'} replaced (${r.events} events, ${r.usable} usable, ${r.simulated} simulated, ${r.fullReads} whole windows, ${r.full ? 'full run, ' : ''}${r.ms} ms)`,
        );
      if (r.memoMismatches)
        this.log.warn(
          `Backtest Lab: ${r.memoMismatches} remembered results differed from the full run (replaced)`,
        );
    } catch (err) {
      this.log.error(`Backtest Lab forward run failed: ${redact(err)}`);
    }
  }

  /** One run under the lab lease (skipped while another holds it). */
  async tick(opts: { full?: boolean } = {}): Promise<LabRunReport | { skipped: string }> {
    if (this.running) return { skipped: 'a run is already in progress in this process' };
    const holder = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
    if (!(await this.leases.acquire(LAB_LEASE, holder, LEASE_TTL_MS)))
      return { skipped: 'another instance holds the Backtest Lab lease' };
    this.running = true;
    this.holder = holder;
    try {
      return await this.run(opts);
    } finally {
      this.running = false;
      this.holder = null;
      await this.leases.release(LAB_LEASE, holder).catch(() => undefined);
    }
  }

  private async run(opts: { full?: boolean }): Promise<LabRunReport> {
    const t0 = Date.now();
    const engine = loadLabEngine();
    const now = this.clock.now();
    const rows = await this.readRows({});
    const inputSig = sha256(JSON.stringify([LAB_FORWARD_VERSION, engine.fingerprint, rows]));
    const stored = await this.storedSigs(engine);
    const full =
      !!opts.full || this.memo.size === 0 || now.getTime() - this.lastFullAt >= FULL_EVERY_MS;
    const same =
      !full &&
      this.last !== null &&
      this.last.inputSig === inputSig &&
      engine.strategies.every((s) => stored.get(key(s)) === this.last!.sigs.get(key(s)));
    if (same) {
      if (now.getTime() - this.lastTouchAt >= TOUCH_EVERY_MS) await this.touch(engine, now);
      return {
        replaced: [],
        unchanged: true,
        events: rows.length,
        usable: 0,
        simulated: 0,
        fullReads: 0,
        full: false,
        ms: Date.now() - t0,
        memoMismatches: 0,
      };
    }
    const c = await this.compute(engine, rows, now, { full });
    const replace = c.items.filter((x) => stored.get(key(x.strategy)) !== x.resultSig);
    if (replace.length) await this.store(replace, now);
    if (replace.length < c.items.length) await this.touch(engine, now);
    if (full) this.lastFullAt = now.getTime();
    this.last = { inputSig, sigs: new Map(c.items.map((x) => [key(x.strategy), x.resultSig])) };
    return {
      replaced: replace.map((x) => x.strategy.key),
      unchanged: false,
      events: rows.length,
      usable: c.usable,
      simulated: c.simulated,
      fullReads: c.fullReads,
      full,
      ms: Date.now() - t0,
      memoMismatches: c.memoMismatches,
    };
  }

  // ── Inputs ──────────────────────────────────────────────────────────────────────────────

  /**
   * The observations from the first signal on (or the given ids) with their Futures row, ENTRY
   * reference and candle read-through. `cut`: as stored at that moment (golden check).
   */
  async readRows(o: { ids?: readonly string[]; cut?: Date }): Promise<LabObsRow[]> {
    const params: unknown[] = [this.cfg.DATA_SOURCE];
    const where = ['o.provider_id = $1'];
    if (o.ids) {
      params.push(o.ids);
      where.push(`o.id = ANY($${params.length}::uuid[])`);
    } else {
      params.push(LAB_FIRST_SIGNAL_AT);
      where.push(`(o.observation_start IS NULL OR o.observation_start >= $${params.length})`);
    }
    let refCut = '';
    if (o.cut) {
      params.push(o.cut);
      refCut = ` AND r.stored_at <= $${params.length} AND r.response_received_at <= $${params.length}`;
    }
    const rows = (await this.db.query(
      `SELECT o.id, e.symbol, e.cmc_id::text AS cmc_id, e.star_count AS stars,
              e.weighted_pass_points::text AS points,
              o.observation_start AS start_at,
              (extract(epoch FROM o.observation_start) * 1000000)::bigint::text AS start_us,
              o.observation_end AS end_at,
              f.status::text AS f_status, f.rules_version AS f_rules, f.mapping_status::text AS f_mapping,
              f.contract,
              r.poll_id::text AS r_poll, r.request_started_at AS r_sent, r.response_received_at AS r_at,
              r.last_price::text AS r_price,
              cs.from_minute AS c_from, cs.synced_until AS c_until
         FROM lbank_observation o
         JOIN lbank_obs_event e ON e.id = o.event_id
         LEFT JOIN lbank_futures_observation f ON f.observation_id = o.id
         LEFT JOIN lbank_futures_reference r
                ON r.futures_observation_id = f.id AND r.kind = 'ENTRY'${refCut}
         LEFT JOIN lbank_futures_candle_sync cs ON cs.contract = f.contract
        WHERE ${where.join(' AND ')}
        ORDER BY o.observation_start NULLS LAST, o.id`,
      params,
    )) as RawRow[];
    return rows.map((r) => ({
      id: r.id,
      symbol: r.symbol,
      cmcId: r.cmc_id,
      stars: r.stars,
      points: r.points,
      startMs: ms(r.start_at),
      startUs: r.start_us,
      endMs: ms(r.end_at),
      fStatus: r.f_status,
      fRules: r.f_rules,
      fMapping: r.f_mapping,
      contract: r.contract,
      refPoll: r.r_poll,
      refSentMs: ms(r.r_sent),
      refAtMs: ms(r.r_at),
      refPrice: r.r_price,
      syncFromMs: ms(r.c_from),
      syncUntilMs: ms(r.c_until),
    }));
  }

  /** MARKET 1-minute candles of each range (one query; `storedBy`: only those stored by then). */
  async loadBars(
    ranges: ReadonlyArray<{ contract: string; fromMs: number; toMs: number }>,
    storedBy?: Date,
  ): Promise<LabBar[][]> {
    const out: LabBar[][] = ranges.map(() => []);
    if (!ranges.length) return out;
    const params: unknown[] = [
      ranges.map((r) => r.contract),
      ranges.map((r) => iso(r.fromMs)),
      ranges.map((r) => iso(Math.max(r.fromMs, r.toMs))),
      CANDLE_PRICE_TYPE,
    ];
    if (storedBy) params.push(storedBy);
    const rows = (await this.db.query(
      `SELECT q.i::int AS i, (extract(epoch FROM c.open_time) * 1000)::bigint::text AS ms,
              c.high::text AS h, c.low::text AS l, c.close::text AS c, (c.qty > 0) AS traded
         FROM unnest($1::text[], $2::timestamptz[], $3::timestamptz[])
              WITH ORDINALITY AS q(contract, from_t, to_t, i)
         JOIN lbank_futures_candle c
           ON c.contract = q.contract AND c.price_type = $4
          AND c.open_time >= q.from_t AND c.open_time < q.to_t
        ${storedBy ? 'WHERE c.fetched_at <= $5' : ''}
        ORDER BY q.i, c.open_time`,
      params,
    )) as Array<{ i: number; ms: string; h: string; l: string; c: string; traded: boolean }>;
    for (const r of rows)
      out[r.i - 1]!.push({ ms: Number(r.ms), h: r.h, l: r.l, c: r.c, traded: r.traded });
    return out;
  }

  // ── Compute ─────────────────────────────────────────────────────────────────────────────

  /** Candles past this after the entry are read only when a trade is still open there. */
  horizonMs(engine: LabEngine): number {
    return (
      Math.max(...engine.strategies.map((s) => s.rule.entry * MINUTE_MS + s.rule.holdH * HOUR_MS)) +
      31 * MINUTE_MS
    );
  }

  /** Every strategy's result from the rows (README § 4.3–4.4), without writing anything. */
  async compute(
    engine: LabEngine,
    rows: readonly LabObsRow[],
    now: Date,
    opts: { full: boolean },
  ): Promise<{
    items: ComputedStrategy[];
    usable: number;
    simulated: number;
    fullReads: number;
    memoMismatches: number;
  }> {
    const { opt, strategies } = engine;
    const nowMs = now.getTime();
    const plans: LabEventPlan[] = [];
    const unusable: Array<{ reason: LabEventSkip; startUs: string | null }> = [];
    for (const row of rows) {
      const p = planEvent(row, nowMs);
      if ('skip' in p) unusable.push({ reason: p.skip, startUs: row.startUs });
      else plans.push(p.plan);
    }
    plans.sort((a, b) => byStartThenId(evKey(a), evKey(b)));
    // README § 4.3 passes the prior counts; none of the rules selects on them (checked at load).
    const prior = opt.priorCounts(plans.map((p) => evKey(p) as unknown as LabEvent));
    const horizon = this.horizonMs(engine);
    const fps = plans.map(fingerprint);
    const outcomes: Array<Array<LabOutcome | null>> = strategies.map(() => plans.map(() => null));
    const seen = new Set<string>();
    let memoMismatches = 0;
    let simulated = 0;
    let fullReads = 0;

    const work: number[] = [];
    plans.forEach((p, i) => {
      let need = false;
      strategies.forEach((s, si) => {
        const k = memoKey(s, p.row.id);
        seen.add(k);
        const m = this.memo.get(k);
        if (!opts.full && m && m.fp === fps[i]) outcomes[si]![i] = m.outcome;
        else need = true;
      });
      if (need) work.push(i);
    });

    const noCandles = new Set<number>();
    const whole = new Map<number, Set<number>>();
    const loadTo = (p: LabEventPlan) =>
      Math.min(p.untilMs, Math.max(p.firstMs, ceilMin(p.ref.t)) + horizon);
    const simulate = (i: number, bars: LabBar[], toMs: number, only: Set<number> | null) => {
      const p = plans[i]!;
      const truncated = toMs < p.untilMs;
      const c = buildCandles(bars, p.firstMs, toMs);
      if (!c.path) {
        if (truncated) whole.set(i, new Set(strategies.map((_, si) => si)));
        else noCandles.add(i);
        return;
      }
      const ev = toLabEvent(p, c.path);
      const path = c.path;
      strategies.forEach((s, si) => {
        if (only ? !only.has(si) : outcomes[si]![i] !== null) return;
        const res = opt.evaluate(s.rule, [ev], { prior }, LAB_COSTS, { futSrc: 'candles' }, 0);
        simulated++;
        const o = outcomeOf(res, (t) => tradeGap(t, path.t, c.missing, p.untilMs));
        const final = isFinal(o, p, truncated);
        if (!final && truncated) {
          const set = whole.get(i) ?? new Set<number>();
          set.add(si);
          whole.set(i, set);
          return;
        }
        outcomes[si]![i] = o;
        const k = memoKey(s, p.row.id);
        const before = this.memo.get(k);
        if (
          opts.full &&
          before &&
          before.fp === fps[i] &&
          JSON.stringify(before.outcome) !== JSON.stringify(o)
        )
          memoMismatches++;
        if (final) this.memo.set(k, { fp: fps[i]!, outcome: o });
        else this.memo.delete(k);
      });
    };

    for (let a = 0; a < work.length; a += CHUNK) {
      const chunk = work.slice(a, a + CHUNK);
      const bars = await this.loadBars(
        chunk.map((i) => ({
          contract: plans[i]!.contract,
          fromMs: plans[i]!.firstMs,
          toMs: loadTo(plans[i]!),
        })),
      );
      chunk.forEach((i, j) => simulate(i, bars[j]!, loadTo(plans[i]!), null));
    }
    const wholeList = [...whole.keys()];
    for (let a = 0; a < wholeList.length; a += FULL_CHUNK) {
      const chunk = wholeList.slice(a, a + FULL_CHUNK);
      const bars = await this.loadBars(
        chunk.map((i) => ({
          contract: plans[i]!.contract,
          fromMs: plans[i]!.firstMs,
          toMs: plans[i]!.untilMs,
        })),
      );
      fullReads += chunk.length;
      chunk.forEach((i, j) => simulate(i, bars[j]!, plans[i]!.untilMs, whole.get(i)!));
    }

    for (const k of [...this.memo.keys()]) if (!seen.has(k)) this.memo.delete(k);
    for (const i of noCandles) {
      unusable.push({ reason: 'NO_CANDLES', startUs: plans[i]!.row.startUs });
      strategies.forEach((s, si) => {
        outcomes[si]![i] = null;
        this.memo.delete(memoKey(s, plans[i]!.row.id));
      });
    }
    const usable = plans.map((_, i) => i).filter((i) => !noCandles.has(i));
    let dataThroughMs: number | null = null;
    for (const i of usable) dataThroughMs = Math.max(dataThroughMs ?? 0, plans[i]!.untilMs);

    const items = strategies.map((s, si) => {
      const result = assembleStrategy(opt, {
        strategy: s,
        events: usable.map((i) => {
          const o = outcomes[si]![i];
          if (!o) throw new Error(`Backtest Lab: no result for ${plans[i]!.row.id} (${s.key})`);
          return {
            id: plans[i]!.row.id,
            start: plans[i]!.startMs,
            startUs: plans[i]!.row.startUs,
            outcome: o,
          };
        }),
        unusable,
      });
      return this.toStored(engine, s, result, dataThroughMs);
    });
    return { items, usable: usable.length, simulated, fullReads, memoMismatches };
  }

  /** The stored shape of one strategy's result and its signature. */
  toStored(
    engine: LabEngine,
    s: LabStrategy,
    result: LabStrategyResult,
    dataThroughMs: number | null,
  ): ComputedStrategy {
    const view = {
      whole: result.whole,
      forward: result.forward,
      curve: result.curve,
      curveOpenTail: result.curveOpenTail,
      days: result.days,
      eventsChecked: result.eventsChecked,
      eventsUsable: result.eventsUsable,
      dataThrough: dataThroughMs === null ? null : iso(dataThroughMs),
    };
    const trades = result.rows.map((r) => storedTrade(engine, s, r));
    const resultSig = sha256(
      JSON.stringify([LAB_FORWARD_VERSION, engine.fingerprint, s.hash, view, trades]),
    );
    return {
      strategy: s,
      result,
      view,
      trades,
      resultSig,
      dataThroughMs,
      engineSha256: engine.fingerprint,
    };
  }

  // ── Store ───────────────────────────────────────────────────────────────────────────────

  private async storedSigs(engine: LabEngine): Promise<Map<string, string>> {
    const rows = (await this.db.query(
      `SELECT strategy, rules_hash, result_sig FROM lab_forward_strategy
        WHERE (strategy, rules_hash) IN (SELECT * FROM unnest($1::text[], $2::text[]))`,
      [engine.strategies.map((s) => s.key), engine.strategies.map((s) => s.hash)],
    )) as Array<{ strategy: string; rules_hash: string; result_sig: string }>;
    return new Map(rows.map((r) => [`${r.strategy}:${r.rules_hash}`, r.result_sig]));
  }

  private async touch(engine: LabEngine, now: Date) {
    await this.db.query(
      `UPDATE lab_forward_strategy SET checked_at = $3
        WHERE (strategy, rules_hash) IN (SELECT * FROM unnest($1::text[], $2::text[]))`,
      [engine.strategies.map((s) => s.key), engine.strategies.map((s) => s.hash), now],
    );
    this.lastTouchAt = now.getTime();
  }

  /** Replaces each strategy's stored result, all in one transaction (README § 4.4). */
  async store(items: readonly ComputedStrategy[], now: Date): Promise<void> {
    await this.db.transaction(async (m) => {
      for (const x of items) {
        const s = x.strategy;
        const w = x.result.whole;
        await m.query(
          `INSERT INTO lab_forward_strategy
             (strategy, rules_hash, name, frozen_at, forward_version, engine_sha256, result_sig,
              equity_usdt, net_usdt, open_positions, skips, view, events_checked, events_usable,
              data_through, computed_at, checked_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::jsonb, $13, $14, $15, $16, $16)
           ON CONFLICT (strategy, rules_hash) DO UPDATE SET
             name = EXCLUDED.name, frozen_at = EXCLUDED.frozen_at,
             forward_version = EXCLUDED.forward_version, engine_sha256 = EXCLUDED.engine_sha256,
             result_sig = EXCLUDED.result_sig, equity_usdt = EXCLUDED.equity_usdt,
             net_usdt = EXCLUDED.net_usdt, open_positions = EXCLUDED.open_positions,
             skips = EXCLUDED.skips, view = EXCLUDED.view, events_checked = EXCLUDED.events_checked,
             events_usable = EXCLUDED.events_usable, data_through = EXCLUDED.data_through,
             computed_at = EXCLUDED.computed_at, checked_at = EXCLUDED.checked_at`,
          [
            s.key,
            s.hash,
            s.name,
            s.frozenAt,
            LAB_FORWARD_VERSION,
            x.engineSha256,
            x.resultSig,
            w.equityUsdt,
            w.netUsdt,
            w.open,
            JSON.stringify({ whole: w.skips, forward: x.result.forward.skips }),
            JSON.stringify(x.view),
            x.result.eventsChecked,
            x.result.eventsUsable,
            x.dataThroughMs === null ? null : new Date(x.dataThroughMs),
            now,
          ],
        );
        await m.query(`DELETE FROM lab_forward_trade WHERE strategy = $1 AND rules_hash = $2`, [
          s.key,
          s.hash,
        ]);
        for (let a = 0; a < x.trades.length; a += 500)
          await m.query(INSERT_TRADES, [JSON.stringify(x.trades.slice(a, a + 500))]);
      }
    });
    this.lastTouchAt = now.getTime();
  }

  // ── Golden check (README § 6.2) ─────────────────────────────────────────────────────────

  /**
   * Builds the snapshot's events from the minutes before `at` that were stored by `storedBy` (and the
   * references stored by then), runs README § 4.3 over all of them at once and compares with the
   * golden files. `partial`: an older copy of the data; only trades that had closed before its
   * candles end are compared.
   */
  async golden(o: {
    at: Date;
    storedBy?: Date;
    idsFile?: string;
    goldenDir?: string;
    labAdapter?: boolean;
    partial?: boolean;
  }): Promise<LabGoldenReport> {
    const engine = loadLabEngine();
    const { opt, strategies } = engine;
    const goldenDir = o.goldenDir ?? join(LAB_DIR, 'golden');
    const ids = readFileSync(o.idsFile ?? join(goldenDir, 'snapshot_event_ids.txt'), 'utf8')
      .split(/\r?\n/)
      .map((x) => x.trim())
      .filter(Boolean);
    const storedBy = o.storedBy ?? o.at;
    const rows = await this.readRows({ ids, cut: storedBy });
    const atMs = o.at.getTime();
    const plans: LabEventPlan[] = [];
    const unusable: Partial<Record<LabEventSkip, number>> = {};
    for (const row of rows) {
      const p = planEvent(row, atMs);
      if ('skip' in p) unusable[p.skip] = (unusable[p.skip] ?? 0) + 1;
      else plans.push(p.plan);
    }
    const adapter = o.labAdapter ? requireLabAdapter() : null;
    const horizon = this.horizonMs(engine);
    const built = new Map<string, { ev: LabEvent; truncated: boolean }>();
    const build = async (list: LabEventPlan[], whole: boolean) => {
      const step = whole ? FULL_CHUNK : CHUNK;
      for (let a = 0; a < list.length; a += step) {
        const chunk = list.slice(a, a + step);
        const to = (p: LabEventPlan) =>
          whole ? p.untilMs : Math.min(p.untilMs, Math.max(p.firstMs, ceilMin(p.ref.t)) + horizon);
        const bars = await this.loadBars(
          chunk.map((p) => ({ contract: p.contract, fromMs: p.firstMs, toMs: to(p) })),
          storedBy,
        );
        chunk.forEach((p, j) => {
          const ev = adapter
            ? adapterEvent(adapter, p, bars[j]!, to(p))
            : toLabEvent(p, buildCandles(bars[j]!, p.firstMs, to(p)).path);
          built.set(p.row.id, { ev, truncated: to(p) < p.untilMs });
        });
      }
    };
    await build(plans, false);
    // README § 6.2: all the snapshot's events (one without candles is the engine's NO_FUTURES_PATH).
    const events = () => [...built.values()].map((b) => b.ev).sort(byStartThenId);
    const run = () =>
      strategies.map((s) => {
        const list = events();
        return {
          s,
          list,
          res: opt.evaluate(
            s.rule,
            list,
            { prior: opt.priorCounts(list) },
            LAB_COSTS,
            { futSrc: 'candles' },
            0,
          ),
        };
      });
    // A trade still open where the candles were cut, or an event with no entry yet, needs its whole window.
    for (let pass = 0; pass < 2; pass++) {
      const extend = new Set<string>();
      for (const { s, list, res } of run()) {
        const traded = new Set(res.trades.map((t) => t.id));
        const prior = opt.priorCounts(list);
        for (const t of res.trades)
          if (t.status === 'OPEN' && built.get(t.id)?.truncated) extend.add(t.id);
        for (const ev of list) {
          if (traded.has(ev.id) || !built.get(ev.id)?.truncated || !ev.fut?.candles) continue;
          const one = opt.evaluate(s.rule, [ev], { prior }, LAB_COSTS, { futSrc: 'candles' }, 0);
          if (
            Object.keys(one.skips).some((k) => k === 'NO_DATA_AT_ENTRY' || k === 'NO_FUTURES_PATH')
          )
            extend.add(ev.id);
        }
      }
      for (const [id, b] of built) if (b.truncated && !b.ev.fut?.candles) extend.add(id);
      if (!extend.size) break;
      await build(
        plans.filter((p) => extend.has(p.row.id)),
        true,
      );
    }

    const final = run();
    const list = (final[0]?.list ?? []).filter((e) => e.fut?.candles);
    unusable.NO_CANDLES = plans.length - list.length;
    if (!unusable.NO_CANDLES) delete unusable.NO_CANDLES;
    let coverEnd = 0;
    let through = 0;
    for (const e of list) {
      const c = e.fut!.candles!;
      coverEnd = Math.max(coverEnd, c.t[c.n - 1]! + MINUTE_MS);
      through = Math.max(through, c.t[c.n - 1]!);
    }
    // The main handoff's totals and the E add-on's (same format, same snapshot).
    const summary: { strategies: Record<string, GoldenTotals> } = { strategies: {} };
    for (const f of LAB_GOLDEN_SUMMARY_FILES) {
      const part = JSON.parse(readFileSync(join(goldenDir, f), 'utf8')) as {
        strategies: Record<string, GoldenTotals>;
      };
      for (const [k, v] of Object.entries(part.strategies)) {
        if (summary.strategies[k]) throw new Error(`Golden totals of ${k} are in two files`);
        summary.strategies[k] = v;
      }
    }
    const out: LabGoldenStrategy[] = final.map(({ s, list: evs, res }) => {
      const golden = parseGoldenCsv(
        readFileSync(join(goldenDir, `golden_trades_${s.key}.csv`), 'utf8'),
      );
      const comparison = compareGolden(
        golden,
        res.trades,
        o.partial ? { exitBeforeMs: coverEnd } : {},
      );
      const acct = opt.account(opt.packTrades(res.trades), {
        capital: 1000,
        marginAmt: s.rule.margin,
        maxOpen: s.rule.maxOpen,
      });
      const mine = {
        tradesFromRule: res.trades.length,
        positionsTaken: acct.taken,
        netUsdt: acct.netPnl,
      };
      const want = summary.strategies[s.key] ?? null;
      // The worker evaluates one event at a time: it must give exactly README § 4.3's trades.
      const prior = opt.priorCounts(evs);
      const perEvent: SimTrade[] = evs.flatMap(
        (ev) => opt.evaluate(s.rule, [ev], { prior }, LAB_COSTS, { futSrc: 'candles' }, 0).trades,
      );
      const key6 = (t: SimTrade) =>
        [t.id, t.tE, t.pE, t.tX, t.reason, t.retPct, t.status].join('|');
      const perEventEqual =
        perEvent.length === res.trades.length &&
        perEvent.every((t, i) => key6(t) === key6(res.trades[i]!));
      return {
        key: s.key,
        hash: s.hash,
        comparison,
        totals: {
          mine,
          golden: want,
          problems: o.partial ? [] : want ? totalsMatch(want, mine) : ['no golden totals'],
        },
        perEventEqual,
      };
    });
    const passed = out.every(
      (x) =>
        x.perEventEqual &&
        !x.comparison.differ.length &&
        !x.comparison.missing.length &&
        !x.comparison.extra.length &&
        !x.totals.problems.length,
    );
    return {
      at: o.at.toISOString(),
      storedBy: storedBy.toISOString(),
      mode: adapter ? 'lab-adapter' : 'aligned',
      partial: !!o.partial,
      ids: ids.length,
      found: rows.length,
      usable: list.length,
      unusable,
      dataThrough: through ? iso(through) : null,
      coverageEnd: coverEnd ? iso(coverEnd) : null,
      strategies: out,
      passed,
    };
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────────────────────

const key = (s: LabStrategy) => `${s.key}:${s.hash}`;
const memoKey = (s: LabStrategy, obsId: string) => `${s.key}:${s.hash}:${obsId}`;
const evKey = (p: LabEventPlan) => ({ id: p.row.id, start: p.startMs, cmc: p.row.cmcId });

/** Everything an event's result depends on besides its candles (which never change once read). */
function fingerprint(p: LabEventPlan): string {
  const r = p.row;
  return JSON.stringify([
    r.startUs,
    p.endMs,
    r.stars,
    r.cmcId,
    r.symbol,
    r.points,
    p.contract,
    p.ref.t,
    p.ref.p,
    r.syncFromMs,
    p.firstMs,
  ]);
}

/**
 * Whether an outcome can still change with more candles: a closed trade, a filter decision (it reads
 * only the entry) and a skip decided by the event's own inputs are final; an open trade, and a skip
 * for missing candles before the window was read to its end, are not.
 */
function isFinal(o: LabOutcome, p: LabEventPlan, truncated: boolean): boolean {
  if (o.kind === 'trade') return o.trade.status !== 'OPEN';
  if (o.kind === 'filtered' || o.kind === 'unknown') return true;
  if (['NO_FUTURES', 'NO_REFERENCE', 'LOOKAHEAD_GUARD', 'ENTRY_AFTER_WINDOW'].includes(o.reason))
    return true;
  return !truncated && p.untilMs >= floorMin(p.endMs);
}

/** One trade row as stored (README § 4.4). */
function storedTrade(engine: LabEngine, s: LabStrategy, r: LabTradeRow): Record<string, unknown> {
  const t = r.trade;
  const closed = t.status !== 'OPEN';
  const x = exitOf(t);
  return {
    strategy: s.key,
    rules_hash: s.hash,
    observation_id: t.id,
    symbol: t.sym,
    cmc_id: Number(t.cmc),
    stars: t.stars,
    side: t.side,
    phase: r.phase,
    event_start: iso(r.eventStartMs),
    entry_at: iso(t.tE),
    entry_price: t.pE,
    exit_at: closed ? iso(x.at) : null,
    exit_price: closed ? x.price : null,
    mark_at: closed ? null : iso(x.at),
    mark_price: closed ? null : x.price,
    reason: t.reason,
    status: closed ? 'CLOSED' : 'OPEN',
    ret_pct: t.retPct,
    worst_case: t.worstCase,
    liquidated: t.liquidated,
    taken: r.taken,
    skip_reason: r.skipReason,
    margin_usdt: r.marginUsdt,
    result_usdt: r.resultUsdt,
    gap_minutes: t.gap.minutes,
    missing_minutes: t.gap.missing,
    detail: tradeDetail(engine.opt, s, t),
  };
}

const INSERT_TRADES = `
  INSERT INTO lab_forward_trade
    (strategy, rules_hash, observation_id, symbol, cmc_id, stars, side, phase, event_start, entry_at,
     entry_price, exit_at, exit_price, mark_at, mark_price, reason, status, ret_pct, worst_case,
     liquidated, taken, skip_reason, margin_usdt, result_usdt, gap_minutes, missing_minutes, detail)
  SELECT strategy, rules_hash, observation_id, symbol, cmc_id, stars, side, phase, event_start, entry_at,
         entry_price, exit_at, exit_price, mark_at, mark_price, reason, status, ret_pct, worst_case,
         liquidated, taken, skip_reason, margin_usdt, result_usdt, gap_minutes, missing_minutes, detail
    FROM json_to_recordset($1::json) AS x(
      strategy text, rules_hash text, observation_id uuid, symbol text, cmc_id integer, stars smallint,
      side text, phase text, event_start timestamptz, entry_at timestamptz, entry_price double precision,
      exit_at timestamptz, exit_price double precision, mark_at timestamptz, mark_price double precision,
      reason text, status text, ret_pct double precision, worst_case boolean, liquidated boolean,
      taken boolean, skip_reason text, margin_usdt double precision, result_usdt double precision,
      gap_minutes integer, missing_minutes integer, detail jsonb)`;

/**
 * The Lab's own adapter on the Research API's candle columns (golden check `--lab-adapter`): shows
 * whether a difference comes from how api.js `toEvent` reads minutes after one with no candle.
 */
function adapterEvent(
  adapter: { toEvent(row: Record<string, unknown>, path: Record<string, unknown>): LabEvent },
  p: LabEventPlan,
  bars: readonly LabBar[],
  toMs: number,
): LabEvent {
  const at = new Map(bars.map((b) => [b.ms, b]));
  const cols = {
    m0: iso(p.firstMs),
    kinds: '',
    highs: [] as string[],
    lows: [] as string[],
    closes: [] as string[],
  };
  for (let m = p.firstMs; m < toMs; m += MINUTE_MS) {
    const b = at.get(m);
    if (!b) {
      cols.kinds += 'M';
      continue;
    }
    cols.kinds += b.traded ? 'T' : 'Z';
    cols.highs.push(b.h);
    cols.lows.push(b.l);
    cols.closes.push(b.c);
  }
  const r = p.row;
  return adapter.toEvent(
    {
      id: r.id,
      symbol: r.symbol,
      cmcId: Number(r.cmcId),
      stars: r.stars,
      points: r.points === null ? null : Number(r.points),
      window: { start: iso(p.startMs), end: iso(p.endMs) },
      futuresSampled: { contract: p.contract, status: r.fStatus },
    },
    {
      futures: {
        candles: cols,
        reference: { price: String(p.ref.p), at: iso(p.ref.t) },
        points: null,
        status: r.fStatus,
      },
    },
  );
}

/** The golden check as the CLI prints it: per strategy, then the differing event ids. */
export function goldenText(r: LabGoldenReport): string {
  const L: string[] = [];
  L.push(
    `Backtest Lab golden check (README § 6.2), ${r.mode} events, minutes before ${r.at}, stored by ${r.storedBy}${r.partial ? ', PARTIAL (older data copy)' : ''}`,
  );
  L.push(
    `events: ${r.ids} ids, ${r.found} found, ${r.usable} with Futures candles; not usable: ${JSON.stringify(r.unusable)}`,
  );
  L.push(`newest candle minute ${r.dataThrough ?? '-'}, candles end ${r.coverageEnd ?? '-'}`);
  for (const s of r.strategies) {
    const c = s.comparison;
    const t = s.totals;
    L.push('');
    L.push(
      `${s.key} (${s.hash}): rows compared ${c.compared}, equal ${c.equal}, differ ${c.differ.length}, missing ${c.missing.length}, extra ${c.extra.length}${c.skippedOpen ? `, left out (exit after the data) ${c.skippedOpen}` : ''}`,
    );
    L.push(
      `   totals: ${t.mine.tradesFromRule} rule trades, ${t.mine.positionsTaken} taken, net ${t.mine.netUsdt.toFixed(2)} USDT` +
        (t.golden
          ? ` | golden ${t.golden.tradesFromRule} / ${t.golden.positionsTaken} / ${t.golden.netUsdt.toFixed(2)}`
          : '') +
        (t.problems.length ? `  ✗ ${t.problems.join('; ')}` : r.partial ? '' : '  ✓'),
    );
    L.push(
      `   one-event-at-a-time evaluation equals README § 4.3: ${s.perEventEqual ? 'yes' : 'NO'}`,
    );
    for (const d of c.differ)
      L.push(
        `   DIFF ${d.eventId} ${d.symbol} [${d.fields.join(', ')}]\n        golden ${d.golden}\n        mine   ${d.mine}`,
      );
    for (const g of c.missing)
      L.push(`   MISSING ${g.eventId} ${g.symbol} (golden ${g.entryAt} ${g.reason})`);
    for (const x of c.extra)
      L.push(
        `   EXTRA ${x.id} ${x.sym} ${new Date(x.tE).toISOString()} ${x.reason} ${x.retPct.toFixed(4)}`,
      );
    if (c.worstCaseDiffers.length)
      L.push(`   worst-case flag differs (rows otherwise equal): ${c.worstCaseDiffers.join(', ')}`);
  }
  L.push('');
  L.push(r.passed ? 'PASSED' : 'NOT PASSED (send the differing event ids to the Lab team)');
  return L.join('\n');
}
