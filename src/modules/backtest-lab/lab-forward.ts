import * as Opt from './engine/opt.js';
import type { PortfolioPosition, PortfolioResult, SimTrade } from './engine/sim.js';
import type { LabStrategy } from './lab-engine.js';
import { type LabEventSkip, longestHole } from './lab-events.js';
import {
  HOUR_MS,
  LAB_CAPITAL_USDT,
  LAB_DATA_GAP_MINUTES,
  LAB_IRAN_OFFSET_MS,
  MINUTE_MS,
} from './lab.constants.js';

/**
 * One strategy's continuous paper account from the engine's per-event results (PROMPT § 4,
 * § 5.1). Pure: the trades come from `Opt.evaluate`, the account from `Opt.account`, the days from
 * `Opt.spread`; this file only labels phases, splits the forward view and shapes stored rows.
 */

/** A trade as the worker keeps it (no candle arrays; PROMPT § 4 fields plus display detail). */
export interface LabTrade {
  id: string;
  sym: string;
  cmc: string;
  stars: number;
  side: 'long' | 'short';
  lev: number;
  tE: number;
  pE: number;
  tX: number;
  reason: string;
  status: 'OPEN' | 'CLOSED' | 'WINDOW_END';
  retPct: number;
  grossPct: number;
  unlevPct: number;
  liquidated: boolean;
  worstCase: boolean;
  partial: boolean;
  liqDistPct: number | null;
  mfePct: number;
  maePct: number;
  holdH: number;
  legs: Array<{ f: number; q: number; t: number; r: string }>;
  tpHits: Array<{ n: number; q: number; t: number }>;
  /** Number of targets of the rule (tpHits says which were hit). */
  tpCount: number;
  /** Where the stop was over time (SL / BE / TRAIL / MOVE), as the engine moved it. */
  stopPath: Array<{ t: number; q: number; kind: string }>;
  /** The stop in force after the last candle (after trailing / break-even). */
  stop: { q: number; t: number; kind: string } | null;
  /** Result in R (return on the initial risk), as the engine gives it. */
  rMult: number | null;
  riskPct: number | null;
  /** Longest run of minutes without a candle while open (OPEN: up to the candle read-through). */
  gap: { minutes: number; missing: number };
}

/** What one strategy's rule did with one usable event. */
export type LabOutcome =
  | { kind: 'trade'; trade: LabTrade }
  | { kind: 'skip'; reason: string }
  | { kind: 'filtered' }
  | { kind: 'unknown' };

/** The engine's one-event result as an outcome (`res` of `Opt.evaluate` over that one event). */
export function outcomeOf(
  res: { trades: SimTrade[]; skips: Record<string, number>; filtered: number; unknown: number },
  gapOf: (t: SimTrade) => { minutes: number; missing: number },
): LabOutcome {
  const t = res.trades[0];
  if (t) return { kind: 'trade', trade: compactTrade(t, gapOf(t)) };
  const skip = Object.keys(res.skips)[0];
  if (skip) return { kind: 'skip', reason: skip };
  if (res.filtered) return { kind: 'filtered' };
  if (res.unknown) return { kind: 'unknown' };
  throw new Error('Backtest Lab: the engine returned no result for an event');
}

export function compactTrade(t: SimTrade, gap: { minutes: number; missing: number }): LabTrade {
  const last = t.stopPath.length ? t.stopPath[t.stopPath.length - 1]! : null;
  return {
    id: t.id,
    sym: t.sym,
    cmc: t.cmc,
    stars: t.stars,
    side: t.side,
    lev: t.lev,
    tE: t.tE,
    pE: t.pE,
    tX: t.tX,
    reason: t.reason,
    status: t.status,
    retPct: t.retPct,
    grossPct: t.grossPct,
    unlevPct: t.unlevPct,
    liquidated: t.liquidated,
    worstCase: t.worstCase,
    partial: t.partial,
    liqDistPct: t.liqDistPct,
    mfePct: t.mfePct,
    maePct: t.maePct,
    holdH: t.holdH,
    legs: t.legs.map((l) => ({ f: l.f, q: l.q, t: l.t, r: l.r })),
    tpHits: t.tpHits.map((h) => ({ n: h.n, q: h.q, t: h.t })),
    tpCount: t.tpCount,
    stopPath: t.stopPath.map((x) => ({ t: x.t, q: x.q, kind: x.kind })),
    stop: last ? { q: last.q, t: last.t, kind: last.kind } : null,
    rMult: t.rMult,
    riskPct: t.riskPct,
    gap,
  };
}

