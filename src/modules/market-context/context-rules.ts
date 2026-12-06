import { D, type DValue } from '../../common/utils/decimal.js';

import type { ContextEventType, ContextParams, ContextSource } from './market-context.constants.js';

/**
 * Pure rules of the BTC / ETH market context (docs/market-context.md § 4). No I/O. Every value of a
 * row is compared only with rows strictly BEFORE it (never the row itself, never a later row), with
 * exact decimals; a missing input gives null with a reason, never an estimate.
 */

/** One stored row of a series (its first stored values), on a grid of `step` ms. */
export interface ContextPoint {
  /** Period start (UTC ms). The values are as of the period's end. */
  t: number;
  close: DValue | null;
  volume: DValue | null;
  marketCap: DValue | null;
  source: ContextSource;
  rowId: number;
}

export interface WindowValue {
  days: number;
  /** Median of the rows' ratios in [t − days, t); null with `naReason` unless every row is there. */
  medianRatio: DValue | null;
  multiple: DValue | null;
  /** Levels the multiple reached (as given in the parameters). */
  levels: string[];
  /** Rows in the window with a usable ratio, and how many of them were live / backfill. */
  rows: number;
  live: number;
  backfill: number;
  missing: number;
  naReason: string | null;
}

export interface Evaluation {
  t: number;
  rowId: number;
  source: ContextSource;
  price: DValue | null;
  volume: DValue | null;
  marketCap: DValue | null;
  ratio: DValue | null;
  ratioReason: string | null;
  /** % change of the close against the row `h` steps earlier, keyed by the horizon in steps. */
  changes: Record<string, DValue | null>;
  windows: WindowValue[];
  /** The same hour 7 days earlier (a second, display-only baseline). */
  sameHour7d: { ratio: DValue | null; multiple: DValue | null };
}

const ZERO = new D(0);
const HUNDRED = new D(100);
const TWO = new D(2);

/** volume ÷ circulating market cap of the same row; null unless both are positive. */
export function ratioOf(
  volume: DValue | null,
  marketCap: DValue | null,
): { ratio: DValue | null; reason: string | null } {
  if (volume === null) return { ratio: null, reason: 'volume_missing' };
  if (marketCap === null) return { ratio: null, reason: 'market_cap_missing' };
  if (!volume.gt(ZERO)) return { ratio: null, reason: 'volume_not_positive' };
  if (!marketCap.gt(ZERO)) return { ratio: null, reason: 'market_cap_not_positive' };
  return { ratio: volume.div(marketCap), reason: null };
}

/** (now ÷ before − 1) × 100; null unless both are positive. */
export function pctChange(now: DValue | null, before: DValue | null): DValue | null {
  if (now === null || before === null || !now.gt(ZERO) || !before.gt(ZERO)) return null;
  return now.div(before).minus(1).times(HUNDRED);
}

/** Median of a sorted, non-empty list (mean of the two middle values for an even count). */
export function medianOfSorted(sorted: readonly DValue[]): DValue {
  const n = sorted.length;
  const mid = Math.floor(n / 2);
  return n % 2 ? sorted[mid]! : sorted[mid - 1]!.plus(sorted[mid]!).div(TWO);
}

function lowerBound(sorted: DValue[], v: DValue): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (sorted[m]!.lt(v)) lo = m + 1;
    else hi = m;
  }
  return lo;
}

/** Sliding window over the grid [lo, hi) of one series: a sorted multiset of the usable ratios. */
class Window {
  lo = 0;
  hi = 0;
  sorted: DValue[] = [];
  missing = 0;
  live = 0;
  backfill = 0;

  constructor(
    readonly days: number,
    readonly span: number,
    readonly step: number,
    private readonly at: (t: number) => { ratio: DValue | null; source: ContextSource } | null,
  ) {}

  private add(t: number, sign: 1 | -1) {
    const p = this.at(t);
    if (!p || p.ratio === null) {
      this.missing += sign;
      return;
    }
    if (p.source === 'live') this.live += sign;
    else this.backfill += sign;
    const i = lowerBound(this.sorted, p.ratio);
    if (sign === 1) this.sorted.splice(i, 0, p.ratio);
    else this.sorted.splice(i, 1);
  }

