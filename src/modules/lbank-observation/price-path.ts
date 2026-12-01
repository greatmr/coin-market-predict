import { D, type DValue } from '../../common/utils/decimal.js';

import type { QuoteSource } from './futures-quote-rules.js';
import type { Bar } from './observation-rules.js';
import { MINUTE_MS } from './observation.constants.js';

/**
 * Price path of one observation for the Details charts (docs/lbank-spot-observation.md § 8a,
 * ADR-0016). Pure: no database, no HTTP. A read-only view of the stored series behind each venue's
 * values; it never decides a reference, an extreme, a status or a coverage figure, and nothing here
 * is stored. Every price keeps its exact stored digits (strings).
 *
 * Spot: LBank's closed 1-minute candles over the window's WHOLE minutes, drawn only AFTER the minute
 * of the first trade at or after t = 0 (the reference minute; while the reference is unknown, the
 * first whole minute with trades). A candle's OPEN is the previous minute's close and its High / Low
 * may be that carried price (docs § 3), so a candle up to that minute can carry a price from before
 * t = 0: those minutes are shown by their verified trades only. The partial first and last minutes
 * (the window starts and ends inside them) are never drawn as candles either. Verified trades (the
 * minutes the rules read trade by trade) are listed with their exact times.
 *
 * Futures (rules `lbank-futures-quote-1`): our observed quotes, i.e. each eligible response's
 * `lastPrice` at its receipt (request sent at or after the start, received before the end; the ENTRY
 * reference included even when another request stored its LBank snapshot first) — exactly the
 * observations the rule's highest and lowest come from. Samples about a minute apart, not a trade path.
 */

/** Time ranges of the charts, all from the window start (t = 0). */
export const PATH_RANGES = ['15m', '1h', '24h', 'all'] as const;
export type PathRange = (typeof PATH_RANGES)[number];

const RANGE_MS: Record<Exclude<PathRange, 'all'>, number> = {
  '15m': 15 * MINUTE_MS,
  '1h': 60 * MINUTE_MS,
  '24h': 24 * 60 * MINUTE_MS,
};
/** Candle / interval widths in minutes, smallest first: the first that keeps a range ≤ MAX_BUCKETS. */
export const BUCKET_MINUTES = [1, 2, 5, 10, 15, 30, 60] as const;
export const MAX_BUCKETS = 360;
/** Verified trades are listed only at one-minute resolution, and at most this many per request. */
export const MAX_TRADES = 3000;
/** The shortest whole-window range, so a window that just started still reads in minutes. */
export const MIN_ALL_MS = 15 * MINUTE_MS;

export interface PathWindow {
  startMs: number;
  endMs: number;
}

/** The shared time axis of both charts: [fromMs, toMs), fromMs = the window start. */
export interface PathDomain {
  fromMs: number;
  toMs: number;
}

const floorMin = (ms: number) => Math.floor(ms / MINUTE_MS) * MINUTE_MS;
const ceilMin = (ms: number) => Math.ceil(ms / MINUTE_MS) * MINUTE_MS;

/** 'all' = from t = 0 to now (at least 15 min), or the whole window once it has ended. */
export function pathDomain(range: PathRange, w: PathWindow, nowMs: number): PathDomain {
  const to =
    range === 'all'
      ? Math.max(w.startMs + MIN_ALL_MS, Math.min(nowMs, w.endMs))
      : w.startMs + RANGE_MS[range];
  return { fromMs: w.startMs, toMs: Math.min(w.endMs, to) };
}

export function bucketMsFor(d: PathDomain): number {
  const span = d.toMs - d.fromMs;
  const m = BUCKET_MINUTES.find((b) => Math.ceil(span / (b * MINUTE_MS)) <= MAX_BUCKETS) ?? 60;
  return m * MINUTE_MS;
}

// ── Spot ──────────────────────────────────────────────────────────────────────────────────────

export interface SpotAnchor {
  /** Candles are drawn for whole minutes from here on (UTC ms). */
  drawFromMs: number;
  /** REFERENCE_MINUTE: the minute after the reference trade's; FIRST_TRADED_MINUTE: reference unknown. */
  basis: 'REFERENCE_MINUTE' | 'FIRST_TRADED_MINUTE';
}

