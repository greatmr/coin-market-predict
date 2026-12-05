import { createHash } from 'node:crypto';

import type { QuoteSource } from './futures-quote-rules.js';
import type { Bar } from './observation-rules.js';
import { MINUTE_MS } from './observation.constants.js';

/**
 * Price path of one observation for its Chart view (docs/lbank-spot-observation.md § 8a,
 * ADR-0016). Pure: no database, no HTTP. A read-only view of the stored series behind each venue's
 * values, over the event's whole window up to each venue's stored data-through; it never decides a
 * reference, an extreme, a status or a coverage figure, and nothing here is stored. Prices keep their
 * exact stored digits (strings).
 *
 * Spot: one point per completed minute, plotted at the minute's end, = the price at that moment:
 *  - V: the minute's trades were read and verified: the price of its last verified trade;
 *  - C: a traded minute whose trades were not read: LBank's 1-minute candle close (on 2026-12-01 the
 *    close equalled the last verified trade in 8 503 of 8 515 verified minutes; in the other 12 the
 *    candle had missed the minute's final trade, hence V where trades are verified);
 *  - Q: a minute without trades (zero-volume candle): the price is unchanged, the previous point's
 *    price is repeated (LBank's carried close when the previous minute has no point);
 *  - B: before the minute of the first trade at or after t = 0: not drawn, its price can be from
 *    before t = 0;
 *  - M: no candle stored: a break in the line.
 * Minutes run from the start minute to the last whole minute before the window end and before the
 * stored data-through; the minute holding the window end is never drawn (it can hold later trades).
 *
 * Futures (rules `lbank-futures-quote-1`): our observed quotes, i.e. each eligible response's
 * `lastPrice` at its receipt (request sent at or after the start, received before the end; the ENTRY
 * reference included even when another request stored its LBank snapshot first) — exactly the
 * observations the rule's highest and lowest come from. Samples about a minute apart, not trades.
 */

export interface PathWindow {
  startMs: number;
  endMs: number;
}

const floorMin = (ms: number) => Math.floor(ms / MINUTE_MS) * MINUTE_MS;
const ceilMin = (ms: number) => Math.ceil(ms / MINUTE_MS) * MINUTE_MS;

/** Minute kinds of the Spot line (see the header). */
export const MINUTE_KIND = {
  verified: 'V',
  close: 'C',
  quiet: 'Q',
  before: 'B',
  missing: 'M',
} as const;

export interface LineAnchor {
  /** Points are drawn for minutes from this one (open time, UTC ms) on. */
  fromMinuteMs: number;
  /** REFERENCE_MINUTE: the minute of the reference trade; FIRST_TRADED_MINUTE: reference unknown. */
  basis: 'REFERENCE_MINUTE' | 'FIRST_TRADED_MINUTE';
}

/**
 * The first minute whose end-of-minute price is a price at or after t = 0: the minute of the reference
 * (its last trade is at or after the reference). Without a reference, the first whole minute with
 * trades (all its trades are after t = 0). Null: no such minute yet.
 */
export function lineAnchor(
  w: PathWindow,
  referenceMs: number | null,
  bars: readonly Bar[],
): LineAnchor | null {
  if (referenceMs !== null)
    return { fromMinuteMs: floorMin(referenceMs), basis: 'REFERENCE_MINUTE' };
  const firstWhole = ceilMin(w.startMs);
  const f = bars.find((b) => b.openMs >= firstWhole && b.volume.gt(0));
  return f ? { fromMinuteMs: f.openMs, basis: 'FIRST_TRADED_MINUTE' } : null;
}

export interface SpotLine {
  /** Open time (UTC ms) of the first minute; minute i ends, and is plotted, at m0 + (i + 1) min. */
  m0: number;
  /** One letter per minute: V, C, Q, B or M. */
  kinds: string;
  /** The price of every V, C and Q minute, in order (exact digits). */
  prices: string[];
  /** The last verified trade's time (UTC ms) of every V minute, in order. */
  tradeTimes: number[];
  /**
   * LBank's 1-minute candle high and low of every V, C and Q minute, in order (hover detail only;
   * OPEN is the previous close, so they can be it; the start minute's include trades before t = 0).
   */
  highs: string[];
  lows: string[];
}

export interface SpotGap {
  from: number;
  to: number;
  state: string;
}

