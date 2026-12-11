// One rule trade's chart (PROMPT § 5.8), drawn natively as SVG: the event's Futures 1-minute
// candles as the engine used them (close at each minute's end, a light high-low band), the trade's
// levels, the moving stop, the hit targets, ENTRY / EXIT (or LAST) markers, zoom, drag and a hover
// readout. Every price comes from `GET /api/lab/trades/:strategy/:eventId/chart`; display only,
// PAPER ONLY. Hand-drawn SVG (CSP: no third-party script, sizes through React props).
import { type PointerEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { ChartBox, niceTicks } from '../../components/charts';
import { LoadError } from '../../components/ui';
import { api } from '../../lib/api';

import { IRAN_OFFSET_MIN, iranTime, pct, price, reasonText, tone } from './lab-format';
import {
  MINUTE,
  type Range,
  STOP_EXITS,
  chartBounds,
  endMarkPlace,
  firstEndingAfter,
  nearestCandle,
  pan,
  priceRange,
  spreadLabels,
  stopKindText,
  stopSteps,
  timeTicks,
  tradeView,
  triggerCandle,
  zoom,
} from './trade-chart';
import type { LabTradeChart } from './types';

const H = 360;
const PAD = { l: 76, r: 128, t: 14, b: 28 };

/** Loads one trade's chart; an open trade is loaded again when `refreshKey` changes. */
export function TradeChart({
  strategy,
  eventId,
  refreshKey,
}: {
  strategy: string;
  eventId: string;
  refreshKey: string;
}) {
  const [data, setData] = useState<LabTradeChart | null>(null);
  const [error, setError] = useState<unknown>(null);
  const open = data?.trade.status === 'OPEN';
  const load = useCallback(async () => {
    try {
      setData(await api<LabTradeChart>(`lab/trades/${strategy}/${eventId}/chart`));
      setError(null);
    } catch (e) {
      setError(e);
    }
  }, [strategy, eventId]);
  useEffect(() => {
    void load();
  }, [load]);
  // PROMPT § 5.8 k): an open trade is drawn again when new candles arrive.
  const lastKey = useRef(refreshKey);
  useEffect(() => {
    if (lastKey.current === refreshKey) return;
    lastKey.current = refreshKey;
    if (open) void load();
  }, [refreshKey, open, load]);

  if (error && !data) return <LoadError error={error} />;
  if (!data) return <div className="muted small lab-chart-wait">Loading the trade chart…</div>;
  return <TradeChartBody d={data} />;
}

function TradeChartBody({ d }: { d: LabTradeChart }) {
  const t = d.trade;
  const det = d.detail;
  const open = t.status === 'OPEN';
  const long = t.side === 'long';
  const k = d.candles;
  const entryMs = Date.parse(t.entryAt);
  const endMs = Date.parse((open ? t.markAt : t.exitAt) ?? t.entryAt);
  const endPrice = open ? t.markPrice : t.exitPrice;
  const path = det.stopPath ?? [];
  const steps = stopSteps(path, endMs);
  const startStop = path[0] ?? det.stop;
  const lastStop = path.at(-1) ?? det.stop;
  const hits =
    det.tpHits ?? det.targets.filter((x) => x.filledAt).map((x) => ({ n: x.n, at: x.filledAt! }));
  const tpCount = det.tpCount ?? det.targets.length;
  const trig = !open && STOP_EXITS.has(t.reason) && k ? triggerCandle(k.t, endMs) : -1;
  const lev = t.leverage ?? det.lev;

  return (
    <div className="lab-tc">
      <div className="lab-tc-title">
        <b>{t.symbol}</b>
        <span>
          Futures {t.side} {lev}×
        </span>
        <span className="mono">
          {iranTime(t.entryAt)} → {open ? 'open' : iranTime(t.exitAt)} (Iran)
        </span>
        <span>{reasonText(t.reason)}</span>
        <span className={tone(t.retPct)}>{pct(t.retPct)}</span>
        <span className={tone(t.rMult)}>
          {t.rMult === null
            ? '— R'
            : `${t.rMult >= 0 ? '+' : '−'}${Math.abs(t.rMult).toFixed(2)} R`}
        </span>
        <span className="lab-paper">paper · not confirmed</span>
      </div>
      <ul className="lab-tc-info">
        <li>
          Entry {iranTime(t.entryAt)} at <b>{price(t.entryPrice)}</b> · {open ? 'Last' : 'Exit'}{' '}
          {iranTime(open ? t.markAt : t.exitAt)} at <b>{price(endPrice)}</b>
          {startStop ? <> · starting stop {price(startStop.price)}</> : null}
          {det.targets.length ? (
            <> · targets {det.targets.map((x) => `TP${x.n} ${price(x.price)}`).join(', ')}</>
          ) : null}
          {det.liquidationPrice !== null ? <> · liquidation {price(det.liquidationPrice)}</> : null}
        </li>
        <li>
          Targets hit: {hits.length} of {tpCount}
          {hits.map((h) => (
            <span key={h.n}>
              {' '}
              · TP{h.n} hit {iranTime(h.at).slice(5)}
            </span>
          ))}
        </li>
        {lastStop ? (
          <li>
            {open ? 'Stop now' : 'Last stop'} <b>{price(lastStop.price)}</b> ({pct(lastStop.pct)}),
            set by {stopKindText(lastStop.kind)}; moved {Math.max(0, path.length - 1)}{' '}
            {path.length === 2 ? 'time' : 'times'}
          </li>
        ) : null}
        {trig >= 0 && k ? (
          <li>
            Trigger candle {iranTime(k.t[trig]! + MINUTE)} (end): high {price(k.h[trig])}, low{' '}
            {price(k.l[trig])}, close {price(k.c[trig])}.{' '}
            {t.reason === 'LIQ'
              ? `${long ? 'Low' : 'High'} crossed the liquidation price.`
              : `${long ? 'Low' : 'High'} crossed the active stop.`}
          </li>
        ) : null}
        {!t.taken ? (
          <li className="lab-neg">
            Skipped by the account ({reasonText(t.skipReason ?? '')}): the chart shows what the rule
            would have done.
          </li>
        ) : null}
        {t.worstCase ? (
          <li>Stop and target in the same minute: counted as the stop (worst case).</li>
        ) : null}
      </ul>
      {k ? (
        <Plot d={d} entryMs={entryMs} endMs={endMs} endPrice={endPrice} steps={steps} />
      ) : (
        <div className="empty">No candles to draw ({d.candlesProblem ?? 'none stored'}).</div>
      )}
      <ul className="lab-tc-legend">
        <li>
          <i className="sw close" /> close of each minute (at the minute’s end)
        </li>
        <li>
          <i className="sw band" /> the minute’s high-low range
        </li>
        <li>
          <i className="sw entry" /> entry
        </li>
        <li>
          <i className="sw stop0" /> starting stop (SL)
        </li>
        <li>
          <i className="sw stopnow" /> where the stop was ({open ? 'stop now' : 'last stop'})
        </li>
        <li>
          <i className="sw tp" /> target (solid with ✓ and a dot when hit)
        </li>
        <li>
          <i className="sw liq" /> liquidation
        </li>
        <li>Wheel = zoom · drag = move · double-click = trade view</li>
      </ul>
    </div>
  );
}

interface PlotProps {
  d: LabTradeChart;
  entryMs: number;
  endMs: number;
  endPrice: number | null;
  steps: ReturnType<typeof stopSteps>;
}

function Plot(p: PlotProps) {
  const { bounds, whole } = useMemo(
    () =>
      chartBounds(
        { a: Date.parse(p.d.window.start), b: Date.parse(p.d.window.end) },
        p.d.candles!.t,
        p.entryMs,
        p.endMs,
      ),
    [p.d, p.entryMs, p.endMs],
  );
  const initial = useMemo(() => {
    const k = p.d.candles!;
    const open = p.d.trade.status === 'OPEN';
    return tradeView(p.entryMs, open ? (k.t.at(-1) ?? p.endMs) + MINUTE : p.endMs, open, bounds);
  }, [p.d, p.entryMs, p.endMs, bounds]);
  const [view, setView] = useState<Range>(initial);
  const [touched, setTouched] = useState(false);
  const [levelsIn, setLevelsIn] = useState(true);
  // New candles of an open trade: follow them unless the view was moved by hand.
  const [shownFor, setShownFor] = useState(initial);
  if (shownFor !== initial) {
    setShownFor(initial);
    if (!touched) setView(initial);
  }
  const set = (r: Range) => {
    setTouched(true);
    setView(r);
  };
  const mid = (view.a + view.b) / 2;
  return (
    <>
      <div className="toolbar lab-tc-tools">
        <button type="button" className="btn" onClick={() => set(zoom(view, 0.5, mid, bounds))}>
          Zoom in +
        </button>
        <button type="button" className="btn" onClick={() => set(zoom(view, 2, mid, bounds))}>
          Zoom out −
        </button>
        <button
          type="button"
          className="btn"
          onClick={() => {
            setTouched(false);
            setView(initial);
          }}
        >
          Trade view
        </button>
        <button type="button" className="btn" onClick={() => set(whole)}>
          Whole window
        </button>
        <button
          type="button"
          className="btn"
          aria-pressed={levelsIn}
          onClick={() => setLevelsIn((v) => !v)}
        >
          Levels in scale: {levelsIn ? 'on' : 'off'}
        </button>
      </div>
      <ChartBox className="chart-box lab-tc-box">
        {(w) => (
          <Svg
            {...p}
            w={w}
            view={view}
            bounds={bounds}
            levelsIn={levelsIn}
            onView={set}
            onReset={() => {
              setTouched(false);
              setView(initial);
            }}
          />
        )}
      </ChartBox>
    </>
  );
}

interface Level {
  key: string;
  price: number;
  label: string;
  cls: string;
}

function Svg({
  d,
  entryMs,
  endMs,
  endPrice,
  steps,
  w,
  view,
  bounds,
  levelsIn,
  onView,
  onReset,
}: PlotProps & {
  w: number;
  view: Range;
  bounds: Range;
  levelsIn: boolean;
  onView: (r: Range) => void;
  onReset: () => void;
}) {
  const k = d.candles!;
  const t = d.trade;
  const det = d.detail;
  const open = t.status === 'OPEN';
  const svgRef = useRef<SVGSVGElement | null>(null);
  const drag = useRef<{ x: number; view: Range } | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const plotW = Math.max(10, w - PAD.l - PAD.r);
  const x = (ms: number) => PAD.l + ((ms - view.a) / (view.b - view.a || 1)) * plotW;
  const msAt = (px: number) => view.a + ((px - PAD.l) / plotW) * (view.b - view.a);

  const path = det.stopPath ?? [];
  const startStop = path[0] ?? det.stop;
  const lastStop = path.at(-1) ?? det.stop;
  const levels: Level[] = [
    { key: 'entry', price: t.entryPrice, label: `entry ${price(t.entryPrice)}`, cls: 'entry' },
  ];
  if (startStop)
    levels.push({
      key: 'stop0',
      price: startStop.price,
      label: `SL ${price(startStop.price)}`,
      cls: 'stop0',
    });
  for (const x0 of det.targets)
    levels.push({
      key: `tp${x0.n}`,
      price: x0.price,
      label: `${x0.filledAt ? '✓ ' : ''}TP${x0.n} ${price(x0.price)}`,
      cls: x0.filledAt ? 'tp hit' : 'tp',
    });
  if (det.liquidationPrice !== null)
    levels.push({
      key: 'liq',
      price: det.liquidationPrice,
      label: `liq ${price(det.liquidationPrice)}`,
      cls: 'liq',
    });
  // The orange stop line is always named, also while it still lies on the starting stop.
  if (lastStop)
    levels.push({
      key: 'stopnow',
      price: lastStop.price,
      label: `${open ? 'stop now' : 'last stop'} ${price(lastStop.price)}`,
      cls: 'stopnow',
    });

  const range = priceRange(k, view, levelsIn ? levels.map((l) => l.price) : [t.entryPrice]) ?? {
    lo: t.entryPrice * 0.9,
    hi: t.entryPrice * 1.1,
  };
  const y = (v: number) =>
    PAD.t + (1 - (v - range.lo) / (range.hi - range.lo)) * (H - PAD.t - PAD.b);
  const inY = (v: number) => v >= range.lo && v <= range.hi;

  // Candles of the view, merged to at most one per pixel column (band = min low / max high).
  const { band, line } = (() => {
    let bandD = '';
    let lineD = '';
    let col = NaN;
    let hi = -Infinity;
    let lo = Infinity;
    let x0 = 0;
    let x1 = 0;
    let prevT = NaN;
    const flush = () => {
      if (!Number.isFinite(col)) return;
      bandD += `M${x0.toFixed(1)},${y(hi).toFixed(1)}H${Math.max(x1, x0 + 1).toFixed(1)}V${y(lo).toFixed(1)}H${x0.toFixed(1)}Z`;
    };
    const from = Math.max(0, firstEndingAfter(k.t, view.a) - 1);
    for (let i = from; i < k.t.length && k.t[i]! <= view.b; i++) {
      const s = k.t[i]!;
      const xs = x(s);
      const xe = x(s + 60_000);
      const c = Math.floor(xe);
      if (c !== col) {
        flush();
        col = c;
        hi = k.h[i]!;
        lo = k.l[i]!;
        x0 = xs;
      } else {
        hi = Math.max(hi, k.h[i]!);
        lo = Math.min(lo, k.l[i]!);
      }
      x1 = xe;
      // A hole over 30 minutes (no candle) breaks the line.
      const move = !Number.isFinite(prevT) || s - prevT > 30 * 60_000 ? 'M' : 'L';
      lineD += `${move}${xe.toFixed(1)},${y(k.c[i]!).toFixed(1)}`;
      prevT = s;
    }
    flush();
    return { band: bandD, line: lineD };
  })();

  // PROMPT § 5.8 g): the wheel zooms around the pointer; the page does not scroll meanwhile.
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return undefined;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const box = svg.getBoundingClientRect();
      onView(zoom(view, e.deltaY > 0 ? 1.25 : 0.8, msAt(e.clientX - box.left), bounds));
    };
    svg.addEventListener('wheel', onWheel, { passive: false });
    return () => svg.removeEventListener('wheel', onWheel);
  });

  const onDown = (e: PointerEvent<SVGSVGElement>) => {
    drag.current = { x: e.clientX, view };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onMove = (e: PointerEvent<SVGSVGElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    if (drag.current) {
      const dx = e.clientX - drag.current.x;
      const v0 = drag.current.view;
      if (Math.abs(dx) > 2) onView(pan(v0, (-dx / plotW) * (v0.b - v0.a), bounds));
      setHover(null);
      return;
    }
    const i = nearestCandle(k.t, msAt(e.clientX - box.left));
    setHover(i >= 0 && k.t[i]! + 60_000 >= view.a && k.t[i]! <= view.b ? i : null);
  };
  const onUp = () => {
    drag.current = null;
  };

  const yTicks = niceTicks(range.lo, range.hi, 5);
  const xTicks = timeTicks(view, plotW, IRAN_OFFSET_MIN);
  const right = w - PAD.r;
  const shownLevels = levels.filter((l) => inY(l.price));
  const labelYs = spreadLabels(
    shownLevels.map((l) => y(l.price)),
    15,
    PAD.t + 6,
    H - PAD.b - 2,
  );
  const offAbove = levels.filter((l) => l.price > range.hi);
  const offBelow = levels.filter((l) => l.price < range.lo);
  const hits = det.tpHits ?? [];
  const entryX = x(entryMs);
  const endX = x(endMs);
  const endMark = endMarkPlace(endX, right);
  const hv = hover === null ? null : hover;
  const multiDay = view.b - view.a > 20 * 3_600_000;

  return (
    <svg
      ref={svgRef}
      width={w}
      height={H}
      role="img"
      aria-label={`${t.symbol} Futures 1-minute candles with the trade's levels (paper)`}
      className="lab-tc-svg"
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onPointerCancel={onUp}
      onPointerLeave={() => {
        if (!drag.current) setHover(null);
      }}
      onDoubleClick={onReset}
    >
      <defs>
        <clipPath id={`lab-tc-clip-${t.eventId}`}>
          <rect x={PAD.l} y={PAD.t} width={plotW} height={H - PAD.t - PAD.b} />
        </clipPath>
      </defs>
      {yTicks.map((v) => (
        <line key={v} className="lab-grid" x1={PAD.l} x2={right} y1={y(v)} y2={y(v)} />
      ))}
      {xTicks.map((ms) => (
        <g key={ms}>
          <line className="lab-grid" x1={x(ms)} x2={x(ms)} y1={PAD.t} y2={H - PAD.b} />
          <text className="lab-tick" x={x(ms)} y={H - 8} textAnchor="middle">
            {multiDay ? iranTime(ms).slice(5) : iranTime(ms).slice(11)}
          </text>
        </g>
      ))}
      <g clipPath={`url(#lab-tc-clip-${t.eventId})`}>
        <path className="lab-tc-band" d={band} />
        <path className="lab-tc-close" d={line} />
        {levels
          .filter((l) => l.key !== 'stopnow')
          .map((l) => (
            <line
              key={l.key}
              className={`lab-tc-level ${l.cls}`}
              x1={PAD.l}
              x2={right}
              y1={y(l.price)}
              y2={y(l.price)}
            />
          ))}
        {steps.length ? (
          <path
            className="lab-tc-stop"
            d={steps
              .map(
                (s, i) =>
                  `${i ? 'V' : 'M'}${i ? y(s.price).toFixed(1) : `${x(s.from).toFixed(1)},${y(s.price).toFixed(1)}`}H${x(s.to).toFixed(1)}`,
              )
              .join('')}
          />
        ) : null}
        <line className="lab-tc-marker" x1={entryX} x2={entryX} y1={PAD.t} y2={H - PAD.b} />
        <circle className="lab-tc-dot entry" cx={entryX} cy={y(t.entryPrice)} r={4.5} />
        {endPrice !== null ? (
          <circle
            className={`lab-tc-dot ${open ? 'last' : 'exit'}`}
            cx={endX}
            cy={y(endPrice)}
            r={4.5}
          />
        ) : null}
        {hits.map((h) => (
          <circle
            key={h.n}
            className="lab-tc-dot tp"
            cx={x(Date.parse(h.at))}
            cy={y(h.price)}
            r={4}
          />
        ))}
      </g>
      <text className="lab-tc-mark" x={entryX + 4} y={PAD.t + 12}>
        ENTRY
      </text>
      {endPrice !== null && endX >= PAD.l && endX <= right ? (
        <text className="lab-tc-mark" x={endMark.x} y={y(endPrice) - 6} textAnchor={endMark.anchor}>
          {open ? 'LAST' : 'EXIT'}
        </text>
      ) : null}
      {yTicks.map((v) => (
        <text key={v} className="lab-tick" x={PAD.l - 6} y={y(v) + 4} textAnchor="end">
          {price(v)}
        </text>
      ))}
      {shownLevels.map((l, i) => (
        <text key={l.key} className={`lab-tc-label ${l.cls}`} x={right + 4} y={labelYs[i]! + 4}>
          {l.label}
        </text>
      ))}
      {offAbove.length ? (
        <text className="lab-tick" x={right - 4} y={PAD.t + 12} textAnchor="end">
          ↑ {offAbove.map((l) => l.label).join(' · ')}
        </text>
      ) : null}
      {offBelow.length ? (
        <text className="lab-tick" x={right - 4} y={H - PAD.b - 6} textAnchor="end">
          ↓ {offBelow.map((l) => l.label).join(' · ')}
        </text>
      ) : null}
      {hv !== null ? (
        <g>
          <line
            className="lab-tc-hover"
            x1={x(k.t[hv]! + 60_000)}
            x2={x(k.t[hv]! + 60_000)}
            y1={PAD.t}
            y2={H - PAD.b}
          />
          <text
            className="lab-readout"
            x={Math.min(Math.max(x(k.t[hv]! + 60_000), PAD.l + 170), right - 170)}
            y={H - PAD.b - 10}
            textAnchor="middle"
          >
            {`${iranTime(k.t[hv]! + 60_000)} (end) · close ${price(k.c[hv])} · high ${price(k.h[hv])} · low ${price(k.l[hv])}`}
          </text>
        </g>
      ) : null}
    </svg>
  );
}
