// LBank Spot and Futures price paths of one observation (GET /api/observations/:id/path): two
// hand-drawn SVG charts on one time axis from the window start (t = 0), each venue on its own price
// scale and against its own reference. Every price and percentage arrives from the server as an
// exact string; this file only places them on screen and rounds for display. The charts reload when
// this event's values change (the Details dialog reloads with the page's change check) and keep
// their previous render, dimmed, while another range loads.
import {
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useEffect,
  useMemo,
  useState,
} from 'react';

import { ChartBox, niceTicks, useSvgId } from '../../components/charts';
import { Lab } from '../../components/ui';
import { api, errorMessage } from '../../lib/api';
import { humanize } from '../../lib/constants';
import { fmtClock, fmtExact, fmtPct, fmtPrice, fmtTime, tz } from '../../lib/format';

import {
  FUTURES_PATH_TEXT,
  FUT_STATUS,
  GAP_TEXT,
  ORDER,
  QUOTE_SOURCE_SHORT,
  SPOT_PATH_TEXT,
  STATUS,
} from './labels';
import type {
  FuturesPath,
  FuturesPathBucket,
  FuturesPathPoint,
  ObservationDetail,
  PricePath as PathData,
  PathRange,
  SpotPath,
  SpotPathTrade,
} from './types';

const MIN = 60_000;
const RANGES: ReadonlyArray<readonly [PathRange, string]> = [
  ['15m', '15 min'],
  ['1h', '1 h'],
  ['24h', '24 h'],
  ['all', 'Whole window'],
];
const RANGE_KEY = 'obs.pathRange';

// Per-viewer convenience only: a blocked storage falls back to the first hour.
function readRange(): PathRange {
  try {
    const v = localStorage.getItem(RANGE_KEY);
    return RANGES.find(([k]) => k === v)?.[0] ?? '1h';
  } catch {
    return '1h';
  }
}
function writeRange(v: PathRange) {
  try {
    localStorage.setItem(RANGE_KEY, v);
  } catch {
    // storage unavailable: the choice lasts for this dialog only
  }
}

// ── Time and price text ───────────────────────────────────────────────────────────────────────

const iso = (ms: number) => new Date(ms).toISOString();
const pad2 = (n: number) => String(n).padStart(2, '0');

