// Backtest Lab tab (docs/backtest-lab.md, README_FOR_DEVELOPER_EN § 2, § 5.2): the Lab's own page
// with its saved backtests, and the stored PAPER forward test of its frozen strategies (A, B, C, S,
// E). Every number comes from `GET /api/lab/forward` as the worker stored it; this page formats,
// sorts and pages. Paper only: no order, not confirmed, not advice; every strategy is NOT RELIABLE.
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { LoadError, SkeletonTable } from '../../components/ui';
import { api } from '../../lib/api';
import { apiIsCrossOrigin, apiUrl } from '../../lib/config';
import { useQueryState } from '../../lib/routes';

import { EquityChart } from './EquityChart';
import {
  type SortDir,
  iranTime,
  minutesText,
  pct,
  price,
  reasonText,
  skipList,
  sortBy,
  timeLeft,
  tone,
  usdt,
} from './lab-format';
import './lab.css';
import type {
  LabForward,
  LabMetrics,
  LabOpenPosition,
  LabQuote,
  LabStrategy,
  LabTrade,
  LabUnchanged,
} from './types';

/** How often an open page asks whether the stored results changed (a short answer when not). */
const CHECK_MS = 30_000;
const PAGE_SIZE = 50;
const PAPER = 'paper · not confirmed';

const DEFAULTS = { tab: 'forward', s: 'A', sort: 'net', dir: 'desc', show: 'all', page: '1' };

// ── Data ────────────────────────────────────────────────────────────────────────────────

interface Live {
  quotes: Record<string, LabQuote>;
  lastRun: string | null;
  dataThrough: string | null;
}

function useLabForward() {
  const [data, setData] = useState<LabForward | null>(null);
  const [live, setLive] = useState<Live | null>(null);
  const [error, setError] = useState<unknown>(null);
  const sig = useRef<string | null>(null);
  const busy = useRef(false);
  const load = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    try {
      const r = await api<LabForward | LabUnchanged>(
        `lab/forward${sig.current ? `?unless=${sig.current}` : ''}`,
      );
      if (r.unchanged) setLive({ quotes: r.live, lastRun: r.lastRun, dataThrough: r.dataThrough });
      else {
        sig.current = r.sig;
        setData(r);
        setLive(null);
      }
      setError(null);
    } catch (e) {
      setError(e);
    } finally {
      busy.current = false;
    }
  }, []);
  useEffect(() => {
    void load();
    const id = setInterval(() => {
      if (!document.hidden) void load();
    }, CHECK_MS);
    const onVis = () => {
      if (!document.hidden) void load();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [load]);
  return { data, live, error };
}

/** The current time, ticking every second while `on` (countdowns of open positions). */
function useNow(on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return undefined;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [on]);
  return now;
}

// ── Page ────────────────────────────────────────────────────────────────────────────────

export default function BacktestLab() {
  const [qs, setQs] = useQueryState(DEFAULTS);
  const tab = qs.tab === 'backtest' ? 'backtest' : 'forward';
  // The Lab's page is loaded when its tab is first opened, then kept (its own state survives).
  const [framed, setFramed] = useState(tab === 'backtest');
  if (tab === 'backtest' && !framed) setFramed(true);
  const { data, live, error } = useLabForward();
  const onTabKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    const other = tab === 'forward' ? 'backtest' : 'forward';
    setQs({ tab: other });
    document.getElementById(`lab-tab-${other}`)?.focus();
  };

  return (
    <>
      <PaperBanner data={data} />
      <div className="lab-tabbar">
        <div className="ov-tabs" role="tablist" aria-label="Backtest Lab view" onKeyDown={onTabKey}>
          {(
            [
              ['forward', 'Forward test (paper)'],
              ['backtest', 'Backtest results'],
            ] as const
          ).map(([k, l]) => (
            <button
              key={k}
              type="button"
              role="tab"
              id={`lab-tab-${k}`}
              aria-controls={`lab-pane-${k}`}
              aria-selected={tab === k}
              tabIndex={tab === k ? 0 : -1}
              className={tab === k ? 'on' : undefined}
              onClick={() => setQs({ tab: k })}
            >
              {l}
            </button>
          ))}
        </div>
      </div>
      <div
        role="tabpanel"
        className="lab-pane"
        id="lab-pane-forward"
        aria-labelledby="lab-tab-forward"
        hidden={tab !== 'forward'}
      >
        {error && !data ? <LoadError error={error} /> : null}
        {!data && !error ? (
          <SkeletonTable rows={6} label="Loading the paper forward test…" />
        ) : null}
        {data ? <ForwardPane data={data} live={live} stale={!!error} /> : null}
      </div>
      <div
        role="tabpanel"
        className="lab-pane"
        id="lab-pane-backtest"
        aria-labelledby="lab-tab-backtest"
        hidden={tab !== 'backtest'}
      >
        {framed ? <BacktestPane /> : null}
      </div>
    </>
  );
}

