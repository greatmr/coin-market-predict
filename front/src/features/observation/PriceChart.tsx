// One observation event's Chart view (GET /api/observations/:id/path): its LBank Spot and LBank
// Futures price paths on one horizontally navigable time axis, from its own window start (t = 0) to
// its latest data (or the whole window once ended), each venue on its own price scale and against its
// own reference. Prices, percentages and times are the server's exact values; this file only places
// them and rounds for display. The open chart re-reads the path on the page's change notices (only
// the new tail while what it holds is unchanged), keeps the user's zoom and position, and follows new
// data while its right edge is at the latest data. Later published signals of the same coin inside the
// window (GET /api/observations/:id/subsequent, docs § 8b) are vertical markers at their publication
// in every panel: an annotation that never feeds a value, a scale or the readout.
import {
  type Dispatch,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  type SetStateAction,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { niceTicks, useWidth } from '../../components/charts';
import { Lab, Stars } from '../../components/ui';
import { api, errorMessage } from '../../lib/api';
import { humanize } from '../../lib/constants';
import { infoDialog } from '../../lib/feedback';
import { fmtClock, fmtExact, fmtPct, fmtPrice, tz } from '../../lib/format';

import { openObservationDetail } from './ObservationDetail';
import { onObservationChange } from './changes';
import {
  FUTURES_PATH_TEXT,
  FUT_STATUS,
  GAP_TEXT,
  QUOTE_SOURCE_SHORT,
  SPOT_PATH_TEXT,
  STATUS,
} from './labels';
import { type MarkKind, type Readout, pctVsRef, readoutOf } from './readout';
import {
  BASIS_TEXT,
  noRecordText,
  recordName,
  recordPct,
  recordTag,
  runText,
  stateText,
  stopText,
  unavailableText,
} from './records';
import {
  type SignalGroup,
  type VenueInfo,
  exactMicros,
  futuresInfo,
  groupSignals,
  signalMs,
  signedSpan,
  spotInfo,
} from './signals';
import type {
  FuturesPath,
  Milestone,
  MilestoneView,
  MinuteRange,
  ObservationRow,
  PricePath,
  PricePathUnchanged,
  SpotPath,
  SubsequentSignal,
  SubsequentSignals,
  TimeToHigh,
} from './types';

const MIN = 60_000;
/** The narrowest view: two minutes (one Spot point and one Futures observation per minute). */
const MIN_SPAN = 2 * MIN;
const ZOOM_IN = 0.6;
/** What sent the request behind a Futures observation (its letter in the series). */
const SRC: Record<string, string> = { P: 'PUBLICATION', R: 'RETRY', T: 'TICK' };

// ── Text ─────────────────────────────────────────────────────────────────────────────────────

const iso = (ms: number) => new Date(ms).toISOString();
const pad2 = (n: number) => String(n).padStart(2, '0');

/** A compact duration: "2 d 21 h 35 m", "4 h 05 m", "23 m 10 s", "8.2 s". */
function durText(ms: number): string {
  const v = Math.max(0, ms);
  if (v < 60_000) return `${(v / 1000).toFixed(v < 10_000 ? 1 : 0)} s`;
  const s = Math.floor(v / 1000);
  const [d, h, m] = [Math.floor(s / 86_400), Math.floor(s / 3600) % 24, Math.floor(s / 60) % 60];
  if (d) return `${d} d ${pad2(h)} h ${pad2(m)} m`;
  if (h) return `${h} h ${pad2(m)} m`;
  return `${m} m ${pad2(s % 60)} s`;
}

/** The exact span: "+2 d 21 h 35 min 12.345 s", "+4 min 23.118 s", "+0.410 s". */
function relExact(ms: number): string {
  const sign = ms < 0 ? '−' : '+';
  const v = Math.abs(ms);
  if (v < MIN) return `${sign}${(v / 1000).toFixed(3)} s`;
  const d = Math.floor(v / 86_400_000);
  const h = Math.floor(v / 3_600_000) % 24;
  const m = Math.floor(v / MIN) % 60;
  const s = ((v % MIN) / 1000).toFixed(3).padStart(6, '0');
  return `${sign}${d ? `${d} d ${pad2(h)} h ` : h ? `${h} h ` : ''}${d || h ? pad2(m) : m} min ${s} s`;
}

/** Axis label, time after t = 0: "t = 0", "+5 min", "+1 h 30", "+2 d 4 h"; `fine`: "+3 min 30 s". */
function relTick(ms: number, fine = false): string {
  if (Math.abs(ms) < 500) return 't = 0';
  const sign = ms < 0 ? '−' : '+';
  const v = Math.abs(ms);
  if (v < MIN) return `${sign}${Math.round(v / 1000)} s`;
  if (fine && v < 3_600_000) {
    const sec = Math.round(v / 1000);
    return sec % 60
      ? `${sign}${Math.floor(sec / 60)} min ${pad2(sec % 60)} s`
      : `${sign}${sec / 60} min`;
  }
  const m = Math.round(v / MIN);
  if (m < 60) return `${sign}${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${sign}${h} h ${pad2(m % 60)}` : `${sign}${h} h`;
  return h % 24 ? `${sign}${Math.floor(h / 24)} d ${h % 24} h` : `${sign}${Math.floor(h / 24)} d`;
}

/** "28 Nov 15:50:11.575" in the display zone. */
function clockExact(ms: number, withDate: boolean): string {
  const x = fmtExact(iso(ms));
  const date = new Date(ms).toLocaleDateString('en-GB', {
    timeZone: tz(),
    day: '2-digit',
    month: 'short',
  });
  return `${withDate ? `${date} ` : ''}${x.slice(11, 23)}`;
}

/** The display zone's UTC offset at an instant: "UTC+03:30". */
function zoneOffset(ms: number): string {
  const s = fmtExact(iso(ms));
  return s.endsWith('Z') ? 'UTC' : `UTC${s.slice(-6)}`;
}

function stepDecimals(step: number): number {
  let dp = 0;
  while (dp < 12 && Math.abs(Math.round(step * 10 ** dp) - step * 10 ** dp) > 1e-6) dp++;
  return dp;
}
const tickText = (v: number, dp: number) =>
  v.toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });

/**
 * A plotted point's % against the venue's reference (stored extremes carry their own %): exact, as
 * the stored percentages are computed, so a point at an extreme's price reads the extreme's %.
 */
function vsRef(price: string, ref: string | null | undefined): string {
  const pct = ref ? pctVsRef(price, ref) : null;
  return pct === null ? '' : fmtPct(pct);
}

// ── The refresh protocol (same hash as the server's price-path.ts) ───────────────────────────

function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** `<spot minutes>.<futures points>.<candle minutes>.<hash>` of everything the chart holds. */
export function haveOf(p: PricePath): string {
  const line = p.spot.line;
  const pts = p.futures.points;
  const c = p.futures.candles;
  const kinds = line?.kinds ?? '';
  const h = fnv1a(
    [
      kinds,
      (line?.prices ?? []).join(','),
      (line?.tradeTimes ?? []).join(','),
      (line?.highs ?? []).join(','),
      (line?.lows ?? []).join(','),
      (pts?.t ?? []).join(','),
      (pts?.p ?? []).join(','),
      c?.kinds ?? '',
      (c?.highs ?? []).join(','),
      (c?.lows ?? []).join(','),
      (c?.closes ?? []).join(','),
    ].join('|'),
  );
  return `${kinds.length}.${pts?.t.length ?? 0}.${c?.kinds.length ?? 0}.${h}`;
}

/** What the chart holds followed by the server's tail. */
function appendTail(held: PricePath, tail: PricePath): PricePath {
  const a = held.spot.line;
  const b = tail.spot.line;
  const pa = held.futures.points;
  const pb = tail.futures.points;
  const ca = held.futures.candles;
  const cb = tail.futures.candles;
  return {
    ...tail,
    delta: null,
    spot: {
      ...tail.spot,
      line:
        a && b
          ? {
              m0: b.m0,
              kinds: a.kinds + b.kinds,
              prices: [...a.prices, ...b.prices],
              tradeTimes: [...a.tradeTimes, ...b.tradeTimes],
              highs: [...a.highs, ...b.highs],
              lows: [...a.lows, ...b.lows],
            }
          : b,
    },
    futures: {
      ...tail.futures,
      points:
        pa && pb
          ? {
              t: [...pa.t, ...pb.t],
              lag: [...pa.lag, ...pb.lag],
              p: [...pa.p, ...pb.p],
              src: pa.src + pb.src,
            }
          : pb,
      candles:
        ca && cb
          ? {
              m0: cb.m0,
              kinds: ca.kinds + cb.kinds,
              highs: [...ca.highs, ...cb.highs],
              lows: [...ca.lows, ...cb.lows],
              closes: [...ca.closes, ...cb.closes],
            }
          : cb,
    },
  };
}

// ── Series ───────────────────────────────────────────────────────────────────────────────────

interface Series {
  t: Float64Array;
  y: Float64Array;
  /** Exact price text. */
  s: string[];
  /** 1 = not connected to the previous point (a gap lies between). */
  brk: Uint8Array;
  /** Spot: R (reference trade), V, C, Q. Futures: P, R, T (what sent the request). */
  kind: string;
  /** Spot V: the verified trade's time; Futures: the request's send time; else NaN. */
  extra: Float64Array;
  /** Spot minute points: LBank's 1-minute candle high / low of that minute ('' otherwise). */
  hi: string[];
  lo: string[];
}

function spotSeries(p: PricePath): Series | null {
  const s = p.spot;
  const L = s.line;
  if (!s.available) return null;
  const ref = s.reference;
  const drawn = L ? [...L.kinds].filter((k) => 'VCQ'.includes(k)).length : 0;
  const n = drawn + (ref ? 1 : 0);
  if (!n) return null;
  const out: Series = {
    t: new Float64Array(n),
    y: new Float64Array(n),
    s: new Array<string>(n),
    brk: new Uint8Array(n),
    kind: '',
    extra: new Float64Array(n).fill(NaN),
    hi: new Array<string>(n).fill(''),
    lo: new Array<string>(n).fill(''),
  };
  let i = 0;
  if (ref) {
    out.t[0] = Date.parse(ref.at);
    out.y[0] = Number(ref.price);
    out.s[0] = ref.price;
    out.brk[0] = 1;
    out.kind += 'R';
    i = 1;
  }
  if (L) {
    let pi = 0;
    let vi = 0;
    let gap = false;
    for (let k = 0; k < L.kinds.length; k++) {
      const c = L.kinds[k]!;
      if (c === 'M') gap = true;
      if (!'VCQ'.includes(c)) continue;
      out.t[i] = L.m0 + (k + 1) * MIN;
      out.s[i] = L.prices[pi]!;
      out.hi[i] = L.highs[pi] ?? '';
      out.lo[i] = L.lows[pi] ?? '';
      out.y[i] = Number(L.prices[pi++]);
      out.brk[i] = i === 0 || gap ? 1 : 0;
      if (c === 'V') out.extra[i] = L.tradeTimes[vi++]!;
      out.kind += c;
      gap = false;
      i++;
    }
  }
  return out;
}

/**
 * A backfilled event's Futures line (no observed quotes exist): one point per whole minute at its end,
 * the 1-minute MARKET candle's close (kind K), broken where a minute has no stored candle.
 */
function candleCloseSeries(p: PricePath): Series | null {
  const c = p.futures.candles;
  if (!p.futures.available || !c || !c.kinds.length) return null;
  const n = c.closes.length;
  const out: Series = {
    t: new Float64Array(n),
    y: new Float64Array(n),
    s: c.closes.slice(),
    brk: new Uint8Array(n),
    kind: '',
    extra: new Float64Array(n),
    hi: c.highs.slice(),
    lo: c.lows.slice(),
  };
  let gap = false;
  for (let k = 0, i = 0; k < c.kinds.length; k++) {
    if (c.kinds[k] === 'M') {
      gap = true;
      continue;
    }
    out.t[i] = c.m0 + (k + 1) * MIN;
    out.y[i] = Number(c.closes[i]);
    out.extra[i] = c.m0 + k * MIN;
    out.brk[i] = i === 0 || gap ? 1 : 0;
    out.kind += 'K';
    gap = false;
    i++;
  }
  return out;
}

function futuresSeries(p: PricePath): Series | null {
  const f = p.futures;
  if (f.method === 'CANDLE_BACKFILL') return candleCloseSeries(p);
  const c = f.points;
  if (!f.available || !c || !c.t.length || !p.window) return null;
  const start = Date.parse(p.window.start);
  const n = c.t.length;
  const out: Series = {
    t: new Float64Array(n),
    y: new Float64Array(n),
    s: c.p.slice(),
    brk: new Uint8Array(n),
    kind: c.src,
    extra: new Float64Array(n),
    hi: [],
    lo: [],
  };
  for (let i = 0; i < n; i++) {
    out.t[i] = start + c.t[i]!;
    out.y[i] = Number(c.p[i]);
    out.extra[i] = out.t[i]! - c.lag[i]!;
    // The sampler reads once a minute: a whole minute without an observation is a gap.
    out.brk[i] =
      i === 0 || Math.floor(out.t[i]! / MIN) - Math.floor(out.t[i - 1]! / MIN) >= 2 ? 1 : 0;
  }
  return out;
}

/** One minute of a 1-minute candle series: its high, low and close, and whether it traded. */
interface CandleMinute {
  fromMs: number;
  high: string;
  low: string;
  close: string;
  traded: boolean;
}

/** Futures candles by minute open time (docs § 13d): only the window's whole minutes, as read. */
function candleIndex(p: PricePath): Map<number, CandleMinute> | null {
  const c = p.futures.candles;
  if (!c) return null;
  const out = new Map<number, CandleMinute>();
  for (let k = 0, i = 0; k < c.kinds.length; k++) {
    const kind = c.kinds[k]!;
    if (kind === 'M') continue;
    const fromMs = c.m0 + k * MIN;
    out.set(fromMs, {
      fromMs,
      high: c.highs[i]!,
      low: c.lows[i]!,
      close: c.closes[i]!,
      traded: kind === 'T',
    });
    i++;
  }
  return out;
}

