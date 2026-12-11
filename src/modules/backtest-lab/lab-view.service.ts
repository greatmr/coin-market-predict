import { Inject, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { createHash } from 'node:crypto';
import type { DataSource } from 'typeorm';

import { type Clock, systemClock } from '../../common/utils/time.js';

import { APP_CONFIG, type AppConfig } from '../../config/index.js';

import { type LabCheckLatest, LabCheckService } from './lab-check.service.js';
import type { LabEngine } from './lab-engine.js';
import { buildCandles, planEvent } from './lab-events.js';
import type { LabDay, LabMetrics } from './lab-forward.js';
import { minutesSince } from './lab-forward.js';
import { LabForwardService } from './lab-forward.service.js';
import { LabStrategyStore } from './lab-store.service.js';
import {
  LAB_CAPITAL_USDT,
  LAB_COSTS,
  LAB_DATA_GAP_MINUTES,
  LAB_ENGINE_VERSION,
  LAB_FIRST_SIGNAL_AT,
  LAB_FORWARD_VERSION,
  LAB_IRAN_OFFSET_MS,
  type LabStrategyKey,
} from './lab.constants.js';

/** PROMPT § 5.1 banner, word for word. */
export const LAB_BANNER =
  'Paper trading only - not confirmed - not advice. Futures 1-minute candles; same-minute stop/target counted as stop first.';

/** PROMPT § 0 and § 8: what every number on the tab carries. */
export const LAB_LIMITS = [
  'All 5 strategies are NOT RELIABLE: they were chosen on 14 days (27 Nov to 10 Dec 2026) that contain one big market fall (3-5 Dec). The forward test exists to see whether they hold on new signals.',
  'Futures 1-minute candles: the order of high and low inside a minute is unknown, so a same-minute stop and target counts as a stop.',
  'Fees, slippage, funding and maintenance margin are the Lab’s assumptions, not exchange data.',
  'Futures exists only for part of the signals (a biased subset).',
  'Overlapping events of one coin share the same price path, so they are not independent.',
  'Small forward samples mean nothing yet: judge only after at least 150 closed positions and 21 days.',
] as const;

/** One trade row of `GET /api/lab/forward` (field names stable: the Lab may read them). */
export interface LabTradeView {
  eventId: string;
  symbol: string;
  cmcId: number;
  stars: number;
  side: 'long' | 'short';
  phase: 'backtest' | 'forward';
  eventStart: string;
  entryAt: string;
  entryPrice: number;
  exitAt: string | null;
  exitPrice: number | null;
  markAt: string | null;
  markPrice: number | null;
  reason: string;
  status: 'OPEN' | 'CLOSED';
  retPct: number;
  taken: boolean;
  skipReason: 'MAX_OPEN' | 'SAME_COIN' | 'NO_MARGIN' | null;
  marginUsdt: number | null;
  resultUsdt: number | null;
  worstCase: boolean;
  liquidated: boolean;
  gapMinutes: number;
  missingMinutes: number;
  dataGap: boolean;
  /** Result in R (return on the initial risk), as the engine gives it. */
  rMult: number | null;
  leverage: number | null;
}

interface TradeDetail {
  lev: number;
  legs: Array<{ fraction: number; pct: number; price: number; at: string; reason: string }>;
  targets: Array<{
    n: number;
    pct: number;
    fraction: number;
    price: number;
    filledAt: string | null;
  }>;
  stop: { kind: string; pct: number; price: number; since: string } | null;
  /** Older stored rows (lab-forward-1) have none of the fields below. */
  stopPath?: Array<{ at: string; pct: number; price: number; kind: string }>;
  tpCount?: number;
  tpHits?: Array<{ n: number; pct: number; price: number; at: string }>;
  rMult?: number | null;
  riskPct?: number | null;
  liquidationPrice: number | null;
  liqDistPct: number | null;
  timeExitAt: string;
  mfePct: number;
  maePct: number;
  holdH: number;
  partial: boolean;
  grossPct: number;
  unlevPct: number;
}

/** An open position of the account (PROMPT § 5.7): decided only on closed 1-minute candles. */
export interface LabOpenPosition extends LabTradeView {
  /** The close of the last closed candle the engine used, and its end. */
  currentPrice: number;
  currentAt: string;
  unrealizedPct: number;
  unrealizedUsdt: number;
  stop: TradeDetail['stop'];
  /** How many times the stop moved after the entry (trailing, break-even). */
  stopMoves: number;
  targets: TradeDetail['targets'];
  liquidationPrice: number | null;
  timeExitAt: string;
  timeLeftMs: number;
  minutesSinceMark: number;
  /** A hole over 30 minutes inside the trade, including minutes since the last candle. */
  dataGapNow: boolean;
  /** The latest observed Futures quote of the contract: for viewing only, never a decision. */
  latestQuote: LabLiveQuote | null;
}

export interface LabLiveQuote {
  price: number;
  at: string;
}

export interface LabStrategyView {
  key: string;
  /** Same as `key` (PROMPT § 6 names it `id`). */
  id: string;
  name: string;
  label: string;
  reliable: false;
  hash: string;
  /** The table's hash equals `Opt.hash` of the Lab's original frozen file (PROMPT § 1.1). */
  hashVerified: boolean;
  frozenAt: string;
  ruleText: string;
  /** Same as `ruleText` (PROMPT § 6 names it `text`). */
  text: string;
  costs: typeof LAB_COSTS;
  side: 'long' | 'short';
  leverage: number;
  marginUsdt: number;
  maxOpen: number | null;
  holdHours: number;
  entryDelayMinutes: number;
  /** NOT_COMPUTED: the worker has not stored a result for this rule yet. */
  state: 'OK' | 'NOT_COMPUTED';
  computedAt: string | null;
  lastRun: string | null;
  dataThrough: string | null;
  eventsChecked: number;
  eventsUsable: number;
  whole: LabMetrics | null;
  /** The backtest phase alone (events started at or before frozenAt), from 1000 USDT. */
  backtest: LabMetrics | null;
  forward: (LabMetrics & { since: string }) | null;
  curve: Array<[number, number]>;
  curveOpenTail: boolean;
  days: LabDay[];
  daysByPhase: { backtest: LabDay[]; forward: LabDay[] };
  open: LabOpenPosition[];
  trades: LabTradeView[];
}

export interface LabForwardView {
  version: string;
  paperOnly: true;
  reliable: false;
  banner: string;
  limits: readonly string[];
  sig: string;
  unchanged: false;
  now: string;
  lastRun: string | null;
  dataThrough: string | null;
  firstSignalAt: string;
  capitalUsdt: number;
  costs: typeof LAB_COSTS;
  displayUtcOffsetMinutes: number;
  dataGapMinutes: number;
  worker: { enabled: boolean; cron: string };
  /** The engine: `sha256` its fingerprint, `version` LAB_ENGINE_VERSION (the TypeScript port). */
  engine: { ok: boolean; problem: string | null; sha256: string | null; version: string };
  /**
   * The latest `lab:check` (PROMPT § 7.1–7.4, `backtest_check`), or null before the first;
   * `currentEngine`: it ran on the engine serving now.
   */
  acceptance: (LabCheckLatest & { currentEngine: boolean }) | null;
  strategies: LabStrategyView[];
}

export interface LabForwardUnchanged {
  unchanged: true;
  sig: string;
  now: string;
  lastRun: string | null;
  dataThrough: string | null;
  /** Latest observed quotes of the open positions' contracts, by event id (view only). */
  live: Record<string, LabLiveQuote>;
}

interface StrategyRow {
  strategy: string;
  rules_hash: string;
  result_sig: string;
  view: {
    whole: LabMetrics;
    /** Older stored rows (lab-forward-1) have no backtest block or days by phase. */
    backtest?: LabMetrics;
    forward: LabMetrics;
    curve: Array<[number, number]>;
    curveOpenTail: boolean;
    days: LabDay[];
    daysByPhase?: { backtest: LabDay[]; forward: LabDay[] };
    eventsChecked: number;
    eventsUsable: number;
    dataThrough: string | null;
  };
  data_through: Date | null;
  computed_at: Date;
  checked_at: Date;
}

interface TradeRow {
  strategy: string;
  observation_id: string;
  symbol: string;
  cmc_id: number;
  stars: number;
  side: 'long' | 'short';
  phase: 'backtest' | 'forward';
  event_start: Date;
  entry_at: Date;
  entry_price: number;
  exit_at: Date | null;
  exit_price: number | null;
  mark_at: Date | null;
  mark_price: number | null;
  reason: string;
  status: 'OPEN' | 'CLOSED';
  ret_pct: number;
  taken: boolean;
  skip_reason: LabTradeView['skipReason'];
  margin_usdt: number | null;
  result_usdt: number | null;
  worst_case: boolean;
  liquidated: boolean;
  gap_minutes: number;
  missing_minutes: number;
  r_mult: number | null;
  leverage: number | null;
  detail: TradeDetail | null;
}

/** One trade's chart (PROMPT § 5.8): the trade, its levels and its event's Futures candles. */
export interface LabTradeChart {
  strategy: string;
  hash: string;
  frozenAt: string;
  holdHours: number;
  trade: LabTradeView;
  detail: TradeDetail;
  /** The event's window and its 1-minute candles as the worker builds them (closed minutes only). */
  window: { start: string; end: string };
  candles: {
    /** Minute starts (UTC ms); the chart plots each close at the minute's end. */
    t: number[];
    o: number[];
    h: number[];
    l: number[];
    c: number[];
    /** End of the minutes read so far (exclusive). */
    through: string;
  } | null;
  candlesProblem: string | null;
}

const isoOf = (d: Date | null) => (d ? d.toISOString() : null);
const maxIso = (list: Array<Date | null>) => {
  const ms = list.filter((d): d is Date => !!d).map((d) => d.getTime());
  return ms.length ? new Date(Math.max(...ms)).toISOString() : null;
};

/** Reads the stored forward results for `GET /api/lab/forward` and the CLI (writes nothing). */
@Injectable()
export class LabViewService {
  clock: Clock = systemClock;

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    private readonly labStore: LabStrategyStore,
    private readonly worker: LabForwardService,
    private readonly checks: LabCheckService,
  ) {}

  private async engine(): Promise<{ engine: LabEngine | null; problem: string | null }> {
    try {
      return { engine: await this.labStore.engine(), problem: null };
    } catch (err) {
      return { engine: null, problem: err instanceof Error ? err.message : String(err) };
    }
  }

  async forward(unless?: string): Promise<LabForwardView | LabForwardUnchanged> {
    const now = this.clock.now();
    const nowMs = now.getTime();
    const { engine, problem } = await this.engine();
    const strategies = engine?.strategies ?? [];
    const rows = strategies.length
      ? ((await this.db.query(
          `SELECT strategy, rules_hash, result_sig, view, data_through, computed_at, checked_at
             FROM backtest_account
            WHERE (strategy, rules_hash) IN (SELECT * FROM unnest($1::text[], $2::text[]))`,
          [strategies.map((s) => s.key), strategies.map((s) => s.hash)],
        )) as StrategyRow[])
      : [];
    const byKey = new Map(rows.map((r) => [`${r.strategy}:${r.rules_hash}`, r]));
    const check = await this.checks.latest();
    const sig = createHash('sha256')
      .update(
        JSON.stringify([
          LAB_FORWARD_VERSION,
          engine?.fingerprint ?? problem,
          check?.id ?? null,
          strategies.map((s) => {
            const r = byKey.get(`${s.key}:${s.hash}`);
            return r ? [s.key, s.hash, r.result_sig, r.computed_at.toISOString()] : [s.key, s.hash];
          }),
        ]),
      )
      .digest('hex')
      .slice(0, 32);
    const lastRun = maxIso(rows.map((r) => r.checked_at));
    const dataThrough = maxIso(rows.map((r) => r.data_through));
    const live = await this.liveQuotes(strategies.map((s) => [s.key, s.hash] as const));
    if (unless && unless === sig)
      return { unchanged: true, sig, now: now.toISOString(), lastRun, dataThrough, live };

    const trades = strategies.length
      ? ((await this.db.query(
          `SELECT strategy, observation_id, symbol, cmc_id, stars, side, phase, event_start, entry_at,
                  entry_price, exit_at, exit_price, mark_at, mark_price, reason, status, ret_pct, taken,
                  skip_reason, margin_usdt, result_usdt, worst_case, liquidated, gap_minutes,
                  missing_minutes, (detail->>'rMult')::float8 AS r_mult,
                  (detail->>'lev')::float8 AS leverage,
                  CASE WHEN status = 'OPEN' AND taken THEN detail END AS detail
             FROM backtest_trade
            WHERE (strategy, rules_hash) IN (SELECT * FROM unnest($1::text[], $2::text[]))
            ORDER BY entry_at DESC, observation_id`,
          [strategies.map((s) => s.key), strategies.map((s) => s.hash)],
        )) as TradeRow[])
      : [];

    return {
      version: LAB_FORWARD_VERSION,
      paperOnly: true,
      reliable: false,
      banner: LAB_BANNER,
      limits: LAB_LIMITS,
      sig,
      unchanged: false,
      now: now.toISOString(),
      lastRun,
      dataThrough,
      firstSignalAt: LAB_FIRST_SIGNAL_AT,
      capitalUsdt: LAB_CAPITAL_USDT,
      costs: LAB_COSTS,
      displayUtcOffsetMinutes: LAB_IRAN_OFFSET_MS / 60_000,
      dataGapMinutes: LAB_DATA_GAP_MINUTES,
      worker: { enabled: this.cfg.LAB_FORWARD_ENABLED, cron: this.cfg.LAB_FORWARD_CRON },
      engine: {
        ok: !!engine,
        problem,
        sha256: engine?.fingerprint ?? null,
        version: LAB_ENGINE_VERSION,
      },
      acceptance: check
        ? { ...check, currentEngine: !!engine && check.engineSha256 === engine.fingerprint }
        : null,
      strategies: strategies.map((s): LabStrategyView => {
        const r = byKey.get(`${s.key}:${s.hash}`);
        const mine = trades.filter((t) => t.strategy === s.key);
        const views = mine.map(tradeView);
        const open = mine
          .filter((t) => t.taken && t.status === 'OPEN' && t.detail)
          .map((t) => openView(t, nowMs, live[t.observation_id] ?? null));
        return {
          key: s.key,
          id: s.key,
          name: s.name,
          label: s.label,
          reliable: false,
          hash: s.hash,
          hashVerified: s.hashVerified,
          frozenAt: s.frozenAt,
          ruleText: s.text,
          text: s.text,
          costs: s.assumptions,
          side: s.side,
          leverage: s.lev,
          marginUsdt: s.margin,
          maxOpen: s.maxOpen || null,
          holdHours: s.rule.holdH,
          entryDelayMinutes: s.rule.entry,
          state: r ? 'OK' : 'NOT_COMPUTED',
          computedAt: isoOf(r?.computed_at ?? null),
          lastRun: isoOf(r?.checked_at ?? null),
          dataThrough: isoOf(r?.data_through ?? null),
          eventsChecked: r?.view.eventsChecked ?? 0,
          eventsUsable: r?.view.eventsUsable ?? 0,
          whole: r?.view.whole ?? null,
          backtest: r?.view.backtest ?? null,
          forward: r ? { ...r.view.forward, since: s.frozenAt } : null,
          curve: r?.view.curve ?? [],
          curveOpenTail: r?.view.curveOpenTail ?? false,
          days: r?.view.days ?? [],
          daysByPhase: r?.view.daysByPhase ?? { backtest: [], forward: [] },
          open,
          trades: views,
        };
      }),
    };
  }

  /** The latest observed Futures quote of each open position's contract, by event id. */
  private async liveQuotes(
    current: ReadonlyArray<readonly [string, string]>,
  ): Promise<Record<string, LabLiveQuote>> {
    if (!current.length) return {};
    const rows = (await this.db.query(
      `WITH open_events AS (
         SELECT DISTINCT t.observation_id, f.contract
           FROM backtest_trade t
           JOIN lbank_futures_observation f ON f.observation_id = t.observation_id
          WHERE (t.strategy, t.rules_hash) IN (SELECT * FROM unnest($1::text[], $2::text[]))
            AND t.status = 'OPEN' AND t.taken AND f.contract IS NOT NULL)
       SELECT e.observation_id, q.price, q.fetched_at
         FROM open_events e
         CROSS JOIN LATERAL (
           SELECT s.last_price::text AS price, s.fetched_at
             FROM lbank_futures_sample s
            WHERE s.contract = e.contract AND s.last_price > 0
            ORDER BY s.server_at DESC
            LIMIT 1) q`,
      [current.map((c) => c[0]), current.map((c) => c[1])],
    )) as Array<{ observation_id: string; price: string; fetched_at: Date }>;
    const out: Record<string, LabLiveQuote> = {};
    for (const r of rows)
      out[r.observation_id] = { price: Number(r.price), at: r.fetched_at.toISOString() };
    return out;
  }

  /**
   * One trade's chart (PROMPT § 5.8), for any stored rule trade (taken or skipped): the trade as the
   * worker stored it and its event's Futures 1-minute candles over the whole window, built exactly as
   * the worker builds them (closed minutes through the candle job's read-through, no Spot price, no
   * invented minute). Read-only; null when this strategy has no trade for the event.
   */
  async chart(key: LabStrategyKey, eventId: string): Promise<LabTradeChart | null> {
    const { engine } = await this.engine();
    const s = engine?.strategies.find((x) => x.key === key);
    if (!s) return null;
    const rows = (await this.db.query(
      `SELECT strategy, observation_id, symbol, cmc_id, stars, side, phase, event_start, entry_at,
              entry_price, exit_at, exit_price, mark_at, mark_price, reason, status, ret_pct, taken,
              skip_reason, margin_usdt, result_usdt, worst_case, liquidated, gap_minutes,
              missing_minutes, (detail->>'rMult')::float8 AS r_mult, (detail->>'lev')::float8 AS leverage,
              detail
         FROM backtest_trade
        WHERE strategy = $1 AND rules_hash = $2 AND observation_id = $3`,
      [s.key, s.hash, eventId],
    )) as TradeRow[];
    const t = rows[0];
    if (!t || !t.detail) return null;
    const [obs] = await this.worker.readRows({ ids: [eventId] });
    let candles: LabTradeChart['candles'] = null;
    let candlesProblem: string | null = null;
    let window = { start: t.event_start.toISOString(), end: t.event_start.toISOString() };
    if (!obs) candlesProblem = 'observation not found';
    else {
      if (obs.startMs !== null && obs.endMs !== null)
        window = {
          start: new Date(obs.startMs).toISOString(),
          end: new Date(obs.endMs).toISOString(),
        };
      const p = planEvent(obs, this.clock.now().getTime());
      if ('skip' in p) candlesProblem = p.skip;
      else {
        const plan = p.plan;
        const [bars] = await this.worker.loadBars([
          { contract: plan.contract, fromMs: plan.firstMs, toMs: plan.untilMs },
        ]);
        const c = buildCandles(bars ?? [], plan.firstMs, plan.untilMs);
        if (!c.path) candlesProblem = 'NO_CANDLES';
        else
          candles = {
            t: Array.from(c.path.t),
            o: Array.from(c.path.o),
            h: Array.from(c.path.h),
            l: Array.from(c.path.l),
            c: Array.from(c.path.c),
            through: new Date(plan.untilMs).toISOString(),
          };
      }
    }
    return {
      strategy: s.key,
      hash: s.hash,
      frozenAt: s.frozenAt,
      holdHours: s.rule.holdH,
      trade: tradeView(t),
      detail: t.detail,
      window,
      candles,
      candlesProblem,
    };
  }

  /** `lab:status`: the stored results, one line per strategy. */
  async status(): Promise<{
    engine: { ok: boolean; problem: string | null; sha256: string | null; version: string };
    acceptance: Omit<NonNullable<LabForwardView['acceptance']>, 'report'> | null;
    worker: { enabled: boolean; cron: string; scheduler: boolean };
    strategies: Array<{
      key: string;
      hash: string;
      hashVerified: boolean;
      frozenAt: string;
      state: string;
      computedAt: string | null;
      lastRun: string | null;
      dataThrough: string | null;
      whole: LabMetrics | null;
      backtest: LabMetrics | null;
      forward: LabMetrics | null;
    }>;
  }> {
    const v = await this.forward();
    if (v.unchanged) throw new Error('unreachable');
    const acceptance = v.acceptance
      ? (({ report, ...rest }) => (void report, rest))(v.acceptance)
      : null;
    return {
      engine: v.engine,
      acceptance,
      worker: {
        enabled: this.cfg.LAB_FORWARD_ENABLED,
        cron: this.cfg.LAB_FORWARD_CRON,
        scheduler: this.cfg.SCHEDULER_ENABLED,
      },
      strategies: v.strategies.map((s) => ({
        key: s.key,
        hash: s.hash,
        hashVerified: s.hashVerified,
        frozenAt: s.frozenAt,
        state: s.state,
        computedAt: s.computedAt,
        lastRun: s.lastRun,
        dataThrough: s.dataThrough,
        whole: s.whole,
        backtest: s.backtest,
        forward: s.forward,
      })),
    };
  }
}