function PaperBanner({ data }: { data: LabForward | null }) {
  return (
    <div className="lab-banner" role="note">
      <b>
        {data?.banner ??
          'Paper trading only - not confirmed - not advice. Futures 1-minute candles; same-minute stop/target counted as stop first.'}
      </b>
      <details>
        <summary>
          {data ? `All ${data.strategies.length} strategies are` : 'Every strategy is'} NOT
          RELIABLE. Data limits
        </summary>
        <ul>
          {(data?.limits ?? []).map((l) => (
            <li key={l}>{l}</li>
          ))}
          {data ? (
            <li>
              Costs (the Lab’s assumptions): fee {data.costs.feePct}% and slippage{' '}
              {data.costs.slipPct}% per side, funding {data.costs.fundPct8h}%, maintenance margin{' '}
              {data.costs.mmrPct}%.
            </li>
          ) : null}
        </ul>
      </details>
    </div>
  );
}

// ── Backtest results: the Lab's own page ───────────────────────────────────────────────────

function BacktestPane() {
  const src = apiUrl('lab/backtest/Backtest_Lab.html');
  const open = (
    <a href={src} target="_blank" rel="noopener noreferrer">
      Open in a new tab
    </a>
  );
  if (apiIsCrossOrigin())
    return (
      <div className="panel">
        <p className="muted small">
          The Lab’s page is shown inside this tab only when the dashboard and the API share one
          origin. {open} (signed in to the API’s origin).
        </p>
      </div>
    );
  return (
    <div className="panel lab-frame-panel">
      <div className="panel-head">
        <h2>The Lab’s saved backtests</h2>
        <span className="hint">
          as delivered on 10 Dec 2026, checked by hash · {PAPER} · {open}
        </span>
      </div>
      <iframe
        className="lab-frame"
        src={src}
        title="Backtest Lab: the Lab’s saved backtest results"
        sandbox="allow-scripts allow-same-origin allow-downloads allow-modals"
        referrerPolicy="no-referrer"
      />
    </div>
  );
}

// ── Forward test ────────────────────────────────────────────────────────────────────────

function ForwardPane({
  data,
  live,
  stale,
}: {
  data: LabForward;
  live: Live | null;
  stale: boolean;
}) {
  const [qs, setQs] = useQueryState(DEFAULTS);
  const lastRun = live?.lastRun ?? data.lastRun;
  const dataThrough = live?.dataThrough ?? data.dataThrough;
  const strategies = data.strategies;
  const selected = strategies.find((s) => s.key === qs.s) ?? strategies[0] ?? null;
  const anyOpen = strategies.some((s) => s.open.length > 0);
  const now = useNow(anyOpen);
  const computed = strategies.filter((s) => s.state === 'OK').length;

  return (
    <>
      <div className="lab-status muted small">
        <span>
          Last run <b>{iranTime(lastRun)}</b> · candles through <b>{iranTime(dataThrough)}</b> (Iran
          time)
        </span>
        <span>
          Checked every 20 s; new Futures candles arrive about every 5 min in a signal’s first 6 h,
          every 15 min after.
        </span>
        {stale ? (
          <span className="lab-neg">This page could not refresh: the numbers may be old.</span>
        ) : null}
        {!data.engine.ok ? (
          <span className="lab-neg">Engine not loaded: {data.engine.problem}</span>
        ) : null}
        {!data.worker.enabled ? (
          <span className="lab-neg">The forward worker is switched off.</span>
        ) : null}
        {data.engine.ok && computed < strategies.length ? (
          <span>Not computed yet: the worker has not stored a result for every rule.</span>
        ) : null}
      </div>
      <div className="lab-cards">
        {strategies.map((s) => (
          <StrategyCard
            key={s.key}
            s={s}
            on={s.key === selected?.key}
            onPick={() => setQs({ s: s.key, page: 1 })}
          />
        ))}
      </div>
      <Comparison
        strategies={strategies}
        sort={qs.sort}
        dir={qs.dir as SortDir}
        onSort={(sort, dir) => setQs({ sort, dir })}
      />
      {selected ? <StrategyDetail s={selected} data={data} live={live} now={now} /> : null}
    </>
  );
}