/**
 * The first minute whose candle cannot carry a price from before t = 0: the one after the minute of
 * the reference (the first trade at or after t = 0). Without a reference, the one after the first
 * whole minute with trades (its close is a trade after t = 0). Null: no such minute yet.
 */
export function spotAnchor(
  w: PathWindow,
  referenceMs: number | null,
  bars: readonly Bar[],
): SpotAnchor | null {
  if (referenceMs !== null)
    return { drawFromMs: floorMin(referenceMs) + MINUTE_MS, basis: 'REFERENCE_MINUTE' };
  const firstWhole = ceilMin(w.startMs);
  const f = bars.find((b) => b.openMs >= firstWhole && b.volume.gt(0));
  return f ? { drawFromMs: f.openMs + MINUTE_MS, basis: 'FIRST_TRADED_MINUTE' } : null;
}

export interface SpotBucket {
  /** Start and exclusive end (UTC ms) of the whole minutes the bucket covers so far. */
  t: number;
  u: number;
  /** Open, high, low, close and volume of the drawn candles (exact digits); null when none is drawn. */
  o: string | null;
  h: string | null;
  l: string | null;
  c: string | null;
  v: string | null;
  /** Drawn candles, and of them those with trades. */
  n: number;
  traded: number;
  /** Quiet minutes before the first trade after t = 0 (they repeat a price from before t = 0). */
  quiet: number;
  /** The minute of the first trade after t = 0: shown by its verified trades, not its candle. */
  tradesOnly: number;
  /** Minutes without a stored candle. */
  missing: number;
}

export interface SpotGap {
  from: number;
  to: number;
  state: string;
}

export interface SpotSeriesInput {
  window: PathWindow;
  domain: PathDomain;
  bucketMs: number;
  /** The stored data-through (exclusive end of the fetched candles); null = nothing fetched. */
  dataThroughMs: number | null;
  anchor: SpotAnchor | null;
  /** Stored candles from the start minute, ascending. */
  bars: readonly Bar[];
  /** The observation's stored gaps: their states label the missing minutes. */
  storedGaps: readonly SpotGap[];
  /** The stored verified extremes (a drawn range beyond them is reported, never hidden). */
  highest: DValue | null;
  lowest: DValue | null;
}

export interface SpotSeries {
  buckets: SpotBucket[];
  /** Runs of minutes without a candle, from the start minute to the data-through time. */
  gaps: SpotGap[];
  /** Drawn buckets reaching beyond a verified extreme (a candidate minute not verified yet). */
  beyond: Array<{ t: number; side: 'HIGH' | 'LOW' }>;
}

export function spotSeries(i: SpotSeriesInput): SpotSeries {
  const { window: w, domain: d, bucketMs: B } = i;
  const through = i.dataThroughMs ?? floorMin(w.startMs);
  const grid = ceilMin(w.startMs);
  // Whole minutes inside the window and fetched: the partial last minute is never drawn.
  const wholeEnd = Math.min(floorMin(w.endMs), through);
  const barAt = new Map(i.bars.map((b) => [b.openMs, b]));
  const buckets: SpotBucket[] = [];
  const beyond: SpotSeries['beyond'] = [];
  for (let t = grid; t < Math.min(wholeEnd, d.toMs); t += B) {
    const u = Math.min(t + B, wholeEnd);
    let o: DValue | null = null;
    let h: DValue | null = null;
    let l: DValue | null = null;
    let c: DValue | null = null;
    let v: DValue = new D(0);
    const k = { n: 0, traded: 0, quiet: 0, tradesOnly: 0, missing: 0 };
    for (let m = t; m < u; m += MINUTE_MS) {
      const b = barAt.get(m);
      if (!b) {
        k.missing++;
        continue;
      }
      if (!i.anchor || m < i.anchor.drawFromMs) {
        if (b.volume.gt(0)) k.tradesOnly++;
        else k.quiet++;
        continue;
      }
      o ??= b.open;
      if (!h || b.high.gt(h)) h = b.high;
      if (!l || b.low.lt(l)) l = b.low;
      c = b.close;
      v = v.plus(b.volume);
      k.n++;
      if (b.volume.gt(0)) k.traded++;
    }
    if (h && i.highest && h.gt(i.highest)) beyond.push({ t, side: 'HIGH' });
    if (l && i.lowest && l.lt(i.lowest)) beyond.push({ t, side: 'LOW' });
    buckets.push({
      t,
      u,
      o: o?.toFixed() ?? null,
      h: h?.toFixed() ?? null,
      l: l?.toFixed() ?? null,
      c: c?.toFixed() ?? null,
      v: k.n ? v.toFixed() : null,
      ...k,
    });
  }
  const gaps: SpotGap[] = [];
  const gapEnd = Math.min(ceilMin(w.endMs), through, ceilMin(d.toMs));
  for (let m = floorMin(w.startMs); m < gapEnd; m += MINUTE_MS) {
    if (barAt.has(m)) continue;
    const state = i.storedGaps.find((g) => g.from <= m && m < g.to)?.state ?? 'NO_CANDLE';
    const last = gaps.at(-1);
    if (last && last.to === m && last.state === state) last.to = m + MINUTE_MS;
    else gaps.push({ from: m, to: m + MINUTE_MS, state });
  }
  return { buckets, gaps, beyond };
}