  /** Moves to [t − span, t). Targets must come in increasing order. */
  moveTo(t: number) {
    const lo = t - this.span;
    if (lo >= this.hi || this.hi === this.lo) {
      this.sorted = [];
      this.missing = this.live = this.backfill = 0;
      this.lo = this.hi = lo;
    }
    for (; this.hi < t; this.hi += this.step) this.add(this.hi, 1);
    for (; this.lo < lo; this.lo += this.step) this.add(this.lo, -1);
  }
}

/**
 * Evaluates each target period of one series (`points` on a grid of `step`, any order, one per t;
 * `targets` in any order). `windowsDays` count days; `horizons` count steps.
 */
export function evaluateSeries(
  points: readonly ContextPoint[],
  targets: readonly number[],
  opts: {
    step: number;
    windowsDays: readonly number[];
    levels: readonly string[];
    horizons: readonly number[];
  },
): Evaluation[] {
  const byT = new Map<
    number,
    ContextPoint & { ratio: DValue | null; ratioReason: string | null }
  >();
  for (const p of points) {
    const r = ratioOf(p.volume, p.marketCap);
    byT.set(p.t, { ...p, ratio: r.ratio, ratioReason: r.reason });
  }
  const at = (t: number) => byT.get(t) ?? null;
  const dayMs = 86_400_000;
  const windows = opts.windowsDays.map((d) => new Window(d, d * dayMs, opts.step, at));
  const levels = opts.levels.map((l) => ({ text: l, value: new D(l) }));
  const out: Evaluation[] = [];
  for (const t of [...targets].sort((a, b) => a - b)) {
    const p = byT.get(t);
    if (!p) continue;
    const changes: Record<string, DValue | null> = {};
    for (const h of opts.horizons)
      changes[String(h)] = pctChange(p.close, at(t - h * opts.step)?.close ?? null);
    const ws: WindowValue[] = windows.map((w) => {
      w.moveTo(t);
      const expected = Math.round(w.span / opts.step);
      const base = {
        days: w.days,
        rows: w.sorted.length,
        live: w.live,
        backfill: w.backfill,
        missing: w.missing,
      };
      if (w.missing > 0 || w.sorted.length !== expected)
        return { ...base, medianRatio: null, multiple: null, levels: [], naReason: 'rows_missing' };
      const median = medianOfSorted(w.sorted);
      if (!median.gt(ZERO))
        return {
          ...base,
          medianRatio: median,
          multiple: null,
          levels: [],
          naReason: 'median_zero',
        };
      if (p.ratio === null)
        return {
          ...base,
          medianRatio: median,
          multiple: null,
          levels: [],
          naReason: p.ratioReason,
        };
      const multiple = p.ratio.div(median);
      return {
        ...base,
        medianRatio: median,
        multiple,
        levels: levels.filter((l) => multiple.gte(l.value)).map((l) => l.text),
        naReason: null,
      };
    });
    const week = at(t - 7 * dayMs);
    out.push({
      t,
      rowId: p.rowId,
      source: p.source,
      price: p.close,
      volume: p.volume,
      marketCap: p.marketCap,
      ratio: p.ratio,
      ratioReason: p.ratioReason,
      changes,
      windows: ws,
      sameHour7d: {
        ratio: week?.ratio ?? null,
        multiple:
          p.ratio !== null && week?.ratio && week.ratio.gt(ZERO) ? p.ratio.div(week.ratio) : null,
      },
    });
  }
  return out;
}

export interface DetectedEvent {
  type: ContextEventType;
  /** VOLUME_HIGH: per window, the levels reached; price events: the horizons (hours) that hit. */
  hits: Record<string, string[]>;
}

