// Backtest Lab tab (docs/backtest-lab.md, PROMPT_EN § 5): the stored PAPER accounts of the Lab's
// frozen strategies (A, B, C, S, E), in two views with the same features: Backtest (trades of
// signals up to each rule's freeze) and Forward (after it). Every number comes from
// `GET /api/lab/forward` and `GET /api/lab/trades/…/chart` as the worker stored them; this page
// formats, sorts and pages. Paper only: no order, not confirmed, not advice; every strategy is NOT
// RELIABLE. No embedded page (PROMPT § 7.6).
import {
  Fragment,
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
import { useQueryState } from '../../lib/routes';

import { EquityChart } from './EquityChart';
import { TradeChart } from './TradeChart';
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
import { stopKindText } from './trade-chart';
import type {
  LabAcceptance,
  LabDay,
  LabForward,
  LabMetrics,
  LabOpenPosition,
  LabPhase,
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

/** The numbers a view shows: Backtest = the backtest phase alone; Forward = the whole account. */
const metricsOf = (s: LabStrategy, phase: LabPhase): LabMetrics | null =>
  phase === 'backtest' ? s.backtest : s.whole;

// ── Page ────────────────────────────────────────────────────────────────────────────────

const VIEWS: ReadonlyArray<readonly [LabPhase, string]> = [
  ['backtest', 'Backtest'],
  ['forward', 'Forward'],
];

export default function BacktestLab() {
  const [qs, setQs] = useQueryState(DEFAULTS);
  const phase: LabPhase = qs.tab === 'backtest' ? 'backtest' : 'forward';
  const { data, live, error } = useLabForward();
  const onTabKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    const other = phase === 'forward' ? 'backtest' : 'forward';
    setQs({ tab: other, page: 1 });
    document.getElementById(`lab-tab-${other}`)?.focus();
  };

  return (
    <>
      <PaperBanner data={data} />
      <div className="lab-tabbar">
        <div className="ov-tabs" role="tablist" aria-label="Backtest Lab view" onKeyDown={onTabKey}>
          {VIEWS.map(([k, l]) => (
            <button
              key={k}
              type="button"
              role="tab"
              id={`lab-tab-${k}`}
              aria-controls="lab-pane"
              aria-selected={phase === k}
              tabIndex={phase === k ? 0 : -1}
              className={phase === k ? 'on' : undefined}
              onClick={() => setQs({ tab: k, page: 1 })}
            >
              {l}
            </button>
          ))}
        </div>
        <span className="muted small">
          {phase === 'backtest'
            ? 'Trades of signals up to each rule’s freeze'
            : 'Trades of signals after each rule’s freeze, on the same continuous account'}
        </span>
      </div>
      <div role="tabpanel" className="lab-pane" id="lab-pane" aria-labelledby={`lab-tab-${phase}`}>
        {error && !data ? <LoadError error={error} /> : null}
        {!data && !error ? <SkeletonTable rows={6} label="Loading the paper accounts…" /> : null}
        {data ? <LabView data={data} live={live} stale={!!error} phase={phase} /> : null}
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
              Costs (the Lab’s assumptions, stored with each strategy): fee {data.costs.feePct}% and
              slippage {data.costs.slipPct}% per side, funding {data.costs.fundPct8h}%, maintenance
              margin {data.costs.mmrPct}% (isolated).
            </li>
          ) : null}
        </ul>
      </details>
    </div>
  );
}

// ── One view ────────────────────────────────────────────────────────────────────────────

