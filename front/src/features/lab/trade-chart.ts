// Pure helpers of the Backtest Lab trade chart (PROMPT § 5.8): view range, zoom, pan, price range,
// the moving-stop steps and the candle that triggered a stop exit. Display only: every price comes
// from the API (the engine's candles and stored trade detail); nothing here decides a trade.

export const MINUTE = 60_000;
export const HOUR = 3_600_000;

export interface Range {
  a: number;
  b: number;
}

export interface Candles {
  /** Minute starts (UTC ms), ascending. */
  t: readonly number[];
  h: readonly number[];
  l: readonly number[];
  c: readonly number[];
}

/** The shortest span the chart zooms in to. */
export const MIN_SPAN = 15 * MINUTE;

const clampRange = (r: Range, bounds: Range): Range => {
  const span = Math.min(r.b - r.a, bounds.b - bounds.a);
  let a = r.a;
  if (a < bounds.a) a = bounds.a;
  if (a + span > bounds.b) a = bounds.b - span;
  return { a, b: a + span };
};

/**
 * PROMPT § 5.8 h) (the Lab's check of 2026-12-11, point 4): from 10 minutes before the entry to
 * 6 hours after the exit; an open trade's view ends at `endMs`, its last candle's end. Never shorter
 * than MIN_SPAN, inside `bounds` (which reach 10 minutes before the entry: an entry at the window start
 * has no candle before it, and the view still starts there).
 */
export function tradeView(entryMs: number, endMs: number, open: boolean, bounds: Range): Range {
  const a = Math.max(bounds.a, entryMs - 10 * MINUTE);
  const b = Math.min(bounds.b, Math.max(open ? endMs : endMs + 6 * HOUR, a + MIN_SPAN));
  return { a, b };
}

/**
 * The chart's bounds: the event's window and its candles, and 10 minutes before the entry. `whole`
 * is the window and its candles alone ("Whole window").
 */
export function chartBounds(
  windowRange: Range,
  candleT: readonly number[],
  entryMs: number,
  endMs: number,
): { bounds: Range; whole: Range } {
  const whole = {
    a: Math.min(windowRange.a, candleT[0] ?? entryMs),
    b: Math.max(windowRange.b, (candleT.at(-1) ?? endMs) + MINUTE),
  };
  return { bounds: { a: Math.min(whole.a, entryMs - 10 * MINUTE), b: whole.b }, whole };
}

/** Zooms by `factor` (< 1 in, > 1 out) around `centerMs`, kept inside the bounds. */
export function zoom(view: Range, factor: number, centerMs: number, bounds: Range): Range {
  const span = view.b - view.a;
  const next = Math.min(bounds.b - bounds.a, Math.max(MIN_SPAN, span * factor));
  const f = span > 0 ? (centerMs - view.a) / span : 0.5;
  const a = centerMs - f * next;
  return clampRange({ a, b: a + next }, bounds);
}

/** Moves the view by `deltaMs`, kept inside the bounds. */
export const pan = (view: Range, deltaMs: number, bounds: Range): Range =>
  clampRange({ a: view.a + deltaMs, b: view.b + deltaMs }, bounds);