/** The events an evaluated hour fires (each type separate; nothing combined or interpreted). */
export function detectEvents(e: Evaluation, params: ContextParams): DetectedEvent[] {
  const out: DetectedEvent[] = [];
  const min = params.volumeLevels.map((l) => new D(l)).reduce((a, b) => (b.lt(a) ? b : a));
  const vol: Record<string, string[]> = {};
  for (const w of e.windows)
    if (w.multiple !== null && w.multiple.gte(min)) vol[String(w.days)] = w.levels;
  if (Object.keys(vol).length) out.push({ type: 'VOLUME_HIGH', hits: vol });
  const price = (type: 'PRICE_DROP' | 'PRICE_PUMP', levels: Record<string, string>) => {
    const hit: string[] = [];
    for (const h of params.priceHorizonsHours) {
      const c = e.changes[String(h)];
      const level = levels[String(h)];
      if (c === null || c === undefined || level === undefined) continue;
      if (type === 'PRICE_DROP' ? c.lte(new D(level)) : c.gte(new D(level))) hit.push(String(h));
    }
    if (hit.length) out.push({ type, hits: { horizons: hit } });
  };
  price('PRICE_DROP', params.dropPct);
  price('PRICE_PUMP', params.pumpPct);
  return out;
}

/** The numbers an episode needs from one stored event. */
export interface EpisodeInput {
  t: number;
  /** Largest multiple over the windows (null when none was computed). */
  maxMultiple: DValue | null;
  /** Smallest and largest price change over the horizons. */
  minChange: DValue | null;
  maxChange: DValue | null;
}

export interface Episode {
  startT: number;
  lastT: number;
  /** Exclusive end; null while the episode still runs (its last hour is the latest evaluated one). */
  endT: number | null;
  hours: number;
  peakMultiple: DValue | null;
  minPriceChange: DValue | null;
  maxPriceChange: DValue | null;
}

const maxOf = (a: DValue | null, b: DValue | null) =>
  a === null ? b : b === null ? a : b.gt(a) ? b : a;
const minOf = (a: DValue | null, b: DValue | null) =>
  a === null ? b : b === null ? a : b.lt(a) ? b : a;

/**
 * Consecutive hours with the same event type as one episode (one symbol and type; any order).
 * `latestEvaluated`: the latest hour evaluated so far; an episode ending there is still running.
 */
export function episodesOf(
  events: readonly EpisodeInput[],
  step: number,
  latestEvaluated: number | null,
): Episode[] {
  const sorted = [...events].sort((a, b) => a.t - b.t);
  const out: Episode[] = [];
  let cur: Episode | null = null;
  for (const e of sorted) {
    if (cur && e.t === cur.lastT + step) {
      cur.lastT = e.t;
      cur.hours++;
      cur.peakMultiple = maxOf(cur.peakMultiple, e.maxMultiple);
      cur.minPriceChange = minOf(cur.minPriceChange, e.minChange);
      cur.maxPriceChange = maxOf(cur.maxPriceChange, e.maxChange);
      continue;
    }
    if (cur) out.push(cur);
    cur = {
      startT: e.t,
      lastT: e.t,
      endT: null,
      hours: 1,
      peakMultiple: e.maxMultiple,
      minPriceChange: e.minChange,
      maxPriceChange: e.maxChange,
    };
  }
  if (cur) out.push(cur);
  for (const ep of out)
    ep.endT = latestEvaluated !== null && ep.lastT >= latestEvaluated ? null : ep.lastT + step;
  return out;
}

/** Gaps of a grid series between its first and last period: [{from, to}) of missing periods. */
export function gapsOf(ts: readonly number[], step: number): Array<{ from: number; to: number }> {
  const sorted = [...ts].sort((a, b) => a - b);
  const out: Array<{ from: number; to: number }> = [];
  for (let i = 1; i < sorted.length; i++)
    if (sorted[i]! - sorted[i - 1]! > step)
      out.push({ from: sorted[i - 1]! + step, to: sorted[i]! });
  return out;
}

/** Median for display / tests without a sliding window. */
export function median(values: readonly DValue[]): DValue | null {
  if (!values.length) return null;
  return medianOfSorted([...values].sort((a, b) => a.cmp(b)));
}