function LabView({
  data,
  live,
  stale,
  phase,
}: {
  data: LabForward;
  live: Live | null;
  stale: boolean;
  phase: LabPhase;
}) {
  const [qs, setQs] = useQueryState(DEFAULTS);
  const lastRun = live?.lastRun ?? data.lastRun;
  const dataThrough = live?.dataThrough ?? data.dataThrough;
  const strategies = data.strategies;
  const selected = strategies.find((s) => s.key === qs.s) ?? strategies[0] ?? null;
  const anyOpen = strategies.some((s) => s.open.length > 0);
  const now = useNow(anyOpen);
  const computed = strategies.filter((s) => s.state === 'OK').length;
  const refreshKey = `${data.sig}|${dataThrough ?? ''}`;

  return (
    <>
      <div className="lab-status muted small">
        <span>
          Last run <b>{iranTime(lastRun)}</b> · candles through <b>{iranTime(dataThrough)}</b> (Iran
          time)
        </span>
        <span>
          The worker checks every 20 s and recomputes when new Futures candles are stored (about
          every 5 min in a signal’s first 6 h, every 15 min after).
        </span>
        {stale ? (
          <span className="lab-neg">This page could not refresh: the numbers may be old.</span>
        ) : null}
        {!data.engine.ok ? (
          <span className="lab-neg">Engine not loaded: {data.engine.problem}</span>
        ) : null}
        {!data.worker.enabled ? <span className="lab-neg">The worker is switched off.</span> : null}
        {data.engine.ok && computed < strategies.length ? (
          <span>Not computed yet: the worker has not stored a result for every rule.</span>
        ) : null}
      </div>
      <Acceptance a={data.acceptance} />
      <div className="lab-cards">
        {strategies.map((s) => (
          <StrategyCard
            key={s.key}
            s={s}
            phase={phase}
            on={s.key === selected?.key}
            onPick={() => setQs({ s: s.key, page: 1 })}
          />
        ))}
      </div>
      <Comparison
        strategies={strategies}
        phase={phase}
        sort={qs.sort}
        dir={qs.dir as SortDir}
        onSort={(sort, dir) => setQs({ sort, dir })}
      />
      {selected ? (
        <StrategyDetail
          key={`${selected.key}-${phase}`}
          s={selected}
          data={data}
          live={live}
          now={now}
          phase={phase}
          refreshKey={refreshKey}
        />
      ) : null}
    </>
  );
}

/** The latest run of the acceptance checks (`lab:check`, PROMPT § 7.1–7.4) and its whole report. */
function Acceptance({ a }: { a: LabAcceptance | null }) {
  if (!a)
    return (
      <div className="lab-check muted small">
        Acceptance checks (PROMPT § 7.1–7.4): not run yet.
      </div>
    );
  const mark = (ok: boolean) => (ok ? 'passed' : 'NOT passed');
  return (
    <details className="lab-check muted small">
      <summary>
        Acceptance checks (PROMPT § 7.1–7.4):{' '}
        <b className={a.passed ? 'lab-pos' : 'lab-neg'}>{a.passed ? 'passed' : 'NOT passed'}</b>{' '}
        {iranTime(a.at)} (Iran)
        {a.currentEngine
          ? ' on this engine'
          : ` on another engine (${a.engineVersion}): run again`}{' '}
        · test_sim passes {a.testSim.passes} fails {a.testSim.fails} · golden check {mark(a.golden)}{' '}
        · repeat run {mark(a.repeat)} · no look-ahead{' '}
        {a.lookAheadTested ? mark(a.lookAhead) : 'not tested (no open trade then)'} · report
      </summary>
      <pre className="lab-check-report">{a.report}</pre>
    </details>
  );
}

function HashLine({ s }: { s: LabStrategy }) {
  return (
    <span className="lab-hash">
      hash <span className="mono">{s.hash}</span>{' '}
      {s.hashVerified ? (
        <span className="lab-tag ok">verified</span>
      ) : (
        <span className="lab-tag gap">not verified</span>
      )}{' '}
      · frozen {iranTime(s.frozenAt)}
    </span>
  );
}

function StrategyCard({
  s,
  phase,
  on,
  onPick,
}: {
  s: LabStrategy;
  phase: LabPhase;
  on: boolean;
  onPick: () => void;
}) {
  const m = metricsOf(s, phase);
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
      <HashLine s={s} />
      <span className="lab-card-rule">{s.text}</span>
      {m ? (
        <>
          <span className="lab-equity">
            <span className="tile-label">
              {phase === 'backtest'
                ? 'Backtest phase: equity at the freeze'
                : 'Whole continuous account: equity'}
            </span>
            <b>{usdt(m.equityUsdt, { signed: false })}</b>
            <span className={tone(m.netUsdt)}>
              {usdt(m.netUsdt)} ({pct(m.netPct)})
            </span>
          </span>
          <CardFacts m={m} />
          {phase === 'forward' ? (
            <span
              className="lab-since"
              title="Since freeze: the signals after the freeze alone, on top of the equity at the freeze (the Backtest view's equity: every position of the earlier signals counted to its exit or, still open, its last price). Equity = equity at the freeze + forward net (realized and unrealized), at the same run as the account equity above."
            >
              <span className="tile-label">since freeze {iranTime(f?.since ?? s.frozenAt)}</span>
              {f ? (
                <>
                  <span>
                    <span className={tone(f.netUsdt)}>{usdt(f.netUsdt)}</span> ({pct(f.netPct)}) on{' '}
                    {usdt(f.capitalUsdt, { signed: false })} at the freeze → equity{' '}
                    {usdt(f.equityUsdt, { signed: false })}
                  </span>
                  <CardFacts m={f} />
                </>
              ) : null}
            </span>
          ) : null}
        </>
      ) : (
        <span className="muted small">Not computed yet.</span>
      )}
      <span className="lab-paper">{PAPER}</span>
    </button>
  );
}