/** First index with t ≥ x. */
function lowerBound(t: Float64Array, x: number): number {
  let lo = 0;
  let hi = t.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (t[mid]! < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Indices of the points in [from, to] plus one beyond each side (so lines cross the edges). */
function visibleRange(sr: Series, from: number, to: number): [number, number] | null {
  const n = sr.t.length;
  if (!n) return null;
  const i0 = Math.max(0, lowerBound(sr.t, from) - 1);
  const i1 = Math.min(n - 1, lowerBound(sr.t, to));
  return i0 <= i1 ? [i0, i1] : null;
}

/**
 * Screen polylines of a visible range: every point while sparse; when dense, per pixel column the
 * first, lowest, highest and last point (so no extreme or break is dropped). Split at breaks.
 */
function polylines(
  sr: Series,
  i0: number,
  i1: number,
  x: (t: number) => number,
  dense: boolean,
): number[][] {
  const segs: number[][] = [];
  let cur: number[] = [];
  const push = (i: number) => cur.push(i);
  const split = () => {
    if (cur.length) segs.push(cur);
    cur = [];
  };
  if (!dense) {
    for (let i = i0; i <= i1; i++) {
      if (sr.brk[i]) split();
      push(i);
    }
    split();
    return segs;
  }
  let col = NaN;
  let first = -1;
  let lo = -1;
  let hi = -1;
  let last = -1;
  const flush = () => {
    if (first < 0) return;
    for (const i of [...new Set([first, lo, hi, last])].sort((a, b) => a - b)) push(i);
    first = -1;
  };
  for (let i = i0; i <= i1; i++) {
    if (sr.brk[i]) {
      flush();
      split();
      col = NaN;
    }
    const c = Math.floor(x(sr.t[i]!));
    if (c !== col) {
      flush();
      col = c;
      first = lo = hi = last = i;
      continue;
    }
    if (sr.y[i]! < sr.y[lo]!) lo = i;
    if (sr.y[i]! > sr.y[hi]!) hi = i;
    last = i;
  }
  flush();
  split();
  return segs;
}

// ── Markers ──────────────────────────────────────────────────────────────────────────────────

type VenueKey = 'spot' | 'futures';
/** A stored reference / highest / lowest, exactly as the summary states it. */
interface Mark {
  /** "spot:high", "futures:ref", … */
  id: string;
  venue: VenueKey;
  kind: MarkKind;
  /** Spot: the trade's time; Futures: our receipt of the observation. */
  t: number;
  price: string;
  /** The stored % against the venue's reference; null for the reference itself. */
  pct: string | null;
  fromStartMs: number;
  /** The short label: "ref", "+45.8%", "−13.0%". */
  label: string;
  /** Minute-level (mhigh / mlow): the minute's open time; `t` is its middle. */
  minuteMs: number | null;
  /** Drawn small and unlabelled: the observed-quote extremes when the 1-minute candles' exist. */
  secondary: boolean;
}

const markId = (venue: VenueKey, kind: MarkKind) => `${venue}:${kind}`;

function mark(
  venue: VenueKey,
  kind: MarkKind,
  x: { at: string; price: string; fromStartMs: number; pct?: string | null },
): Mark {
  const pct = kind === 'ref' ? null : (x.pct ?? null);
  return {
    id: markId(venue, kind),
    venue,
    kind,
    t: Date.parse(x.at),
    price: x.price,
    pct,
    fromStartMs: x.fromStartMs,
    label: kind === 'ref' ? 'ref' : fmtPct(pct),
    minuteMs: null,
    secondary: false,
  };
}

function spotMarks(s: SpotPath): Mark[] {
  const out: Mark[] = [];
  if (s.reference) out.push(mark('spot', 'ref', s.reference));
  // A high or low that is the reference trade itself is the reference's ring.
  if (s.highest && s.highest.tradeId !== s.reference?.tradeId)
    out.push(mark('spot', 'high', s.highest));
  if (
    s.lowest &&
    s.lowest.tradeId !== s.reference?.tradeId &&
    s.lowest.tradeId !== s.highest?.tradeId
  )
    out.push(mark('spot', 'low', s.lowest));
  return out;
}

/**
 * Futures: the minute-level highest high / lowest low of the 1-minute traded-price candles are the
 * overall markers (docs § 13d); the observed-quote extremes stay, small and unlabelled (their values
 * are in the summary and on hover). Without candles the observed-quote extremes are the markers.
 */
function futuresMarks(f: FuturesPath, startMs: number): Mark[] {
  const out: Mark[] = [];
  if (f.reference) out.push(mark('futures', 'ref', f.reference));
  const mr = f.minuteRange;
  const minute = (kind: 'mhigh' | 'mlow', x: NonNullable<typeof mr>['highest']) =>
    x
      ? {
          id: markId('futures', kind),
          venue: 'futures' as const,
          kind,
          t: x.minuteMs + MIN / 2,
          price: x.price,
          pct: x.pct,
          fromStartMs: x.minuteMs - startMs,
          label: fmtPct(x.pct),
          minuteMs: x.minuteMs,
          secondary: false,
        }
      : null;
  const mh = minute('mhigh', mr?.highest ?? null);
  const ml =
    mr?.lowest &&
    !(
      mr.highest &&
      mr.highest.minuteMs === mr.lowest.minuteMs &&
      mr.highest.price === mr.lowest.price
    )
      ? minute('mlow', mr.lowest)
      : null;
  if (mh) out.push(mh);
  if (ml) out.push(ml);
  const secondary = !!(mh || ml);
  const isRef = (at: string) => at === f.reference?.at;
  if (f.highest && !isRef(f.highest.at))
    out.push({ ...mark('futures', 'high', f.highest), secondary });
  if (f.lowest && !isRef(f.lowest.at) && f.lowest.at !== f.highest?.at)
    out.push({ ...mark('futures', 'low', f.lowest), secondary });
  return out;
}

// ── Geometry ─────────────────────────────────────────────────────────────────────────────────

interface XFrame {
  w: number;
  left: number;
  right: number;
  from: number;
  to: number;
}
const xOf = (f: XFrame, t: number) =>
  f.left + ((t - f.from) / (f.to - f.from)) * (f.w - f.left - f.right);
const tOf = (f: XFrame, x: number) =>
  f.from + ((x - f.left) / (f.w - f.left - f.right)) * (f.to - f.from);

interface Panel {
  key: 'spot' | 'futures';
  /** No price series for this venue: the panel keeps the time axis for the signal markers only. */
  empty: string | null;
  series: Series | null;
  marks: Mark[];
  lo: number;
  hi: number;
  ticks: number[];
  dp: number;
  height: number;
}

function yRange(
  sr: Series | null,
  marks: ReadonlyArray<Pick<Mark, 't' | 'price'>>,
  from: number,
  to: number,
  /** Futures: the window's 1-minute candles, so a hovered minute's high / low band fits. */
  candles: Map<number, CandleMinute> | null = null,
): [number, number] | null {
  let lo = Infinity;
  let hi = -Infinity;
  const take = (v: number) => {
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  };
  const r = sr ? visibleRange(sr, from, to) : null;
  if (sr && r) for (let i = r[0]; i <= r[1]; i++) take(sr.y[i]!);
  for (const m of marks) if (m.t >= from && m.t <= to) take(Number(m.price));
  if (candles)
    for (const c of candles.values())
      if (c.fromMs + MIN > from && c.fromMs < to) {
        take(Number(c.high));
        take(Number(c.low));
      }
  if (lo > hi) return null;
  const pad = hi > lo ? (hi - lo) * 0.1 : Math.abs(hi) * 0.002 || 1e-9;
  return [lo - pad, hi + pad];
}

const TIME_STEPS = [
  1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10_800, 21_600, 43_200, 86_400,
  172_800,
].map((s) => s * 1000);

// ── The chart stage: two panels, one time axis, zoom / pan / crosshair ───────────────────────

interface View {
  from: number;
  to: number;
}

/** The crosshair: a time, and the marker it is on (pointed at, focused or stepped to), if any. */
interface Hover {
  t: number;
  mark: string | null;
}

interface StageProps {
  path: PricePath;
  spot: Series | null;
  futures: Series | null;
  marks: Mark[];
  view: View;
  domain: View;
  /** Applies a change to the latest view (so a burst of wheel events composes). */
  updateView: (fn: (v: View) => View) => void;
  hover: Hover | null;
  setHover: Dispatch<SetStateAction<Hover | null>>;
  /** A marker selected by a click or tap, Enter, its off-view chip or the summary. */
  pinned: string | null;
  setPinned: Dispatch<SetStateAction<string | null>>;
  /** Selects a marker and brings it into view. */
  pick: (id: string) => void;
  /** The crosshair's time: the pointer (or keyboard), else the selected marker. */
  cross: number | null;
  /** Later published signals of this coin inside the window (annotation only). */
  signals: SubsequentSignal[];
  /** The signal whose information is shown (by observation id); `pinned` after a tap or click. */
  sigFocus: SigFocus | null;
  setSigFocus: Dispatch<SetStateAction<SigFocus | null>>;
  openSignal: (s: SubsequentSignal, to: 'detail' | 'chart') => void;
  /** The record milestone selected ("spot:2"), from its glyph or the records list. */
  recPick: string | null;
  setRecPick: Dispatch<SetStateAction<string | null>>;
}

interface SigFocus {
  id: string;
  pinned: boolean;
}

/** The signal group an event target belongs to (its flag or line). */
function signalUnder(target: EventTarget | null): string | null {
  const el = target instanceof Element ? target.closest('[data-signal]') : null;
  return el?.getAttribute('data-signal') ?? null;
}

/** The marker an event target belongs to. */
function markUnder(target: EventTarget | null, marks: Mark[]): Mark | null {
  const el = target instanceof Element ? target.closest('[data-mark]') : null;
  const id = el?.getAttribute('data-mark');
  return id ? (marks.find((m) => m.id === id) ?? null) : null;
}

function Stage({
  path,
  spot,
  futures,
  marks,
  view,
  domain,
  updateView,
  hover,
  setHover,
  pinned,
  setPinned,
  pick,
  cross,
  signals,
  sigFocus,
  setSigFocus,
  openSignal,
  recPick,
  setRecPick,
}: StageProps) {
  const [boxRef, w] = useWidth<HTMLDivElement>();
  const start = Date.parse(path.window!.start);
  const end = Date.parse(path.window!.end);
  const narrow = w > 0 && w < 600;
  const candleIdx = useMemo(() => candleIndex(path), [path]);
  // A hovered signal's information stays a moment after the pointer leaves, so it can be reached.
  const hideTimer = useRef<number | null>(null);
  const cancelHide = () => {
    if (hideTimer.current !== null) window.clearTimeout(hideTimer.current);
    hideTimer.current = null;
  };
  const hideSoon = () => {
    if (hideTimer.current !== null) return;
    hideTimer.current = window.setTimeout(() => {
      hideTimer.current = null;
      setSigFocus((f) => (f?.pinned ? f : null));
    }, 350);
  };
  useEffect(() => cancelHide, []);
  const panels: Panel[] = [];
  for (const [key, series, venue] of [
    ['spot', spot, path.spot.available],
    ['futures', futures, path.futures.available],
  ] as const) {
    if (!venue) {
      // Without a price series the venue still shows the signals on the shared time axis: no
      // price, no scale, no synthetic point.
      if (!signals.length) continue;
      const reason =
        key === 'spot'
          ? (SPOT_PATH_TEXT[path.spot.reason ?? ''] ?? humanize(path.spot.reason ?? 'no data'))
          : (FUTURES_PATH_TEXT[path.futures.reason ?? ''] ??
            humanize(path.futures.reason ?? 'no data'));
      panels.push({
        key,
        empty: reason,
        series: null,
        marks: [],
        lo: 0,
        hi: 1,
        ticks: [],
        dp: 0,
        height: 70,
      });
      continue;
    }
    const own = marks.filter((m) => m.venue === key);
    // Record milestones are evidence prices too: the scale fits them (docs § 8c).
    const recs = path[key].milestones.milestones.map((m) => ({
      t: Date.parse(m.at),
      price: m.price,
    }));
    const r = yRange(
      series,
      [...own, ...recs],
      view.from,
      view.to,
      key === 'futures' ? candleIdx : null,
    ) ?? [0, 1];
    const ticks = niceTicks(r[0], r[1], narrow ? 3 : 4);
    panels.push({
      key,
      empty: null,
      series,
      marks: own,
      lo: r[0],
      hi: r[1],
      ticks,
      dp: stepDecimals((ticks[1] ?? 0) - (ticks[0] ?? 0) || r[1] - r[0]),
      height: key === 'spot' ? (narrow ? 190 : 250) : narrow ? 170 : 210,
    });
  }
  // The price labels' width; it only grows while the dialog is open, so the plot never shifts
  // under the pointer when zooming adds decimals.
  const leftNow = Math.min(
    110,
    14 + 6.6 * Math.max(4, ...panels.flatMap((p) => p.ticks.map((v) => tickText(v, p.dp).length))),
  );
  const leftMax = useRef(0);
  leftMax.current = Math.max(leftMax.current, leftNow);
  const left = leftMax.current;
  const fx: XFrame = {
    w: Math.max(w, 1),
    left,
    right: narrow ? 10 : 18,
    from: view.from,
    to: view.to,
  };
  const plotW = fx.w - fx.left - fx.right;

  // Drag to pan, wheel / pinch to zoom at the pointer, swipe sideways to pan.
  const drag = useRef<{
    id: number;
    x: number;
    v: View;
    moved: boolean;
    /** A record milestone glyph under the pointer ("spot:2"). */
    rec: string | null;
    /** The marker the press began on: a click on it selects it. */
    mark: string | null;
    /** The signal group the press began on, and the pointer's type (mouse, touch, pen). */
    signal: string | null;
    ptype: string;
  } | null>(null);
  const pinch = useRef(new Map<number, number>());
  const pinch0 = useRef<{ d: number; v: View; mid: number } | null>(null);
  const fxRef = useRef(fx);
  fxRef.current = fx;
  const setView = useCallback(
    (v: View) => updateView(() => clamp(v.from, v.to, domain)),
    [updateView, domain],
  );
  // Zoom keeps the time under `frac` (0 = left edge of the plot, 1 = right edge) in place.
  const zoomAtFrac = useCallback(
    (factor: number, frac: number) =>
      updateView((v) => {
        const at = v.from + frac * (v.to - v.from);
        return clamp(at - (at - v.from) * factor, at + (v.to - at) * factor, domain);
      }),
    [updateView, domain],
  );
  const panByPx = useCallback(
    (dx: number) =>
      updateView((v) => {
        const f = fxRef.current;
        const ms = (dx * (v.to - v.from)) / Math.max(1, f.w - f.left - f.right);
        return clamp(v.from + ms, v.to + ms, domain);
      }),
    [updateView, domain],
  );
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return undefined;
    const onWheel = (e: WheelEvent) => {
      const f = fxRef.current;
      const x = e.clientX - el.getBoundingClientRect().left - el.clientLeft;
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
      let dx = e.deltaX * unit;
      let dy = e.deltaY * unit;
      if (e.shiftKey && !dx) [dx, dy] = [dy, 0];
      if (Math.abs(dx) > Math.abs(dy)) panByPx(dx);
      else
        zoomAtFrac(
          Math.exp(dy * (e.ctrlKey ? 0.01 : 0.002)),
          Math.max(0, Math.min(1, (x - f.left) / (f.w - f.left - f.right))),
        );
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [boxRef, panByPx, zoomAtFrac]);

  /** Moves the crosshair (same object while unchanged, so a still pointer re-renders nothing). */
  const hoverTo = useCallback(
    (t: number | null, mark: string | null = null) =>
      setHover((h) => (t === null ? null : h && h.t === t && h.mark === mark ? h : { t, mark })),
    [setHover],
  );
  /** Pointer x in the panels' own coordinates (inside the stage's border). */
  const localX = (e: ReactPointerEvent<HTMLDivElement>) =>
    e.clientX - e.currentTarget.getBoundingClientRect().left - e.currentTarget.clientLeft;
  const inPlot = (x: number) => x >= fx.left && x <= fx.w - fx.right;
  const snap = (t: number): number => {
    let best: number | null = null;
    for (const sr of [spot, futures]) {
      if (!sr || !sr.t.length) continue;
      const i = Math.min(sr.t.length - 1, lowerBound(sr.t, t));
      for (const j of [i - 1, i]) {
        const tj = sr.t[j];
        if (tj === undefined) continue;
        if (best === null || Math.abs(tj - t) < Math.abs(best - t)) best = tj;
      }
    }
    return best !== null && Math.abs(xOf(fx, best) - xOf(fx, t)) <= 14 ? best : t;
  };
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    // The marker chips are buttons: capturing the pointer would swallow their click.
    if ((e.target as Element).closest('button')) return;
    const x = localX(e);
    pinch.current.set(e.pointerId, x);
    if (pinch.current.size === 2) {
      const [a, b] = [...pinch.current.values()];
      pinch0.current = { d: Math.abs(a! - b!) || 1, v: view, mid: tOf(fx, (a! + b!) / 2) };
      drag.current = null;
      return;
    }
    if (e.button !== 0) return;
    const sg = signalUnder(e.target);
    const m = sg ? null : markUnder(e.target, marks);
    drag.current = {
      id: e.pointerId,
      x,
      v: view,
      moved: false,
      rec: (e.target as Element).closest('[data-record]')?.getAttribute('data-record') ?? null,
      mark: m?.id ?? null,
      signal: sg,
      ptype: e.pointerType,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const x = localX(e);
    if (pinch.current.has(e.pointerId)) pinch.current.set(e.pointerId, x);
    const p0 = pinch0.current;
    if (p0 && pinch.current.size === 2) {
      const [a, b] = [...pinch.current.values()];
      const factor = p0.d / (Math.abs(a! - b!) || 1);
      setView({
        from: p0.mid - (p0.mid - p0.v.from) * factor,
        to: p0.mid + (p0.v.to - p0.mid) * factor,
      });
      return;
    }
    const d = drag.current;
    if (d && d.id === e.pointerId) {
      const dx = x - d.x;
      if (Math.abs(dx) > 3) d.moved = true;
      if (d.moved) {
        const ms = (dx * (d.v.to - d.v.from)) / plotW;
        setView({ from: d.v.from - ms, to: d.v.to - ms });
        return;
      }
    }
    // A mouse over a signal's flag or line shows its information (a touch shows it on a tap).
    if (!d && e.pointerType === 'mouse') {
      const sg = signalUnder(e.target);
      const first = sg ? sg.split(',')[0]! : null;
      if (first) {
        cancelHide();
        setSigFocus((f) => (f?.pinned || f?.id === first ? f : { id: first, pinned: false }));
      } else if (sigFocus && !sigFocus.pinned) hideSoon();
    }
    // On a marker the readout is that marker's stored values, at its exact time.
    const m = d ? null : markUnder(e.target, marks);
    if (m) hoverTo(m.t, m.id);
    else hoverTo(inPlot(x) ? snap(tOf(fx, x)) : null);
  };
  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    pinch.current.delete(e.pointerId);
    if (pinch.current.size < 2) pinch0.current = null;
    const d = drag.current;
    if (d && d.id === e.pointerId) {
      drag.current = null;
      if (d.moved) return;
      // A signal: a mouse click opens its Details (one signal under the flag); a tap first shows its
      // information and a second tap on it opens it; a flag holding several shows the list.
      const g = d.signal ? groups.find((x) => x.key === d.signal) : undefined;
      if (g) {
        const one = g.items.length === 1 ? g.items[0]! : null;
        const shown = !!sigFocus?.pinned && g.items.some((s) => s.observationId === sigFocus.id);
        if (one && (d.ptype === 'mouse' || shown)) openSignal(one, 'detail');
        else setSigFocus({ id: g.items[0]!.observationId, pinned: true });
        return;
      }
      if (sigFocus?.pinned) setSigFocus(null);
      // A record milestone: a click or tap selects it (again: clears it).
      if (d.rec) {
        const k = d.rec;
        setRecPick((p) => (p === k ? null : k));
        return;
      }
      // A click or tap on a marker selects it (again: clears it); elsewhere it clears the selection.
      const m = d.mark ? marks.find((x) => x.id === d.mark) : undefined;
      if (m) {
        setPinned((p) => (p === m.id ? null : m.id));
        hoverTo(m.t, m.id);
      } else {
        setPinned(null);
        const x = localX(e);
        hoverTo(inPlot(x) ? snap(tOf(fx, x)) : null);
      }
    }
  };
  // Keyboard: ← → step between points and markers, Shift+← → pan, + − zoom, 0 fit, Enter selects
  // the marker under the crosshair, Esc clears the crosshair, then the selection.
  const stops = useMemo(() => {
    const all: number[] = marks.map((m) => m.t);
    for (const sr of [spot, futures]) if (sr) for (const x of sr.t) all.push(x);
    return [...new Set(all)].sort((a, b) => a - b);
  }, [spot, futures, marks]);
  const onKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const span = view.to - view.from;
    const at = cross ?? (view.from + view.to) / 2;
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const dir = e.key === 'ArrowRight' ? 1 : -1;
      if (e.shiftKey) {
        panByPx(dir * plotW * 0.25);
        return;
      }
      const i = lowerBound(Float64Array.from(stops), at + dir);
      const next = dir > 0 ? stops[i] : stops[i - 1];
      if (next === undefined) return;
      hoverTo(next, marks.find((m) => m.t === next)?.id ?? null);
      if (next < view.from || next > view.to)
        setView({ from: next - span / 2, to: next + span / 2 });
    } else if (e.key === '+' || e.key === '=') {
      e.preventDefault();
      zoomAtFrac(ZOOM_IN, (at - view.from) / span);
    } else if (e.key === '-' || e.key === '_') {
      e.preventDefault();
      zoomAtFrac(1 / ZOOM_IN, (at - view.from) / span);
    } else if (e.key === '0' || e.key === 'Home') {
      e.preventDefault();
      setView(domain);
    } else if ((e.key === 'Enter' || e.key === ' ') && hover?.mark) {
      e.preventDefault();
      const id = hover.mark;
      setPinned((p) => (p === id ? null : id));
    } else if (e.key === 'Escape' && sigFocus) {
      e.preventDefault();
      e.stopPropagation();
      setSigFocus(null);
    } else if (e.key === 'Escape' && (hover !== null || pinned !== null)) {
      // Consumed here, so the dialog stays open.
      e.preventDefault();
      e.stopPropagation();
      if (hover !== null) setHover(null);
      else setPinned(null);
    }
  };

  const flagFocus = (g: SignalGroup) => {
    cancelHide();
    setSigFocus((f) => (f?.pinned ? f : { id: g.items[0]!.observationId, pinned: false }));
  };
  const flagKey = (e: ReactKeyboardEvent<SVGGElement>, g: SignalGroup) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    e.stopPropagation();
    if (g.items.length === 1) openSignal(g.items[0]!, 'detail');
    else setSigFocus({ id: g.items[0]!.observationId, pinned: true });
  };
  const groups = useMemo(
    () =>
      groupSignals(signals, view.from, view.to, (t) =>
        xOf({ w: fx.w, left: fx.left, right: fx.right, from: view.from, to: view.to }, t),
      ),
    [signals, view.from, view.to, fx.w, fx.left, fx.right],
  );
  const shownGroup = sigFocus
    ? (groups.find((g) => g.items.some((s) => s.observationId === sigFocus.id)) ?? null)
    : null;

  const xTicks = useMemo(() => {
    const span = view.to - view.from;
    const most = Math.max(2, Math.floor(plotW / 96));
    const step = TIME_STEPS.find((s) => span / s <= most) ?? 172_800_000;
    const out: number[] = [];
    // Ticks at whole steps after t = 0, so the labels read as time since the signal.
    for (let k = Math.ceil((view.from - start) / step); start + k * step <= view.to; k++)
      out.push(start + k * step);
    return out;
  }, [view.from, view.to, plotW, start]);
  const multiDay = view.to - view.from > 36 * 3_600_000;

  return (
    <div className="pc-stage-wrap">
      <div
        ref={boxRef}
        className="pc-stage"
        data-view={`${Math.round(view.from)}:${Math.round(view.to)}`}
        role="group"
        aria-label="Price charts. Scroll or pinch to zoom, drag to pan; point at, tap or Tab to a reference, highest or lowest marker to read its stored value. Keyboard: arrow keys step between observations and markers, Enter selects the marker under the crosshair, Shift and an arrow pans, plus and minus zoom, 0 fits the whole window."
        tabIndex={0}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onPointerLeave={(e) => {
          if (e.pointerType !== 'mouse' || drag.current) return;
          setHover(null);
          if (sigFocus && !sigFocus.pinned) hideSoon();
        }}
        onDoubleClick={() => setView(domain)}
        onKeyDown={onKey}
      >
        {w ? (
          <>
            {panels.map((p) =>
              p.empty !== null ? (
                <EmptyPanel
                  key={p.key}
                  panel={p}
                  fx={fx}
                  xTicks={xTicks}
                  groups={groups}
                  shown={shownGroup?.key ?? null}
                  strip={signals.length > 0}
                  start={start}
                  end={end}
                  cross={cross}
                  onFlagKey={flagKey}
                  onFlagFocus={flagFocus}
                />
              ) : (
                <PanelView
                  key={p.key}
                  path={path}
                  panel={p}
                  candles={p.key === 'futures' ? candleIdx : null}
                  fx={fx}
                  xTicks={xTicks}
                  hover={hover}
                  cross={cross}
                  pinned={pinned}
                  setHover={setHover}
                  pick={pick}
                  start={start}
                  end={end}
                  groups={groups}
                  shown={shownGroup?.key ?? null}
                  strip={signals.length > 0}
                  onFlagKey={flagKey}
                  onFlagFocus={flagFocus}
                  recPick={recPick}
                  setRecPick={setRecPick}
                />
              ),
            )}
            <TimeAxis fx={fx} ticks={xTicks} start={start} multiDay={multiDay} cross={cross} />
          </>
        ) : null}
      </div>
      {shownGroup ? (
        <SignalPopover
          group={shownGroup}
          pinned={!!sigFocus?.pinned}
          width={fx.w}
          baseStart={start}
          onEnter={cancelHide}
          onLeave={() => sigFocus && !sigFocus.pinned && hideSoon()}
          onClose={() => setSigFocus(null)}
          openSignal={openSignal}
        />
      ) : null}
    </div>
  );
}