function StrategyCard({ s, on, onPick }: { s: LabStrategy; on: boolean; onPick: () => void }) {
  const w = s.whole;
  const f = s.forward;
  return (
    <button
      type="button"
      className={`lab-card${on ? ' on' : ''}`}
      aria-pressed={on}
      onClick={onPick}
    >
      <span className="lab-card-head">
        <b>{s.name}</b>
        <span className="chip rose">{s.label}</span>
      </span>
      <span className="muted small">
        {s.side} · {s.leverage}× · margin {s.marginUsdt} USDT
        {s.maxOpen ? ` · max ${s.maxOpen} open` : ''} · hold {s.holdHours} h
      </span>
      {w ? (
        <>
          <span className="lab-equity">
            <span className="tile-label">Equity</span>
            <b>{usdt(w.equityUsdt, { signed: false })}</b>
            <span className={tone(w.netUsdt)}>
              {usdt(w.netUsdt)} ({pct(w.netPct)})
            </span>
          </span>
          <CardFacts m={w} />
          <span className="lab-since">
            <span className="tile-label">since freeze {iranTime(f?.since ?? s.frozenAt)}</span>
            {f ? (
              <span>
                {f.positions} positions · <span className={tone(f.netUsdt)}>{usdt(f.netUsdt)}</span>{' '}
                ({pct(f.netPct)}) · win {pct(f.winPct, { digits: 0, signed: false })} · open{' '}
                {f.open}
              </span>
            ) : null}
          </span>
        </>
      ) : (
        <span className="muted small">Not computed yet.</span>
      )}
      <span className="lab-paper">{PAPER}</span>
    </button>
  );
}

function CardFacts({ m }: { m: LabMetrics }) {
  return (
    <span className="lab-facts">
      <span>
        <i>Positions</i> {m.positions}
      </span>
      <span>
        <i>Win</i> {pct(m.winPct, { digits: 1, signed: false })}
      </span>
      <span className="lab-wide">
        <i>Max drawdown</i> {usdt(m.maxDrawdownUsdt, { signed: false })} (
        {pct(m.maxDrawdownPct, { signed: false })})
      </span>
      <span>
        <i>Open now</i> {m.open}
      </span>
      <span title="Stop and target in the same minute: counted as the stop">
        <i>Worst case</i> {m.worstCase}
      </span>
      {m.dataGaps ? (
        <span className="lab-neg">
          <i>Data gaps</i> {m.dataGaps}
        </span>
      ) : null}
    </span>
  );
}

// ── Comparison ──────────────────────────────────────────────────────────────────────────

/** Table cells: the unit is in the column header. */
const amount = (n: number | null | undefined) => usdt(n, { signed: false, unit: false });
const signedAmount = (n: number | null | undefined) => usdt(n, { unit: false });

