// BTC / ETH context (docs/market-context.md § 5): the stored CMC hourly and daily rows of the two
// benchmarks and the context events detected on them, for checking by eye. Display only: it changes
// no signal, star, score or rule. Every number (ratios, medians of earlier rows, multiples, which
// levels a multiple reached) comes from the API; this page only formats and filters.
import { type FormEvent, useCallback, useEffect, useMemo, useState } from 'react';

import { ChartBox, niceTicks } from '../../components/charts';
import { type Column, LoadError, SkeletonTable, StatusLabel, Table } from '../../components/ui';
import { api } from '../../lib/api';
import { fmtAgo, fmtInt, fmtMult, fmtPct, fmtPrice, fmtUsd, fmtVmc, utc } from '../../lib/format';
import { useQueryState } from '../../lib/routes';

type Sym = 'BTC' | 'ETH';
/** The page note and a failed request are shown for a limited time only. */
const NOTE_SHOWN_MS = 15_000;
const ERROR_SHOWN_MS = 24 * 3_600_000;
const SYMS: readonly Sym[] = ['BTC', 'ETH'];
const idOf = (s: Sym) => (s === 'BTC' ? 'ctx-btc' : 'ctx-eth');

interface WindowCell {
  days: number;
  medianRatio: string | null;
  multiple: string | null;
  levels: string[];
  naReason: string | null;
}
interface TableRow {
  t: string;
  price: string | null;
  volume24h: string | null;
  marketCap: string | null;
  ratio: string | null;
  ratioReason: string | null;
  changes: Record<string, string | null>;
  windows: WindowCell[];
  sameHour7d: { ratio: string | null; multiple: string | null } | null;
  source: string;
  observedAt: string;
}
interface TableView {
  rows: TableRow[];
  nextBefore: string | null;
}
interface Coverage {
  firstTs: string | null;
  lastTs: string | null;
  rows: number;
  gaps: Array<{ from: string; to: string }>;
  lastSuccessAt: string | null;
  lastError: { at: string; message: string } | null;
  rowsAdded24h: number;
  stale: boolean;
  backfill: { oldestTs: string | null; depthReachedAt: string | null };
}
interface ContextEvent {
  id: string;
  symbol: Sym;
  type: string;
  ts: string;
  firstSeenAt: string;
  source: string;
  parameterVersion: string;
  price: string | null;
  ratio: string | null;
  priceChange1h: string | null;
  priceChange6h: string | null;
  priceChange24h: string | null;
  windows: Array<{
    baselineWindowDays: number;
    baselineMedianRatio: string | null;
    multiple: string | null;
    levels: string[];
  }>;
  hits: Record<string, string[]>;
}
interface Episode {
  symbol: Sym;
  type: string;
  startTs: string;
  lastTs: string;
  endTs: string | null;
  durationHours: number;
  peakMultiple: string | null;
  peakPriceChange: string | null;
  minPriceChange: string | null;
  maxPriceChange: string | null;
}
interface EventsView {
  coverage: Coverage;
  coverageDaily: Coverage;
  events: ContextEvent[];
  episodes: Episode[];
  parameters: { version: string; volumeLevels: string[] };
}

const TYPES = ['VOLUME_HIGH', 'PRICE_DROP', 'PRICE_PUMP'] as const;
const PERIODS = [
  ['7', '7 days'],
  ['30', '30 days'],
  ['90', '90 days'],
  ['365', '1 year'],
] as const;

const DEFAULTS = {
  windows: '3,7,14,30',
  levels: '1.2,1.5,2',
  hl: '1.5',
  rows: '200',
  period: '30',
  sym: 'all',
  type: 'all',
  level: 'all',
  view: 'events',
};

/** The levels sent to the API: the listed ones plus the highlight level (so the API decides it). */
const levelsParam = (levels: string, hl: string) =>
  [...new Set([...levels.split(',').map((x) => x.trim()), hl.trim()].filter(Boolean))].join(',');