/** Axis label, time after t = 0: "t = 0", "+5 min", "+1 h 30", "+2 d 4 h". */
function relTick(ms: number): string {
  if (ms <= 0) return 't = 0';
  const m = Math.round(ms / MIN);
  if (m < 60) return `+${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `+${h} h ${pad2(m % 60)}` : `+${h} h`;
  return h % 24 ? `+${Math.floor(h / 24)} d ${h % 24} h` : `+${Math.floor(h / 24)} d`;
}

/** Exact time after t = 0: "+0.410 s", "+4 min 23.118 s", "+2 h 13 min 05.004 s", "+3 d 04 h 12 min". */
function relExact(ms: number): string {
  const sign = ms < 0 ? '−' : '+';
  const v = Math.abs(ms);
  if (v < MIN) return `${sign}${(v / 1000).toFixed(3)} s`;
  const d = Math.floor(v / 86_400_000);
  const h = Math.floor(v / 3_600_000) % 24;
  const m = Math.floor(v / MIN) % 60;
  const s = ((v % MIN) / 1000).toFixed(3).padStart(6, '0');
  if (d) return `${sign}${d} d ${pad2(h)} h ${pad2(m)} min`;
  if (h) return `${sign}${h} h ${pad2(m)} min ${s} s`;
  return `${sign}${m} min ${s} s`;
}

/** The display zone's UTC offset at an instant: "UTC+03:30". */
function zoneOffset(ms: number): string {
  const s = fmtExact(iso(ms));
  return s.endsWith('Z') ? 'UTC' : `UTC${s.slice(-6)}`;
}

/** Decimals needed to write every multiple of `step` exactly (axis ticks). */
function stepDecimals(step: number): number {
  let dp = 0;
  while (dp < 12 && Math.abs(Math.round(step * 10 ** dp) - step * 10 ** dp) > 1e-6) dp++;
  return dp;
}
const tickText = (v: number, dp: number) =>
  v.toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });

/** % change against a reference, for display only (the stored extremes' % come from the server). */
function vsRef(price: string, ref: string | null | undefined): string {
  if (!ref) return '';
  const r = Number(ref);
  return r > 0 ? `${fmtPct((Number(price) / r - 1) * 100)} vs reference` : '';
}

// ── Geometry ──────────────────────────────────────────────────────────────────────────────────

interface Frame {
  w: number;
  h: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
  from: number;
  to: number;
  lo: number;
  hi: number;
}
const fx = (f: Frame, t: number) =>
  f.left + ((t - f.from) / (f.to - f.from)) * (f.w - f.left - f.right);
const fy = (f: Frame, p: number) =>
  f.top + (1 - (p - f.lo) / (f.hi - f.lo)) * (f.h - f.top - f.bottom);
const ft = (f: Frame, x: number) =>
  f.from + ((x - f.left) / (f.w - f.left - f.right)) * (f.to - f.from);

function priceRange(values: number[]): [number, number] | null {
  let lo = Infinity;
  let hi = -Infinity;
  for (const v of values)
    if (Number.isFinite(v)) {
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
  if (lo > hi) return null;
  const pad = hi > lo ? (hi - lo) * 0.12 : Math.abs(hi) * 0.004 || 1e-9;
  return [lo - pad, hi + pad];
}

const TIME_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 180, 360, 720, 1440, 2880].map((m) => m * MIN);
function timeTicks(from: number, to: number, plotW: number): number[] {
  const most = Math.max(2, Math.floor(plotW / 86));
  const step = TIME_STEPS.find((s) => (to - from) / s <= most) ?? 2880 * MIN;
  const out: number[] = [];
  for (let t = from; t <= to + 1; t += step) out.push(t);
  return out;
}

function makeFrame(w: number, from: number, to: number, range: [number, number]): Frame {
  const narrow = w < 520;
  const yTicks = niceTicks(range[0], range[1], narrow ? 4 : 5);
  const dp = stepDecimals((yTicks[1] ?? 0) - (yTicks[0] ?? 0) || range[1] - range[0]);
  const longest = Math.max(...yTicks.map((v) => tickText(v, dp).length), 4);
  return {
    w,
    h: narrow ? 200 : 236,
    left: Math.min(96, 12 + longest * 6.6),
    right: narrow ? 10 : 16,
    top: 18,
    bottom: 36,
    from,
    to,
    lo: range[0],
    hi: range[1],
  };
}

// ── Readouts (crosshair tooltip and table) ───────────────────────────────────────────────────

interface Readout {
  /** The value, shown first (a price, or a candle's OHLC). */
  value?: string;
  title: string;
  /** A point's own exact time: a trade, or our receipt of an observed quote. */
  at?: number;
  /** A range's exact bounds: a candle, an interval, a gap. */
  span?: [number, number];
  lines: string[];
}

function nearest<T>(items: readonly T[], at: (x: T) => number, t: number): T | null {
  let lo = 0;
  let hi = items.length - 1;
  if (hi < 0) return null;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (at(items[mid]!) < t) lo = mid + 1;
    else hi = mid;
  }
  const a = items[lo]!;
  const b = lo > 0 ? items[lo - 1]! : null;
  return b && Math.abs(at(b) - t) <= Math.abs(at(a) - t) ? b : a;
}

const clockRange = (t: number, u: number) => `${fmtClock(iso(t))}–${fmtClock(iso(u))}`;

function spotReadout(p: PathData, s: SpotPath, f: Frame, t: number): Readout {
  const now = Date.parse(p.now);
  const start = Date.parse(p.window!.start);
  const through = s.dataThrough ? Date.parse(s.dataThrough) : null;
  const ref = s.reference?.price;
  if (p.windowOpen && t >= now)
    return { title: 'Not reached yet', lines: ['The window is still running.'] };
  if (through !== null && t >= through)
    return {
      title: 'Not fetched yet',
      lines: [`Spot data through ${fmtExact(s.dataThrough)}.`],
    };
  const trade = s.trades ? nearest(s.trades, (x) => x.t, t) : null;
  if (trade && Math.abs(fx(f, trade.t) - fx(f, t)) <= 6)
    return {
      value: trade.p,
      title: 'verified trade',
      at: trade.t,
      lines: [[`quantity ${trade.q}`, vsRef(trade.p, ref)].filter(Boolean).join(' · ')],
    };
  const gap = s.gaps.find((g) => g.from <= t && t < g.to);
  const b = s.buckets.find((x) => x.t <= t && t < x.u);
  if (b && b.n > 0 && b.o && b.h && b.l && b.c) {
    const one = b.u - b.t <= MIN;
    return {
      value: `O ${b.o} · H ${b.h} · L ${b.l} · C ${b.c}`,
      title: one
        ? '1-minute candle'
        : `${Math.round((b.u - b.t) / MIN)}-minute range of 1-minute candles`,
      span: [b.t, b.u],
      lines: [
        [`volume ${b.v ?? '0'}`, vsRef(b.c, ref).replace('vs reference', '(close) vs reference')]
          .filter(Boolean)
          .join(' · '),
        one
          ? b.traded
            ? 'High and low bound the minute’s trades; their order inside the minute is not known from the candle.'
            : 'No trade in this minute: LBank repeats the previous close.'
          : `${b.n} candles, ${b.traded} with trades${b.missing ? `, ${b.missing} minutes without a candle` : ''}; the order inside the interval is not shown.`,
      ],
    };
  }
  if (b && (b.quiet || b.tradesOnly) && !b.n)
    return {
      title: b.tradesOnly ? 'Minute of the first trade after t = 0' : 'Quiet minute, not drawn',
      span: [b.t, b.u],
      lines: [
        b.tradesOnly
          ? 'Shown by its verified trades: its candle opens at a price from before t = 0.'
          : 'No trade yet after t = 0: the candle only repeats a price from before t = 0.',
      ],
    };
  if (gap)
    return {
      title: 'No candle stored',
      span: [gap.from, gap.to],
      lines: [GAP_TEXT[gap.state] ?? humanize(gap.state)],
    };
  if (t < Math.ceil(start / MIN) * MIN)
    return {
      title: 'Start minute',
      span: [Math.floor(start / MIN) * MIN, Math.ceil(start / MIN) * MIN],
      lines: [
        'The window starts inside this minute and its candle also holds trades from before t = 0, so only its verified trades at or after t = 0 are shown.',
      ],
    };
  return { title: 'Nothing stored here', lines: [] };
}

function futuresReadout(p: PathData, fu: FuturesPath, f: Frame, t: number): Readout {
  const now = Date.parse(p.now);
  const ref = fu.reference?.price;
  const gap = fu.gaps.find((g) => g.from <= t && t <= g.to);
  if (p.windowOpen && t >= now)
    return { title: 'Not reached yet', lines: ['The window is still running.'] };
  if (fu.points) {
    const x = nearest(fu.points, (o) => o.t, t);
    if (x && Math.abs(fx(f, x.t) - fx(f, t)) <= 8)
      return {
        value: x.p,
        title:
          fu.reference?.pollId === x.poll
            ? 'first observed quote (the reference), received'
            : 'observed quote, received',
        at: x.t,
        lines: [
          `request sent ${fmtExact(iso(x.s)).slice(11)} by the ${QUOTE_SOURCE_SHORT[x.src] ?? humanize(x.src)}`,
          vsRef(x.p, ref).replace('vs reference', 'vs the first observed quote'),
        ].filter(Boolean),
      };
    if (gap)
      return {
        title: gap.trailing ? 'No observation since' : 'No observation',
        span: [gap.from, gap.to],
        lines: ['The price in this span is not known.'],
      };
    const before = [...fu.points].reverse().find((o) => o.t <= t);
    const after = fu.points.find((o) => o.t > t);
    if (before && after)
      return {
        title: 'Between two observations',
        span: [before.t, after.t],
        lines: [
          `${before.p} → ${after.p}`,
          'The price in between is not known: the dashed line only connects the observations.',
        ],
      };
  } else if (fu.buckets) {
    const b = fu.buckets.find((x) => x.t <= t && t < x.u);
    if (b)
      return {
        value: `${b.lo.p} – ${b.hi.p}`,
        title: `${b.n} observed quotes`,
        span: [b.t, b.u],
        lines: [
          `highest received ${fmtClock(iso(b.hi.t))} · lowest received ${fmtClock(iso(b.lo.t))}`,
          `first ${b.first.p} · last ${b.last.p}`,
          'About one observation a minute: a move between two observations can be missed.',
        ],
      };
    if (gap)
      return {
        title: 'No observation',
        span: [gap.from, gap.to],
        lines: ['The price in this span is not known.'],
      };
  }
  const through = fu.observedThrough ? Date.parse(fu.observedThrough) : null;
  if (through !== null && t > through)
    return {
      title: 'Not observed yet',
      lines: [`Futures observed through ${fmtExact(fu.observedThrough)}.`],
    };
  return { title: 'No observation here', lines: [] };
}

/** "2026-12-01 13:41:00.000 – 13:42:00.000 (UTC+03:30)". */
function spanLine(a: number, b: number): string {
  const x = fmtExact(iso(a));
  const y = fmtExact(iso(b));
  return `${x.slice(0, 23).replace('T', ' ')} – ${x.slice(0, 10) === y.slice(0, 10) ? y.slice(11, 23) : y.slice(0, 23).replace('T', ' ')} (${zoneOffset(a)})`;
}

// ── The plot shell: axes, t = 0, data-through, crosshair, tooltip ────────────────────────────

interface PlotProps {
  label: string;
  frame: Frame;
  path: PathData;
  through: number | null;
  throughLabel: string;
  hover: number | null;
  onHover: (t: number | null) => void;
  stops: readonly number[];
  readout: (t: number) => Readout;
  layers: ReactNode;
  markers: ReactNode;
}

function Plot({
  label,
  frame: f,
  path,
  through,
  throughLabel,
  hover,
  onHover,
  stops,
  readout,
  layers,
  markers,
}: PlotProps) {
  const clip = useSvgId('ppclip');
  const start = Date.parse(path.window!.start);
  const end = Date.parse(path.window!.end);
  const now = Date.parse(path.now);
  const plotW = f.w - f.left - f.right;
  const yTicks = niceTicks(f.lo, f.hi, f.w < 520 ? 4 : 5);
  const dp = stepDecimals((yTicks[1] ?? 0) - (yTicks[0] ?? 0) || f.hi - f.lo);
  const xTicks = timeTicks(f.from, f.to, plotW);
  const bottomY = f.h - f.bottom;
  const pendingFrom = through !== null ? Math.max(f.from, through) : f.from;
  const pendingTo = path.windowOpen ? Math.min(f.to, now) : Math.min(f.to, end);
  const snap = (t: number) => {
    const s = nearest(stops, (x) => x, t);
    return s !== null && Math.abs(fx(f, s) - fx(f, t)) <= 24 ? s : t;
  };
  const move = (e: PointerEvent<SVGRectElement>) => {
    const box = e.currentTarget.ownerSVGElement!.getBoundingClientRect();
    const t = ft(f, e.clientX - box.left);
    onHover(snap(Math.min(f.to, Math.max(f.from, t))));
  };
  const key = (e: KeyboardEvent<SVGSVGElement>) => {
    if (!stops.length) return;
    let next: number | null | undefined;
    if (e.key === 'ArrowRight')
      next = hover === null ? stops[0] : (stops.find((s) => s > hover) ?? stops.at(-1));
    else if (e.key === 'ArrowLeft')
      next =
        hover === null ? stops.at(-1) : ([...stops].reverse().find((s) => s < hover) ?? stops[0]);
    else if (e.key === 'Home') next = stops[0];
    else if (e.key === 'End') next = stops.at(-1);
    else if (e.key === 'Escape') next = null;
    else return;
    e.preventDefault();
    onHover(next ?? null);
  };
  const r = hover !== null ? readout(hover) : null;
  const hx = hover !== null ? fx(f, hover) : 0;
  const flip = hx > f.w - 250;
  return (
    <div className="pp-plot">
      <svg
        className="chart pp-svg"
        width={f.w}
        height={f.h}
        viewBox={`0 0 ${f.w} ${f.h}`}
        role="img"
        aria-label={label}
        tabIndex={0}
        onKeyDown={key}
        onBlur={() => onHover(null)}
      >
        <defs>
          <clipPath id={clip}>
            <rect x={f.left} y={f.top} width={plotW} height={bottomY - f.top} />
          </clipPath>
        </defs>
        {yTicks.map((v) => (
          <g key={`y${v}`}>
            <line
              className="grid-line"
              x1={f.left}
              x2={f.w - f.right}
              y1={fy(f, v)}
              y2={fy(f, v)}
            />
            <text className="tick pp-tick" x={f.left - 6} y={fy(f, v) + 3.5} textAnchor="end">
              {tickText(v, dp)}
            </text>
          </g>
        ))}
        {xTicks.map((t) => (
          <g key={`x${t}`}>
            <line className="grid-line" x1={fx(f, t)} x2={fx(f, t)} y1={f.top} y2={bottomY} />
            <text className="tick pp-tick" x={fx(f, t)} y={bottomY + 14} textAnchor="middle">
              {relTick(t - start)}
            </text>
            <text
              className="tick pp-tick pp-clock"
              x={fx(f, t)}
              y={bottomY + 27}
              textAnchor="middle"
            >
              {f.to - f.from > 2 * 86_400_000 ? fmtTime(iso(t)) : fmtClock(iso(t))}
            </text>
          </g>
        ))}
        <line className="axis-line" x1={f.left} x2={f.w - f.right} y1={bottomY} y2={bottomY} />
        <g clipPath={`url(#${clip})`}>
          {pendingTo > pendingFrom ? (
            <rect
              className="pp-pending"
              x={fx(f, pendingFrom)}
              y={f.top}
              width={fx(f, pendingTo) - fx(f, pendingFrom)}
              height={bottomY - f.top}
            />
          ) : null}
          {layers}
        </g>
        {through !== null && through > f.from && through < f.to ? (
          <g>
            <line
              className="pp-through"
              x1={fx(f, through)}
              x2={fx(f, through)}
              y1={f.top}
              y2={bottomY}
            />
            <text
              className="pp-note halo"
              x={fx(f, through) + (fx(f, through) > f.w - 120 ? -4 : 4)}
              y={bottomY - 5}
              textAnchor={fx(f, through) > f.w - 120 ? 'end' : 'start'}
            >
              {throughLabel}
            </text>
          </g>
        ) : null}
        {end <= f.to ? (
          <g>
            <line className="pp-zero" x1={fx(f, end)} x2={fx(f, end)} y1={f.top - 4} y2={bottomY} />
            <text className="pp-note" x={fx(f, end) - 4} y={f.top - 6} textAnchor="end">
              window end (168 h)
            </text>
          </g>
        ) : null}
        <line className="pp-zero" x1={fx(f, start)} x2={fx(f, start)} y1={f.top - 4} y2={bottomY} />
        <text className="pp-note strong" x={fx(f, start) + 4} y={f.top - 6}>
          t = 0
        </text>
        {markers}
        {hover !== null ? (
          <line className="pp-cross" x1={hx} x2={hx} y1={f.top} y2={bottomY} />
        ) : null}
        <rect
          className="pp-hit"
          x={f.left}
          y={f.top}
          width={plotW}
          height={bottomY - f.top}
          onPointerMove={move}
          onPointerDown={move}
          onPointerLeave={(e) => e.pointerType === 'mouse' && onHover(null)}
        />
      </svg>
      {r ? (
        <div
          className={`pp-tip${flip ? ' flip' : ''}`}
          style={{ left: flip ? hx - 12 : hx + 12, top: f.top }}
          role="status"
        >
          <span className="pp-tip-head">
            {r.value ? <b className="mono">{r.value}</b> : null}
            <span>{r.title}</span>
          </span>
          {r.at !== undefined ? (
            <>
              <span className="mono">{fmtExact(iso(r.at)).replace('T', ' ')}</span>
              <span className="mono muted">{`${relExact(r.at - start)} after t = 0 · UTC ${iso(r.at).slice(11)}`}</span>
            </>
          ) : r.span ? (
            <>
              <span className="mono">{spanLine(r.span[0], r.span[1])}</span>
              <span className="mono muted">{`from ${relExact(r.span[0] - start)} after t = 0 · UTC ${iso(r.span[0]).slice(11)}`}</span>
            </>
          ) : hover !== null ? (
            <span className="mono muted">{`${relExact(hover - start)} after t = 0 · ${fmtExact(iso(hover)).replace('T', ' ')}`}</span>
          ) : null}
          {r.lines.map((l) => (
            <span key={l}>{l}</span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

// ── Markers ───────────────────────────────────────────────────────────────────────────────────

type MarkKind = 'ref' | 'high' | 'low';
interface Mark {
  kind: MarkKind;
  t: number;
  price: string;
  label: string;
}

function Markers({ f, marks }: { f: Frame; marks: Mark[] }) {
  return (
    <g>
      {marks
        .filter((m) => m.t >= f.from && m.t <= f.to)
        .map((m) => {
          const x = fx(f, m.t);
          const y = fy(f, Number(m.price));
          const right = x > f.w - 110;
          const shape =
            m.kind === 'ref' ? (
              <circle className="pp-mark ref" cx={x} cy={y} r={5} />
            ) : m.kind === 'high' ? (
              <path
                className="pp-mark"
                d={`M${x} ${y - 6} L${x + 5.5} ${y + 3.5} L${x - 5.5} ${y + 3.5} Z`}
              />
            ) : (
              <path
                className="pp-mark"
                d={`M${x} ${y + 6} L${x + 5.5} ${y - 3.5} L${x - 5.5} ${y - 3.5} Z`}
              />
            );
          return (
            <g key={m.kind}>
              {shape}
              <text
                className="pp-mark-label"
                x={x + (right ? -9 : 9)}
                y={m.kind === 'high' ? y - 6 : m.kind === 'low' ? y + 13 : y + 4}
                textAnchor={right ? 'end' : 'start'}
              >
                {m.label}
              </text>
            </g>
          );
        })}
    </g>
  );
}

// ── Venue charts ──────────────────────────────────────────────────────────────────────────────

const num = (v: string | null | undefined) => (v === null || v === undefined ? NaN : Number(v));

function spotLayers(s: SpotPath, f: Frame): ReactNode {
  const bottomY = f.h - f.bottom;
  const ref = s.reference;
  return (
    <>
      {s.gaps.map((g) => (
        <rect
          key={`g${g.from}`}
          className="pp-gap"
          x={fx(f, g.from)}
          y={f.top}
          width={Math.max(1, fx(f, g.to) - fx(f, g.from))}
          height={bottomY - f.top}
        />
      ))}
      {ref ? (
        <line
          className="pp-ref-line"
          x1={fx(f, Date.parse(ref.at))}
          x2={f.w - f.right}
          y1={fy(f, Number(ref.price))}
          y2={fy(f, Number(ref.price))}
        />
      ) : null}
      {s.buckets.map((b) => {
        const x0 = fx(f, b.t);
        const x1 = fx(f, b.u);
        const cx = (x0 + x1) / 2;
        if (!b.n || !b.h || !b.l) {
          if (b.u - b.t > MIN || !(b.quiet || b.tradesOnly)) return null;
          return (
            <line
              key={b.t}
              className="pp-quiet"
              x1={x0 + 1}
              x2={Math.max(x0 + 2, x1 - 1)}
              y1={bottomY - 3}
              y2={bottomY - 3}
            />
          );
        }
        const [o, h, l, c] = [num(b.o), num(b.h), num(b.l), num(b.c)];
        const tone = !b.traded ? 'quiet' : c > o ? 'up' : c < o ? 'down' : 'flat';
        const bw = Math.min(9, Math.max(1.5, (x1 - x0) * 0.62));
        return (
          <g key={b.t} className={`pp-candle ${tone}`}>
            <line x1={cx} x2={cx} y1={fy(f, h)} y2={Math.max(fy(f, l), fy(f, h) + 1)} />
            {x1 - x0 >= 3 ? (
              <rect
                x={cx - bw / 2}
                width={bw}
                y={Math.min(fy(f, o), fy(f, c))}
                height={Math.max(1, Math.abs(fy(f, o) - fy(f, c)))}
              />
            ) : null}
          </g>
        );
      })}
      {s.beyond.map((x) => {
        const b = s.buckets.find((k) => k.t === x.t);
        if (!b) return null;
        const y = fy(f, num(x.side === 'HIGH' ? b.h : b.l));
        return (
          <circle
            key={`${x.t}${x.side}`}
            className="pp-beyond"
            cx={(fx(f, b.t) + fx(f, b.u)) / 2}
            cy={y}
            r={4}
          />
        );
      })}
      {(s.trades ?? []).map((t) => (
        <circle key={t.id} className="pp-trade" cx={fx(f, t.t)} cy={fy(f, Number(t.p))} r={1.9} />
      ))}
    </>
  );
}

function futuresLayers(fu: FuturesPath, f: Frame): ReactNode {
  const bottomY = f.h - f.bottom;
  const ref = fu.reference;
  const broken = (a: number, b: number) => Math.floor(b / MIN) - Math.floor(a / MIN) >= 2;
  const line = (pts: Array<{ t: number; p: string }>) => {
    let d = '';
    pts.forEach((x, i) => {
      const cmd = i === 0 || broken(pts[i - 1]!.t, x.t) ? 'M' : 'L';
      d += `${cmd}${fx(f, x.t).toFixed(1)} ${fy(f, Number(x.p)).toFixed(1)}`;
    });
    return d;
  };
  return (
    <>
      {fu.gaps.map((g) => (
        <rect
          key={`g${g.from}`}
          className={`pp-gap${g.trailing ? ' trailing' : ''}`}
          x={fx(f, g.from)}
          y={f.top}
          width={Math.max(1, fx(f, g.to) - fx(f, g.from))}
          height={bottomY - f.top}
        />
      ))}
      {ref ? (
        <line
          className="pp-ref-line"
          x1={fx(f, Date.parse(ref.observedAt))}
          x2={f.w - f.right}
          y1={fy(f, Number(ref.price))}
          y2={fy(f, Number(ref.price))}
        />
      ) : null}
      {fu.points ? (
        <>
          <path className="pp-link" d={line(fu.points)} />
          {fu.points.map((x) => (
            <circle
              key={x.poll}
              className="pp-obs"
              cx={fx(f, x.t)}
              cy={fy(f, Number(x.p))}
              r={2.4}
            />
          ))}
        </>
      ) : null}
      {fu.buckets ? (
        <>
          <path className="pp-link" d={line(fu.buckets.map((b) => b.last))} />
          {fu.buckets.map((b) => {
            const cx = (fx(f, b.t) + fx(f, b.u)) / 2;
            return (
              <line
                key={b.t}
                className="pp-obs-range"
                x1={cx}
                x2={cx}
                y1={fy(f, Number(b.hi.p))}
                y2={Math.max(fy(f, Number(b.lo.p)), fy(f, Number(b.hi.p)) + 1.5)}
              />
            );
          })}
        </>
      ) : null}
    </>
  );
}

interface ChartArgs {
  path: PathData;
  width: number;
  hover: number | null;
  onHover: (t: number | null) => void;
}

function SpotChart({ path, width, hover, onHover }: ChartArgs) {
  const s = path.spot;
  const from = Date.parse(path.domain!.from);
  const to = Date.parse(path.domain!.to);
  const marks = useMemo<Mark[]>(() => {
    const out: Mark[] = [];
    if (s.reference)
      out.push({
        kind: 'ref',
        t: Date.parse(s.reference.at),
        price: s.reference.price,
        label: 'reference',
      });
    const same = s.highest && s.lowest && s.highest.tradeId === s.lowest.tradeId;
    if (s.highest && !same && s.highest.tradeId !== s.reference?.tradeId)
      out.push({
        kind: 'high',
        t: Date.parse(s.highest.at),
        price: s.highest.price,
        label: `high ${fmtPct(s.highest.pct)}`,
      });
    if (s.lowest && !same && s.lowest.tradeId !== s.reference?.tradeId)
      out.push({
        kind: 'low',
        t: Date.parse(s.lowest.at),
        price: s.lowest.price,
        label: `low ${fmtPct(s.lowest.pct)}`,
      });
    return out;
  }, [s]);
  const frame = useMemo(() => {
    const values: number[] = [];
    for (const b of s.buckets) if (b.n && b.h && b.l) values.push(Number(b.h), Number(b.l));
    for (const t of s.trades ?? []) values.push(Number(t.p));
    for (const m of marks) if (m.t >= from && m.t <= to) values.push(Number(m.price));
    if (s.reference && Date.parse(s.reference.at) <= to) values.push(Number(s.reference.price));
    const r = priceRange(values);
    return r ? makeFrame(width, from, to, r) : null;
  }, [s, marks, width, from, to]);
  const layers = useMemo(() => (frame ? spotLayers(s, frame) : null), [s, frame]);
  const stops = useMemo(
    () =>
      [...s.buckets.map((b) => (b.t + b.u) / 2), ...(s.trades ?? []).map((t) => t.t)].sort(
        (a, b) => a - b,
      ),
    [s],
  );
  if (!frame)
    return (
      <p className="pp-empty small">
        No Spot price after t = 0 in this range yet (see the chips above for where the first trade
        is).
      </p>
    );
  return (
    <Plot
      label={`LBank Spot price path from t = 0: ${marks.map((m) => `${m.label} ${m.price}`).join(', ')}`}
      frame={frame}
      path={path}
      through={s.dataThrough ? Date.parse(s.dataThrough) : null}
      throughLabel="data through"
      hover={hover}
      onHover={onHover}
      stops={stops}
      readout={(t) => spotReadout(path, s, frame, t)}
      layers={layers}
      markers={<Markers f={frame} marks={marks} />}
    />
  );
}

function FuturesChart({ path, width, hover, onHover }: ChartArgs) {
  const fu = path.futures;
  const from = Date.parse(path.domain!.from);
  const to = Date.parse(path.domain!.to);
  const marks = useMemo<Mark[]>(() => {
    const out: Mark[] = [];
    if (fu.reference)
      out.push({
        kind: 'ref',
        t: Date.parse(fu.reference.observedAt),
        price: fu.reference.price,
        label: 'first quote',
      });
    const same = fu.highest && fu.lowest && fu.highest.observedAt === fu.lowest.observedAt;
    if (fu.highest && !same && fu.highest.observedAt !== fu.reference?.observedAt)
      out.push({
        kind: 'high',
        t: Date.parse(fu.highest.observedAt),
        price: fu.highest.price,
        label: `high ${fmtPct(fu.highest.pct)}`,
      });
    if (fu.lowest && !same && fu.lowest.observedAt !== fu.reference?.observedAt)
      out.push({
        kind: 'low',
        t: Date.parse(fu.lowest.observedAt),
        price: fu.lowest.price,
        label: `low ${fmtPct(fu.lowest.pct)}`,
      });
    return out;
  }, [fu]);
  const frame = useMemo(() => {
    const values: number[] = [];
    for (const x of fu.points ?? []) values.push(Number(x.p));
    for (const b of fu.buckets ?? []) values.push(Number(b.hi.p), Number(b.lo.p));
    for (const m of marks) if (m.t >= from && m.t <= to) values.push(Number(m.price));
    const r = priceRange(values);
    return r ? makeFrame(width, from, to, r) : null;
  }, [fu, marks, width, from, to]);
  const layers = useMemo(() => (frame ? futuresLayers(fu, frame) : null), [fu, frame]);
  const stops = useMemo(
    () => (fu.points ? fu.points.map((x) => x.t) : (fu.buckets ?? []).map((b) => (b.t + b.u) / 2)),
    [fu],
  );
  if (!frame)
    return <p className="pp-empty small">No Futures observation after t = 0 in this range yet.</p>;
  return (
    <Plot
      label={`LBank Futures observed quotes from t = 0: ${marks.map((m) => `${m.label} ${m.price}`).join(', ')}`}
      frame={frame}
      path={path}
      through={fu.observedThrough ? Date.parse(fu.observedThrough) : null}
      throughLabel="observed through"
      hover={hover}
      onHover={onHover}
      stops={stops}
      readout={(t) => futuresReadout(path, fu, frame, t)}
      layers={layers}
      markers={<Markers f={frame} marks={marks} />}
    />
  );
}

// ── Venue headers, chips and tables ──────────────────────────────────────────────────────────

/** A marker's place relative to the charted range. */
function where(path: PathData, at: string): string {
  const start = Date.parse(path.window!.start);
  const t = Date.parse(at);
  const out = t > Date.parse(path.domain!.to) ? ' — after this range' : '';
  return `${relExact(t - start)}${out}`;
}

function spotOrderText(s: SpotPath): string {
  if (!s.highest || !s.lowest) return '';
  if (s.highest.tradeId === s.lowest.tradeId)
    return 'Highest and lowest are the same trade: no move after the reference yet.';
  return s.order ? `Order: ${ORDER[s.order] ?? humanize(s.order)}.` : '';
}

function futuresOrderText(fu: FuturesPath): string {
  if (!fu.highest || !fu.lowest) return '';
  if (fu.highest.observedAt === fu.lowest.observedAt)
    return 'Highest and lowest are the same observation: no move observed yet.';
  const hiFirst = Date.parse(fu.highest.observedAt) < Date.parse(fu.lowest.observedAt);
  return `Observed ${hiFirst ? 'the highest before the lowest' : 'the lowest before the highest'}; when the market reached them between two observations is not known.`;
}

function SpotTable({ s, start }: { s: SpotPath; start: number }) {
  const rows: Array<{ t: number; cells: ReactNode[] }> = [
    ...s.buckets.map((b) => ({
      t: b.t,
      cells: [
        `${clockRange(b.t, b.u)}`,
        relTick(b.t - start),
        b.n
          ? `candle${b.u - b.t > MIN ? `s ×${b.n}` : ''}`
          : b.tradesOnly
            ? 'first trade minute (trades)'
            : b.quiet
              ? 'quiet, not drawn'
              : 'no candle',
        b.o ?? '—',
        b.h ?? '—',
        b.l ?? '—',
        b.c ?? '—',
        b.v ?? '—',
      ],
    })),
    ...(s.trades ?? []).map((x: SpotPathTrade) => ({
      t: x.t,
      cells: [
        fmtExact(iso(x.t)).slice(11, 23),
        relExact(x.t - start),
        'verified trade',
        '',
        x.p,
        '',
        '',
        x.q,
      ],
    })),
  ].sort((a, b) => a.t - b.t);
  return (
    <div className="table-wrap pp-table-wrap">
      <table className="pp-table">
        <thead>
          <tr>
            {[
              `Time (${tz()})`,
              'After t = 0',
              'Kind',
              'Open',
              'High / price',
              'Low',
              'Close',
              'Volume / qty',
            ].map((h) => (
              <th key={h}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={`${r.t}-${i}`}>
              {r.cells.map((c, j) => (
                <td key={j} className={j >= 3 ? 'num mono' : undefined}>
                  {c}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function FuturesTable({ fu, start }: { fu: FuturesPath; start: number }) {
  return (
    <div className="table-wrap pp-table-wrap">
      <table className="pp-table">
        {fu.points ? (
          <>
            <thead>
              <tr>
                {[
                  `Received (${tz()})`,
                  'After t = 0',
                  'Observed price',
                  'Request sent',
                  'Sent by',
                ].map((h) => (
                  <th key={h}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {fu.points.map((x: FuturesPathPoint) => (
                <tr key={x.poll}>
                  <td>{fmtExact(iso(x.t)).slice(11, 23)}</td>
                  <td>{relExact(x.t - start)}</td>
                  <td className="num mono">{x.p}</td>
                  <td>{fmtExact(iso(x.s)).slice(11, 23)}</td>
                  <td>{QUOTE_SOURCE_SHORT[x.src] ?? humanize(x.src)}</td>
                </tr>
              ))}
            </tbody>
          </>
        ) : (
          <>
            <thead>
              <tr>
                {[
                  `Interval (${tz()})`,
                  'After t = 0',
                  'Observations',
                  'First',
                  'Highest',
                  'Lowest',
                  'Last',
                ].map((h) => (
                  <th key={h}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {(fu.buckets ?? []).map((b: FuturesPathBucket) => (
                <tr key={b.t}>
                  <td>{clockRange(b.t, b.u)}</td>
                  <td>{relTick(b.t - start)}</td>
                  <td className="num">{b.n}</td>
                  <td className="num mono">{b.first.p}</td>
                  <td className="num mono">{b.hi.p}</td>
                  <td className="num mono">{b.lo.p}</td>
                  <td className="num mono">{b.last.p}</td>
                </tr>
              ))}
            </tbody>
          </>
        )}
      </table>
    </div>
  );
}

function TableToggle({ children }: { children: () => ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="pp-tablebox" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="small">Table of the plotted values</summary>
      {open ? children() : null}
    </details>
  );
}

function Chip({ shape, children }: { shape: '●' | '▲' | '▼' | ''; children: ReactNode }) {
  return (
    <span className="pp-chip">
      {shape ? (
        <span className="pp-chip-key" aria-hidden="true">
          {shape}
        </span>
      ) : null}
      {children}
    </span>
  );
}

function SpotVenue({ path, hover, onHover }: Omit<ChartArgs, 'width'>) {
  const s = path.spot;
  const start = Date.parse(path.window!.start);
  return (
    <section className="pp-venue" aria-label="LBank Spot price path">
      <header className="pp-venue-head">
        <div>
          <b>LBank Spot</b>
          <span className="muted small">{` ${s.pair ?? 'no pair'} · verified trades (${s.rulesVersion})`}</span>
        </div>
        <div className="pp-venue-state">
          {s.final || s.status === 'ACTIVE' ? (
            <span className={`obs-final${s.final ? ' on' : ''}`}>
              {s.final ? 'Final' : 'Provisional'}
            </span>
          ) : null}
          <Lab map={STATUS} k={s.status} />
          <span className="muted small">{`data through ${s.dataThrough ? fmtExact(s.dataThrough) : '—'}`}</span>
        </div>
      </header>
      {s.available ? (
        <>
          <div className="pp-chips small">
            <Chip shape="●">
              {s.reference
                ? `Reference ${fmtPrice(s.reference.price)} · first verified trade at ${where(path, s.reference.at)}${s.reference.delayed ? ' · delayed' : ''}`
                : `Reference ${humanize(s.referenceStatus).toLowerCase()}: no trade at or after t = 0 verified yet`}
            </Chip>
            {s.highest ? (
              <Chip shape="▲">{`Highest ${fmtPct(s.highest.pct)} · ${fmtPrice(s.highest.price)} at ${where(path, s.highest.at)}`}</Chip>
            ) : null}
            {s.lowest ? (
              <Chip shape="▼">{`Lowest ${fmtPct(s.lowest.pct)} · ${fmtPrice(s.lowest.price)} at ${where(path, s.lowest.at)}`}</Chip>
            ) : null}
            {spotOrderText(s) ? <Chip shape="">{spotOrderText(s)}</Chip> : null}
          </div>
          <ChartBox className="chart-box pp-box">
            {(w) => <SpotChart path={path} width={w} hover={hover} onHover={onHover} />}
          </ChartBox>
          <p className="muted small">
            {path.bucketMs === MIN
              ? `1-minute LBank candles from ${s.drawFrom ? fmtClock(s.drawFrom) : '—'} (the minute after the first trade after t = 0); dots: verified trades with exact times${s.trades === null && s.tradesInRange !== null ? ` — ${s.tradesInRange.toLocaleString('en-US')} in this range, too many to list: choose a shorter range` : ''}.`
              : `${Math.round(path.bucketMs / MIN)}-minute ranges of the 1-minute candles; verified trades are listed in the 15-minute and 1-hour ranges.`}
            {s.extremesProven
              ? ' Highest and lowest proven for the whole window.'
              : ' Highest and lowest so far (provisional until the window is over and verified).'}
            {s.beyond.length
              ? ' A ringed candle reaches beyond the verified highest or lowest: its minute’s trades are still being checked.'
              : ''}
          </p>
          <TableToggle>{() => <SpotTable s={s} start={start} />}</TableToggle>
        </>
      ) : (
        <p className="pp-empty small">
          {SPOT_PATH_TEXT[s.reason ?? ''] ?? humanize(s.reason ?? 'unavailable')}
        </p>
      )}
    </section>
  );
}

function FuturesVenue({ path, hover, onHover }: Omit<ChartArgs, 'width'>) {
  const fu = path.futures;
  const start = Date.parse(path.window!.start);
  return (
    <section className="pp-venue" aria-label="LBank Futures observed quotes">
      <header className="pp-venue-head">
        <div>
          <b>LBank Futures</b>
          <span className="muted small">{` ${fu.contract ?? 'no contract'} · ${fu.method === 'LEGACY_TURNOVER_BRACKET' ? 'old method' : 'observed quotes'} (${fu.rulesVersion ?? '—'})`}</span>
        </div>
        <div className="pp-venue-state">
          {fu.status === 'CLOSED' || fu.status === 'ACTIVE' || fu.status === 'PENDING' ? (
            <span className={`obs-final${fu.status === 'CLOSED' ? ' on' : ''}`}>
              {fu.status === 'CLOSED' ? 'Closed' : 'Provisional'}
            </span>
          ) : null}
          {fu.status ? <Lab map={FUT_STATUS} k={fu.status} /> : null}
          <span className="muted small">{`observed through ${fu.observedThrough ? fmtExact(fu.observedThrough) : '—'}`}</span>
        </div>
      </header>
      {fu.available ? (
        <>
          <div className="pp-chips small">
            <Chip shape="●">
              {fu.reference
                ? `First observed quote ${fmtPrice(fu.reference.price)} · received ${where(path, fu.reference.observedAt)} (an observed API price, not a trade or a fill)`
                : 'First observed quote pending'}
            </Chip>
            {fu.highest ? (
              <Chip shape="▲">{`Highest observed ${fmtPct(fu.highest.pct)} · ${fmtPrice(fu.highest.price)} at ${where(path, fu.highest.observedAt)}`}</Chip>
            ) : null}
            {fu.lowest ? (
              <Chip shape="▼">{`Lowest observed ${fmtPct(fu.lowest.pct)} · ${fmtPrice(fu.lowest.price)} at ${where(path, fu.lowest.observedAt)}`}</Chip>
            ) : null}
            {futuresOrderText(fu) ? <Chip shape="">{futuresOrderText(fu)}</Chip> : null}
          </div>
          <ChartBox className="chart-box pp-box">
            {(w) => <FuturesChart path={path} width={w} hover={hover} onHover={onHover} />}
          </ChartBox>
          <p className="muted small">
            {path.bucketMs === MIN
              ? `Dots: every observed quote (lastPrice at our response time, about one a minute; ${fu.observations.toLocaleString('en-US')} in the window so far). The dashed line only connects them: the price between two observations is not known.`
              : `Each bar: the range of the quotes observed in a ${Math.round(path.bucketMs / MIN)}-minute interval; the dashed line joins each interval’s last observation.`}
            {fu.gaps.length ? ' Red wash: at least one whole minute without an observation.' : ''}
          </p>
          <TableToggle>{() => <FuturesTable fu={fu} start={start} />}</TableToggle>
        </>
      ) : (
        <p className="pp-empty small">
          {FUTURES_PATH_TEXT[fu.reason ?? ''] ?? humanize(fu.reason ?? 'unavailable')}
        </p>
      )}
    </section>
  );
}

// ── The section ──────────────────────────────────────────────────────────────────────────────

/** Changes whenever a displayed value of this event changes (then the path is read again). */
function valuesKey(d: ObservationDetail): string {
  const f = d.futuresSampled;
  return [
    d.status,
    d.freshness.dataThrough,
    d.reference.at,
    d.highest?.at,
    d.highest?.price,
    d.lowest?.at,
    d.lowest?.price,
    f?.status,
    f?.observedThrough,
    f?.quote?.observedAt,
    f?.highest?.observedAt,
    f?.highest?.price,
    f?.lowest?.observedAt,
    f?.lowest?.price,
  ].join('|');
}

export function PricePath({ d }: { d: ObservationDetail }) {
  const [range, setRange] = useState<PathRange>(readRange);
  const [data, setData] = useState<PathData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [hover, setHover] = useState<number | null>(null);
  const start = d.window?.start ?? null;
  const key = valuesKey(d);
  useEffect(() => {
    if (!start) return undefined;
    let live = true;
    setLoading(true);
    api<PathData>(`observations/${d.id}/path?range=${range}`).then(
      (p) => {
        if (!live) return;
        setData(p);
        setError('');
        setLoading(false);
      },
      (e: unknown) => {
        if (!live) return;
        setError(errorMessage(e));
        setLoading(false);
      },
    );
    return () => {
      live = false;
    };
  }, [d.id, start, range, key]);
  if (!start)
    return (
      <p className="muted small">
        The window start (the Review Queue publication) is not proven yet, so there is no t = 0 to
        draw from. The charts appear once it is.
      </p>
    );
  const p = data && data.window ? data : null;
  const startMs = Date.parse(start);
  const now = p ? Date.parse(p.now) : Date.now();
  const elapsed = p ? Math.min(Date.parse(p.window!.end), now) - startMs : 0;
  return (
    <div className={`pp${loading && p ? ' loading' : ''}`}>
      <div className="pp-bar">
        <span className="muted small">From t = 0:</span>
        <div className="seg" role="group" aria-label="Time range from t = 0">
          {RANGES.map(([v, text]) => (
            <button
              key={v}
              type="button"
              aria-pressed={range === v}
              onClick={() => {
                setRange(v);
                writeRange(v);
                setHover(null);
              }}
            >
              {text}
            </button>
          ))}
        </div>
        <span className="muted small">
          {p
            ? p.windowOpen
              ? `Window running: ${relTick(Math.max(MIN, elapsed)).slice(1)} of 168 h · values provisional, charts follow new data`
              : `Window ended ${fmtExact(p.window!.end)}`
            : 'Loading…'}
        </span>
      </div>
      <p className="muted small pp-axisnote">
        {`t = 0 = window start ${fmtExact(start)} (Review Queue published; UTC ${start}) · times in ${tz()} (${zoneOffset(startMs)}) · hover a chart, or focus it and use ← →, for exact values (also in UTC)`}
      </p>
      {error ? <p className="form-error">{`Price path: ${error}`}</p> : null}
      {p ? (
        <>
          <SpotVenue path={p} hover={hover} onHover={setHover} />
          <FuturesVenue path={p} hover={hover} onHover={setHover} />
        </>
      ) : !error ? (
        <p className="muted small">Loading the price path…</p>
      ) : null}
      <details className="pp-help">
        <summary className="small">How to read these charts</summary>
        <ul className="small">
          <li>
            Both charts share one time axis from <b>t = 0</b>, the window start: the moment the
            Review Queue was published and the signal became usable. Labels give the time after t =
            0 and the clock time in {tz()}; each venue keeps its own price scale.
          </li>
          <li>
            <b>Spot</b>: LBank’s own 1-minute candles. A candle’s Open is the previous minute’s
            close and its High / Low bound the minute’s trades; the order of those trades inside the
            minute is not known from the candle. Candles are drawn only from the minute after the
            first verified trade at or after t = 0, because a candle up to that minute can carry a
            price from before t = 0; that minute and the start minute are shown by their verified
            trades. Dots are verified trades with exact times, listed only for the minutes the rules
            read trade by trade (the reference minute and candidate minutes of the extremes), not
            every trade.
          </li>
          <li>
            <b>Futures</b>: our observed quotes — LBank’s lastPrice in each response to a request
            sent at or after t = 0, placed at the moment we received it, about once a minute. The
            dashed line only connects observations: the price between two of them is not known and a
            move between them can be missed.
          </li>
          <li>
            ● reference: Spot = the first verified trade at or after t = 0; Futures = the first
            quote observed after t = 0 (an observed API price, not a trade). ▲ / ▼ highest and
            lowest with the % against that venue’s own reference, exactly as stored. The dashed
            horizontal line is the venue’s reference level.
          </li>
          <li>
            Red wash: no data stored there (a missing candle, or a whole minute without a Futures
            observation). Grey wash: not fetched or observed yet. Nothing is filled in, interpolated
            or taken from the other venue or from CoinMarketCap.
          </li>
          <li>
            Provisional while the window runs: a later price can still move the highest, the lowest
            and their times. Final (Spot) and Closed (Futures) values are frozen.
          </li>
          <li>
            Observed prices, not executions: no order, fill, slippage, fee, leverage or profit is
            shown.
          </li>
        </ul>
      </details>
    </div>
  );
}