/** Index of the first candle whose minute ends after `ms` (binary search). */
export function firstEndingAfter(t: readonly number[], ms: number): number {
  let lo = 0;
  let hi = t.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (t[mid]! + MINUTE <= ms) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Index of the candle whose minute END is nearest to `ms`, or -1 without candles. */
export function nearestCandle(t: readonly number[], ms: number): number {
  if (!t.length) return -1;
  const i = firstEndingAfter(t, ms);
  if (i <= 0) return 0;
  if (i >= t.length) return t.length - 1;
  return Math.abs(t[i - 1]! + MINUTE - ms) <= Math.abs(t[i]! + MINUTE - ms) ? i - 1 : i;
}

/**
 * The price range of the candles that overlap the view (high / low), plus `levels` when they are in
 * scale; padded 6 % on each side. Null without a price.
 */
export function priceRange(
  k: Candles,
  view: Range,
  levels: readonly number[] = [],
): { lo: number; hi: number } | null {
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = firstEndingAfter(k.t, view.a); i < k.t.length && k.t[i]! < view.b; i++) {
    if (k.l[i]! < lo) lo = k.l[i]!;
    if (k.h[i]! > hi) hi = k.h[i]!;
  }
  for (const v of levels)
    if (Number.isFinite(v) && v > 0) {
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return null;
  const span = hi - lo || Math.abs(hi) * 0.01 || 1;
  return { lo: lo - span * 0.06, hi: hi + span * 0.06 };
}

export interface StopStep {
  from: number;
  to: number;
  price: number;
  kind: string;
}

/**
 * PROMPT § 5.8 d): where the stop was over time, one step per stop-path entry, each held until the
 * next one; the last until `endMs` (the exit, or the last candle of an open trade).
 */
export function stopSteps(
  path: ReadonlyArray<{ at: string; price: number; kind: string }>,
  endMs: number,
): StopStep[] {
  return path
    .map((p, i) => ({
      from: Date.parse(p.at),
      to: i + 1 < path.length ? Date.parse(path[i + 1]!.at) : endMs,
      price: p.price,
      kind: p.kind,
    }))
    .filter((s) => Number.isFinite(s.from) && s.to >= s.from);
}

/** Exit reasons that are a stop (or liquidation) touched by a candle's high or low. */
export const STOP_EXITS = new Set(['SL', 'BE', 'TRAIL', 'MOVE', 'LIQ']);

/**
 * PROMPT § 5.8 f): the candle that triggered a stop exit: the one whose minute ends at the exit time
 * (the engine exits at a minute end), else the last candle that started before the exit.
 */
export function triggerCandle(t: readonly number[], exitMs: number): number {
  const i = firstEndingAfter(t, exitMs);
  if (i < t.length && t[i]! + MINUTE === exitMs) return i;
  if (i > 0 && t[i - 1]! + MINUTE === exitMs) return i - 1;
  let j = i;
  while (j > 0 && t[j - 1]! >= exitMs) j--;
  return j > 0 ? j - 1 : -1;
}

/** Plain words for what set the stop. */
export const STOP_KIND_TEXT: Record<string, string> = {
  SL: 'the starting stop',
  BE: 'break-even',
  TRAIL: 'the trailing stop',
  MOVE: 'a stop move',
};
export const stopKindText = (k: string): string => STOP_KIND_TEXT[k] ?? k;

/** Time-axis steps, shortest first. */
const STEPS = [1, 5, 15, 30, 60, 120, 180, 360, 720, 1440].map((m) => m * MINUTE);

/** Iran-aligned time ticks of the view, about one per `pxPer` pixels of `width`. */
export function timeTicks(view: Range, width: number, offsetMin: number, pxPer = 110): number[] {
  const want = Math.max(1, Math.floor(width / pxPer));
  const span = view.b - view.a;
  const step =
    STEPS.find((s) => span / s <= want) ?? STEPS.at(-1)! * Math.ceil(span / want / STEPS.at(-1)!);
  const off = offsetMin * MINUTE;
  const out: number[] = [];
  for (let t = Math.ceil((view.a + off) / step) * step - off; t <= view.b; t += step) out.push(t);
  return out;
}

/** Label positions (px) pushed apart to at least `gap` px, kept inside [top, bottom]. */
export function spreadLabels(
  ys: readonly number[],
  gap: number,
  top: number,
  bottom: number,
): number[] {
  const order = ys.map((y, i) => ({ y, i })).sort((p, q) => p.y - q.y);
  const out = new Array<number>(ys.length);
  let prev = -Infinity;
  for (const o of order) {
    const y = Math.max(o.y, prev + gap, top);
    out[o.i] = y;
    prev = y;
  }
  // Pushed past the bottom: shift the run back up.
  let next = Infinity;
  for (const o of [...order].reverse()) {
    const y = Math.min(out[o.i]!, next - gap, bottom);
    out[o.i] = y;
    next = y;
  }
  return out;
}

/** Room (px) LAST / EXIT takes right of its dot: a 6 px gap and ~28 px of 12 px semibold text. */
export const END_MARK_ROOM = 40;

/**
 * Where the LAST / EXIT text goes: right of its dot, or left of it when the dot is near the plot's
 * right edge, where the level labels are (an open trade's first view ends at its last candle).
 */
export const endMarkPlace = (
  endX: number,
  right: number,
): { x: number; anchor: 'start' | 'end' } =>
  endX > right - END_MARK_ROOM ? { x: endX - 8, anchor: 'end' } : { x: endX + 6, anchor: 'start' };