/**
 * The data gap of an engine trade (PROMPT § 4): minutes of [entry, exit) without a candle; an open
 * trade up to the candle read-through (the view adds the minutes since then).
 */
export function tradeGap(
  t: Pick<SimTrade, 'tE' | 'tX' | 'status'>,
  candleMinutes: ArrayLike<number>,
  missing: readonly number[],
  untilMs: number,
): { minutes: number; missing: number } {
  return longestHole(candleMinutes, missing, t.tE, t.status === 'OPEN' ? untilMs : t.tX);
}

/** A price at a return q of the entry price (the engine's toQ, inverted). */
export const priceAt = (side: 'long' | 'short', pE: number, q: number) =>
  side === 'long' ? pE * (1 + q) : pE * (1 - q);

export type Phase = 'backtest' | 'forward';

/** PROMPT § 3: backtest when the event started at or before frozenAt (exact, in microseconds). */
export function phaseOf(startUs: string | null, frozenAtMs: number): Phase {
  if (startUs === null) return 'forward';
  return BigInt(startUs) <= BigInt(frozenAtMs) * 1000n ? 'backtest' : 'forward';
}

export interface LabSkips {
  /** Observations that are not usable events (no Futures candles or reference), by reason. */
  events: Partial<Record<LabEventSkip, number>>;
  /** Usable events the engine did not enter (Sim.simulate skips). */
  engine: Record<string, number>;
  /** Entered, but the rule's selection said no. */
  filtered: number;
  /** Entered, but a value the rule's selection needs was unknown. */
  unknown: number;
  /** Rule trades the account did not take. */
  account: { MAX_OPEN: number; SAME_COIN: number; NO_MARGIN: number };
}

export interface LabMetrics {
  /**
   * Whole and backtest: the starting 1000 USDT. Forward: the backtest phase's equity (its positions
   * counted to their exit, also those still open at frozenAt), so that the forward phase ends at the
   * whole account's equity.
   */
  capitalUsdt: number;
  equityUsdt: number;
  netUsdt: number;
  netPct: number | null;
  realizedUsdt: number;
  unrealizedUsdt: number;
  ruleTrades: number;
  positions: number;
  closed: number;
  open: number;
  wins: number;
  winPct: number | null;
  maxDrawdownUsdt: number;
  maxDrawdownPct: number;
  worstCase: number;
  liquidated: number;
  dataGaps: number;
  skips: LabSkips;
}

export interface LabTradeRow {
  trade: LabTrade;
  phase: Phase;
  eventStartMs: number;
  taken: boolean;
  skipReason: 'MAX_OPEN' | 'SAME_COIN' | 'NO_MARGIN' | null;
  marginUsdt: number | null;
  resultUsdt: number | null;
}

export interface LabDay {
  /** Iran date (UTC+3:30) of the entries. */
  day: string;
  positions: number;
  forward: number;
  open: number;
  pnlUsdt: number;
  /** % of the starting capital. */
  pct: number | null;
}

export interface LabStrategyResult {
  whole: LabMetrics;
  /** The backtest phase alone (events started at or before frozenAt), on the starting 1000 USDT. */
  backtest: LabMetrics;
  forward: LabMetrics;
  /** Realized equity after each exit, [t ms, USDT]; the last point includes open positions when any. */
  curve: Array<[number, number]>;
  curveOpenTail: boolean;
  days: LabDay[];
  /** Profit by day of each phase's own positions (the Backtest and Forward views). */
  daysByPhase: { backtest: LabDay[]; forward: LabDay[] };
  rows: LabTradeRow[];
  eventsChecked: number;
  eventsUsable: number;
}