/** The hovered minute's own 1-minute candle (hover detail; never a rule input). */
interface MinuteDetail {
  fromMs: number;
  toMs: number;
  high: string | null;
  low: string | null;
  traded: boolean;
  /** Why there is no candle for it, or what to know about it. */
  note: string | null;
}

interface PanelProps {
  path: PricePath;
  panel: Panel;
  /** Futures 1-minute candles by minute (null for Spot or without candles). */
  candles: Map<number, CandleMinute> | null;
  fx: XFrame;
  xTicks: number[];
  hover: Hover | null;
  cross: number | null;
  pinned: string | null;
  setHover: Dispatch<SetStateAction<Hover | null>>;
  pick: (id: string) => void;
  start: number;
  end: number;
  groups: SignalGroup[];
  /** The signal group whose information is open. */
  shown: string | null;
  /** Leave the flag strip above the plot (the window has later signals). */
  strip: boolean;
  onFlagKey: (e: ReactKeyboardEvent<SVGGElement>, g: SignalGroup) => void;
  onFlagFocus: (g: SignalGroup) => void;
  recPick: string | null;
  setRecPick: Dispatch<SetStateAction<string | null>>;
}

function PanelView({
  path,
  panel: p,
  candles,
  fx,
  xTicks,
  hover,
  cross,
  pinned,
  setHover,
  pick,
  start,
  end,
  groups,
  shown,
  strip,
  onFlagKey,
  onFlagFocus,
  recPick,
  setRecPick,
}: PanelProps) {
  // With signals, a strip above the plot holds their flags, so no flag covers a price or marker.
  const top = strip ? SIGNAL_STRIP : 10;
  const bottom = p.height - 6;
  const fy = (v: number) => top + (1 - (v - p.lo) / (p.hi - p.lo)) * (bottom - top);
  const sr = p.series;
  const isSpot = p.key === 'spot';
  const venue = isSpot ? path.spot : path.futures;
  const through = isSpot ? path.spot.dataThrough : path.futures.observedThrough;
  const throughMs = through ? Date.parse(through) : null;
  const plotW = fx.w - fx.left - fx.right;
  const range = sr ? visibleRange(sr, fx.from, fx.to) : null;
  const visibleCount = range ? range[1] - range[0] + 1 : 0;
  const dense = visibleCount > plotW / 1.5;
  const showDots = visibleCount > 0 && visibleCount <= plotW / 7;
  const r0 = range?.[0] ?? -1;
  const r1 = range?.[1] ?? -1;
  const { from: xf, to: xt, w: xw, left: xl, right: xr } = fx;
  const segs = useMemo(() => {
    if (!sr || r0 < 0) return [];
    const f: XFrame = { from: xf, to: xt, w: xw, left: xl, right: xr };
    return polylines(sr, r0, r1, (t) => xOf(f, t), dense);
  }, [sr, r0, r1, xf, xt, xw, xl, xr, dense]);
  const d = segs
    .map(
      (seg) =>
        `M${seg.map((i) => `${xOf(fx, sr!.t[i]!).toFixed(1)} ${fy(sr!.y[i]!).toFixed(1)}`).join(' L')}`,
    )
    .join(' ');
  const gaps = isSpot ? path.spot.gaps : path.futures.gaps;
  const refPrice = venue.reference ? Number(venue.reference.price) : null;
  // This venue's plotted point nearest the crosshair (each readout states its own time).
  const hoverIdx = useMemo(() => {
    if (cross === null || !sr || !sr.t.length) return null;
    const i = Math.min(sr.t.length - 1, lowerBound(sr.t, cross));
    return i > 0 && Math.abs(sr.t[i - 1]! - cross) <= Math.abs(sr.t[i]! - cross) ? i - 1 : i;
  }, [cross, sr]);
  const ownKind = (id: string | null | undefined): MarkKind | null =>
    id?.startsWith(`${p.key}:`) ? (id.slice(p.key.length + 1) as MarkKind) : null;
  // A marker pointed at, focused or stepped to wins; with no pointer, the selected one.
  const readout = readoutOf(
    p.key,
    sr,
    p.marks,
    hover ? ownKind(hover.mark) : ownKind(pinned),
    hoverIdx,
  );
  const activeId = readout.type === 'mark' ? markId(p.key, readout.kind) : null;
  const pointIdx =
    (readout.type === 'spot-minute' || readout.type === 'futures-quote') && !readout.latest
      ? readout.index
      : null;
  // The minute under the crosshair: a Spot point's own minute (it ends at the point), a marker's
  // minute, else the minute holding the crosshair; its candle high and low are the hover detail.
  const activeMark =
    readout.type === 'mark' ? p.marks.find((m) => m.kind === readout.kind) : undefined;
  const minute: MinuteDetail | null = (() => {
    if (cross === null) return null;
    if (isSpot) {
      let i: number | null = null;
      if (readout.type === 'spot-minute' && !readout.latest) i = readout.index;
      else if (activeMark && activeMark.kind !== 'ref' && sr) {
        const k = lowerBound(sr.t, Math.floor(activeMark.t / MIN) * MIN + MIN);
        if (sr.t[k] === Math.floor(activeMark.t / MIN) * MIN + MIN) i = k;
      }
      if (i === null || !sr || !sr.hi[i]) return null;
      const toMs = sr.t[i]!;
      const fromMs = toMs - MIN;
      return {
        fromMs,
        toMs,
        high: sr.hi[i]!,
        low: sr.lo[i]!,
        traded: sr.kind[i] !== 'Q',
        note: fromMs < start ? 'its candle holds trades from before t = 0' : null,
      };
    }
    const mr = path.futures.minuteRange;
    const fromMs = activeMark?.minuteMs ?? Math.floor((activeMark?.t ?? cross) / MIN) * MIN;
    const c = candles?.get(fromMs);
    const base = { fromMs, toMs: fromMs + MIN, high: null, low: null, traded: false };
    if (c) return { ...base, high: c.high, low: c.low, traded: c.traded, note: null };
    if (!mr) return null;
    if (fromMs < mr.firstMinuteMs)
      return {
        ...base,
        note: 'the start minute: its candle holds trades from before t = 0, not used',
      };
    if (fromMs >= mr.throughMs) return { ...base, note: 'candle not read yet' };
    return { ...base, note: 'no candle stored for this minute (a gap)' };
  })();
  const hx = cross !== null ? xOf(fx, cross) : null;
  const plotRight = fx.w - fx.right;
  const clip = `pcclip-${p.key}`;
  const inX = (t: number) => t >= fx.from && t <= fx.to;
  const offLeft = p.marks.filter((m) => m.t < fx.from && !m.secondary);
  const offRight = p.marks.filter((m) => m.t > fx.to && !m.secondary);
  return (
    <div className={`pc-panel ${p.key}`}>
      <Legend
        path={path}
        venueKey={p.key}
        readout={readout}
        marks={p.marks}
        series={sr}
        minute={minute}
        left={fx.left}
      >
        {[...offLeft, ...offRight].map((m) => {
          const right = m.t > fx.to;
          return (
            <button
              key={`${right ? 'r' : 'l'}${m.kind}`}
              type="button"
              className={`pc-off${pinned === m.id ? ' on' : ''}`}
              title={`${markName(m.kind, isSpot)} at ${relExact(m.fromStartMs)}, outside this view: show it`}
              onClick={() => pick(m.id)}
            >
              {right ? `${glyph(m.kind)} ${m.label} ›` : `‹ ${glyph(m.kind)} ${m.label}`}
            </button>
          );
        })}
      </Legend>
      <svg
        className="pc-svg"
        width={fx.w}
        height={p.height}
        viewBox={`0 0 ${fx.w} ${p.height}`}
        role="group"
        aria-label={`${isSpot ? 'LBank Spot' : 'LBank Futures'} price from t = 0`}
      >
        <defs>
          <clipPath id={clip}>
            <rect x={fx.left} y={top} width={plotW} height={bottom - top} />
          </clipPath>
        </defs>
        {p.ticks.map((v) => (
          <g key={`y${v}`}>
            <line className="grid-line" x1={fx.left} x2={plotRight} y1={fy(v)} y2={fy(v)} />
            <text className="tick pc-tick" x={fx.left - 6} y={fy(v) + 3.5} textAnchor="end">
              {tickText(v, p.dp)}
            </text>
          </g>
        ))}
        {xTicks.map((t) => (
          <line
            key={`x${t}`}
            className="grid-line"
            x1={xOf(fx, t)}
            x2={xOf(fx, t)}
            y1={top}
            y2={bottom}
          />
        ))}
        <g clipPath={`url(#${clip})`}>
          {throughMs !== null && throughMs < fx.to ? (
            <rect
              className="pc-pending"
              x={xOf(fx, Math.max(fx.from, throughMs))}
              y={top}
              width={Math.max(0, plotRight - xOf(fx, Math.max(fx.from, throughMs)))}
              height={bottom - top}
            />
          ) : null}
          {gaps.map((g) =>
            g.to < fx.from || g.from > fx.to ? null : (
              <rect
                key={`g${g.from}`}
                className={`pc-gap${'trailing' in g && g.trailing ? ' trailing' : ''}`}
                x={xOf(fx, g.from)}
                y={top}
                width={Math.max(1.5, xOf(fx, g.to) - xOf(fx, g.from))}
                height={bottom - top}
              />
            ),
          )}
          {minute?.high && minute.low ? (
            <rect
              className="pc-minute-band"
              x={xOf(fx, minute.fromMs)}
              y={fy(Number(minute.high))}
              width={Math.max(2, xOf(fx, minute.toMs) - xOf(fx, minute.fromMs))}
              height={Math.max(1, fy(Number(minute.low)) - fy(Number(minute.high)))}
            />
          ) : null}
          {refPrice !== null && refPrice >= p.lo && refPrice <= p.hi ? (
            <line
              className="pc-ref-line"
              x1={Math.max(fx.left, xOf(fx, Date.parse(venue.reference!.at)))}
              x2={plotRight}
              y1={fy(refPrice)}
              y2={fy(refPrice)}
            />
          ) : null}
          <path className={`pc-line ${p.key}${!isSpot && !dense ? ' sparse' : ''}`} d={d} />
          {showDots && sr && range
            ? Array.from({ length: range[1] - range[0] + 1 }, (_, k) => range[0] + k).map((i) =>
                inX(sr.t[i]!) ? (
                  <circle
                    key={i}
                    className={`pc-dot ${p.key} k-${sr.kind[i]}`}
                    cx={xOf(fx, sr.t[i]!)}
                    cy={fy(sr.y[i]!)}
                    r={isSpot ? 2.2 : 2.6}
                  />
                ) : null,
              )
            : null}
        </g>
        {start >= fx.from && start <= fx.to ? (
          <g>
            <line
              className="pc-zero"
              x1={xOf(fx, start)}
              x2={xOf(fx, start)}
              y1={top}
              y2={bottom}
            />
          </g>
        ) : null}
        {end >= fx.from && end <= fx.to ? (
          <line className="pc-zero" x1={xOf(fx, end)} x2={xOf(fx, end)} y1={top} y2={bottom} />
        ) : null}
        <SignalLayer
          groups={groups}
          fx={fx}
          bottom={bottom}
          shown={shown}
          venue={isSpot ? 'Spot' : 'Futures'}
          onKey={onFlagKey}
          onFocus={onFlagFocus}
        />
        {throughMs !== null && throughMs > fx.from && throughMs < fx.to ? (
          <line
            className="pc-through"
            x1={xOf(fx, throughMs)}
            x2={xOf(fx, throughMs)}
            y1={top}
            y2={bottom}
          />
        ) : null}
        {hx !== null ? <line className="pc-cross" x1={hx} x2={hx} y1={top} y2={bottom} /> : null}
        {pointIdx !== null && sr ? (
          <circle
            className={`pc-hover-dot ${p.key}`}
            cx={xOf(fx, sr.t[pointIdx]!)}
            cy={fy(sr.y[pointIdx]!)}
            r={4}
          />
        ) : null}
        {p.marks
          .filter((m) => inX(m.t))
          // Secondary markers underneath: where they meet a primary one, the primary is pointed at.
          .sort((a, b) => Number(b.secondary) - Number(a.secondary))
          .map((m) => (
            <MarkGlyph
              key={m.kind}
              m={m}
              x={xOf(fx, m.t)}
              y={fy(Number(m.price))}
              span={m.minuteMs !== null ? [xOf(fx, m.minuteMs), xOf(fx, m.minuteMs + MIN)] : null}
              right={xOf(fx, m.t) > plotRight - 70}
              active={activeId === m.id}
              pinned={pinned === m.id}
              onFocus={() =>
                setHover((h) => (h && h.t === m.t && h.mark === m.id ? h : { t: m.t, mark: m.id }))
              }
              onBlur={() => setHover((h) => (h?.mark === m.id ? null : h))}
            />
          ))}
        <RecordLayer
          venue={p.key}
          v={venue.milestones}
          fx={fx}
          fy={fy}
          top={top}
          bottom={bottom}
          picked={recPick}
          setPicked={setRecPick}
        />
      </svg>
    </div>
  );
}

