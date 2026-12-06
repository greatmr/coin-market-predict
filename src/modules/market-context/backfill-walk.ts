/**
 * Where the history walk asks next (docs/market-context.md § 3). Pure.
 *
 * The CMC history route answers the 400 periods ending at `timeEnd`, but answers nothing at all when
 * the period at `timeEnd` is missing, even if older periods in that window exist (BTC / ETH hourly,
 * 2020-02-10 → 02-18, verified 2026-12-06). So an empty page is a hole to step over, not the start
 * of the series. Over a hole the walk steps back 24, 48, 96 … (at most 400) periods until a page has
 * rows, then bisects between that page and the last empty one, so the stored gap is exactly CMC's
 * hole and never wider. The step is capped at a page, so every row between the found edge and the
 * page below it is fetched.
 */

export type WalkState =
  | { mode: 'walk' }
  | { mode: 'skip'; emptyEnd: number; skip: number }
  | { mode: 'bisect'; lo: number; hi: number };

export const WALK: WalkState = { mode: 'walk' };
export const FIRST_SKIP = 24;
export const PAGE = 400;

/** `timeEnd` (UTC ms, always a period end − 1 ms) of the next request. */
export function nextEnd(s: WalkState, oldestStart: number, step: number): number {
  if (s.mode === 'walk') return oldestStart - 1;
  if (s.mode === 'skip') return s.emptyEnd - s.skip * step;
  // lo and hi are k·step − 1; the midpoint period end lies strictly between them.
  return Math.floor((s.lo + s.hi + 2) / 2 / step) * step - 1;
}

/** The state after a successful request ending at `end` that returned rows (or none). */
export function afterPage(s: WalkState, end: number, hasRows: boolean, step: number): WalkState {
  if (s.mode === 'walk') return hasRows ? WALK : { mode: 'skip', emptyEnd: end, skip: FIRST_SKIP };
  if (s.mode === 'skip') {
    if (!hasRows) return { mode: 'skip', emptyEnd: end, skip: Math.min(s.skip * 2, PAGE) };
    return s.emptyEnd - end <= step ? WALK : { mode: 'bisect', lo: end, hi: s.emptyEnd };
  }
  const lo = hasRows ? end : s.lo;
  const hi = hasRows ? s.hi : end;
  return hi - lo <= step ? WALK : { mode: 'bisect', lo, hi };
}

export function isWalkState(v: unknown): v is WalkState {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  if (o.mode === 'walk') return true;
  if (o.mode === 'skip')
    return Number.isSafeInteger(o.emptyEnd) && Number.isSafeInteger(o.skip) && Number(o.skip) > 0;
  if (o.mode === 'bisect') return Number.isSafeInteger(o.lo) && Number.isSafeInteger(o.hi);
  return false;
}