export interface SpotLineInput {
  window: PathWindow;
  /** The stored data-through (exclusive end of the fetched candles); null = nothing fetched. */
  dataThroughMs: number | null;
  anchor: LineAnchor | null;
  /** Stored candles from the start minute, ascending. */
  bars: readonly Bar[];
  /** Last verified trade per verified minute (minute open ms → trade). */
  lastVerified: ReadonlyMap<number, { timeMs: number; price: string }>;
}

/**
 * The line, or with `fromMs` only its minutes from that one on (`m0` stays the window's first
 * minute). A tail equals the same minutes of the whole line when `fromMs` is a minute whose price
 * does not depend on the one before it: not after the anchor, a traded minute, or a missing one
 * (see `tailSeed` in price-path.service.ts).
 */
export function spotLine(i: SpotLineInput, fromMs?: number): SpotLine {
  const { window: w } = i;
  const m0 = floorMin(w.startMs);
  const until = Math.min(floorMin(w.endMs), i.dataThroughMs ?? m0);
  const barAt = new Map(i.bars.map((b) => [b.openMs, b]));
  let kinds = '';
  const prices: string[] = [];
  const tradeTimes: number[] = [];
  const highs: string[] = [];
  const lows: string[] = [];
  let prev: string | null = null;
  const first = fromMs === undefined ? m0 : Math.max(m0, floorMin(fromMs));
  for (let m = first; m + MINUTE_MS <= until; m += MINUTE_MS) {
    const b = barAt.get(m);
    if (!b) {
      kinds += MINUTE_KIND.missing;
      prev = null;
      continue;
    }
    if (!i.anchor || m < i.anchor.fromMinuteMs) {
      kinds += MINUTE_KIND.before;
      continue;
    }
    let price: string;
    if (b.volume.gt(0)) {
      const v = i.lastVerified.get(m);
      if (v) {
        kinds += MINUTE_KIND.verified;
        price = v.price;
        tradeTimes.push(v.timeMs);
      } else {
        kinds += MINUTE_KIND.close;
        price = b.close.toFixed();
      }
    } else {
      kinds += MINUTE_KIND.quiet;
      price = prev ?? b.close.toFixed();
    }
    prices.push(price);
    highs.push(b.high.toFixed());
    lows.push(b.low.toFixed());
    prev = price;
  }
  return { m0, kinds, prices, tradeTimes, highs, lows };
}

/** Runs of minutes without a stored candle, labelled with the stored gap state covering them. */
export function spotGaps(line: SpotLine, storedGaps: readonly SpotGap[]): SpotGap[] {
  const gaps: SpotGap[] = [];
  for (let k = 0; k < line.kinds.length; k++) {
    if (line.kinds[k] !== MINUTE_KIND.missing) continue;
    const m = line.m0 + k * MINUTE_MS;
    const state = storedGaps.find((g) => g.from <= m && m < g.to)?.state ?? 'NO_CANDLE';
    const last = gaps.at(-1);
    if (last && last.to === m && last.state === state) last.to = m + MINUTE_MS;
    else gaps.push({ from: m, to: m + MINUTE_MS, state });
  }
  return gaps;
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

/** Compact columns of the observed quotes: receipt − start, receipt − send, price, source letter. */
export function quoteColumns(points: readonly QuotePoint[], startMs: number) {
  return {
    t: points.map((x) => x.t - startMs),
    lag: points.map((x) => x.t - x.s),
    p: points.map((x) => x.p),
    src: points.map((x) => x.src[0]).join(''),
  };
}

/**
 * The Futures 1-minute candles (docs § 13d) of the window's whole minutes [m0, untilMs) as columns:
 * one kind per minute (T: traded, Z: no trade, a flat bar; M: no stored bar), and the high, low and
 * close of every T and Z minute, in order (exact digits). Hover detail and the minute-level markers.
 */
export interface CandleColumns {
  m0: number;
  kinds: string;
  highs: string[];
  lows: string[];
  closes: string[];
}

export function candleColumns(
  bars: ReadonlyArray<{
    openMs: number;
    high: { toFixed(): string };
    low: { toFixed(): string };
    close: { toFixed(): string };
    qty: { gt(n: number): boolean };
  }>,
  m0: number,
  untilMs: number,
): CandleColumns {
  const at = new Map(bars.map((b) => [b.openMs, b]));
  const out: CandleColumns = { m0, kinds: '', highs: [], lows: [], closes: [] };
  for (let m = m0; m < untilMs; m += MINUTE_MS) {
    const b = at.get(m);
    if (!b) {
      out.kinds += 'M';
      continue;
    }
    out.kinds += b.qty.gt(0) ? 'T' : 'Z';
    out.highs.push(b.high.toFixed());
    out.lows.push(b.low.toFixed());
    out.closes.push(b.close.toFixed());
  }
  return out;
}

/** Minutes in a Spot line of this window up to this data-through (the length of `kinds`). */
export function spotLineLength(w: PathWindow, dataThroughMs: number | null): number {
  const m0 = floorMin(w.startMs);
  const until = Math.min(floorMin(w.endMs), dataThroughMs ?? m0);
  return until > m0 ? Math.floor((until - m0) / MINUTE_MS) : 0;
}

/** The candle columns after the first `minutes` minutes (what an open chart appends). */
export function candleTail(c: CandleColumns, minutes: number): CandleColumns {
  const n = count(c.kinds.slice(0, minutes), 'TZ');
  return {
    m0: c.m0,
    kinds: c.kinds.slice(minutes),
    highs: c.highs.slice(n),
    lows: c.lows.slice(n),
    closes: c.closes.slice(n),
  };
}

/** A short, stable signature of the stored values a chart rests on (a refresh moves it). */
export function pathSignature(values: unknown): string {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0, 20);
}