function CardFacts({ m }: { m: LabMetrics }) {
  const skips = skipList(m.skips);
  return (
    <span className="lab-facts">
      <span>
        <i>Trades</i> {m.ruleTrades}
      </span>
      <span>
        <i>Positions</i> {m.positions}
      </span>
      <span>
        <i>Win</i> {pct(m.winPct, { digits: 1, signed: false })}
      </span>
      <span>
        <i>Open now</i> {m.open}
      </span>
      <span className="lab-wide">
        <i>Max drawdown</i> {usdt(m.maxDrawdownUsdt, { signed: false })} (
        {pct(m.maxDrawdownPct, { signed: false })})
      </span>
      <span title="Stop and target in the same minute: counted as the stop">
        <i>Worst case</i> {m.worstCase}
      </span>
      {m.dataGaps ? (
        <span className="lab-neg">
          <i>Data gaps</i> {m.dataGaps}
        </span>
      ) : null}
      <span className="lab-wide lab-card-skips">
        <i>Skips</i>{' '}
        {skips.length ? skips.map(([k, n]) => `${reasonText(k)} ${n}`).join(' · ') : 'none'}
      </span>
    </span>
  );
}

// ── Comparison ──────────────────────────────────────────────────────────────────────────

/** Table cells: the unit is in the column header. */
const amount = (n: number | null | undefined) => usdt(n, { signed: false, unit: false });
const signedAmount = (n: number | null | undefined) => usdt(n, { unit: false });

const Signed = ({
  v,
  f,
}: {
  v: number | null | undefined;
  f: (n: number | null | undefined) => string;
}) => <span className={tone(v)}>{f(v)}</span>;

interface Column {
  k: string;
  label: string;
  value: (s: LabStrategy) => number | string | null;
  show: (s: LabStrategy) => ReactNode;
}

function metricColumns(
  prefix: string,
  label: string,
  pick: (s: LabStrategy) => LabMetrics | null,
): Column[] {
  const at = (s: LabStrategy) => pick(s);
  return [
    {
      k: `${prefix}equity`,
      label: `${label}Equity USDT`,
      value: (s) => at(s)?.equityUsdt ?? null,
      show: (s) => amount(at(s)?.equityUsdt),
    },
    {
      k: `${prefix}net`,
      label: `${label}Net USDT`,
      value: (s) => at(s)?.netUsdt ?? null,
      show: (s) => <Signed v={at(s)?.netUsdt} f={signedAmount} />,
    },
    {
      k: `${prefix}netPct`,
      label: `${label}Net %`,
      value: (s) => at(s)?.netPct ?? null,
      show: (s) => <Signed v={at(s)?.netPct} f={pct} />,
    },
    {
      k: `${prefix}trades`,
      label: `${label}Trades`,
      value: (s) => at(s)?.ruleTrades ?? null,
      show: (s) => at(s)?.ruleTrades ?? '—',
    },
    {
      k: `${prefix}positions`,
      label: `${label}Positions`,
      value: (s) => at(s)?.positions ?? null,
      show: (s) => at(s)?.positions ?? '—',
    },
    {
      k: `${prefix}win`,
      label: `${label}Win %`,
      value: (s) => at(s)?.winPct ?? null,
      show: (s) => pct(at(s)?.winPct, { digits: 1, signed: false }),
    },
    {
      k: `${prefix}dd`,
      label: `${label}Max DD USDT`,
      value: (s) => at(s)?.maxDrawdownUsdt ?? null,
      show: (s) => amount(at(s)?.maxDrawdownUsdt),
    },
    {
      k: `${prefix}ddPct`,
      label: `${label}DD %`,
      value: (s) => at(s)?.maxDrawdownPct ?? null,
      show: (s) => pct(at(s)?.maxDrawdownPct, { signed: false }),
    },
    {
      k: `${prefix}worst`,
      label: `${label}Worst case`,
      value: (s) => at(s)?.worstCase ?? null,
      show: (s) => at(s)?.worstCase ?? '—',
    },
    {
      k: `${prefix}open`,
      label: `${label}Open`,
      value: (s) => at(s)?.open ?? null,
      show: (s) => at(s)?.open ?? '—',
    },
  ];
}