// ── Futures ───────────────────────────────────────────────────────────────────────────────────

/** One eligible observed quote. */
export interface QuotePoint {
  /** Our receipt of the response: the observation time (UTC ms). */
  t: number;
  /** When its request was sent. */
  s: number;
  p: string;
  src: QuoteSource;
  poll: string;
}

export interface QuoteBucket {
  t: number;
  u: number;
  n: number;
  first: { t: number; p: string };
  last: { t: number; p: string };
  /** Highest / lowest observed in the interval, the earliest receipt on ties. */
  hi: { t: number; p: string };
  lo: { t: number; p: string };
}

export interface QuoteGap {
  from: number;
  to: number;
  /** After the latest observation, up to now or the window end. */
  trailing: boolean;
}

const byReceipt = (a: QuotePoint, b: QuotePoint) =>
  a.t - b.t ||
  a.s - b.s ||
  (BigInt(a.poll) < BigInt(b.poll) ? -1 : BigInt(a.poll) > BigInt(b.poll) ? 1 : 0);

/** The stored eligible samples and the ENTRY reference, by receipt, one point per request. */
export function mergeQuotes(
  samples: readonly QuotePoint[],
  reference: QuotePoint | null,
): QuotePoint[] {
  const out = [...samples];
  if (reference && !out.some((x) => x.poll === reference.poll)) out.push(reference);
  return out.sort(byReceipt);
}

/**
 * Spans holding at least one whole minute without an observation (the sampler reads once a minute):
 * from t = 0 to the first observation, between observations, and after the latest one up to `untilMs`.
 */
export function quoteGaps(points: readonly QuotePoint[], startMs: number, untilMs: number) {
  const gaps: QuoteGap[] = [];
  let prev = startMs;
  for (const x of points) {
    if (floorMin(x.t) - floorMin(prev) >= 2 * MINUTE_MS)
      gaps.push({ from: prev, to: x.t, trailing: false });
    prev = x.t;
  }
  if (floorMin(untilMs) - floorMin(prev) >= 2 * MINUTE_MS)
    gaps.push({ from: prev, to: untilMs, trailing: true });
  return gaps;
}

/** Observations per interval of the minute grid (the first interval begins at t = 0). */
export function quoteBuckets(
  points: readonly QuotePoint[],
  w: PathWindow,
  bucketMs: number,
): QuoteBucket[] {
  const grid = ceilMin(w.startMs);
  const out = new Map<number, QuoteBucket & { hiD: DValue; loD: DValue }>();
  for (const x of points) {
    const k = Math.max(0, Math.floor((x.t - grid) / bucketMs));
    const pd = new D(x.p);
    const at = { t: x.t, p: x.p };
    const b = out.get(k);
    if (!b) {
      out.set(k, {
        t: k === 0 ? w.startMs : grid + k * bucketMs,
        u: Math.min(w.endMs, grid + (k + 1) * bucketMs),
        n: 1,
        first: at,
        last: at,
        hi: at,
        lo: at,
        hiD: pd,
        loD: pd,
      });
      continue;
    }
    b.n++;
    b.last = at;
    // Points arrive by receipt, so a tie keeps the earlier observation.
    if (pd.gt(b.hiD)) [b.hi, b.hiD] = [at, pd];
    if (pd.lt(b.loD)) [b.lo, b.loD] = [at, pd];
  }
  return [...out.values()].map(({ hiD: _h, loD: _l, ...b }) => b);
}