// ── Live refresh: append only what an open chart does not hold yet ───────────────────────────

/** 32-bit FNV-1a of a string, as 8 hex digits (the dashboard computes the same): a prefix check. */
export function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

const count = (s: string, chars: string) => {
  let n = 0;
  for (const c of s) if (chars.includes(c)) n++;
  return n;
};

/**
 * The hash of the first `spotMinutes` minutes of a Spot line and the first `futuresPoints` Futures
 * observations, exactly as a chart holding them computes it.
 */
export function prefixHash(
  line: Pick<SpotLine, 'kinds' | 'prices' | 'tradeTimes' | 'highs' | 'lows'> | null,
  futures: { t: readonly number[]; p: readonly string[] } | null,
  candles: CandleColumns | null,
  spotMinutes: number,
  futuresPoints: number,
  candleMinutes: number,
): string {
  const kinds = line ? line.kinds.slice(0, spotMinutes) : '';
  const drawn = count(kinds, 'VCQ');
  const prices = line ? line.prices.slice(0, drawn) : [];
  const trades = line ? line.tradeTimes.slice(0, count(kinds, 'V')) : [];
  const highs = line ? line.highs.slice(0, drawn) : [];
  const lows = line ? line.lows.slice(0, drawn) : [];
  const t = futures ? futures.t.slice(0, futuresPoints) : [];
  const p = futures ? futures.p.slice(0, futuresPoints) : [];
  const ck = candles ? candles.kinds.slice(0, candleMinutes) : '';
  const cn = count(ck, 'TZ');
  const c = candles
    ? [candles.highs.slice(0, cn), candles.lows.slice(0, cn), candles.closes.slice(0, cn)]
    : [[], [], []];
  return fnv1a(
    [
      kinds,
      prices.join(','),
      trades.join(','),
      highs.join(','),
      lows.join(','),
      t.join(','),
      p.join(','),
      ck,
      ...c.map((x) => x.join(',')),
    ].join('|'),
  );
}

/**
 * What an open chart says it holds: `<spot minutes>.<futures points>.<candle minutes>.<prefix hash>`.
 * The older three-part form (a dashboard from before the candles) never matches: it gets everything.
 */
export function parseHave(have: string | undefined) {
  const m = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})\.([0-9a-f]{8})$/.exec(have ?? '');
  return m
    ? {
        spotMinutes: Number(m[1]),
        futuresPoints: Number(m[2]),
        candleMinutes: Number(m[3]),
        hash: m[4]!,
      }
    : null;
}

/** The parts of a line after the first `spotMinutes` minutes (what the chart appends). */
export function lineTail(line: SpotLine, spotMinutes: number): SpotLine {
  const head = line.kinds.slice(0, spotMinutes);
  return {
    m0: line.m0,
    kinds: line.kinds.slice(spotMinutes),
    prices: line.prices.slice(count(head, 'VCQ')),
    tradeTimes: line.tradeTimes.slice(count(head, 'V')),
    highs: line.highs.slice(count(head, 'VCQ')),
    lows: line.lows.slice(count(head, 'VCQ')),
  };
}