/**
 * Record high / low milestones (docs § 8c): a stem from the record's exact price and time to its tag
 * at the plot's top (H n, a record high) or bottom (L n, a record low), so shape, position and letter
 * say which it is without color, and no stored ▲ / ▼ marker is covered. An annotation only.
 */
function RecordLayer({
  venue,
  v,
  fx,
  fy,
  top,
  bottom,
  picked,
  setPicked,
}: {
  venue: VenueKey;
  v: MilestoneView;
  fx: XFrame;
  fy: (price: number) => number;
  top: number;
  bottom: number;
  picked: string | null;
  setPicked: Dispatch<SetStateAction<string | null>>;
}) {
  const stopAt = v.stop ? Date.parse(v.stop.at) : null;
  if (!v.milestones.length && stopAt === null) return null;
  const spot = venue === 'spot';
  const stopNote = stopText(v, fmtExact);
  return (
    <g className={`pc-records ${venue}`}>
      {stopAt !== null && stopAt >= fx.from && stopAt <= fx.to && stopNote ? (
        // Where the record sequence stops being known (incomplete or ambiguous evidence).
        <g className="pc-rec-stop-mark" aria-label={stopNote} role="img">
          <title>{stopNote}</title>
          <line x1={xOf(fx, stopAt)} x2={xOf(fx, stopAt)} y1={top} y2={bottom} />
          <text x={xOf(fx, stopAt) + 4} y={bottom - 3}>
            records ?
          </text>
        </g>
      ) : null}
      {v.milestones.map((m, i) => {
        const t = Date.parse(m.at);
        if (t < fx.from || t > fx.to) return null;
        const key = `${venue}:${i}`;
        const x = xOf(fx, t);
        const y = fy(Number(m.price));
        const up = m.type === 'HIGH';
        const run = runText(m, fmtExact);
        const what = `${recordTag(m, i)}: ${recordName(v.basis, m.type)} ${m.price} (${recordPct(m.pct)} vs reference), ${spot ? 'traded' : 'received'} ${clockExact(t, true)}, ${relExact(m.fromStartMs)} after t = 0; ${spot ? 'trade' : 'poll'} ${m.evidenceId}${m.sameInstant ? '; shares its instant with other evidence' : ''}${run ? `; ${run}` : ''}`;
        const on = picked === key;
        const toggle = () => setPicked((k) => (k === key ? null : key));
        return (
          <g
            key={key}
            className={`pc-rec ${up ? 'high' : 'low'}${on ? ' on' : ''}`}
            data-record={key}
            data-price={m.price}
            data-t={t}
            tabIndex={0}
            role="button"
            aria-pressed={on}
            aria-label={what}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                e.stopPropagation();
                toggle();
              }
            }}
          >
            <title>{what}</title>
            <line
              className="pc-rec-stem"
              x1={x}
              x2={x}
              y1={up ? y - 4 : y + 4}
              y2={up ? top + 12 : bottom - 13}
            />
            <path
              className="pc-rec-dot"
              d={`M${x} ${y - 3.5} L${x + 3.5} ${y} L${x} ${y + 3.5} L${x - 3.5} ${y} Z`}
            />
            <rect
              className="pc-rec-hit"
              x={x - 11}
              y={up ? top : bottom - 13}
              width={22}
              height={13}
            />
            <text className="pc-rec-tag" x={x} y={up ? top + 9 : bottom - 3} textAnchor="middle">
              {recordTag(m, i)}
            </text>
          </g>
        );
      })}
    </g>
  );
}

/** ▲ ▼: the venue's overall high / low; △ ▽: the observed-quote extremes beside 1-minute ones. */
const glyph = (k: MarkKind, secondary = false) =>
  k === 'ref'
    ? '●'
    : k === 'high' || k === 'mhigh'
      ? secondary
        ? '△'
        : '▲'
      : secondary
        ? '▽'
        : '▼';
const markName = (k: MarkKind, spot: boolean) =>
  k === 'ref'
    ? spot
      ? 'Reference trade'
      : 'First observed quote'
    : k === 'mhigh'
      ? 'Highest 1-minute high'
      : k === 'mlow'
        ? 'Lowest 1-minute low'
        : k === 'high'
          ? spot
            ? 'Highest verified trade'
            : 'Highest observed quote'
          : spot
            ? 'Lowest verified trade'
            : 'Lowest observed quote';

/**
 * A stored marker. Trade / quote markers: the dot is the exact time and price, ▲ / ▼ beside it (so
 * they never cover the line there) with the stored %; small hollow △ ▽ when 1-minute extremes are the
 * overall markers. Minute-level markers (1-minute candles): a bar across their minute at the price,
 * no dot (the second is not known). Pointing at a marker, focusing it or selecting it makes the
 * readout show its stored values.
 */