const COMPARE: ReadonlyArray<{
  k: string;
  label: string;
  value: (s: LabStrategy) => number | string | null;
  show: (s: LabStrategy) => ReactNode;
}> = [
  { k: 'name', label: 'Strategy', value: (s) => s.key, show: (s) => <b>{s.name}</b> },
  {
    k: 'equity',
    label: 'Equity USDT',
    value: (s) => s.whole?.equityUsdt ?? null,
    show: (s) => amount(s.whole?.equityUsdt),
  },
  {
    k: 'net',
    label: 'Net USDT',
    value: (s) => s.whole?.netUsdt ?? null,
    show: (s) => <Signed v={s.whole?.netUsdt} f={signedAmount} />,
  },
  {
    k: 'netPct',
    label: 'Net %',
    value: (s) => s.whole?.netPct ?? null,
    show: (s) => <Signed v={s.whole?.netPct} f={pct} />,
  },
  {
    k: 'positions',
    label: 'Positions',
    value: (s) => s.whole?.positions ?? null,
    show: (s) => s.whole?.positions ?? '—',
  },
  {
    k: 'win',
    label: 'Win %',
    value: (s) => s.whole?.winPct ?? null,
    show: (s) => pct(s.whole?.winPct, { digits: 1, signed: false }),
  },
  {
    k: 'dd',
    label: 'Max DD USDT',
    value: (s) => s.whole?.maxDrawdownUsdt ?? null,
    show: (s) => amount(s.whole?.maxDrawdownUsdt),
  },
  {
    k: 'ddPct',
    label: 'DD %',
    value: (s) => s.whole?.maxDrawdownPct ?? null,
    show: (s) => pct(s.whole?.maxDrawdownPct, { signed: false }),
  },
  {
    k: 'open',
    label: 'Open',
    value: (s) => s.whole?.open ?? null,
    show: (s) => s.whole?.open ?? '—',
  },
  {
    k: 'worst',
    label: 'Worst case',
    value: (s) => s.whole?.worstCase ?? null,
    show: (s) => s.whole?.worstCase ?? '—',
  },
  {
    k: 'fwdPositions',
    label: 'Since freeze: positions',
    value: (s) => s.forward?.positions ?? null,
    show: (s) => s.forward?.positions ?? '—',
  },
  {
    k: 'fwdNet',
    label: 'Since freeze: net USDT',
    value: (s) => s.forward?.netUsdt ?? null,
    show: (s) => <Signed v={s.forward?.netUsdt} f={signedAmount} />,
  },
  {
    k: 'fwdWin',
    label: 'Since freeze: win %',
    value: (s) => s.forward?.winPct ?? null,
    show: (s) => pct(s.forward?.winPct, { digits: 1, signed: false }),
  },
];

const Signed = ({
  v,
  f,
}: {
  v: number | null | undefined;
  f: (n: number | null | undefined) => string;
}) => <span className={tone(v)}>{f(v)}</span>;