const NAME_COLUMN: Column = {
  k: 'name',
  label: 'Strategy',
  value: (s) => s.key,
  show: (s) => <b>{s.name}</b>,
};

const COLUMNS: Record<LabPhase, Column[]> = {
  backtest: [NAME_COLUMN, ...metricColumns('', '', (s) => s.backtest)],
  forward: [
    NAME_COLUMN,
    ...metricColumns('', '', (s) => s.whole).filter((c) => c.k !== 'worst'),
    ...metricColumns('fwd', 'Since freeze: ', (s) => s.forward).filter((c) =>
      ['fwdnet', 'fwdnetPct', 'fwdpositions', 'fwdwin', 'fwdopen'].includes(c.k),
    ),
  ],
};

function Comparison({
  strategies,
  phase,
  sort,
  dir,
  onSort,
}: {
  strategies: LabStrategy[];
  phase: LabPhase;
  sort: string;
  dir: SortDir;
  onSort: (sort: string, dir: SortDir) => void;
}) {
  const cols = COLUMNS[phase];
  const col = cols.find((c) => c.k === sort) ?? cols[2]!;
  const rows = sortBy(strategies, col.value, dir === 'asc' ? 'asc' : 'desc');
  return (
    <div className="panel">
      <div className="panel-head">
        <h2>All {strategies.length} strategies</h2>
        <span className="hint">
          {phase === 'backtest'
            ? 'backtest phase: 27 Nov 2026 to each rule’s freeze, from 1,000 USDT'
            : 'whole continuous account from 27 Nov 2026, and the part since each freeze'}{' '}
          · {PAPER}
        </span>
      </div>
      <div className="table-wrap">
        <table className="lab-table lab-compare">
          <thead>
            <tr>
              {cols.map((c) => {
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
                {cols.map((c) => (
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
  phase,
  refreshKey,
}: {
  s: LabStrategy;
  data: LabForward;
  live: Live | null;
  now: number;
  phase: LabPhase;
  refreshKey: string;
}) {
  const m = metricsOf(s, phase);
  const trades = useMemo(() => s.trades.filter((t) => t.phase === phase), [s.trades, phase]);
  return (
    <>
      <div className="panel">
        <div className="panel-head">
          <h2>{s.name}</h2>
          <span className="chip rose">{s.label}</span>
          <span className="hint">
            <HashLine s={s} /> · {s.eventsUsable} of {s.eventsChecked} signals usable
          </span>
        </div>
        <p className="lab-rule">{s.text}</p>
        <p className="muted small">
          {s.side} · {s.leverage}× · margin {s.marginUsdt} USDT
          {s.maxOpen ? ` · at most ${s.maxOpen} open` : ''} · one position per coin · entry{' '}
          {s.entryDelayMinutes
            ? `at the open of the first candle ${s.entryDelayMinutes} min after the start`
            : 'at the Futures reference price'}
          ; time exit after {s.holdHours} h. Computed {iranTime(s.computedAt)} · candles through{' '}
          {iranTime(s.dataThrough)}.
        </p>
        {m ? (
          <SkipLines phase={phase} main={m} forward={phase === 'forward' ? s.forward : null} />
        ) : null}
      </div>
      <OpenPositions s={s} phase={phase} live={live} now={now} refreshKey={refreshKey} />
      <div className="panel">
        <div className="panel-head">
          <h2>Equity</h2>
          <span className="hint">
            {phase === 'backtest'
              ? 'one continuous account from 27 Nov 2026, up to the freeze'
              : 'one continuous account from 27 Nov 2026; forward part after the marker'}{' '}
            · realized after each exit, dashed with open positions · {PAPER}
          </span>
        </div>
        <EquityChart
          curve={s.curve}
          openTail={s.curveOpenTail}
          frozenAtMs={Date.parse(s.frozenAt)}
          capital={data.capitalUsdt}
          nowMs={Date.parse(data.now)}
          endMs={phase === 'backtest' ? Date.parse(s.frozenAt) : undefined}
          label={`${s.name}: paper equity from ${iranTime(data.firstSignalAt)}`}
        />
      </div>
      <Days s={s} phase={phase} trades={trades} refreshKey={refreshKey} />
      <Trades s={s} phase={phase} trades={trades} refreshKey={refreshKey} />
    </>
  );
}

function SkipLines({
  phase,
  main,
  forward,
}: {
  phase: LabPhase;
  main: LabMetrics;
  forward: LabMetrics | null;
}) {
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
      {line(
        phase === 'backtest'
          ? 'Signals not traded, backtest phase'
          : 'Signals not traded, whole account',
        main,
      )}
      {forward ? line('since freeze', forward) : null}
    </div>
  );
}

function OpenPositions({
  s,
  phase,
  live,
  now,
  refreshKey,
}: {
  s: LabStrategy;
  phase: LabPhase;
  live: Live | null;
  now: number;
  refreshKey: string;
}) {
  const open = s.open.filter((o) => o.phase === phase);
  return (
    <div className="panel">
      <div className="panel-head">
        <h2>Open positions ({open.length})</h2>
        <span className="hint">
          {phase === 'backtest'
            ? 'trades of signals before the freeze that are still open'
            : 'live'}{' '}
          · stops, targets and exits are decided only on closed 1-minute candles · {PAPER}
        </span>
      </div>
      {open.length ? (
        <div className="lab-open-list">
          {open.map((o) => (
            <OpenCard
              key={o.eventId}
              strategy={s.key}
              o={o}
              quote={live?.quotes[o.eventId] ?? o.latestQuote}
              now={now}
              refreshKey={refreshKey}
            />
          ))}
        </div>
      ) : (
        <div className="empty">No open position in this view.</div>
      )}
    </div>
  );
}

function OpenCard({
  strategy,
  o,
  quote,
  now,
  refreshKey,
}: {
  strategy: string;
  o: LabOpenPosition;
  quote: LabQuote | null;
  now: number;
  refreshKey: string;
}) {
  const [chart, setChart] = useState(false);
  const left = Date.parse(o.timeExitAt) - now;
  const since = Math.max(
    0,
    Math.floor((Math.floor(now / 60_000) * 60_000 - Date.parse(o.currentAt)) / 60_000),
  );
  const hit = o.targets.filter((t) => t.filledAt);
  return (
    <div className={`lab-open${chart ? ' wide' : ''}`}>
      <div className="lab-open-head">
        <b>{o.symbol}</b>
        <span className="muted small">{'★'.repeat(o.stars)}</span>
        <span className="lab-tag open">OPEN</span>
        <span className={`lab-tag ${o.phase}`}>{o.phase}</span>
        <span className="muted small">
          {o.side} · entered {iranTime(o.entryAt)} at {price(o.entryPrice)}
        </span>
        {o.dataGapNow || since > 30 ? <span className="lab-tag gap">data gap</span> : null}
      </div>
      <dl className="kv lab-kv">
        <div>
          <dt>Current price (last closed candle)</dt>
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
                {price(o.stop.price)} ({pct(o.stop.pct)}) · set by {stopKindText(o.stop.kind)}
                {o.stopMoves ? (
                  <span className="muted">
                    {' '}
                    at {iranTime(o.stop.since)}; moved {o.stopMoves}{' '}
                    {o.stopMoves === 1 ? 'time' : 'times'}
                  </span>
                ) : null}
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
          <dt>
            Targets hit: {hit.length} of {o.targets.length}
          </dt>
          <dd>
            {o.targets.length
              ? o.targets.map((t, i) => (
                  <span key={t.n} className={t.filledAt ? 'lab-pos' : undefined}>
                    {i ? ' · ' : ''}
                    {t.filledAt
                      ? `✓ TP${t.n} hit ${iranTime(t.filledAt).slice(5)}`
                      : `TP${t.n} ${price(t.price)} (${pct(t.pct)}, ${Math.round(t.fraction * 100)}%)`}
                  </span>
                ))
              : 'none'}
          </dd>
        </div>
        <div>
          <dt>Time left to the time exit</dt>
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
      <button
        type="button"
        className="btn lab-open-chart"
        aria-expanded={chart}
        onClick={() => setChart((v) => !v)}
      >
        {chart ? 'Hide chart' : 'Show chart'}
      </button>
      {chart ? (
        <TradeChart strategy={strategy} eventId={o.eventId} refreshKey={refreshKey} />
      ) : null}
    </div>
  );
}

// ── Profit by day ───────────────────────────────────────────────────────────────────────

function Days({
  s,
  phase,
  trades,
  refreshKey,
}: {
  s: LabStrategy;
  phase: LabPhase;
  trades: LabTrade[];
  refreshKey: string;
}) {
  const days = useMemo(() => [...s.daysByPhase[phase]].reverse(), [s.daysByPhase, phase]);
  const [openDay, setOpenDay] = useState<string | null>(null);
  const toggle = (d: LabDay) => setOpenDay((v) => (v === d.day ? null : d.day));
  return (
    <div className="panel">
      <div className="panel-head">
        <h2>Profit by day</h2>
        <span className="hint">
          Iran date of the entry · positions of this view · % of the starting 1,000 USDT · click a
          day for its trades · {PAPER}
        </span>
      </div>
      {days.length ? (
        <div className="table-wrap">
          <table className="lab-table">
            <thead>
              <tr>
                <th scope="col">Day (Iran)</th>
                <th scope="col" className="num">
                  Positions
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
              {days.map((d) => {
                const on = openDay === d.day;
                return (
                  <Fragment key={d.day}>
                    <tr
                      className={`lab-click${on ? ' on' : ''}`}
                      tabIndex={0}
                      aria-expanded={on}
                      onClick={() => toggle(d)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          toggle(d);
                        }
                      }}
                    >
                      <td className="mono">
                        {on ? '▾' : '▸'} {d.day}
                      </td>
                      <td className="num">{d.positions}</td>
                      <td className="num">{d.open || ''}</td>
                      <td className="num">
                        <Signed v={d.pnlUsdt} f={signedAmount} />
                      </td>
                      <td className="num">
                        <Signed v={d.pct} f={pct} />
                      </td>
                    </tr>
                    {on ? (
                      <tr className="lab-sub">
                        <td colSpan={5}>
                          <TradeTable
                            strategy={s.key}
                            rows={trades.filter(
                              (t) => t.taken && iranTime(t.entryAt).slice(0, 10) === d.day,
                            )}
                            refreshKey={refreshKey}
                          />
                        </td>
                      </tr>
                    ) : null}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="empty">No position in this view yet.</div>
      )}
    </div>
  );
}

// ── Trades ──────────────────────────────────────────────────────────────────────────────

const SHOWS = [
  ['all', 'All rule trades'],
  ['taken', 'Taken'],
  ['skipped', 'Skipped'],
  ['open', 'Open'],
] as const;

const FILTERS: Record<string, (t: LabTrade) => boolean> = {
  taken: (t) => t.taken,
  skipped: (t) => !t.taken,
  open: (t) => t.status === 'OPEN',
};

function Trades({
  s,
  phase,
  trades,
  refreshKey,
}: {
  s: LabStrategy;
  phase: LabPhase;
  trades: LabTrade[];
  refreshKey: string;
}) {
  const [qs, setQs] = useQueryState(DEFAULTS);
  const rows = useMemo(() => {
    const keep = FILTERS[qs.show];
    return keep ? trades.filter(keep) : trades;
  }, [trades, qs.show]);
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const page = Math.min(pages, Math.max(1, Number(qs.page) || 1));
  const shown = rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  return (
    <div className="panel">
      <div className="panel-head">
        <h2>Trades</h2>
        <span className="hint">
          {phase} · newest first · result on the position’s margin · click a row for its chart ·{' '}
          {PAPER}
        </span>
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
        <TradeTable strategy={s.key} rows={shown} refreshKey={refreshKey} />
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

const TRADE_COLUMNS = 10;

/** Trade rows; a click opens the trade's chart directly under the row, a second click closes it. */
function TradeTable({
  strategy,
  rows,
  refreshKey,
}: {
  strategy: string;
  rows: LabTrade[];
  refreshKey: string;
}) {
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = (id: string) =>
    setOpened((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  if (!rows.length) return <div className="empty">No trade.</div>;
  return (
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
          {rows.map((t) => {
            const on = opened.has(t.eventId);
            return (
              <Fragment key={t.eventId}>
                <tr
                  className={`lab-click${t.taken ? '' : ' lab-skipped'}${on ? ' on' : ''}`}
                  tabIndex={0}
                  aria-expanded={on}
                  onClick={() => toggle(t.eventId)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      toggle(t.eventId);
                    }
                  }}
                >
                  <td className="mono">
                    {on ? '▾' : '▸'} {iranTime(t.entryAt)}{' '}
                    <span className={`lab-tag ${t.phase}`}>{t.phase}</span>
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
                {on ? (
                  <tr className="lab-sub">
                    <td colSpan={TRADE_COLUMNS}>
                      <TradeChart strategy={strategy} eventId={t.eventId} refreshKey={refreshKey} />
                    </td>
                  </tr>
                ) : null}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