export interface StrategyInput {
  strategy: LabStrategy;
  /** Every usable event in engine order (start, then id) with this strategy's outcome. */
  events: ReadonlyArray<{ id: string; start: number; startUs: string | null; outcome: LabOutcome }>;
  /** Observations that are not usable events. */
  unusable: ReadonlyArray<{ reason: LabEventSkip; startUs: string | null }>;
}

const emptySkips = (): LabSkips => ({
  events: {},
  engine: {},
  filtered: 0,
  unknown: 0,
  account: { MAX_OPEN: 0, SAME_COIN: 0, NO_MARGIN: 0 },
});

const isGap = (g: { minutes: number }) => g.minutes > LAB_DATA_GAP_MINUTES;

/** One strategy's account, phases and views from its outcomes (PROMPT § 4: account from scratch). */
export function assembleStrategy(input: StrategyInput): LabStrategyResult {
  const s = input.strategy;
  const trades: LabTrade[] = [];
  const phaseById = new Map<string, Phase>();
  const startById = new Map<string, number>();
  const skips = { whole: emptySkips(), backtest: emptySkips(), forward: emptySkips() };
  const bump = (phase: Phase, f: (k: LabSkips) => void) => {
    f(skips.whole);
    f(skips[phase]);
  };
  for (const u of input.unusable) {
    bump(phaseOf(u.startUs, s.frozenAtMs), (k) => {
      k.events[u.reason] = (k.events[u.reason] ?? 0) + 1;
    });
  }
  for (const e of input.events) {
    const phase = phaseOf(e.startUs, s.frozenAtMs);
    phaseById.set(e.id, phase);
    startById.set(e.id, e.start);
    const o = e.outcome;
    if (o.kind === 'trade') trades.push(o.trade);
    else if (o.kind === 'skip')
      bump(phase, (k) => {
        k.engine[o.reason] = (k.engine[o.reason] ?? 0) + 1;
      });
    else if (o.kind === 'filtered') bump(phase, (k) => k.filtered++);
    else bump(phase, (k) => k.unknown++);
  }

  // PROMPT § 4, as written: the account of the rule's trades.
  const acct: PortfolioResult<Opt.AccountTrade> = Opt.account(
    Opt.packTrades(trades as unknown as SimTrade[]),
    {
      capital: LAB_CAPITAL_USDT,
      marginAmt: s.rule.margin,
      maxOpen: s.rule.maxOpen,
    },
  );
  const taken = new Map<string, PortfolioPosition<Opt.AccountTrade>>();
  for (const p of acct.positions) taken.set(p.tr.id, p);
  const skipped = new Map<string, 'MAX_OPEN' | 'SAME_COIN' | 'NO_MARGIN'>();
  for (const x of acct.skippedList) skipped.set(x.tr.id, x.why);

  const rows: LabTradeRow[] = trades.map((t) => {
    const p = taken.get(t.id);
    const why = skipped.get(t.id) ?? null;
    if (!p && !why) throw new Error(`Backtest Lab: trade ${t.id} neither taken nor skipped`);
    const phase = phaseById.get(t.id)!;
    if (!p) bump(phase, (k) => k.account[why!]++);
    return {
      trade: t,
      phase,
      eventStartMs: startById.get(t.id)!,
      taken: !!p,
      skipReason: p ? null : why,
      marginUsdt: p ? p.m : null,
      resultUsdt: p ? p.pnl : null,
    };
  });

  const positions = rows.filter((r) => r.taken);
  const closedCount = (list: LabTradeRow[]) => list.filter((r) => r.trade.status !== 'OPEN').length;
  const winCount = (list: LabTradeRow[]) =>
    list.filter((r) => r.trade.status !== 'OPEN' && r.resultUsdt! > 0).length;
  const pctOf = (n: number, d: number) => (d > 0 ? (n / d) * 100 : null);

  const wholeClosed = closedCount(positions);
  const wholeWins = winCount(positions);
  const whole: LabMetrics = {
    capitalUsdt: acct.capital,
    equityUsdt: acct.endEquity,
    netUsdt: acct.netPnl,
    netPct: pctOf(acct.netPnl, acct.capital),
    realizedUsdt: acct.realized,
    unrealizedUsdt: acct.unrealized,
    ruleTrades: trades.length,
    positions: acct.taken,
    closed: wholeClosed,
    open: acct.nOpen,
    wins: wholeWins,
    winPct: pctOf(wholeWins, wholeClosed),
    maxDrawdownUsdt: acct.maxDD,
    maxDrawdownPct: acct.maxDDpct,
    worstCase: positions.filter((r) => r.trade.worstCase).length,
    liquidated: acct.liq,
    dataGaps: positions.filter((r) => isGap(r.trade.gap)).length,
    skips: skips.whole,
  };

  // One phase alone: its own positions on a starting equity. Backtest: the starting 1000 USDT.
  // Forward: the backtest phase's equity (the Backtest view's "equity at the freeze"), so that
  // since-freeze equity = equity at the freeze + forward net = the whole account's equity, also when
  // a backtest position was still open at the freeze (Lab check 2026-12-11, point 1).
  const phaseMetrics = (phase: Phase, capital: number): LabMetrics => {
    const mine = positions.filter((r) => r.phase === phase);
    const net = mine.reduce((sum, r) => sum + r.resultUsdt!, 0);
    const realized = mine
      .filter((r) => r.trade.status !== 'OPEN')
      .reduce((sum, r) => sum + r.resultUsdt!, 0);
    const dd = drawdown(
      capital,
      mine
        .filter((r) => r.trade.status !== 'OPEN')
        .map((r) => ({ x: r.trade.tX, tE: r.trade.tE, id: r.trade.id, pnl: r.resultUsdt! })),
      mine.some((r) => r.trade.status === 'OPEN') ? net - realized : null,
    );
    const closed = closedCount(mine);
    const wins = winCount(mine);
    return {
      capitalUsdt: capital,
      equityUsdt: capital + net,
      netUsdt: net,
      netPct: pctOf(net, capital),
      realizedUsdt: realized,
      unrealizedUsdt: net - realized,
      ruleTrades: rows.filter((r) => r.phase === phase).length,
      positions: mine.length,
      closed,
      open: mine.length - closed,
      wins,
      winPct: pctOf(wins, closed),
      maxDrawdownUsdt: dd.usdt,
      maxDrawdownPct: dd.pct,
      worstCase: mine.filter((r) => r.trade.worstCase).length,
      liquidated: mine.filter((r) => r.trade.liquidated).length,
      dataGaps: mine.filter((r) => isGap(r.trade.gap)).length,
      skips: skips[phase],
    };
  };
  const backtest = phaseMetrics('backtest', acct.capital);
  const forward = phaseMetrics('forward', backtest.equityUsdt);

  const firstStart = input.events.length ? input.events[0]!.start : null;
  const curve: Array<[number, number]> = [];
  if (firstStart !== null) curve.push([firstStart, acct.capital]);
  for (const c of acct.curve) if (acct.positions.length) curve.push([c.t, c.e]);

  const iranDay = (ms: number) => new Date(ms + LAB_IRAN_OFFSET_MS).toISOString().slice(0, 10);
  const daysOf = (only: Phase | null): LabDay[] => {
    const list = acct.positions.filter((p) => only === null || phaseById.get(p.tr.id) === only);
    const spread = Opt.spread(
      list.map((p) => ({
        t: Number.isFinite(p.x) ? p.x : p.tr.tX,
        td: p.tr.tE,
        pnl: p.pnl,
        open: p.unreal,
      })),
      LAB_IRAN_OFFSET_MS,
      acct.capital,
    );
    const fwdByDay = new Map<string, number>();
    for (const p of list)
      if (phaseById.get(p.tr.id) === 'forward') {
        const k = iranDay(p.tr.tE);
        fwdByDay.set(k, (fwdByDay.get(k) ?? 0) + 1);
      }
    return spread.days.map((d) => {
      const day = new Date(d.local).toISOString().slice(0, 10);
      return {
        day,
        positions: d.n,
        forward: fwdByDay.get(day) ?? 0,
        open: d.open,
        pnlUsdt: d.pnl,
        pct: d.pct,
      };
    });
  };
  const days = daysOf(null);

  return {
    whole,
    backtest,
    forward,
    curve,
    curveOpenTail: acct.nOpen > 0,
    days,
    daysByPhase: { backtest: daysOf('backtest'), forward: daysOf('forward') },
    rows,
    eventsChecked: input.events.length + input.unusable.length,
    eventsUsable: input.events.length,
  };
}