function StatusLine({ sym, c }: { sym: Sym; c: Coverage | null }) {
  if (!c) return <span className="muted small">{sym}: loading…</span>;
  return (
    <div className="ctx-status">
      <b>{sym} hourly</b>
      {c.stale ? (
        <StatusLabel dot="warning" text="STALE" />
      ) : (
        <StatusLabel dot="good" text="Current" />
      )}
      <span>
        last row <span className="mono">{utc(c.lastTs)}</span>
      </span>
      <span>
        last success{' '}
        {c.lastSuccessAt ? `${utc(c.lastSuccessAt)} (${fmtAgo(c.lastSuccessAt)})` : '—'}
      </span>
      <span>{fmtInt(c.rowsAdded24h)} rows added in 24 h</span>
      <span>
        {fmtInt(c.rows)} rows since <span className="mono">{utc(c.firstTs)}</span>
        {c.backfill.depthReachedAt ? '' : ' (backfill running)'}
      </span>
      {c.lastError && Date.now() - Date.parse(c.lastError.at) < ERROR_SHOWN_MS ? (
        <span className="ctx-error">
          last error {utc(c.lastError.at)}: {c.lastError.message}
        </span>
      ) : null}
      <span>
        {c.gaps.length ? (
          <details>
            <summary>{fmtInt(c.gaps.length)} gaps</summary>
            <ul className="ctx-gaps mono">
              {c.gaps
                .slice(-50)
                .reverse()
                .map((g) => (
                  <li key={g.from}>
                    {utc(g.from)} → {utc(g.to)}
                  </li>
                ))}
            </ul>
          </details>
        ) : (
          'no gaps'
        )}
      </span>
    </div>
  );
}

