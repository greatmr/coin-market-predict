import { FUTURES_QUOTE_RULES_VERSION } from '../lbank-observation/futures-quote-rules.js';

import type { PricePath, PricePoint, SimEvent } from './engine/sim.js';
import { MINUTE_MS } from './lab.constants.js';

/**
 * Lab events from the stored LBank observation (PROMPT § 3), the same data the Research API path
 * serves (price-path.service.ts): the Futures ENTRY reference of the observed-quote rule and the
 * contract's MARKET 1-minute candles of the window's whole minutes up to the candle read-through.
 * Futures only: no Spot value, no CMC price, no detection or crawl time is ever read.
 */

/** One observation as the worker reads it (times UTC ms; prices as stored text). */
export interface LabObsRow {
  id: string;
  symbol: string;
  cmcId: string;
  stars: number;
  points: string | null;
  startMs: number | null;
  /** observation_start in epoch microseconds (decides the phase against frozenAt exactly). */
  startUs: string | null;
  endMs: number | null;
  fStatus: string | null;
  fRules: string | null;
  fMapping: string | null;
  contract: string | null;
  refPoll: string | null;
  refSentMs: number | null;
  refAtMs: number | null;
  refPrice: string | null;
  syncFromMs: number | null;
  syncUntilMs: number | null;
}

/** Why an observation is not a usable Lab event (PROMPT § 3: counted by reason). */
export const LAB_EVENT_SKIPS = [
  'NO_WINDOW',
  'NO_FUTURES_ROW',
  'FUTURES_OLD_METHOD',
  'NO_FUTURES_CONTRACT',
  'FUTURES_MAPPING_AMBIGUOUS',
  'FUTURES_MAPPING_UNKNOWN',
  'FUTURES_MAPPING_PENDING',
  'NO_REFERENCE',
  'CANDLES_NOT_READ',
  'NO_CANDLES',
] as const;
export type LabEventSkip = (typeof LAB_EVENT_SKIPS)[number];

export const floorMin = (ms: number) => Math.floor(ms / MINUTE_MS) * MINUTE_MS;
export const ceilMin = (ms: number) => Math.ceil(ms / MINUTE_MS) * MINUTE_MS;

export interface LabEventPlan {
  row: LabObsRow;
  startMs: number;
  endMs: number;
  contract: string;
  ref: { t: number; p: number };
  /** First whole minute of the window (ceil of the start). */
  firstMs: number;
  /** Exclusive end of the minutes read so far (never past the window, never the forming minute). */
  untilMs: number;
}

/**
 * The row's Futures data as the Research API path would give it, or why there is none. Mirrors
 * `futuresNoPath`, the reference marker and `candleReadThrough` of the path service.
 */
export function planEvent(
  row: LabObsRow,
  nowMs: number,
): { plan: LabEventPlan } | { skip: LabEventSkip } {
  if (row.startMs === null || row.endMs === null) return { skip: 'NO_WINDOW' };
  if (!row.fStatus) return { skip: 'NO_FUTURES_ROW' };
  if (row.fRules !== FUTURES_QUOTE_RULES_VERSION) return { skip: 'FUTURES_OLD_METHOD' };
  if (row.fStatus === 'NO_CONTRACT' || row.fMapping === 'NONE')
    return { skip: 'NO_FUTURES_CONTRACT' };
  if (row.fStatus === 'MAPPING_AMBIGUOUS') return { skip: 'FUTURES_MAPPING_AMBIGUOUS' };
  if (row.fStatus === 'MAPPING_UNKNOWN') return { skip: 'FUTURES_MAPPING_UNKNOWN' };
  if (row.fMapping !== 'OK' || !row.contract) return { skip: 'FUTURES_MAPPING_PENDING' };
  // The reference: the first valid lastPrice requested at or after the start, at its receipt time.
  const price = row.refPrice === null ? NaN : Number(row.refPrice);
  if (row.refPoll === null || row.refSentMs === null || row.refAtMs === null || !(price > 0))
    return { skip: 'NO_REFERENCE' };
  const firstMs = ceilMin(row.startMs);
  const through =
    row.syncFromMs !== null && row.syncUntilMs !== null && row.syncFromMs <= firstMs
      ? row.syncUntilMs
      : null;
  if (through === null) return { skip: 'CANDLES_NOT_READ' };
  const untilMs = Math.max(
    firstMs,
    Math.min(floorMin(row.endMs), floorMin(through), floorMin(nowMs)),
  );
  return {
    plan: {
      row,
      startMs: row.startMs,
      endMs: row.endMs,
      contract: row.contract,
      ref: { t: row.refAtMs, p: price },
      firstMs,
      untilMs,
    },
  };
}

