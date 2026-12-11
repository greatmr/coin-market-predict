// One strategy's continuous paper equity (PROMPT § 5.6): realized equity as a step line from the
// first signal, held flat to now, the open positions' result dashed at the end, and a vertical line
// at the rule's freeze ("rule frozen here"). The Backtest view ends the line at the freeze. Hand-drawn SVG; positions only, every value from the API.
import { type MouseEvent, useState } from 'react';

import { ChartBox, niceTicks } from '../../components/charts';

import { iranDayStarts, iranTime, usdt } from './lab-format';

interface Props {
  curve: ReadonlyArray<readonly [number, number]>;
  openTail: boolean;
  frozenAtMs: number;
  capital: number;
  nowMs: number;
  label: string;
  /** Backtest view: the curve ends here (the freeze); realized points after it are not drawn. */
  endMs?: number;
}

export function EquityChart(props: Props) {
  const end = props.endMs;
  const p: Props =
    end === undefined
      ? props
      : {
          ...props,
          curve: props.curve
            .slice(0, props.curve.length - (props.openTail ? 1 : 0))
            .filter(([t]) => t <= end),
          openTail: false,
          nowMs: end,
        };
  if (!p.curve.length)
    return (
      <div className="empty">No position yet: the account is still at its starting capital.</div>
    );
  return <ChartBox className="chart-box lab-chart">{(w) => <Plot {...p} w={w} />}</ChartBox>;
}

function Plot({ curve, openTail, frozenAtMs, capital, nowMs, label, w }: Props & { w: number }) {
  const [hover, setHover] = useState<number | null>(null);
  const h = 280;
  const pad = { l: 82, r: 14, t: 18, b: 30 };
  // Realized points, and the last point with the open positions when there are any.
  const realized = openTail ? curve.slice(0, -1) : curve;
  const tail = openTail ? curve.at(-1)! : null;
  const t0 = Math.min(curve[0]![0], frozenAtMs);
  const t1 = Math.max(curve.at(-1)![0], frozenAtMs, nowMs);
  // Near the right edge (or ending at the freeze) the label goes to the left of the marker.
  const values = [...curve.map((c) => c[1]), capital];
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const span = hi - lo || Math.max(1, Math.abs(hi) * 0.01);
  const yLo = lo - span * 0.08;
  const yHi = hi + span * 0.08;
  const x = (t: number) => pad.l + ((t - t0) / (t1 - t0 || 1)) * (w - pad.l - pad.r);
  const y = (v: number) => pad.t + (1 - (v - yLo) / (yHi - yLo)) * (h - pad.t - pad.b);

  let d = '';
  realized.forEach(([t, e], i) => {
    d +=
      i === 0 ? `M${x(t).toFixed(1)},${y(e).toFixed(1)}` : `H${x(t).toFixed(1)}V${y(e).toFixed(1)}`;
  });
  const last = realized.at(-1) ?? curve[0]!;
  // Realized equity holds until the next exit: flat to now (or to the open positions' point).
  const flatTo = tail ? tail[0] : t1;
  d += `H${x(flatTo).toFixed(1)}`;
  const tailPath = tail
    ? `M${x(tail[0]).toFixed(1)},${y(last[1]).toFixed(1)}V${y(tail[1]).toFixed(1)}H${x(t1).toFixed(1)}`
    : null;
  const ticks = niceTicks(yLo, yHi, 4);
  const fx = x(frozenAtMs);
  const labelLeft = w - pad.r - fx < 120;
  // Iran dates between the two end labels, thinned to about one per 90 px.
  const days = iranDayStarts(t0, t1);
  const every = Math.max(
    1,
    Math.ceil(days.length / Math.max(1, Math.floor((w - pad.l - pad.r) / 90))),
  );
  const dayTicks = days.filter(
    (t, i) => i % every === 0 && x(t) - pad.l > 140 && w - pad.r - x(t) > 160,
  );

  const onMove = (e: MouseEvent<SVGSVGElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - box.left;
    let best = 0;
    for (let i = 1; i < curve.length; i++)
      if (Math.abs(x(curve[i]![0]) - px) < Math.abs(x(curve[best]![0]) - px)) best = i;
    setHover(best);
  };
  const hv = hover === null ? null : curve[hover]!;
  const hvOpen = hover !== null && openTail && hover === curve.length - 1;

  return (
    <svg
      width={w}
      height={h}
      role="img"
      aria-label={label}
      onMouseMove={onMove}
      onMouseLeave={() => setHover(null)}
    >
      <rect
        className="lab-fwd-zone"
        x={fx}
        y={pad.t}
        width={Math.max(0, w - pad.r - fx)}
        height={h - pad.t - pad.b}
      />
      {ticks.map((v) => (
        <g key={v}>
          <line className="lab-grid" x1={pad.l} x2={w - pad.r} y1={y(v)} y2={y(v)} />
          <text className="lab-tick" x={pad.l - 8} y={y(v) + 4} textAnchor="end">
            {usdt(v, { signed: false, unit: false })}
          </text>
        </g>
      ))}
      <line className="lab-base" x1={pad.l} x2={w - pad.r} y1={y(capital)} y2={y(capital)} />
      <path className="lab-line" d={d} />
      {tailPath ? <path className="lab-line lab-tail" d={tailPath} /> : null}
      <line className="lab-freeze" x1={fx} x2={fx} y1={pad.t} y2={h - pad.b} />
      <text
        className="lab-freeze-label"
        x={labelLeft ? fx - 4 : fx + 4}
        y={pad.t + 10}
        textAnchor={labelLeft ? 'end' : 'start'}
      >
        rule frozen here
      </text>
      {dayTicks.map((t) => (
        <g key={t}>
          <line className="lab-grid" x1={x(t)} x2={x(t)} y1={h - pad.b} y2={h - pad.b + 4} />
          <text className="lab-tick" x={x(t)} y={h - 6} textAnchor="middle">
            {iranTime(t).slice(5, 10)}
          </text>
        </g>
      ))}
      <text className="lab-tick" x={pad.l} y={h - 6}>
        {iranTime(t0)}
      </text>
      <text className="lab-tick" x={w - pad.r} y={h - 6} textAnchor="end">
        {iranTime(t1)}
      </text>
      {hv ? (
        <g>
          <circle className="lab-dot" cx={x(hv[0])} cy={y(hv[1])} r={4} />
          <text
            className="lab-readout"
            x={Math.min(Math.max(x(hv[0]), pad.l + 120), w - pad.r - 120)}
            y={pad.t + 26}
            textAnchor="middle"
          >
            {`${iranTime(hv[0])} · ${usdt(hv[1], { signed: false })}${hvOpen ? ' with open positions' : ''} · paper`}
          </text>
        </g>
      ) : null}
    </svg>
  );
}