function MarkGlyph({
  m,
  x,
  y,
  span,
  right,
  active,
  pinned,
  onFocus,
  onBlur,
}: {
  m: Mark;
  x: number;
  y: number;
  /** Minute-level: the minute's x extent. */
  span: [number, number] | null;
  right: boolean;
  active: boolean;
  pinned: boolean;
  onFocus: () => void;
  onBlur: () => void;
}) {
  const spot = m.venue === 'spot';
  const up = m.kind === 'high' || m.kind === 'mhigh';
  const tri = (size: number, gap: number) =>
    up
      ? `M${x} ${y - gap - size * 1.8} L${x + size} ${y - gap} L${x - size} ${y - gap} Z`
      : `M${x} ${y + gap + size * 1.8} L${x + size} ${y + gap} L${x - size} ${y + gap} Z`;
  const minuteLevel = span !== null;
  const what = minuteLevel
    ? `${markName(m.kind, spot)} ${m.price}${m.pct !== null ? `, ${fmtPct(m.pct)}` : ''}, in the minute ${fmtClock(iso(m.minuteMs!))}–${fmtClock(iso(m.minuteMs! + MIN))} (second not known)`
    : `${markName(m.kind, spot)} ${m.price}${m.pct !== null ? `, ${fmtPct(m.pct)}` : ''}, ${spot ? 'traded' : 'received'} ${clockExact(m.t, true)}, ${relExact(m.fromStartMs)} after t = 0`;
  const x0 = span ? span[0] : x;
  const x1 = span ? Math.max(span[1], span[0] + 6) : x;
  return (
    <g
      className={`pc-mark-g${active ? ' active' : ''}${pinned ? ' pinned' : ''}${m.secondary ? ' secondary' : ''}`}
      data-mark={m.id}
      data-t={m.t}
      data-price={m.price}
      data-minute={m.minuteMs ?? undefined}
      tabIndex={0}
      role="button"
      aria-pressed={pinned}
      aria-label={what}
      onFocus={onFocus}
      onBlur={onBlur}
    >
      {minuteLevel ? (
        <rect
          className="pc-mark-hit"
          x={x0 - 6}
          y={y - (up ? 16 : 8)}
          width={x1 - x0 + 12}
          height={24}
        />
      ) : (
        <circle className="pc-mark-hit" cx={x} cy={y} r={m.secondary ? 8 : 12} />
      )}
      {active || pinned ? (
        minuteLevel ? (
          <rect
            className="pc-mark-ring"
            x={x0 - 3}
            y={y - 4}
            width={x1 - x0 + 6}
            height={8}
            rx={4}
          />
        ) : (
          <circle className="pc-mark-ring" cx={x} cy={y} r={m.kind === 'ref' ? 8.5 : 6.5} />
        )
      ) : null}
      {m.kind === 'ref' ? (
        <circle className="pc-mark ref" cx={x} cy={y} r={5} />
      ) : minuteLevel ? (
        <>
          <line className="pc-mark-minute" x1={x0} x2={x1} y1={y} y2={y} />
          <path className="pc-mark" d={tri(5.5, 4)} />
        </>
      ) : m.secondary ? (
        <>
          <path className="pc-mark hollow" d={tri(4, 4)} />
          <circle className="pc-mark-dot" cx={x} cy={y} r={2} />
        </>
      ) : (
        <>
          <path className="pc-mark" d={tri(5.5, 6)} />
          <circle className="pc-mark-dot" cx={x} cy={y} r={2.6} />
        </>
      )}
      {m.kind === 'ref' || m.secondary ? null : (
        <text
          className="pc-mark-label"
          x={(right ? x0 : x1) + (right ? -8 : 8)}
          y={up ? y - 7 : y + 16}
          textAnchor={right ? 'end' : 'start'}
        >
          {m.label}
        </text>
      )}
    </g>
  );
}

/**
 * The readout line above a panel: either a stored marker (the values the summary shows) or one
 * plotted point, named as such ("Hovered minute close", "Hovered observed quote"; "Latest …" with
 * no crosshair), each with its own time and price.
 */
function Legend({
  path,
  venueKey,
  readout: r,
  marks,
  series: sr,
  minute,
  left,
  children,
}: {
  path: PricePath;
  venueKey: VenueKey;
  readout: Readout;
  marks: Mark[];
  series: Series | null;
  /** The hovered minute's 1-minute candle (high / low), shown after the readout. */
  minute: MinuteDetail | null;
  left: number;
  /** Chips for markers outside the visible time range (kept off the plot). */
  children?: ReactNode;
}) {
  const isSpot = venueKey === 'spot';
  const ref = isSpot
    ? path.spot.reference?.price
    : (path.futures.reference?.price ?? path.futures.reconstructedReference?.price);
  const source = (i: number | null) =>
    i === null || !sr ? '' : (QUOTE_SOURCE_SHORT[SRC[sr.kind[i] ?? ''] ?? ''] ?? '');
  let what = '';
  let value: string | null = null;
  let pct = '';
  let detail = '';
  if (r.type === 'mark') {
    const m = marks.find((x) => x.kind === r.kind);
    if (m) {
      what = `${glyph(m.kind, m.secondary)} ${markName(m.kind, isSpot)}`;
      value = m.price;
      pct = m.pct !== null ? fmtPct(m.pct) : '';
      const when = `${clockExact(m.t, false)} (t ${relExact(m.fromStartMs)})`;
      if (m.minuteMs !== null)
        detail = `1-minute candle, minute ${fmtClock(iso(m.minuteMs))}–${fmtClock(iso(m.minuteMs + MIN))} (t ${durText(m.fromStartMs)}–${durText(m.fromStartMs + MIN)}) · the second is not known`;
      else if (isSpot) detail = `trade ${when}`;
      else {
        const sent =
          m.kind === 'ref' && path.futures.reference
            ? Date.parse(path.futures.reference.sentAt)
            : r.index !== null && sr
              ? sr.extra[r.index]!
              : NaN;
        detail = [
          `received ${when}`,
          Number.isFinite(sent) ? `sent ${clockExact(sent, false)}` : '',
          source(r.index),
        ]
          .filter(Boolean)
          .join(' · ');
      }
    }
  } else if (r.type === 'spot-minute' && sr) {
    what = `${r.latest ? 'Latest' : 'Hovered'} minute close`;
    value = sr.s[r.index]!;
    pct = vsRef(value, ref);
    const minute = `minute ${fmtClock(iso(r.from))}–${fmtClock(iso(r.to))}`;
    detail =
      r.source === 'LAST_VERIFIED_TRADE'
        ? `${minute} · last verified trade ${clockExact(r.tradeAt!, false)}${r.isMark ? ` = the ${glyph(r.isMark)} ${markName(r.isMark, true).toLowerCase()}` : ''}`
        : r.source === 'CANDLE_CLOSE'
          ? `${minute} · LBank candle close`
          : `${minute} · no trade (previous close)`;
  } else if (r.type === 'futures-quote' && sr && sr.kind[r.index] === 'K') {
    // Backfill: a 1-minute candle close (minute end), against the reconstructed reference.
    what = `${r.latest ? 'Latest' : 'Hovered'} minute close`;
    value = sr.s[r.index]!;
    pct = vsRef(value, ref);
    detail = `minute ${fmtClock(iso(r.sentAt))}–${fmtClock(iso(r.receivedAt))} · LBank Futures 1-minute candle close (backfill)`;
  } else if (r.type === 'futures-quote' && sr) {
    what = `${r.latest ? 'Latest' : 'Hovered'} observed quote`;
    value = sr.s[r.index]!;
    pct = vsRef(value, ref);
    detail = `received ${clockExact(r.receivedAt, false)} · sent ${clockExact(r.sentAt, false)} · ${source(r.index)}`;
  }
  return (
    <div className="pc-legend" style={{ paddingLeft: left }}>
      <span className={`pc-key ${venueKey}`} aria-hidden="true" />
      <b>{isSpot ? 'Spot' : 'Futures'}</b>
      {value !== null ? (
        <>
          <span className={`pc-legend-what${r.type === 'mark' ? ' stored' : ''}`}>{what}</span>
          <span className="pc-legend-v mono">{value}</span>
          {pct ? <span className="pc-legend-p">{pct}</span> : null}
          <span className="muted">{detail}</span>
        </>
      ) : (
        <span className="muted">no point in view</span>
      )}
      {minute ? (
        <span className="pc-legend-minute">
          {`minute ${fmtClock(iso(minute.fromMs))}–${fmtClock(iso(minute.toMs))}`}
          {minute.high && minute.low ? (
            <>
              {' · 1-min high '}
              <span className="mono">{minute.high}</span>
              {' · low '}
              <span className="mono">{minute.low}</span>
              {minute.traded ? '' : ' · no trade'}
            </>
          ) : null}
          {minute.note ? ` · ${minute.note}` : ''}
        </span>
      ) : null}
      {children ? <span className="pc-offs">{children}</span> : null}
    </div>
  );
}

// ── Later published signals: vertical markers, flags and their information ───────────────────

/** Height of the strip above a panel's plot that holds the signal flags. */
const SIGNAL_STRIP = 22;

/**
 * Each signal's dashed line at its own publication instant (the same x in every panel), one flag per
 * group of markers that meet at this zoom. The flag and a narrow band along each line are the
 * pointer and keyboard targets; drawn under the price markers, so those stay on top.
 */
function SignalLayer({
  groups,
  fx,
  bottom,
  shown,
  venue,
  onKey,
  onFocus,
}: {
  groups: SignalGroup[];
  fx: XFrame;
  bottom: number;
  shown: string | null;
  venue: string;
  onKey: (e: ReactKeyboardEvent<SVGGElement>, g: SignalGroup) => void;
  onFocus: (g: SignalGroup) => void;
}) {
  return (
    <>
      {groups.map((g) => {
        const xs = g.items.map((s) => xOf(fx, signalMs(s)));
        const one = g.items.length === 1 ? g.items[0]! : null;
        const label = one ? `${one.stars}★` : `${g.items.length}×`;
        const fw = 8 + label.length * 7;
        const flagX = Math.min(g.x, fx.w - fx.right - fw);
        const name = one
          ? `${venue} chart: later ${one.stars}-star signal published ${fmtExact(one.publishedAt)}. Enter opens its Details.`
          : `${venue} chart: ${g.items.length} later signals close together. Enter lists them.`;
        return (
          <g
            key={g.key}
            className={`pc-signal${shown === g.key ? ' on' : ''}`}
            data-signal={g.key}
            role="button"
            tabIndex={0}
            aria-label={name}
            onFocus={() => onFocus(g)}
            onKeyDown={(e) => onKey(e, g)}
          >
            {xs.map((x, i) => (
              <g key={g.items[i]!.observationId}>
                <line className="pc-signal-line" x1={x} x2={x} y1={2} y2={bottom} />
                <rect className="pc-signal-hit" x={x - 4} y={2} width={8} height={bottom - 2} />
              </g>
            ))}
            <path className="pc-signal-flag" d={`M${flagX} 2 h${fw} l-4 8 l4 8 h-${fw} Z`} />
            <text className="pc-signal-text" x={flagX + 4} y={14.5}>
              {label}
            </text>
          </g>
        );
      })}
    </>
  );
}

/** A venue without a price series: its name, why, and the signal markers on the shared time axis. */
function EmptyPanel({
  panel: p,
  fx,
  xTicks,
  groups,
  shown,
  start,
  end,
  cross,
  onFlagKey,
  onFlagFocus,
}: {
  panel: Panel;
  fx: XFrame;
  xTicks: number[];
  groups: SignalGroup[];
  shown: string | null;
  strip: boolean;
  start: number;
  end: number;
  cross: number | null;
  onFlagKey: (e: ReactKeyboardEvent<SVGGElement>, g: SignalGroup) => void;
  onFlagFocus: (g: SignalGroup) => void;
}) {
  const top = SIGNAL_STRIP;
  const bottom = p.height - 6;
  const name = p.key === 'spot' ? 'LBank Spot' : 'LBank Futures';
  const hx = cross !== null ? xOf(fx, cross) : null;
  return (
    <div className={`pc-panel ${p.key} empty`}>
      <div className="pc-legend" style={{ paddingLeft: fx.left }}>
        <b>{name}</b>
        <span className="muted small">{`no price series: ${p.empty ?? ''}`}</span>
      </div>
      <svg
        className="pc-svg"
        width={fx.w}
        height={p.height}
        viewBox={`0 0 ${fx.w} ${p.height}`}
        role="group"
        aria-label={`${name}: no price series; later signals only`}
      >
        <rect
          className="pc-empty"
          x={fx.left}
          y={top}
          width={Math.max(0, fx.w - fx.left - fx.right)}
          height={bottom - top}
        />
        {xTicks.map((t) => (
          <line
            key={`x${t}`}
            className="grid-line"
            x1={xOf(fx, t)}
            x2={xOf(fx, t)}
            y1={top}
            y2={bottom}
          />
        ))}
        {[start, end].map((t) =>
          t >= fx.from && t <= fx.to ? (
            <line
              key={t}
              className="pc-zero"
              x1={xOf(fx, t)}
              x2={xOf(fx, t)}
              y1={top}
              y2={bottom}
            />
          ) : null,
        )}
        <SignalLayer
          groups={groups}
          fx={fx}
          bottom={bottom}
          shown={shown}
          venue={p.key === 'spot' ? 'Spot' : 'Futures'}
          onKey={onFlagKey}
          onFocus={onFlagFocus}
        />
        {hx !== null ? <line className="pc-cross" x1={hx} x2={hx} y1={top} y2={bottom} /> : null}
      </svg>
    </div>
  );
}