/** An engine event as this worker builds it (PROMPT § 3): Futures only, so Spot is always null. */
export interface LabEvent extends SimEvent {
  atSignal: { points: number | null };
  fut: {
    ref: PricePoint | null;
    status: string;
    candles: PricePath | null;
    quotes: null;
  } | null;
  spot: null;
}

/** A stored candle minute (prices as stored text). */
export interface LabBar {
  ms: number;
  h: string;
  l: string;
  c: string;
  traded: boolean;
}

export interface LabCandles {
  path: PricePath | null;
  /** Minutes of [first, until) with no stored candle at all (not read or never served). */
  missing: number[];
}

/**
 * The engine's candles of [firstMs, untilMs): one per minute that really traded, at its minute START,
 * ascending (PROMPT § 3 "Candle rules"). A candle's open is the previous traded minute's close (its
 * own close for the first; the stored bar's open is LBank's carried open), and its high / low include
 * that open and the close. No candle is invented for a minute without trades or without
 * data, and nothing is filled from Spot.
 */
export function buildCandles(
  bars: readonly LabBar[],
  firstMs: number,
  untilMs: number,
): LabCandles {
  const t: number[] = [];
  const o: number[] = [];
  const h: number[] = [];
  const l: number[] = [];
  const c: number[] = [];
  const missing: number[] = [];
  let j = 0;
  let prev = NaN;
  for (let m = firstMs; m < untilMs; m += MINUTE_MS) {
    while (j < bars.length && bars[j]!.ms < m) j++;
    const b = bars[j];
    if (!b || b.ms !== m) {
      missing.push(m);
      continue;
    }
    j++;
    if (!b.traded) continue;
    const c1 = Number(b.c);
    const h1 = Number(b.h);
    const l1 = Number(b.l);
    if (!(c1 > 0 && h1 > 0 && l1 > 0)) continue;
    const o1 = Number.isFinite(prev) ? prev : c1;
    t.push(m);
    o.push(o1);
    h.push(Math.max(h1, c1, o1));
    l.push(Math.min(l1, c1, o1));
    c.push(c1);
    prev = c1;
  }
  const path: PricePath | null = t.length
    ? {
        n: t.length,
        dur: MINUTE_MS,
        t: Float64Array.from(t),
        o: Float64Array.from(o),
        h: Float64Array.from(h),
        l: Float64Array.from(l),
        c: Float64Array.from(c),
      }
    : null;
  return { path, missing };
}

/** The engine event of one plan and its candles (PROMPT § 3). */
export function toLabEvent(plan: LabEventPlan, candles: PricePath | null): LabEvent {
  const r = plan.row;
  const points = r.points === null ? NaN : Number(r.points);
  return {
    id: r.id,
    sym: r.symbol,
    cmc: r.cmcId,
    stars: r.stars,
    start: plan.startMs,
    end: plan.endMs,
    atSignal: { points: Number.isFinite(points) ? points : null },
    fut: { ref: { ...plan.ref }, status: r.fStatus ?? '', candles, quotes: null },
    spot: null,
  };
}

/** Engine order (PROMPT § 4): by start, then by id. */
export function byStartThenId(a: { start: number; id: string }, b: { start: number; id: string }) {
  return a.start - b.start || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * The longest run of whole minutes in [fromMs, toMs) without an engine candle (PROMPT § 4 "data
 * gap"), and how many of them had no stored candle at all.
 */
export function longestHole(
  t: ArrayLike<number>,
  missing: readonly number[],
  fromMs: number,
  toMs: number,
): { minutes: number; missing: number } {
  const a = floorMin(fromMs);
  const b = Math.max(a, ceilMin(toMs));
  let longest = 0;
  let prevEnd = a;
  for (let i = 0; i < t.length; i++) {
    const m = t[i]!;
    if (m < a) continue;
    if (m >= b) break;
    longest = Math.max(longest, (m - prevEnd) / MINUTE_MS);
    prevEnd = m + MINUTE_MS;
  }
  longest = Math.max(longest, (b - prevEnd) / MINUTE_MS);
  let gone = 0;
  for (const m of missing) if (m >= a && m < b) gone++;
  return { minutes: Math.max(0, Math.round(longest)), missing: gone };
}