function Comparison({
  strategies,
  sort,
  dir,
  onSort,
}: {
  strategies: LabStrategy[];
  sort: string;
  dir: SortDir;
  onSort: (sort: string, dir: SortDir) => void;
}) {
  const col = COMPARE.find((c) => c.k === sort) ?? COMPARE[2]!;
  const rows = sortBy(strategies, col.value, dir === 'asc' ? 'asc' : 'desc');
  return (
    <div className="panel">
      <div className="panel-head">
        <h2>All {strategies.length} strategies</h2>
        <span className="hint">whole continuous account from 27 Nov 2026 · {PAPER}</span>
      </div>
      <div className="table-wrap">
        <table className="lab-table lab-compare">
          <thead>
            <tr>
              {COMPARE.map((c) => {
                const on = c.k === col.k;
                return (
                  <th
                    key={c.k}
                    scope="col"
                    className={c.k === 'name' ? undefined : 'num'}
                    aria-sort={on ? (dir === 'asc' ? 'ascending' : 'descending') : 'none'}
                  >
                    <button
                      type="button"
                      className="lab-sort"
                      onClick={() => onSort(c.k, on && dir === 'desc' ? 'asc' : 'desc')}
                    >
                      {c.label}
                      {on ? (dir === 'asc' ? ' ▲' : ' ▼') : ''}
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => (
              <tr key={s.key}>
                {COMPARE.map((c) => (
                  <td key={c.k} className={c.k === 'name' ? undefined : 'num'}>
                    {c.show(s)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ── One strategy ────────────────────────────────────────────────────────────────────────

function StrategyDetail({
  s,
  data,
  live,
  now,
}: {
  s: LabStrategy;
  data: LabForward;
  live: Live | null;
  now: number;
}) {
  return (
    <>
      <div className="panel">
        <div className="panel-head">
          <h2>{s.name}</h2>
          <span className="chip rose">{s.label}</span>
          <span className="hint">
            rule {s.hash}
            {s.hashVerified ? null : <span className="lab-tag worst">hash not verified</span>} ·
            frozen {iranTime(s.frozenAt, { seconds: true })} (Iran) · {s.eventsUsable} of{' '}
            {s.eventsChecked} signals usable
          </span>
        </div>
        <p className="lab-rule">{s.ruleText}</p>
        {s.hashVerified ? null : (
          <p className="muted small">
            The Lab’s frozen file does not reproduce the hash {s.hash} (the other strategies’ files
            do). The rule is the same in all the Lab’s files and runs as delivered; the question is
            with the Lab.
          </p>
        )}
        <p className="muted small">
          Entry{' '}
          {s.entryDelayMinutes
            ? `at the open of the first candle ${s.entryDelayMinutes} min after the start`
            : 'at the Futures reference price'}
          ; time exit after {s.holdHours} h. Computed {iranTime(s.computedAt)} · candles through{' '}
          {iranTime(s.dataThrough)}.
        </p>
        {s.whole ? <SkipLines whole={s.whole} forward={s.forward} /> : null}
      </div>
      <OpenPositions s={s} live={live} now={now} />
      <div className="panel">
        <div className="panel-head">
          <h2>Equity</h2>
          <span className="hint">
            realized after each exit, dashed with open positions · {PAPER}
          </span>
        </div>
        <EquityChart
          curve={s.curve}
          openTail={s.curveOpenTail}
          frozenAtMs={Date.parse(s.frozenAt)}
          capital={data.capitalUsdt}
          nowMs={Date.parse(data.now)}
          label={`${s.name}: paper equity from ${iranTime(data.firstSignalAt)}`}
        />
      </div>
      <Days s={s} />
      <Trades s={s} />
    </>
  );
}

function SkipLines({ whole, forward }: { whole: LabMetrics; forward: LabMetrics | null }) {
  const line = (label: string, m: LabMetrics) => {
    const list = skipList(m.skips);
    return (
      <p className="small">
        <span className="muted">{label}:</span>{' '}
        {list.length
          ? list.map(([k, n], i) => (
              <span key={k}>
                {i ? ' · ' : ''}
                {reasonText(k)} {n}
              </span>
            ))
          : 'none'}
      </p>
    );
  };
  return (
    <div className="lab-skips">
      {line('Signals not traded, whole account', whole)}
      {forward ? line('since freeze', forward) : null}
    </div>
  );
}

function OpenPositions({ s, live, now }: { s: LabStrategy; live: Live | null; now: number }) {
  if (!s.open.length) return null;
  return (
    <div className="panel">
      <div className="panel-head">
        <h2>Open positions ({s.open.length})</h2>
        <span className="hint">decided only on closed 1-minute candles · {PAPER}</span>
      </div>
      <div className="lab-open-list">
        {s.open.map((o) => (
          <OpenCard
            key={o.eventId}
            o={o}
            quote={live?.quotes[o.eventId] ?? o.latestQuote}
            now={now}
          />
        ))}
      </div>
    </div>
  );
}

function OpenCard({ o, quote, now }: { o: LabOpenPosition; quote: LabQuote | null; now: number }) {
  const left = Date.parse(o.timeExitAt) - now;
  const since = Math.max(
    0,
    Math.floor((Math.floor(now / 60_000) * 60_000 - Date.parse(o.currentAt)) / 60_000),
  );
  return (
    <div className="lab-open">
      <div className="lab-open-head">
        <b>{o.symbol}</b>
        <span className="lab-tag open">OPEN</span>
        <span className={`lab-tag ${o.phase}`}>{o.phase}</span>
        <span className="muted small">
          {o.side} · entered {iranTime(o.entryAt)} at {price(o.entryPrice)}
        </span>
        {o.dataGapNow || since > 30 ? <span className="lab-tag gap">data gap</span> : null}
      </div>
      <dl className="kv lab-kv">
        <div>
          <dt>Last closed candle</dt>
          <dd>
            {price(o.currentPrice)} <span className="muted">at {iranTime(o.currentAt)}</span>
          </dd>
        </div>
        <div>
          <dt>Unrealized</dt>
          <dd className={tone(o.unrealizedUsdt)}>
            {pct(o.unrealizedPct)} · {usdt(o.unrealizedUsdt)}
          </dd>
        </div>
        <div>
          <dt>Stop now</dt>
          <dd>
            {o.stop ? (
              <>
                {price(o.stop.price)} ({pct(o.stop.pct)}, {reasonText(o.stop.kind).toLowerCase()})
              </>
            ) : (
              'none'
            )}
            {o.liquidationPrice !== null ? (
              <span className="muted"> · liquidation {price(o.liquidationPrice)}</span>
            ) : null}
          </dd>
        </div>
        <div>
          <dt>Targets</dt>
          <dd>
            {o.targets.length
              ? o.targets.map((t, i) => (
                  <span key={t.n} className={t.filledAt ? 'lab-pos' : undefined}>
                    {i ? ' · ' : ''}
                    {t.filledAt ? '✓ ' : ''}
                    {price(t.price)} ({pct(t.pct)}, {Math.round(t.fraction * 100)}%)
                  </span>
                ))
              : 'none'}
          </dd>
        </div>
        <div>
          <dt>Time exit</dt>
          <dd>
            {timeLeft(left)} <span className="muted">· {iranTime(o.timeExitAt)}</span>
          </dd>
        </div>
        <div>
          <dt>Latest Futures price</dt>
          <dd>
            {quote ? (
              <>
                {price(quote.price)}{' '}
                <span className="muted">
                  at {iranTime(quote.at, { seconds: true })} · view only, decides nothing
                </span>
              </>
            ) : (
              <span className="muted">none observed</span>
            )}
          </dd>
        </div>
      </dl>
      <p className="muted small">
        {since
          ? `${minutesText(since)} since the last closed candle the engine used.`
          : 'Up to date with the stored candles.'}{' '}
        {PAPER}.
      </p>
    </div>
  );
}

function Days({ s }: { s: LabStrategy }) {
  const days = useMemo(() => [...s.days].reverse(), [s.days]);
  return (
    <div className="panel">
      <div className="panel-head">
        <h2>Profit by day</h2>
        <span className="hint">
          Iran date of the entry · % of the starting 1,000 USDT · {PAPER}
        </span>
      </div>
      {days.length ? (
        <div className="table-wrap lab-days">
          <table className="lab-table">
            <thead>
              <tr>
                <th scope="col">Day (Iran)</th>
                <th scope="col" className="num">
                  Positions
                </th>
                <th scope="col" className="num">
                  of them forward
                </th>
                <th scope="col" className="num">
                  Still open
                </th>
                <th scope="col" className="num">
                  USDT
                </th>
                <th scope="col" className="num">
                  % of capital
                </th>
              </tr>
            </thead>
            <tbody>
              {days.map((d) => (
                <tr key={d.day}>
                  <td className="mono">{d.day}</td>
                  <td className="num">{d.positions}</td>
                  <td className="num">{d.forward || ''}</td>
                  <td className="num">{d.open || ''}</td>
                  <td className="num">
                    <Signed v={d.pnlUsdt} f={signedAmount} />
                  </td>
                  <td className="num">
                    <Signed v={d.pct} f={pct} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="empty">No position yet.</div>
      )}
    </div>
  );
}

const SHOWS = [
  ['all', 'All rule trades'],
  ['taken', 'Taken'],
  ['skipped', 'Skipped'],
  ['open', 'Open'],
  ['forward', 'Forward'],
  ['backtest', 'Backtest'],
] as const;

function Trades({ s }: { s: LabStrategy }) {
  const [qs, setQs] = useQueryState(DEFAULTS);
  const rows = useMemo(() => {
    const f: Record<string, (t: LabTrade) => boolean> = {
      taken: (t) => t.taken,
      skipped: (t) => !t.taken,
      open: (t) => t.status === 'OPEN',
      forward: (t) => t.phase === 'forward',
      backtest: (t) => t.phase === 'backtest',
    };
    const keep = f[qs.show];
    return keep ? s.trades.filter(keep) : s.trades;
  }, [s.trades, qs.show]);
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const page = Math.min(pages, Math.max(1, Number(qs.page) || 1));
  const shown = rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  return (
    <div className="panel">
      <div className="panel-head">
        <h2>Trades</h2>
        <span className="hint">newest first · result on the position’s margin · {PAPER}</span>
      </div>
      <div className="toolbar">
        <div className="seg" role="group" aria-label="Show">
          {SHOWS.map(([k, l]) => (
            <button
              key={k}
              type="button"
              aria-pressed={qs.show === k}
              onClick={() => setQs({ show: k, page: 1 })}
            >
              {l}
            </button>
          ))}
        </div>
      </div>
      {shown.length ? (
        <div className="table-wrap">
          <table className="lab-table">
            <thead>
              <tr>
                <th scope="col">Entry (Iran)</th>
                <th scope="col">Coin</th>
                <th scope="col">Side</th>
                <th scope="col" className="num">
                  Entry price
                </th>
                <th scope="col">Exit (Iran)</th>
                <th scope="col" className="num">
                  Exit price
                </th>
                <th scope="col">Reason</th>
                <th scope="col" className="num">
                  Result %
                </th>
                <th scope="col" className="num">
                  USDT
                </th>
                <th scope="col">Account</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((t) => (
                <tr key={t.eventId} className={t.taken ? undefined : 'lab-skipped'}>
                  <td className="mono">
                    {iranTime(t.entryAt)} <span className={`lab-tag ${t.phase}`}>{t.phase}</span>
                  </td>
                  <td>
                    <b>{t.symbol}</b> <span className="muted small">{'★'.repeat(t.stars)}</span>
                  </td>
                  <td>{t.side}</td>
                  <td className="num">{price(t.entryPrice)}</td>
                  <td className="mono">
                    {t.status === 'OPEN' ? (
                      <>
                        <span className="lab-tag open">OPEN</span>{' '}
                        <span className="muted">mark {iranTime(t.markAt)}</span>
                      </>
                    ) : (
                      iranTime(t.exitAt)
                    )}
                  </td>
                  <td className="num">{price(t.status === 'OPEN' ? t.markPrice : t.exitPrice)}</td>
                  <td>
                    {reasonText(t.reason)}
                    {t.worstCase ? (
                      <span
                        className="lab-tag worst"
                        title="Stop and target in the same minute: counted as the stop"
                      >
                        worst case
                      </span>
                    ) : null}
                    {t.dataGap ? (
                      <span
                        className="lab-tag gap"
                        title={`${t.gapMinutes} minutes without a candle`}
                      >
                        data gap
                      </span>
                    ) : null}
                  </td>
                  <td className="num">
                    <Signed v={t.retPct} f={pct} />
                  </td>
                  <td className="num">
                    {t.taken ? <Signed v={t.resultUsdt} f={signedAmount} /> : '—'}
                  </td>
                  <td>
                    {t.taken ? (
                      `taken, ${t.marginUsdt} USDT margin`
                    ) : (
                      <span className="muted">skipped: {reasonText(t.skipReason ?? '')}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="empty">No trade matches.</div>
      )}
      {rows.length > PAGE_SIZE ? (
        <div className="toolbar lab-pager">
          <span>
            {rows.length} trades, page {page} of {pages}
          </span>
          <button
            type="button"
            className="btn"
            disabled={page <= 1}
            onClick={() => setQs({ page: page - 1 })}
          >
            Previous
          </button>
          <button
            type="button"
            className="btn"
            disabled={page >= pages}
            onClick={() => setQs({ page: page + 1 })}
          >
            Next
          </button>
        </div>
      ) : null}
    </div>
  );
}