/** One venue's reference of a later signal, as that signal's own observation stores it. */
function VenueBlock({ title, info }: { title: string; info: VenueInfo }) {
  return (
    <div className="pc-sigpop-venue">
      <div className="pc-sigpop-vhead">
        <b>{title}</b>
        <span className="pc-sigpop-state">{info.state}</span>
      </div>
      <div className="pc-sigpop-price">
        {info.price !== null ? <code>{info.price}</code> : <span className="muted">no price</span>}
      </div>
      <dl className="pc-sigpop-kv">
        {info.lines.map((l) => (
          <div key={l.label}>
            <dt>{l.label}</dt>
            <dd>{l.value ?? <span className="muted">not recorded</span>}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

/**
 * The information of the signal(s) under a flag: each one's identity, exact publication and both
 * venues' observation references (labelled apart; a missing one stays missing), with actions to open
 * that event's own Details or Chart. Shown on hover (mouse), focus or tap; pinned after a tap.
 */
function SignalPopover({
  group,
  pinned,
  width,
  baseStart,
  onEnter,
  onLeave,
  onClose,
  openSignal,
}: {
  group: SignalGroup;
  pinned: boolean;
  width: number;
  baseStart: number;
  onEnter: () => void;
  onLeave: () => void;
  onClose: () => void;
  openSignal: (s: SubsequentSignal, to: 'detail' | 'chart') => void;
}) {
  // Beside the marker (never over its flag), to the right where it fits, else to the left.
  const boxW = Math.min(560, Math.max(220, width - 8));
  const right = group.x + 16;
  const left =
    right + boxW <= width - 4
      ? right
      : group.x - 16 - boxW >= 4
        ? group.x - 16 - boxW
        : Math.max(4, width - boxW - 4);
  // Display-zone wall time with milliseconds; the zone and its offset are named once above.
  const ex = (iso: string) => fmtExact(iso).slice(0, 23).replace('T', ' ');
  const t0 = signalMs(group.items[0]!);
  return (
    <div
      className={`pc-sigpop${pinned ? ' pinned' : ''}${boxW >= 480 ? ' two' : ''}`}
      style={{ left, width: boxW }}
      role="dialog"
      aria-label="Later published signal"
      onPointerEnter={onEnter}
      onPointerLeave={onLeave}
    >
      <div className="pc-sigpop-head">
        <span className="small">
          {`${group.items.length > 1 ? `${group.items.length} later signals close together at this zoom` : 'Later published signal'} · times in ${tz()} (${zoneOffset(t0)})`}
        </span>
        <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
          ×
        </button>
      </div>
      {group.items.map((s) => (
        <section key={s.observationId} className="pc-sigpop-item">
          <div className="pc-sigpop-title">
            <Stars n={s.stars} /> <b>{s.row.symbol}</b>{' '}
            <span className="muted small">{`${s.row.name} · CMC id ${s.cmcId}`}</span>
          </div>
          <div className="small">
            {'Published (actionable) '}
            <code title={`UTC ${s.publishedAt}`}>{exactMicros(s.publishedAt, ex)}</code>
            <span className="muted">{` · ${signedSpan(signalMs(s) - baseStart)} after this window's start`}</span>
          </div>
          <div className="pc-sigpop-venues">
            <VenueBlock title="Spot observation reference price" info={spotInfo(s, ex)} />
            <VenueBlock title="Futures sampled observation price" info={futuresInfo(s, ex)} />
          </div>
          <p className="muted small pc-sigpop-note">
            Observation references, not fills: no order was placed, and a reference recorded after
            the publication was not necessarily available at it.
          </p>
          <div className="pc-sigpop-ids small muted">
            {'event '}
            <code>{s.eventId}</code>
            {' · observation '}
            <code>{s.observationId}</code>
          </div>
          <div className="row-actions">
            <button
              type="button"
              className="btn small primary"
              onClick={() => openSignal(s, 'detail')}
            >
              Open signal Details
            </button>
            <button type="button" className="btn small" onClick={() => openSignal(s, 'chart')}>
              Open its Chart
            </button>
          </div>
        </section>
      ))}
    </div>
  );
}

function TimeAxis({
  fx,
  ticks,
  start,
  multiDay,
  cross,
}: {
  fx: XFrame;
  ticks: number[];
  start: number;
  multiDay: boolean;
  cross: number | null;
}) {
  const h = 40;
  // Ticks less than a minute apart are labelled to the second.
  const fine = ticks.length > 1 && ticks[1]! - ticks[0]! < MIN;
  const hx = cross !== null ? xOf(fx, cross) : null;
  const tag = cross !== null ? `${relExact(cross - start)} · ${clockExact(cross, true)}` : '';
  const tagW = tag.length * 6.4 + 14;
  const tagX = hx === null ? 0 : Math.max(fx.left, Math.min(fx.w - fx.right - tagW, hx - tagW / 2));
  return (
    <svg
      className="pc-axis"
      width={fx.w}
      height={h}
      viewBox={`0 0 ${fx.w} ${h}`}
      aria-hidden="true"
    >
      <line className="axis-line" x1={fx.left} x2={fx.w - fx.right} y1={1} y2={1} />
      {ticks.map((t) => {
        // Labels near an edge are anchored to it instead of being cut off.
        const x = xOf(fx, t);
        const half = multiDay ? 42 : 24;
        const anchor = x + half > fx.w ? 'end' : x - half < 0 ? 'start' : 'middle';
        const ax = anchor === 'end' ? fx.w - 2 : anchor === 'start' ? 2 : x;
        return (
          <g key={t}>
            <text className="tick pc-tick" x={ax} y={15} textAnchor={anchor}>
              {relTick(t - start, fine)}
            </text>
            <text className="tick pc-tick pc-clock" x={ax} y={29} textAnchor={anchor}>
              {multiDay
                ? new Date(t).toLocaleString('en-GB', {
                    timeZone: tz(),
                    day: '2-digit',
                    month: 'short',
                    hour: '2-digit',
                    minute: '2-digit',
                    hour12: false,
                  })
                : fine
                  ? clockExact(t, false).slice(0, 8)
                  : fmtClock(iso(t))}
            </text>
          </g>
        );
      })}
      {hx !== null ? (
        <g>
          <rect className="pc-tag" x={tagX} y={3} width={tagW} height={30} rx={6} />
          <text className="pc-tag-text" x={tagX + tagW / 2} y={22} textAnchor="middle">
            {tag}
          </text>
        </g>
      ) : null}
    </svg>
  );
}

// ── Summary (the essentials) and the Data and methodology section ────────────────────────────

function statusPill(kind: 'spot' | 'futures', path: PricePath) {
  if (kind === 'spot') {
    const s = path.spot;
    if (s.final) return <span className="pc-state final">Final</span>;
    if (s.status === 'ACTIVE') return <span className="pc-state live">Provisional</span>;
    return <Lab map={STATUS} k={s.status} />;
  }
  const f = path.futures;
  if (f.status === 'CLOSED') return <span className="pc-state final">Closed</span>;
  if (f.status === 'ACTIVE' || f.status === 'PENDING')
    return <span className="pc-state live">Provisional</span>;
  return f.status ? <Lab map={FUT_STATUS} k={f.status} /> : null;
}

function toText(t: TimeToHigh): { text: string; title: string } {
  if (t.status !== 'AVAILABLE' || t.ms === null)
    return { text: '—', title: humanize(t.reason ?? 'unavailable') };
  return {
    text: durText(t.ms),
    title: `${relExact(t.ms)} after t = 0 (${fmtExact(t.evidenceAt)})${t.provisional ? ' · provisional' : ''}`,
  };
}

function spotOrder(s: SpotPath): { text: string; title: string } {
  if (!s.highest || !s.lowest) return { text: '—', title: 'no highest and lowest yet' };
  if (s.highest.tradeId === s.lowest.tradeId)
    return { text: '—', title: 'highest and lowest are the same trade: no move yet' };
  if (s.order === 'HIGH_FIRST')
    return { text: 'High first', title: 'by the two trades’ exact times' };
  if (s.order === 'LOW_FIRST')
    return { text: 'Low first', title: 'by the two trades’ exact times' };
  if (s.order === 'SAME_MS')
    return {
      text: 'Unresolved',
      title: 'highest and lowest in the same millisecond: order not known',
    };
  return { text: '—', title: 'not established' };
}

function futuresOrder(f: FuturesPath): { text: string; title: string } {
  if (!f.highest || !f.lowest) return { text: '—', title: 'no observed highest and lowest yet' };
  if (f.highest.at === f.lowest.at)
    return {
      text: '—',
      title: 'highest and lowest are the same observation: no move observed yet',
    };
  const hiFirst = Date.parse(f.highest.at) < Date.parse(f.lowest.at);
  return {
    text: hiFirst ? 'High observed first' : 'Low observed first',
    title:
      'the order of our observations (about one a minute); when the market reached them between two observations is not known',
  };
}

/** A minute's span after t = 0: "1 h 08 m–1 h 09 m", "23 m 10 s–24 m 10 s". */
const minuteSpanText = (fromOffsetMs: number) =>
  `${durText(fromOffsetMs)}–${durText(fromOffsetMs + MIN)}`;

function minuteOrder(mr: MinuteRange): { text: string; title: string } {
  if (mr.order === 'HIGH_MINUTE_FIRST')
    return { text: 'High minute first', title: 'by the minutes of the 1-minute high and low' };
  if (mr.order === 'LOW_MINUTE_FIRST')
    return { text: 'Low minute first', title: 'by the minutes of the 1-minute high and low' };
  if (mr.order === 'SAME_MINUTE')
    return {
      text: 'Same minute',
      title: 'the highest high and the lowest low are in one minute: their order is not known',
    };
  return { text: '—', title: 'no 1-minute high and low yet' };
}

function candlePill(mr: MinuteRange) {
  if (mr.status === 'COMPLETE') return <span className="pc-state final">Complete</span>;
  if (mr.status === 'INCOMPLETE') return <span className="pc-state gaps">With gaps</span>;
  if (mr.status === 'NO_DATA') return <span className="pc-state live">No trade yet</span>;
  return <span className="pc-state live">Provisional</span>;
}

const CANDLE_REASON_TEXT: Record<string, string> = {
  NOT_READ_YET: '1-minute candles not read yet (read every 5–15 minutes)',
  UNSUPPORTED: 'LBank’s V3 API does not know this contract: no 1-minute candles',
};

/**
 * The essentials, one row per source: Spot verified trades; Futures 1-minute traded-price candles
 * (minute-level high and low, no second, docs § 13d); Futures observed minute quotes (unchanged).
 */
function Summary({
  path,
  marks,
  pinned,
  pick,
}: {
  path: PricePath;
  marks: Mark[];
  pinned: string | null;
  pick: (id: string) => void;
}) {
  const start = path.window ? Date.parse(path.window.start) : 0;
  /** A stored value that selects its marker on the chart (when one is drawn for it). */
  const onChart = (id: string, node: ReactNode) => {
    const m = marks.find((x) => x.id === id);
    if (!m) return node;
    return (
      <button
        type="button"
        className={`pc-pick${pinned === id ? ' on' : ''}`}
        aria-pressed={pinned === id}
        title={`Show on the chart: ${markName(m.kind, m.venue === 'spot')} ${m.price}${m.minuteMs !== null ? ` in the minute ${fmtClock(iso(m.minuteMs))}–${fmtClock(iso(m.minuteMs + MIN))}` : ` at ${fmtExact(iso(m.t))}`}`}
        onClick={() => pick(id)}
      >
        {node}
      </button>
    );
  };
  const venue = (key: VenueKey, label: string, sub: string) => (
    <span role="cell" className="pc-venue">
      <span className={`pc-key ${key}`} aria-hidden="true" />
      {label}
      <span className="pc-venue-sub">{sub}</span>
    </span>
  );
  const missing = (cells: ReactNode, key: string, text: string) => (
    <div className="pc-sum-row" role="row" key={key}>
      {cells}
      <span role="cell" className="pc-sum-missing">
        {text}
      </span>
    </div>
  );
  const s = path.spot;
  const f = path.futures;
  const mr = f.minuteRange;
  const rows: ReactNode[] = [];

  // Spot: the verified trades (exact times).
  if (!s.available)
    rows.push(
      missing(
        venue('spot', 'Spot', 'verified trades'),
        'spot',
        SPOT_PATH_TEXT[s.reason ?? ''] ?? humanize(s.reason ?? 'no data'),
      ),
    );
  else {
    const hi = toText(s.timeToHigh);
    const lo = toText(s.timeToLow);
    const order = spotOrder(s);
    rows.push(
      <div className="pc-sum-row" role="row" key="spot">
        {venue('spot', 'Spot', 'verified trades')}
        <span role="cell" className="mono" title={s.reference ? fmtExact(s.reference.at) : ''}>
          {s.reference ? fmtPrice(s.reference.price) : 'pending'}
        </span>
        <span role="cell" title={hi.title}>
          {s.highest ? (
            <>
              {onChart('spot:high', <b className="pc-up">{fmtPct(s.highest.pct)}</b>)} {hi.text}
            </>
          ) : (
            '—'
          )}
        </span>
        <span role="cell" title={lo.title}>
          {s.lowest ? (
            <>
              {onChart('spot:low', <b className="pc-down">{fmtPct(s.lowest.pct)}</b>)} {lo.text}
            </>
          ) : (
            '—'
          )}
        </span>
        <span role="cell" title={order.title}>
          {order.text}
        </span>
        <span role="cell" title={s.dataThrough ? fmtExact(s.dataThrough) : ''}>
          {s.dataThrough ? fmtClock(s.dataThrough) : '—'} {statusPill('spot', path)}
        </span>
      </div>,
    );
  }

  if (!f.available)
    rows.push(
      missing(
        venue('futures', 'Futures', ''),
        'futures',
        FUTURES_PATH_TEXT[f.reason ?? ''] ?? humanize(f.reason ?? 'no data'),
      ),
    );
  else {
    // Futures: the 1-minute candles of the traded price (minute level).
    const refCell = (
      <span
        role="cell"
        className="mono"
        title={f.reference ? `first observed quote, received ${fmtExact(f.reference.at)}` : ''}
      >
        {f.reference ? fmtPrice(f.reference.price) : 'pending'}
      </span>
    );
    if (!mr)
      rows.push(
        missing(
          venue('futures', 'Futures', '1-min candles'),
          'candles',
          CANDLE_REASON_TEXT[f.candleReason ?? ''] ?? '1-minute candles not available',
        ),
      );
    else {
      const order = minuteOrder(mr);
      const ext = (x: MinuteRange['highest'], id: string, cls: string) =>
        x ? (
          <>
            {onChart(id, <b className={cls}>{fmtPct(x.pct)}</b>)}{' '}
            {minuteSpanText(x.minuteMs - start)}
          </>
        ) : (
          '—'
        );
      const extTitle = (x: MinuteRange['highest'], what: string) =>
        x
          ? `${what} ${x.price}, traded in the minute ${fmtClock(iso(x.minuteMs))}–${fmtClock(iso(x.minuteMs + MIN))} (${fmtExact(iso(x.minuteMs))}); the second is not known`
          : '';
      rows.push(
        <div className="pc-sum-row" role="row" key="candles">
          {venue('futures', 'Futures', '1-min candles')}
          {refCell}
          <span role="cell" title={extTitle(mr.highest, 'Highest 1-minute high')}>
            {ext(mr.highest, 'futures:mhigh', 'pc-up')}
          </span>
          <span role="cell" title={extTitle(mr.lowest, 'Lowest 1-minute low')}>
            {ext(mr.lowest, 'futures:mlow', 'pc-down')}
          </span>
          <span role="cell" title={order.title}>
            {order.text}
          </span>
          <span
            role="cell"
            title={`whole minutes from ${fmtExact(iso(mr.firstMinuteMs))} read through ${fmtExact(iso(mr.throughMs))}: ${mr.present} of ${mr.expected} stored${mr.missing ? `, ${mr.missing} without a bar` : ''}`}
          >
            {fmtClock(iso(mr.throughMs))} {candlePill(mr)}
          </span>
        </div>,
      );
    }
    // Futures: the observed quotes (once a minute; unchanged, rules lbank-futures-quote-1).
    const hi = toText(f.timeToHigh);
    const lo = toText(f.timeToLow);
    const order = futuresOrder(f);
    rows.push(
      <div className="pc-sum-row sub" role="row" key="quotes">
        {venue('futures', mr ? '' : 'Futures', 'minute quotes')}
        {mr ? <span role="cell" /> : refCell}
        <span role="cell" title={hi.title}>
          {f.highest ? (
            <>
              {onChart('futures:high', <b className="pc-up">{fmtPct(f.highest.pct)}</b>)} {hi.text}
            </>
          ) : (
            '—'
          )}
        </span>
        <span role="cell" title={lo.title}>
          {f.lowest ? (
            <>
              {onChart('futures:low', <b className="pc-down">{fmtPct(f.lowest.pct)}</b>)} {lo.text}
            </>
          ) : (
            '—'
          )}
        </span>
        <span role="cell" title={order.title}>
          {order.text}
        </span>
        <span role="cell" title={f.observedThrough ? fmtExact(f.observedThrough) : ''}>
          {f.observedThrough ? fmtClock(f.observedThrough) : '—'} {statusPill('futures', path)}
        </span>
      </div>,
    );
  }
  return (
    <div className="pc-summary" role="table" aria-label="Reference, high, low and order per source">
      <div className="pc-sum-row head" role="row">
        <span role="columnheader" />
        <span role="columnheader">Reference</span>
        <span role="columnheader">High · when</span>
        <span role="columnheader">Low · when</span>
        <span role="columnheader">Order</span>
        <span role="columnheader">Data through</span>
      </div>
      {rows}
    </div>
  );
}

/**
 * Record high / low milestones per venue (docs § 8c): the latest retained record high and low, the
 * whole retained sequence, and what limits it. Separate from the overall High / Low in the summary,
 * which stay the stored values.
 */
function Records({
  path,
  picked,
  show,
}: {
  path: PricePath;
  picked: string | null;
  show: (key: string, t: number) => void;
}) {
  const venues = [
    {
      key: 'spot' as const,
      title: 'Spot record milestones',
      v: path.spot.milestones,
      provisional: !path.spot.final,
    },
    {
      key: 'futures' as const,
      title: 'Futures observed sampled record milestones',
      v: path.futures.milestones,
      provisional: !path.futures.closed,
    },
  ];
  return (
    <details className="pc-recs" open>
      <summary>Record high / low milestones</summary>
      <p className="muted small">
        A record is a price strictly beyond every earlier one since the venue&apos;s reference
        (equal prices are not records; the running high and low are never reset). A run of records
        of one type keeps its last one; an opposite record starts the next entry. A review
        annotation only: the High / Low above stay the stored values.
      </p>
      <div className="pc-recs-grid">
        {venues.map(({ key, title, v, provisional }) => {
          const tagOf = (m: Milestone) => `${key}:${v.milestones.indexOf(m)}`;
          const latest = (m: Milestone | null, type: Milestone['type']) => {
            if (!m)
              return (
                <span className="muted">{`none (no ${recordName(v.basis, type).toLowerCase()})`}</span>
              );
            const k = tagOf(m);
            return (
              <button
                type="button"
                className={`pc-pick${picked === k ? ' on' : ''}`}
                aria-pressed={picked === k}
                onClick={() => show(k, Date.parse(m.at))}
                title={`Show ${recordTag(m, v.milestones.indexOf(m))} on the chart`}
              >
                <b className={type === 'HIGH' ? 'pc-up' : 'pc-down'}>{recordPct(m.pct)}</b>{' '}
                <span className="mono">{m.price}</span>
                {` · ${fmtExact(m.at)} · ${relExact(m.fromStartMs)}`}
              </button>
            );
          };
          const stop = stopText(v, fmtExact);
          const none = noRecordText(v, provisional);
          // With a stop, later records are not known: the latest ones are the latest known.
          const known = v.stop ? 'known ' : '';
          return (
            <section key={key} className={`pc-rec-venue ${key}`} aria-label={title}>
              <h4>
                <span className={`pc-key ${key}`} aria-hidden="true" />
                {title}{' '}
                <span className={`pc-state ${provisional ? 'live' : 'final'}`}>
                  {stateText(v, provisional)}
                </span>
              </h4>
              <p className="muted small">{BASIS_TEXT[v.basis]}</p>
              {v.status === 'UNAVAILABLE' ? (
                <p className="pc-sum-missing">{unavailableText(v)}</p>
              ) : (
                <>
                  <dl className="pc-rec-latest">
                    <dt>{`Latest ${known}${recordName(v.basis, 'HIGH').toLowerCase()}`}</dt>
                    <dd>{latest(v.latestHigh, 'HIGH')}</dd>
                    <dt>{`Latest ${known}${recordName(v.basis, 'LOW').toLowerCase()}`}</dt>
                    <dd>{latest(v.latestLow, 'LOW')}</dd>
                  </dl>
                  {none ? <p className="small pc-rec-none">{none}</p> : null}
                  {v.milestones.length ? (
                    <ol className="pc-rec-list">
                      {v.milestones.map((m, i) => {
                        const run = runText(m, fmtExact);
                        const k = `${key}:${i}`;
                        return (
                          <li key={k} className={picked === k ? 'on' : undefined}>
                            <button
                              type="button"
                              className={`pc-rec-chip ${m.type === 'HIGH' ? 'high' : 'low'}`}
                              aria-pressed={picked === k}
                              title="Show on the chart"
                              onClick={() => show(k, Date.parse(m.at))}
                            >
                              {recordTag(m, i)}
                            </button>{' '}
                            {`${m.type === 'HIGH' ? '▲' : '▼'} ${recordName(v.basis, m.type)} `}
                            <b className={m.type === 'HIGH' ? 'pc-up' : 'pc-down'}>
                              {recordPct(m.pct)}
                            </b>{' '}
                            <span className="mono">{m.price}</span>
                            {` · ${fmtExact(m.at)} (${relExact(m.fromStartMs)})`}
                            <span className="muted small">
                              {` · ${key === 'spot' ? 'trade' : 'poll'} ${m.evidenceId}`}
                              {m.sameInstant ? ' · shares its instant' : ''}
                              {run ? ` · ${run}` : ''}
                            </span>
                          </li>
                        );
                      })}
                    </ol>
                  ) : null}
                  <p className="muted small">
                    {`${v.records} record${v.records === 1 ? '' : 's'} found, ${v.milestones.length} kept after merging runs${v.reference ? `; reference ${v.reference.price}` : ''}${v.knownThrough ? `; evidence through ${fmtExact(v.knownThrough)}` : ''}.`}
                  </p>
                  {stop ? <p className="pc-rec-stop small">{stop}</p> : null}
                </>
              )}
            </section>
          );
        })}
      </div>
    </details>
  );
}

function Methodology({
  path,
  view,
  spot,
  futures,
}: {
  path: PricePath;
  view: View;
  spot: Series | null;
  futures: Series | null;
}) {
  const [open, setOpen] = useState(false);
  const s = path.spot;
  const f = path.futures;
  const start = Date.parse(path.window!.start);
  const both = (iso: string | null | undefined) => (iso ? `${fmtExact(iso)} · UTC ${iso}` : '—');
  const kinds = s.line?.kinds ?? '';
  const n = (c: string) => [...kinds].filter((k) => k === c).length;
  const rows: Array<{ t: number; venue: string; price: string; what: string }> = [];
  if (open) {
    for (const [venue, sr] of [
      ['Spot', spot],
      ['Futures', futures],
    ] as const) {
      const r = sr ? visibleRange(sr, view.from, view.to) : null;
      if (!sr || !r) continue;
      for (let i = r[0]; i <= r[1]; i++) {
        const t = sr.t[i]!;
        if (t < view.from || t > view.to) continue;
        const k = sr.kind[i]!;
        rows.push({
          t,
          venue,
          price: sr.s[i]!,
          what:
            venue === 'Spot'
              ? k === 'R'
                ? `reference trade ${s.reference?.tradeId ?? ''}`
                : k === 'V'
                  ? `last verified trade of the minute, at ${clockExact(sr.extra[i]!, false)}`
                  : k === 'C'
                    ? 'candle close (minute end)'
                    : 'no trade in the minute (unchanged)'
              : k === 'K'
                ? 'Futures 1-minute candle close (minute end, backfill)'
                : `observed quote · request sent ${clockExact(sr.extra[i]!, false)} · ${QUOTE_SOURCE_SHORT[SRC[k] ?? 'TICK'] ?? k}`,
        });
      }
    }
    rows.sort((a, b) => a.t - b.t);
  }
  const LIMIT = 400;
  return (
    <details className="pc-method" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>Data and methodology</summary>
      <div className="pc-method-body small">
        <h4>Exact times ({tz()} and UTC)</h4>
        <ul>
          <li>{`Window start (t = 0, Review Queue published): ${both(path.window?.start)}`}</li>
          <li>{`Window end (start + 168 h, exclusive): ${both(path.window?.end)}`}</li>
          {s.reference ? (
            <li>{`Spot reference trade ${s.reference.tradeId}: ${both(s.reference.at)} at ${s.reference.price}`}</li>
          ) : null}
          {s.highest ? (
            <li>{`Spot highest verified trade ${s.highest.tradeId}: ${both(s.highest.at)} at ${s.highest.price} (${fmtPct(s.highest.pct)})`}</li>
          ) : null}
          {s.lowest ? (
            <li>{`Spot lowest verified trade ${s.lowest.tradeId}: ${both(s.lowest.at)} at ${s.lowest.price} (${fmtPct(s.lowest.pct)})`}</li>
          ) : null}
          <li>{`Spot data through (1-minute candles, exclusive): ${both(s.dataThrough)}`}</li>
          {f.reference ? (
            <li>{`Futures first observed quote (request ${f.reference.pollId}): sent ${both(f.reference.sentAt)}, received ${both(f.reference.at)} at ${f.reference.price}`}</li>
          ) : null}
          {f.highest ? (
            <li>{`Futures highest observed: received ${both(f.highest.at)} at ${f.highest.price} (${fmtPct(f.highest.pct)})`}</li>
          ) : null}
          {f.lowest ? (
            <li>{`Futures lowest observed: received ${both(f.lowest.at)} at ${f.lowest.price} (${fmtPct(f.lowest.pct)})`}</li>
          ) : null}
          <li>{`Futures observed through (our latest response): ${both(f.observedThrough)}`}</li>
          {f.minuteRange?.highest ? (
            <li>{`Futures highest 1-minute high: ${f.minuteRange.highest.price} (${fmtPct(f.minuteRange.highest.pct)}) in the minute from ${both(iso(f.minuteRange.highest.minuteMs))}; the second is not known`}</li>
          ) : null}
          {f.minuteRange?.lowest ? (
            <li>{`Futures lowest 1-minute low: ${f.minuteRange.lowest.price} (${fmtPct(f.minuteRange.lowest.pct)}) in the minute from ${both(iso(f.minuteRange.lowest.minuteMs))}; the second is not known`}</li>
          ) : null}
          {f.minuteRange ? (
            <li>{`Futures 1-minute candles read through (exclusive): ${both(iso(f.minuteRange.throughMs))}`}</li>
          ) : null}
        </ul>
        <h4>What is drawn</h4>
        <ul>
          <li>
            Spot line: one point per completed minute, at the minute’s end. Where the minute’s
            trades were read and verified it is the price of its last verified trade; otherwise
            LBank’s 1-minute candle close (on the production data of 2026-12-01 the close equalled
            the last verified trade in 8 503 of 8 515 verified minutes; in the other 12 the candle
            had missed the minute’s final trade). A minute without trades repeats the previous
            price. Points begin at the reference trade; minutes before the first trade after t = 0
            are not drawn. A line only connects points: no price inside a minute and no order of
            trades is shown.
          </li>
          <li>
            Spot ● reference, ▲ highest and ▼ lowest: the stored verified trades, each a dot at its
            exact trade time and price (rules {s.rulesVersion}); a candle does not order its trades.
            An extreme is one trade inside a minute while the line plots the minute’s close, so a
            high usually stands above the line and a low below it.
          </li>
          <li>
            The line above each chart names what it reads. “Hovered minute close” and “Hovered
            observed quote” are the plotted point nearest the crosshair, with that point’s own time
            and its % against the venue’s reference (exact, like the stored percentages); “Latest …”
            is the newest point. Pointing at a marker, Tab-focusing it, clicking or tapping it, or
            clicking a % in the summary reads the stored value instead (▲ / ▼ / ●, its price, the
            stored %, its exact time and its time after t = 0), which is what the summary shows.
            After it comes the hovered minute’s own 1-minute candle high and low (a band across that
            minute on the chart): detail only, never an extreme by itself.
          </li>
          <li>
            Futures: each eligible observed quote (LBank’s lastPrice in the response to a request
            sent at or after t = 0, at our receipt time), about one a minute; the dashed line only
            connects observations (prices between two observations are not known). ● is the first
            observed quote after t = 0, △ ▽ the highest and lowest observed (rules{' '}
            {f.rulesVersion ?? '—'}; ▲ ▼ when there are no 1-minute candles yet).
          </li>
          <li>
            Futures ▲ ▼ (a bar across one minute): the highest high and lowest low of LBank’s
            1-minute candles of this contract’s traded price (V3 kline, type market; rules{' '}
            {f.minuteRange?.rulesVersion ?? 'lbank-futures-candle-1'}), against the first observed
            quote. Verified on 2026-12-01: their highs, lows and closes were the contract’s own
            executions, and every stored observed quote lies inside its minute’s candle; mark and
            index candles are never used. Only whole minutes inside the window count (the start
            minute’s candle holds trades from before t = 0, the end minute’s trades after it). A
            candle opens at the previous close, so in the window’s first traded minute a high or low
            equal to that open is replaced by the minute’s close. Only the minute is known, never
            the second; a high and low in one minute have no known order. A minute without a stored
            candle is a gap and the values are then “at least” as far out.
          </li>
          <li>
            Red: no data (a minute without a candle; a whole minute without a Futures observation).
            Grey: after the venue’s data-through. Long ranges draw each pixel’s first, lowest,
            highest and last point, so no extreme or gap is dropped; markers are always exact.
          </li>
          <li>
            Observed prices, not executions: no order, fill, slippage, fee, leverage or profit.
          </li>
        </ul>
        <h4>Coverage</h4>
        <ul>
          <li>{`Spot ${s.pair ?? '—'}: ${n('V') + n('C') + n('Q')} minute points (${n('V')} last verified trade, ${n('C')} candle close, ${n('Q')} no trade); ${n('M')} minutes without a candle${s.gaps.length ? `: ${s.gaps.map((g) => `${clockExact(g.from, true)}–${fmtClock(iso(g.to))} ${GAP_TEXT[g.state] ?? humanize(g.state)}`).join('; ')}` : ''}`}</li>
          <li>{`Futures ${f.contract ?? '—'}: ${f.points?.t.length ?? 0} observed quotes; ${f.gaps.length} span(s) with a whole minute without an observation${f.gaps.length ? `, longest ${durText(Math.max(...f.gaps.map((g) => g.to - g.from)))}` : ''}`}</li>
          {f.minuteRange ? (
            <li>{`Futures 1-minute candles: ${f.minuteRange.present} of ${f.minuteRange.expected} whole minutes stored (${f.minuteRange.traded} with trades)${f.minuteRange.missing ? `; ${f.minuteRange.missing} without a candle: ${f.minuteRange.gaps.map((g) => `${clockExact(g.from, true)}–${fmtClock(iso(g.to))}`).join('; ')}` : ''}`}</li>
          ) : (
            <li>{`Futures 1-minute candles: ${CANDLE_REASON_TEXT[f.candleReason ?? ''] ?? 'none'}`}</li>
          )}
        </ul>
        <h4>{`Plotted values in view (${relTick(view.from - start)} → ${relTick(view.to - start)})`}</h4>
        {open ? (
          rows.length > LIMIT ? (
            <p className="muted">{`${rows.length.toLocaleString('en-US')} points in view: zoom in to list them (at most ${LIMIT}).`}</p>
          ) : (
            <div className="table-wrap pc-table-wrap">
              <table className="pc-table">
                <thead>
                  <tr>
                    <th>{`Time (${zoneOffset(start)})`}</th>
                    <th>After t = 0</th>
                    <th>Venue</th>
                    <th className="num">Price</th>
                    <th>What</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r, i) => (
                    <tr key={`${r.venue}${r.t}${i}`}>
                      <td className="mono">{clockExact(r.t, true)}</td>
                      <td>{relExact(r.t - start)}</td>
                      <td>{r.venue}</td>
                      <td className="num mono">{r.price}</td>
                      <td>{r.what}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        ) : null}
      </div>
    </details>
  );
}

// ── The dialog body ──────────────────────────────────────────────────────────────────────────

function domainOf(p: Pick<PricePath, 'available'> | null): View | null {
  if (!p?.available) return null;
  const from = Date.parse(p.available.from);
  const to = Math.max(Date.parse(p.available.to), from + MIN_SPAN);
  return { from, to };
}

/**
 * `legacy`: a backfilled legacy event (GET /api/legacy-observations/:id/path): whole path each
 * time, no later-signal markers (those are of the live observations only).
 */
function ChartView({ row, legacy = false }: { row: ObservationRow; legacy?: boolean }) {
  const base = legacy ? 'legacy-observations' : 'observations';
  const [path, setPath] = useState<PricePath | null>(null);
  const [error, setError] = useState('');
  const held = useRef<PricePath | null>(null);
  const busy = useRef<Promise<void> | null>(null);
  const again = useRef(false);

  const load = useCallback(async () => {
    if (busy.current) {
      again.current = true;
      return;
    }
    const run = async () => {
      const cur = held.current;
      const q = new URLSearchParams();
      if (cur) {
        q.set('unless', cur.sig);
        q.set('have', haveOf(cur));
      }
      const res = await api<PricePath | PricePathUnchanged>(
        legacy
          ? `${base}/${row.id}/path`
          : `${base}/${row.id}/path${cur ? `?${q.toString()}` : ''}`,
      );
      if ('unchanged' in res) return;
      let next = res;
      if (res.delta) {
        const holds =
          cur &&
          res.delta.spotFrom === (cur.spot.line?.kinds.length ?? 0) &&
          res.delta.futuresFrom === (cur.futures.points?.t.length ?? 0) &&
          res.delta.candlesFrom === (cur.futures.candles?.kinds.length ?? 0);
        next = holds ? appendTail(cur, res) : await api<PricePath>(`${base}/${row.id}/path`);
      }
      held.current = next;
      setPath(next);
      setError('');
    };
    try {
      busy.current = run();
      await busy.current;
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      busy.current = null;
      if (again.current) {
        again.current = false;
        void load();
      }
    }
  }, [row.id, base, legacy]);

  // Later signals of the coin: re-read on the same change notices (a new publication or a reference
  // becoming available), independent of either venue's price data. Only the newest request's answer
  // for this event is kept, so a slow older answer never overwrites it.
  const [sigs, setSigs] = useState<SubsequentSignals | null>(null);
  const [sigError, setSigError] = useState('');
  const sigSeq = useRef(0);
  const loadSignals = useCallback(async () => {
    const mine = ++sigSeq.current;
    if (legacy) return;
    try {
      const s = await api<SubsequentSignals>(`observations/${row.id}/subsequent`);
      if (mine !== sigSeq.current || s.base.observationId !== row.id) return;
      setSigs(s);
      setSigError('');
    } catch (e) {
      if (mine === sigSeq.current) setSigError(errorMessage(e));
    }
  }, [row.id, legacy]);

  useEffect(() => {
    void load();
    void loadSignals();
    // The observation page checks for new values every 15 s and tells open dialogs.
    return onObservationChange(() => {
      void load();
      void loadSignals();
    });
  }, [load, loadSignals]);
  useEffect(
    () => () => {
      sigSeq.current += 1; // answers arriving after the dialog changed event are dropped
    },
    [],
  );
  const signals = useMemo(() => sigs?.signals ?? [], [sigs]);
  const [sigFocus, setSigFocus] = useState<SigFocus | null>(null);
  const openSignal = useCallback((s: SubsequentSignal, to: 'detail' | 'chart') => {
    if (to === 'chart') openObservationChart(s.row);
    else openObservationDetail(s.row);
  }, []);

  const spot = useMemo(() => (path ? spotSeries(path) : null), [path]);
  const futures = useMemo(() => (path ? futuresSeries(path) : null), [path]);
  const aFrom = path?.available?.from ?? null;
  const aTo = path?.available?.to ?? null;
  // The navigable range reaches the latest later signal too (always inside the window), so a signal
  // published after the latest stored price stays at its own time instead of being cut off.
  const lastSignal = signals.length ? Math.max(...signals.map(signalMs)) : null;
  const domain = useMemo(() => {
    const d = aFrom && aTo ? domainOf({ available: { from: aFrom, to: aTo } }) : null;
    return d && lastSignal !== null && lastSignal > d.to ? { from: d.from, to: lastSignal } : d;
  }, [aFrom, aTo, lastSignal]);
  const [view, setViewState] = useState<View | null>(null);
  const [hover, setHover] = useState<Hover | null>(null);
  const [pinned, setPinned] = useState<string | null>(null);
  const [recPick, setRecPick] = useState<string | null>(null);
  const marks = useMemo(
    () =>
      path
        ? [
            ...spotMarks(path.spot),
            ...futuresMarks(path.futures, path.window ? Date.parse(path.window.start) : 0),
          ]
        : [],
    [path],
  );
  // Following: the view's right edge is at the latest data, so new data scrolls it along.
  const follow = useRef(true);
  const prevTo = useRef<number | null>(null);
  const domainRef = useRef(domain);
  domainRef.current = domain;
  const updateView = useCallback((fn: (v: View) => View) => {
    setViewState((prev) => {
      if (!prev) return prev;
      const next = fn(prev);
      const d = domainRef.current;
      // A user at the right edge keeps following new data; anywhere else the view stays put.
      if (d) follow.current = next.to >= d.to - Math.max(1000, (next.to - next.from) * 0.005);
      return next;
    });
  }, []);
  const setView = useCallback((v: View) => updateView(() => v), [updateView]);
  // Selects a marker (from the plot, its off-view chip or the summary) and brings it into view.
  const pick = useCallback(
    (id: string) => {
      const m = marks.find((x) => x.id === id);
      const d = domainRef.current;
      if (!m || !d) return;
      setPinned(id);
      setHover(null);
      updateView((v) =>
        m.t >= v.from && m.t <= v.to
          ? v
          : clamp(m.t - (v.to - v.from) / 2, m.t + (v.to - v.from) / 2, d),
      );
    },
    [marks, updateView],
  );
  const dFrom = domain?.from ?? null;
  const dTo = domain?.to ?? null;
  useEffect(() => {
    if (dFrom === null || dTo === null) return;
    setViewState((v) => {
      const whole = { from: dFrom, to: dTo };
      if (!v) return whole;
      const before = prevTo.current;
      if (follow.current && before !== null) {
        if (v.from <= dFrom + 1) return whole;
        const shift = dTo - v.to;
        return { from: Math.max(dFrom, v.from + shift), to: dTo };
      }
      const span = Math.min(v.to - v.from, dTo - dFrom);
      const from = Math.max(dFrom, Math.min(v.from, dTo - span));
      return { from, to: from + span };
    });
    prevTo.current = dTo;
  }, [dFrom, dTo]);

  if (error && !path) return <p className="form-error">{`Price path: ${error}`}</p>;
  if (!path) return <p className="muted small">Loading the price path…</p>;
  if (!path.window || !domain || !view)
    return (
      <p className="muted">
        The window start (the Review Queue publication) is not proven yet, so there is no t = 0 to
        draw from.
      </p>
    );
  const start = Date.parse(path.window.start);
  const end = Date.parse(path.window.end);
  const now = Date.parse(path.now);
  const day = Math.min(7, Math.floor((Math.min(now, end) - start) / 86_400_000) + 1);
  const isWhole = view.from <= domain.from + 1 && view.to >= domain.to - 1;
  const center = (view.from + view.to) / 2;
  const cross = hover?.t ?? marks.find((m) => m.id === pinned)?.t ?? null;
  const zoom = (factor: number) => {
    const at = cross ?? center;
    updateView((v) => clamp(at - (at - v.from) * factor, at + (v.to - at) * factor, domain));
  };
  const pan = (frac: number) =>
    updateView((v) => {
      const ms = (v.to - v.from) * frac;
      return clamp(v.from + ms, v.to + ms, domain);
    });
  const rebuilt = legacy ? path.futures.reconstructedReference : null;
  return (
    <div className="pc">
      {legacy ? (
        <p className="pc-backfill small">
          <b>LBank backfill (rebuilt after the fact)</b>
          {
            ' · Spot from LBank 1-minute candles and verified trades (rules lbank-spot-obs-2-backfill); Futures from 1-minute MARKET candles only (no observed quotes exist for these events)'
          }
          {rebuilt
            ? ` · reconstructed Futures reference ${rebuilt.price} = OPEN of the ${fmtClock(rebuilt.at)} candle (the minute containing the start)`
            : ' · no reconstructed Futures reference'}
        </p>
      ) : null}
      <div className="pc-head">
        <span className="pc-coin">
          <Stars n={row.stars} /> <b>{row.symbol}</b> <span className="muted">{row.name}</span>
        </span>
        <span
          className="muted small"
          title={`${fmtExact(path.window.start)} · UTC ${path.window.start}`}
        >
          {`window start ${clockExact(start, true)} (${tz()})`}
        </span>
        <span className="muted small">
          {path.windowOpen ? `day ${day} of 7 · live` : 'window complete'}
        </span>
      </div>
      <Summary path={path} marks={marks} pinned={pinned} pick={pick} />
      {path.spot.available || path.futures.available || signals.length ? (
        <div className="pc-toolbar">
          <button
            type="button"
            className={`btn small${isWhole ? ' on' : ''}`}
            onClick={() => setView(domain)}
            aria-pressed={isWhole}
          >
            Fit whole window
          </button>
          <span className="pc-tools" role="group" aria-label="Zoom and pan">
            <button
              type="button"
              className="btn small"
              onClick={() => zoom(1 / ZOOM_IN)}
              aria-label="Zoom out"
              title="Zoom out (−)"
            >
              −
            </button>
            <button
              type="button"
              className="btn small"
              onClick={() => zoom(ZOOM_IN)}
              aria-label="Zoom in"
              title="Zoom in (+)"
            >
              +
            </button>
            <button
              type="button"
              className="btn small"
              onClick={() => pan(-0.4)}
              aria-label="Pan left"
              title="Earlier (Shift + ←)"
            >
              ‹
            </button>
            <button
              type="button"
              className="btn small"
              onClick={() => pan(0.4)}
              aria-label="Pan right"
              title="Later (Shift + →)"
            >
              ›
            </button>
          </span>
          <span className="muted small pc-hint">
            {`${relTick(view.from - start)} → ${relTick(view.to - start)} · scroll or pinch to zoom, drag to pan`}
          </span>
        </div>
      ) : null}
      <SignalBar
        row={row}
        data={sigs}
        error={sigError}
        start={start}
        focus={sigFocus}
        pickSignal={(s) => {
          const t = signalMs(s);
          setSigFocus({ id: s.observationId, pinned: true });
          updateView((v) =>
            t >= v.from && t <= v.to
              ? v
              : clamp(t - (v.to - v.from) / 2, t + (v.to - v.from) / 2, domain),
          );
        }}
      />
      {path.spot.available || path.futures.available || signals.length ? (
        <Stage
          path={path}
          spot={spot}
          futures={futures}
          marks={marks}
          view={view}
          domain={domain}
          updateView={updateView}
          hover={hover}
          setHover={setHover}
          pinned={pinned}
          setPinned={setPinned}
          pick={pick}
          cross={cross}
          signals={signals}
          sigFocus={sigFocus}
          setSigFocus={setSigFocus}
          openSignal={openSignal}
          recPick={recPick}
          setRecPick={setRecPick}
        />
      ) : (
        <p className="pc-missing">Neither venue has a stored price after t = 0 for this event.</p>
      )}
      {path.spot.available !== path.futures.available ? (
        <p className="pc-missing small">
          {path.spot.available
            ? `Futures: ${FUTURES_PATH_TEXT[path.futures.reason ?? ''] ?? humanize(path.futures.reason ?? 'no data')}`
            : `Spot: ${SPOT_PATH_TEXT[path.spot.reason ?? ''] ?? humanize(path.spot.reason ?? 'no data')}`}
        </p>
      ) : null}
      {error ? <p className="form-error small">{`Refresh failed: ${error}`}</p> : null}
      <Records
        path={path}
        picked={recPick}
        show={(key, t) => {
          setRecPick(key);
          updateView((v) =>
            t >= v.from && t <= v.to
              ? v
              : clamp(t - (v.to - v.from) / 2, t + (v.to - v.from) / 2, domain),
          );
        }}
      />
      <Methodology path={path} view={view} spot={spot} futures={futures} />
    </div>
  );
}

function clamp(from: number, to: number, domain: View): View {
  const span = Math.max(MIN_SPAN, Math.min(to - from, domain.to - domain.from));
  let a = from + (to - from - span) / 2;
  a = Math.max(domain.from, Math.min(a, domain.to - span));
  return { from: a, to: a + span };
}

/**
 * The legend of the signal markers and one chip per later signal (also the way to a signal outside
 * the view): what the dashed lines are, how many, and the events not placed yet.
 */
function SignalBar({
  row,
  data,
  error,
  start,
  focus,
  pickSignal,
}: {
  row: ObservationRow;
  data: SubsequentSignals | null;
  error: string;
  start: number;
  focus: SigFocus | null;
  pickSignal: (s: SubsequentSignal) => void;
}) {
  if (error && !data) return <p className="form-error small">{`Later signals: ${error}`}</p>;
  if (!data) return null;
  const n = data.signals.length;
  const unplaced = data.unplaced.length;
  return (
    <div className="pc-signals" role="group" aria-label="Later published signals of this coin">
      <svg className="pc-signal-key" width="22" height="16" aria-hidden="true">
        <line className="pc-signal-line" x1="4" x2="4" y1="1" y2="16" />
        <path className="pc-signal-flag" d="M4 1 h14 l-4 5 l4 5 h-14 Z" />
      </svg>
      <span className="small">
        {n
          ? `${n} later published signal${n === 1 ? '' : 's'} of ${row.symbol} (CMC id ${row.cmcId}) in this window: dashed lines at each signal's publication, in both charts. Point at or tap a flag for its own references; click it (or tap twice) to open its Details.`
          : `No later published signal of ${row.symbol} (CMC id ${row.cmcId}) in this window.`}
      </span>
      {data.signals.map((s) => (
        <button
          key={s.observationId}
          type="button"
          className={`pc-off pc-signal-chip${focus?.id === s.observationId ? ' on' : ''}`}
          title={`${s.stars}★ published ${fmtExact(s.publishedAt)} (UTC ${s.publishedAt}): show it`}
          onClick={() => pickSignal(s)}
        >
          {`⚑ ${s.stars}★ ${relTick(signalMs(s) - start)}`}
        </button>
      ))}
      {unplaced ? (
        <span className="muted small">
          {`${unplaced} later event${unplaced === 1 ? '' : 's'} of this coin without a proven publication time yet: not placed until it is.`}
        </span>
      ) : null}
    </div>
  );
}

/** A backfilled legacy event's chart (LBank backfill, rebuilt after the fact). */
export const openLegacyChart = (r: ObservationRow) =>
  void infoDialog(
    `${r.symbol} ${r.stars}★ · price path · LBank backfill (rebuilt after the fact)`,
    <ChartView key={`bf-${r.id}`} row={r} legacy />,
    { xl: true },
  );

export const openObservationChart = (r: ObservationRow) =>
  // Keyed by the event: opening another event's chart in this dialog starts from nothing of this one.
  void infoDialog(`${r.symbol} ${r.stars}★ · price path`, <ChartView key={r.id} row={r} />, {
    xl: true,
  });