function tradeView(t: TradeRow): LabTradeView {
  return {
    eventId: t.observation_id,
    symbol: t.symbol,
    cmcId: t.cmc_id,
    stars: t.stars,
    side: t.side,
    phase: t.phase,
    eventStart: t.event_start.toISOString(),
    entryAt: t.entry_at.toISOString(),
    entryPrice: t.entry_price,
    exitAt: isoOf(t.exit_at),
    exitPrice: t.exit_price,
    markAt: isoOf(t.mark_at),
    markPrice: t.mark_price,
    reason: t.reason,
    status: t.status,
    retPct: t.ret_pct,
    taken: t.taken,
    skipReason: t.skip_reason,
    marginUsdt: t.margin_usdt,
    resultUsdt: t.result_usdt,
    worstCase: t.worst_case,
    liquidated: t.liquidated,
    gapMinutes: t.gap_minutes,
    missingMinutes: t.missing_minutes,
    dataGap: t.gap_minutes > LAB_DATA_GAP_MINUTES,
    rMult: t.r_mult ?? null,
    leverage: t.leverage ?? null,
  };
}

function openView(t: TradeRow, nowMs: number, latestQuote: LabLiveQuote | null): LabOpenPosition {
  const d = t.detail!;
  const markMs = t.mark_at!.getTime();
  const since = minutesSince(markMs, nowMs);
  return {
    ...tradeView(t),
    currentPrice: t.mark_price!,
    currentAt: t.mark_at!.toISOString(),
    unrealizedPct: t.ret_pct,
    unrealizedUsdt: t.result_usdt!,
    stop: d.stop,
    stopMoves: Math.max(0, (d.stopPath?.length ?? 1) - 1),
    targets: d.targets,
    liquidationPrice: d.liquidationPrice,
    timeExitAt: d.timeExitAt,
    timeLeftMs: Date.parse(d.timeExitAt) - nowMs,
    minutesSinceMark: since,
    dataGapNow: Math.max(t.gap_minutes, since) > LAB_DATA_GAP_MINUTES,
    latestQuote,
  };
}