/** Price and ratio of the rows on screen, oldest left (drawing only: positions from the strings). */
function MiniChart({
  rows,
  field,
  label,
}: {
  rows: TableRow[];
  field: 'price' | 'ratio';
  label: string;
}) {
  const pts = rows
    .map((r) => ({ t: Date.parse(r.t), v: r[field] === null ? null : Number(r[field]) }))
    .filter((p): p is { t: number; v: number } => p.v !== null && Number.isFinite(p.v))
    .reverse();
  if (pts.length < 2) return <div className="empty">Not enough rows to draw.</div>;
  return (
    <ChartBox className="chart-box ctx-chart">
      {(w) => {
        const h = 120;
        const pad = { l: 64, r: 8, t: 8, b: 18 };
        const t0 = pts[0]!.t;
        const t1 = pts.at(-1)!.t;
        const lo = Math.min(...pts.map((p) => p.v));
        const hi = Math.max(...pts.map((p) => p.v));
        const x = (t: number) => pad.l + ((t - t0) / (t1 - t0 || 1)) * (w - pad.l - pad.r);
        const y = (v: number) => pad.t + (1 - (v - lo) / (hi - lo || 1)) * (h - pad.t - pad.b);
        const ticks = niceTicks(lo, hi, 3);
        return (
          <svg width={w} height={h} role="img" aria-label={label}>
            {ticks.map((v) => (
              <g key={v}>
                <line className="ctx-grid" x1={pad.l} x2={w - pad.r} y1={y(v)} y2={y(v)} />
                <text className="ctx-tick" x={pad.l - 6} y={y(v) + 4} textAnchor="end">
                  {field === 'price' ? fmtPrice(v) : fmtVmc(v)}
                </text>
              </g>
            ))}
            <polyline
              className={`ctx-line ${field}`}
              points={pts.map((p) => `${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join(' ')}
            />
            <text className="ctx-tick" x={pad.l} y={h - 4}>
              {utc(new Date(t0).toISOString())}
            </text>
            <text className="ctx-tick" x={w - pad.r} y={h - 4} textAnchor="end">
              {utc(new Date(t1).toISOString())}
            </text>
          </svg>
        );
      }}
    </ChartBox>
  );
}

function rowCols(hourly: boolean, windows: number[], hl: string): Column<TableRow>[] {
  const changeKeys = hourly ? ['1h', '6h', '24h'] : ['1d', '7d'];
  return [
    {
      label: hourly ? 'Hour (UTC)' : 'Day (UTC)',
      render: (r) => <span className="mono">{utc(r.t)}</span>,
    },
    { label: 'Price', num: true, render: (r) => fmtPrice(r.price) },
    { label: 'Volume 24h', num: true, render: (r) => fmtUsd(r.volume24h) },
    { label: 'Market cap', num: true, render: (r) => fmtUsd(r.marketCap) },
    {
      label: 'Ratio',
      num: true,
      title: 'volume_24h ÷ market_cap of the same row',
      render: (r) => (r.ratio ? fmtVmc(r.ratio) : <span className="muted">{r.ratioReason}</span>),
    },
    ...changeKeys.map((k) => ({
      label: `Δ ${k}`,
      num: true,
      render: (r: TableRow) => fmtPct(r.changes[k] ?? null),
    })),
    ...windows.map((d, i) => ({
      label: `${d}d median · ×`,
      num: true,
      title: `Median ratio of the rows in the ${d} days before the row (never the row itself), and ratio ÷ that median`,
      render: (r: TableRow) => {
        const w = r.windows[i];
        if (!w) return '—';
        if (w.medianRatio === null) return <span className="muted">{w.naReason ?? 'N/A'}</span>;
        return (
          <span className={w.levels.includes(hl) ? 'ctx-hl' : undefined}>
            {fmtVmc(w.medianRatio)} · <b>{fmtMult(w.multiple)}</b>
          </span>
        );
      },
    })),
    ...(hourly
      ? [
          {
            label: '× same hour −7d',
            num: true,
            render: (r: TableRow) => fmtMult(r.sameHour7d?.multiple ?? null),
          },
        ]
      : []),
    { label: 'Source', render: (r) => <span className={`ctx-src ${r.source}`}>{r.source}</span> },
    {
      label: 'Observed at',
      render: (r) => <span className="mono small">{utc(r.observedAt)}</span>,
    },
  ];
}

function SeriesTable({
  sym,
  interval,
  windows,
  levels,
  hl,
  limit,
  chart,
}: {
  sym: Sym;
  interval: '1h' | '1d';
  windows: string;
  levels: string;
  hl: string;
  limit: number;
  chart: boolean;
}) {
  const [pages, setPages] = useState<TableRow[][]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const query = useCallback(
    (before: string | null) =>
      `observations/${idOf(sym)}/path?view=table&interval=${interval}&windows=${windows}&levels=${encodeURIComponent(
        levelsParam(levels, hl),
      )}&limit=${limit}${before ? `&before=${encodeURIComponent(before)}` : ''}`,
    [sym, interval, windows, levels, hl, limit],
  );
  useEffect(() => {
    let live = true;
    setPages([]);
    setError(null);
    api<TableView>(query(null))
      .then((v) => {
        if (!live) return;
        setPages([v.rows]);
        setNext(v.nextBefore);
      })
      .catch((e: unknown) => live && setError(e));
    return () => {
      live = false;
    };
  }, [query]);
  const more = async () => {
    if (!next) return;
    try {
      const v = await api<TableView>(query(next));
      setPages((p) => [...p, v.rows]);
      setNext(v.nextBefore);
    } catch (e) {
      setError(e);
    }
  };
  const rows = useMemo(() => pages.flat(), [pages]);
  const ws = windows.split(',').map(Number);
  if (error) return <LoadError error={error} />;
  if (!pages.length) return <SkeletonTable rows={6} />;
  return (
    <>
      {chart ? (
        <div className="grid-2">
          <MiniChart rows={pages[0]!} field="price" label={`${sym} price`} />
          <MiniChart rows={pages[0]!} field="ratio" label={`${sym} volume ÷ market cap`} />
        </div>
      ) : null}
      <div className="table-wrap">
        <Table
          cols={rowCols(interval === '1h', ws, hl)}
          rows={rows}
          rowKey={(r) => r.t}
          empty="No rows stored yet."
        />
      </div>
      {next ? (
        <div className="ctx-more">
          <button type="button" className="btn" onClick={() => void more()}>
            Older rows
          </button>
        </div>
      ) : null}
    </>
  );
}

const levelOf = (e: ContextEvent, level: string) =>
  e.type !== 'VOLUME_HIGH' ||
  level === 'all' ||
  Object.values(e.hits).some((l) => l.includes(level));

export default function MarketContext() {
  const [note, setNote] = useState(true);
  useEffect(() => {
    const t = setTimeout(() => setNote(false), NOTE_SHOWN_MS);
    return () => clearTimeout(t);
  }, []);
  const [qs, setQs] = useQueryState(DEFAULTS);
  const [form, setForm] = useState({ windows: qs.windows, levels: qs.levels, hl: qs.hl });
  const [ev, setEv] = useState<Record<Sym, EventsView | null>>({ BTC: null, ETH: null });
  const [error, setError] = useState<unknown>(null);

  useEffect(
    () => setForm({ windows: qs.windows, levels: qs.levels, hl: qs.hl }),
    [qs.windows, qs.levels, qs.hl],
  );

  useEffect(() => {
    let live = true;
    setError(null);
    const since = new Date(Date.now() - Number(qs.period) * 86_400_000).toISOString();
    Promise.all(
      SYMS.map((s) =>
        api<EventsView>(
          `observations/${idOf(s)}/path?view=events&since=${encodeURIComponent(since)}`,
        ),
      ),
    )
      .then(([btc, eth]) => live && setEv({ BTC: btc!, ETH: eth! }))
      .catch((e: unknown) => live && setError(e));
    return () => {
      live = false;
    };
  }, [qs.period]);

  const apply = (e: FormEvent) => {
    e.preventDefault();
    const windows = form.windows.replace(/\s+/g, '');
    const levels = form.levels.replace(/\s+/g, '');
    if (!/^\d{1,3}(,\d{1,3}){0,7}$/.test(windows) || !/^\d+(\.\d+)?(,\d+(\.\d+)?)*$/.test(levels))
      return;
    setQs({ windows, levels, hl: form.hl.trim() || DEFAULTS.hl });
  };

  const events = useMemo(
    () =>
      SYMS.flatMap((s) => ev[s]?.events ?? [])
        .filter((e) => qs.sym === 'all' || e.symbol === qs.sym)
        .filter((e) => qs.type === 'all' || e.type === qs.type)
        .filter((e) => levelOf(e, qs.level))
        .sort((a, b) => b.ts.localeCompare(a.ts) || a.symbol.localeCompare(b.symbol)),
    [ev, qs.sym, qs.type, qs.level],
  );
  const episodes = useMemo(
    () =>
      SYMS.flatMap((s) => ev[s]?.episodes ?? [])
        .filter((e) => qs.sym === 'all' || e.symbol === qs.sym)
        .filter((e) => qs.type === 'all' || e.type === qs.type)
        .sort((a, b) => b.startTs.localeCompare(a.startTs)),
    [ev, qs.sym, qs.type],
  );
  const perDay = useMemo(() => {
    const m = new Map<string, Record<string, number>>();
    for (const e of SYMS.flatMap((s) => ev[s]?.events ?? [])) {
      const k = e.ts.slice(0, 10);
      const row = m.get(k) ?? {};
      const key = `${e.symbol} ${e.type}`;
      row[key] = (row[key] ?? 0) + 1;
      m.set(k, row);
    }
    return [...m.entries()].sort((a, b) => b[0].localeCompare(a[0]));
  }, [ev]);

  const eventCols: Column<ContextEvent>[] = [
    { label: 'Hour (UTC)', render: (e) => <span className="mono">{utc(e.ts)}</span> },
    { label: 'Symbol', render: (e) => <b>{e.symbol}</b> },
    { label: 'Type', render: (e) => <span className={`ctx-type ${e.type}`}>{e.type}</span> },
    {
      label: 'Multiples (3/7/14/30 d)',
      render: (e) => (
        <span className="mono small">
          {e.windows.map((w) => `${w.baselineWindowDays}d ${fmtMult(w.multiple)}`).join(' · ')}
        </span>
      ),
    },
    {
      label: 'Hit',
      render: (e) =>
        e.type === 'VOLUME_HIGH'
          ? Object.entries(e.hits)
              .map(([d, l]) => `${d}d ≥${l.at(-1)}`)
              .join(', ')
          : `${(e.hits.horizons ?? []).map((h) => `${h}h`).join(', ')}`,
    },
    { label: 'Price', num: true, render: (e) => fmtPrice(e.price) },
    { label: 'Δ1h', num: true, render: (e) => fmtPct(e.priceChange1h) },
    { label: 'Δ6h', num: true, render: (e) => fmtPct(e.priceChange6h) },
    { label: 'Δ24h', num: true, render: (e) => fmtPct(e.priceChange24h) },
    { label: 'Ratio', num: true, render: (e) => fmtVmc(e.ratio) },
    { label: 'Source', render: (e) => <span className={`ctx-src ${e.source}`}>{e.source}</span> },
    {
      label: 'First seen',
      render: (e) => <span className="mono small">{utc(e.firstSeenAt)}</span>,
    },
  ];
  const episodeCols: Column<Episode>[] = [
    { label: 'Start (UTC)', render: (e) => <span className="mono">{utc(e.startTs)}</span> },
    {
      label: 'End (UTC)',
      render: (e) =>
        e.endTs ? (
          <span className="mono">{utc(e.endTs)}</span>
        ) : (
          <StatusLabel dot="warning" text="running" />
        ),
    },
    { label: 'Symbol', render: (e) => <b>{e.symbol}</b> },
    { label: 'Type', render: (e) => <span className={`ctx-type ${e.type}`}>{e.type}</span> },
    { label: 'Hours', num: true, render: (e) => fmtInt(e.durationHours) },
    { label: 'Peak ×', num: true, render: (e) => fmtMult(e.peakMultiple) },
    { label: 'Peak Δ', num: true, render: (e) => fmtPct(e.peakPriceChange) },
    {
      label: 'Min / max Δ',
      num: true,
      render: (e) => `${fmtPct(e.minPriceChange)} / ${fmtPct(e.maxPriceChange)}`,
    },
  ];
  const dayKeys = SYMS.flatMap((s) => TYPES.map((t) => `${s} ${t}`));

  const seg = (
    key: 'sym' | 'type' | 'level' | 'view' | 'period',
    opts: readonly (readonly [string, string])[],
    label: string,
  ) => (
    <div className="seg" role="group" aria-label={label}>
      {opts.map(([k, l]) => (
        <button
          key={k}
          type="button"
          aria-pressed={qs[key] === k}
          onClick={() => setQs({ [key]: k })}
        >
          {l}
        </button>
      ))}
    </div>
  );

  return (
    <>
      {note ? (
        <p className="muted small">
          Display only: these rows and events never change a signal, star, score or rule. Medians
          use only rows before each row. Source <b>live</b> = stored within one interval of the
          period&apos;s close; <b>backfill</b> = read later.
        </p>
      ) : null}
      <form className="toolbar ctx-params" onSubmit={apply}>
        <label>
          Windows (days){' '}
          <input
            value={form.windows}
            onChange={(e) => setForm({ ...form, windows: e.target.value })}
            size={12}
          />
        </label>
        <label>
          Levels{' '}
          <input
            value={form.levels}
            onChange={(e) => setForm({ ...form, levels: e.target.value })}
            size={12}
          />
        </label>
        <label>
          Highlight ≥{' '}
          <input
            value={form.hl}
            onChange={(e) => setForm({ ...form, hl: e.target.value })}
            size={5}
          />
        </label>
        <button type="submit" className="btn">
          Apply
        </button>
        <label className="rows">
          Rows{' '}
          <select value={qs.rows} onChange={(e) => setQs({ rows: e.target.value })}>
            {['100', '200', '500', '1000'].map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>
        </label>
      </form>
      {error ? <LoadError error={error} /> : null}
      {SYMS.map((s) => (
        <div className="panel" key={s}>
          <div className="panel-head">
            <h2>{s} hourly</h2>
            <span className="hint">newest first · CMC rolling 24 h volume at each hour's end</span>
          </div>
          <StatusLine sym={s} c={ev[s]?.coverage ?? null} />
          <SeriesTable
            sym={s}
            interval="1h"
            windows={qs.windows}
            levels={qs.levels}
            hl={qs.hl}
            limit={Number(qs.rows)}
            chart
          />
        </div>
      ))}
      <div className="panel">
        <div className="panel-head">
          <h2>Context events</h2>
          {seg('period', PERIODS, 'Period')}
        </div>
        <div className="toolbar">
          {seg(
            'view',
            [
              ['events', 'Events'],
              ['episodes', 'Episodes'],
              ['days', 'Per day'],
            ],
            'View',
          )}
          {seg(
            'sym',
            [
              ['all', 'Both'],
              ['BTC', 'BTC'],
              ['ETH', 'ETH'],
            ],
            'Symbol',
          )}
          {seg('type', [['all', 'All types'], ...TYPES.map((t) => [t, t] as const)], 'Type')}
          {qs.view === 'events'
            ? seg(
                'level',
                [
                  ['all', 'Any level'],
                  ...(ev.BTC?.parameters.volumeLevels ?? ['1.2', '1.5', '2']).map(
                    (l) => [l, `≥ ${l}×`] as const,
                  ),
                ],
                'Level',
              )
            : null}
        </div>
        <div className="table-wrap">
          {!ev.BTC || !ev.ETH ? (
            <SkeletonTable rows={4} />
          ) : qs.view === 'episodes' ? (
            <Table
              cols={episodeCols}
              rows={episodes}
              rowKey={(e) => `${e.symbol}${e.type}${e.startTs}`}
              empty="No episodes in this period."
            />
          ) : qs.view === 'days' ? (
            <Table
              cols={[
                { label: 'Day (UTC)', render: ([d]) => <span className="mono">{d}</span> },
                ...dayKeys.map((k) => ({
                  label: k.replace('_', ' '),
                  num: true,
                  render: ([, r]: [string, Record<string, number>]) => fmtInt(r[k] ?? 0),
                })),
              ]}
              rows={perDay}
              rowKey={([d]) => d}
              empty="No events in this period."
            />
          ) : (
            <Table cols={eventCols} rows={events} rowKey={(e) => e.id} empty="No events match." />
          )}
        </div>
        <p className="muted small">
          Parameters {ev.BTC?.parameters.version ?? '…'}: VOLUME_HIGH when any window's multiple
          reaches the lowest level; PRICE_DROP / PRICE_PUMP at −2 / −3 / −5 % and +2 / +3 / +5 %
          over 1 / 6 / 24 h. Consecutive hours of one type form an episode.
        </p>
      </div>
      {SYMS.map((s) => (
        <div className="panel" key={`${s}-d`}>
          <div className="panel-head">
            <h2>{s} daily (UTC day)</h2>
            <span className="hint">compare with CoinMarketCap's Historical Data</span>
          </div>
          <StatusLine sym={s} c={ev[s]?.coverageDaily ?? null} />
          <SeriesTable
            sym={s}
            interval="1d"
            windows={qs.windows}
            levels={qs.levels}
            hl={qs.hl}
            limit={60}
            chart={false}
          />
        </div>
      ))}
    </>
  );
}