/**
 * Largest fall of equity from a running peak, as Sim.portfolio measures it: realized equity after
 * each exit in time order, then once with the open positions' unrealized result when any are open.
 */
export function drawdown(
  start: number,
  exits: ReadonlyArray<{ x: number; tE: number; id: string; pnl: number }>,
  openPnl: number | null,
): { usdt: number; pct: number } {
  const list = [...exits].sort((a, b) => a.x - b.x || a.tE - b.tE || (a.id < b.id ? -1 : 1));
  let peak = start;
  let usdt = 0;
  let pct = 0;
  const point = (equity: number) => {
    if (equity > peak) peak = equity;
    const d = peak - equity;
    if (d > usdt) usdt = d;
    if (peak > 0 && (d / peak) * 100 > pct) pct = (d / peak) * 100;
  };
  let cash = start;
  for (const e of list) {
    cash += e.pnl;
    point(cash);
  }
  if (openPnl !== null) point(cash + openPnl);
  return { usdt, pct };
}

/** Display detail of one trade (PROMPT § 5.7 open positions): prices of legs, targets, stop, exits. */
export function tradeDetail(s: LabStrategy, t: LabTrade) {
  const at = (ms: number) => new Date(ms).toISOString();
  const price = (q: number) => priceAt(t.side, t.pE, q);
  const hits = new Map(t.tpHits.map((h) => [h.n, h.t]));
  const liq = t.liqDistPct === null ? null : price(-t.liqDistPct / 100);
  return {
    lev: t.lev,
    legs: t.legs.map((l) => ({
      fraction: l.f,
      pct: l.q * 100,
      price: price(l.q),
      at: at(l.t),
      reason: l.r,
    })),
    // Sim.simulate numbers the targets in ascending order of distance.
    targets: [...Opt.tpsOf(s.rule, s.assumptions.mmrPct)]
      .sort((a, b) => a.pct - b.pct)
      .map((x, i) => ({
        n: i + 1,
        pct: x.pct,
        fraction: x.frac,
        price: price(x.pct / 100),
        filledAt: hits.has(i + 1) ? at(hits.get(i + 1)!) : null,
      })),
    stop: t.stop
      ? { kind: t.stop.kind, pct: t.stop.q * 100, price: price(t.stop.q), since: at(t.stop.t) }
      : null,
    // PROMPT § 5.8 d): where the stop actually was over time; price = entry × (1 + d × q).
    stopPath: t.stopPath.map((x) => ({
      at: at(x.t),
      pct: x.q * 100,
      price: price(x.q),
      kind: x.kind,
    })),
    tpCount: t.tpCount,
    tpHits: t.tpHits.map((h) => ({ n: h.n, pct: h.q * 100, price: price(h.q), at: at(h.t) })),
    rMult: t.rMult,
    riskPct: t.riskPct,
    liquidationPrice: liq,
    liqDistPct: t.liqDistPct,
    timeExitAt: at(t.tE + s.rule.holdH * HOUR_MS),
    mfePct: t.mfePct,
    maePct: t.maePct,
    holdH: t.holdH,
    partial: t.partial,
    grossPct: t.grossPct,
    unlevPct: t.unlevPct,
  };
}

/** The exit (CLOSED) or the mark (OPEN) of a trade: the last leg's price and time. */
export function exitOf(t: LabTrade): { at: number; price: number } {
  const last = t.legs[t.legs.length - 1];
  return { at: t.tX, price: last ? priceAt(t.side, t.pE, last.q) : t.pE };
}

/** Minutes since the mark of an open trade, as the view shows them (whole minutes, closed only). */
export const minutesSince = (fromMs: number, nowMs: number) =>
  Math.max(0, Math.floor((Math.floor(nowMs / MINUTE_MS) * MINUTE_MS - fromMs) / MINUTE_MS));
