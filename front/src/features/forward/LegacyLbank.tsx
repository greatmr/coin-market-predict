// The legacy forward-test signals (2026-11-10 … 11-24) rebuilt from LBank data after the fact
// (GET /api/legacy-observations, docs/lbank-backfill.md): Spot by the live rules on downloaded candles
// and verified trades, Futures from 1-minute MARKET candles with a reconstructed reference. Shown only
// here, never on the LBank Spot page and never mixed with the live observations. List state in the
// URL with its own keys (bfVenue, bfStatus, bfFutures, bfStars, bfSort, bfDir, bfQ, bfPage).
import { type ChangeEvent, useCallback, useEffect, useRef, useState } from 'react';

import { SearchField } from '../../components/icons';
import {
  CoinCell,
  type Column,
  Kv,
  Lab,
  LoadError,
  Pager,
  SkeletonTable,
  Stars,
  Table,
} from '../../components/ui';
import { api } from '../../lib/api';
import type { StatusMap } from '../../lib/constants';
import { humanize } from '../../lib/constants';
import { infoDialog } from '../../lib/feedback';
import { fmtExact, fmtInt, fmtPct, fmtPrice, fmtTime, utc } from '../../lib/format';
import { useQueryState } from '../../lib/routes';

import { openLegacyChart } from '../observation/PriceChart';
import { STATUS } from '../observation/labels';
import type { ObservationRow } from '../observation/types';

export const BACKFILL_LABEL = 'LBank backfill (rebuilt after the fact)';
const NOT_AVAILABLE = 'not available for backfill';
const PAGE = 100;

/** A backfilled row: the live row shape, its Futures side rebuilt from 1-minute candles. */
interface BackfillFutures {
  rulesVersion: string;
  method: 'CANDLE_BACKFILL';
  status: string;
  provisional: boolean;
  mapping: string;
  contract: string | null;
  reasons: string[];
  flags: string[];
  reconstructedReference: { price: string; at: string; method: string } | null;
  highest: { price: string; pct: string | null; minuteAt: string } | null;
  lowest: { price: string; pct: string | null; minuteAt: string } | null;
  timeToHigh: { status: string; ms: number | null; reason: string | null };
  candles: {
    through: string | null;
    order: string | null;
    rangeStatus: string | null;
    minutesExpected: number;
    minutesPresent: number;
    minutesTraded: number;
    gaps: Array<{ from: string; to: string }>;
  };
  mappingReasons: string[];
  mappingEvidence: Record<string, unknown>;
}

export type BackfillRow = Omit<ObservationRow, 'futuresSampled'> & {
  futuresSampled: BackfillFutures | null;
  backfill: true;
  cohort: string;
  label: string;
  forwardEventId: string;
  rulesVersions: { spot: string; futures: string };
  startMethod: string | null;
  notAvailableForBackfill: { text: string; fields: string[] };
};

interface BackfillPage {
  rows: BackfillRow[];
  total: number;
}

interface BackfillSummary {
  total: number;
  spot: Record<string, number>;
  futures: Record<string, number>;
}

/** Futures statuses of the candle backfill, in its own words (no sampling, no observed quotes). */
const BF_FUT: StatusMap = {
  PENDING: ['', 'Pending'],
  CLOSED: ['good', 'Closed (1-min candles)'],
  NO_REFERENCE: ['warning', 'No start-minute candle'],
  HISTORY_UNAVAILABLE: ['', 'No candles in window'],
  NO_CONTRACT: ['', 'No Futures contract'],
  MAPPING_AMBIGUOUS: ['serious', 'Contract ambiguous'],
  MAPPING_UNKNOWN: ['warning', 'Contract unknown'],
};

const REASON_TEXT: Record<string, string> = {
  NO_FUTURES_CANDLES_IN_WINDOW: 'LBank returned no 1-minute candle for the window',
  FUTURES_CANDLES_INCOMPLETE: 'some minutes have no candle: the extremes are “at least”',
  NO_CANDLE_AT_START_MINUTE: 'no candle at the start minute, so no reconstructed reference',
  FUTURES_CONTRACT_UNSUPPORTED: 'LBank does not know this contract (delisted or renamed)',
  NO_CMC_FUTURES_LIST: 'no CMC LBank Futures list was stored',
  FUTURES_LIST_AFTER_SIGNAL:
    'contract mapped from the first CMC LBank Futures list after the signal (none stored before 2026-11-17 14:06 UTC)',
  START_NOT_SCAN_COMMIT: 'window start is not the scan commit',
};

const VENUES: readonly (readonly [string, string])[] = [
  ['spot', 'Spot'],
  ['futures', 'Futures'],
  ['compare', 'Compare'],
];
const STARS: readonly (readonly [string, string])[] = [
  ['', 'All'],
  ['1', '1★'],
  ['2', '2★'],
  ['3', '3★'],
];
const SPOT_STATUSES = ['', ...Object.keys(STATUS)];
const FUT_STATUSES = ['', ...Object.keys(BF_FUT)];
const SORTS = [
  'detected',
  'start',
  'stars',
  'highest',
  'lowest',
  'futuresHighest',
  'futuresLowest',
];

const reasonText = (r: string) => REASON_TEXT[r] ?? humanize(r);
const pct = (p: string | null | undefined) => (p == null ? '—' : fmtPct(Number(p)));

function Seg({
  label,
  items,
  value,
  onPick,
}: {
  label: string;
  items: readonly (readonly [string, string])[];
  value: string;
  onPick: (v: string) => void;
}) {
  return (
    <div className="seg" role="group" aria-label={label}>
      {items.map(([v, text]) => (
        <button key={v} type="button" aria-pressed={value === v} onClick={() => onPick(v)}>
          {text}
        </button>
      ))}
    </div>
  );
}

function Price({
  price,
  at,
  p,
  minute,
}: {
  price: string | null | undefined;
  at: string | null | undefined;
  p?: string | null;
  minute?: boolean;
}) {
  if (!price) return <span className="muted">—</span>;
  return (
    <span title={at ? `${fmtExact(at)} · UTC ${utc(at)}${minute ? ' (minute start)' : ''}` : ''}>
      {fmtPrice(Number(price))}
      {p !== undefined ? <span className="muted small">{` ${pct(p)}`}</span> : null}
      {at ? (
        <span className="muted small block">{`${minute ? 'minute ' : ''}${fmtTime(at)}`}</span>
      ) : null}
    </span>
  );
}

const ChartButton = ({ r }: { r: BackfillRow }) => (
  <button
    type="button"
    className="btn small"
    onClick={() => openLegacyChart(r as unknown as ObservationRow)}
    disabled={!r.window}
  >
    Chart
  </button>
);

function spotCols(): Column<BackfillRow>[] {
  return [
    { label: 'Coin', render: (r) => <CoinCell r={r} /> },
    { label: 'Stars', render: (r) => <Stars n={r.stars} /> },
    {
      label: 'Window start',
      title: 'The Review Queue publication (scan commit), never the crawl time',
      render: (r) => (r.window ? fmtTime(r.window.start) : <span className="muted">unknown</span>),
    },
    { label: 'Pair', render: (r) => r.pair.symbol ?? <span className="muted">none</span> },
    {
      label: 'Reference',
      num: true,
      title: 'First verified LBank Spot trade at or after the window start',
      render: (r) => <Price price={r.reference.price} at={r.reference.at} />,
    },
    {
      label: 'Highest',
      num: true,
      render: (r) => (
        <Price price={r.highest?.price} at={r.highest?.at} p={r.highest?.pct ?? null} />
      ),
    },
    {
      label: 'Lowest',
      num: true,
      render: (r) => <Price price={r.lowest?.price} at={r.lowest?.at} p={r.lowest?.pct ?? null} />,
    },
    { label: 'Status', render: (r) => <Lab map={STATUS} k={r.status} /> },
    {
      label: 'Data through',
      render: (r) =>
        r.freshness.dataThrough ? (
          <span
            title={`${fmtInt(r.coverage.minutesPresent)} of ${fmtInt(r.coverage.minutesExpected)} minutes with a candle; ${r.coverage.gaps.length} gap(s)`}
          >
            {fmtTime(r.freshness.dataThrough)}
          </span>
        ) : (
          <span className="muted">no data</span>
        ),
    },
    { label: '', render: (r) => <ChartButton r={r} /> },
  ];
}

function futuresCols(): Column<BackfillRow>[] {
  return [
    { label: 'Coin', render: (r) => <CoinCell r={r} /> },
    { label: 'Stars', render: (r) => <Stars n={r.stars} /> },
    {
      label: 'Contract',
      render: (r) => r.futuresSampled?.contract ?? <span className="muted">none</span>,
    },
    {
      label: 'Reconstructed reference',
      num: true,
      title:
        'OPEN of the 1-minute MARKET candle containing the window start (not an observed quote)',
      render: (r) => (
        <Price
          price={r.futuresSampled?.reconstructedReference?.price}
          at={r.futuresSampled?.reconstructedReference?.at}
          minute
        />
      ),
    },
    {
      label: 'Highest 1-min high',
      num: true,
      render: (r) => {
        const h = r.futuresSampled?.highest;
        return <Price price={h?.price} at={h?.minuteAt} p={h?.pct ?? null} minute />;
      },
    },
    {
      label: 'Lowest 1-min low',
      num: true,
      render: (r) => {
        const l = r.futuresSampled?.lowest;
        return <Price price={l?.price} at={l?.minuteAt} p={l?.pct ?? null} minute />;
      },
    },
    {
      label: 'Status',
      render: (r) =>
        r.futuresSampled ? (
          <Lab
            map={BF_FUT}
            k={r.futuresSampled.status}
            title={r.futuresSampled.reasons.map(reasonText).join('\n')}
          />
        ) : (
          <span className="muted">not built</span>
        ),
    },
    {
      label: 'Candles through',
      render: (r) =>
        r.futuresSampled?.candles.through ? (
          fmtTime(r.futuresSampled.candles.through)
        ) : (
          <span className="muted">—</span>
        ),
    },
    { label: '', render: (r) => <ChartButton r={r} /> },
  ];
}

function compareCols(): Column<BackfillRow>[] {
  return [
    { label: 'Coin', render: (r) => <CoinCell r={r} /> },
    { label: 'Stars', render: (r) => <Stars n={r.stars} /> },
    {
      label: 'Window start',
      render: (r) => (r.window ? fmtTime(r.window.start) : <span className="muted">unknown</span>),
    },
    { label: 'Spot highest', num: true, render: (r) => pct(r.highest?.pct) },
    { label: 'Spot lowest', num: true, render: (r) => pct(r.lowest?.pct) },
    { label: 'Spot status', render: (r) => <Lab map={STATUS} k={r.status} /> },
    { label: 'Futures highest', num: true, render: (r) => pct(r.futuresSampled?.highest?.pct) },
    { label: 'Futures lowest', num: true, render: (r) => pct(r.futuresSampled?.lowest?.pct) },
    {
      label: 'Futures status',
      render: (r) => <Lab map={BF_FUT} k={r.futuresSampled?.status ?? null} />,
    },
    { label: '', render: (r) => <ChartButton r={r} /> },
  ];
}

function Detail({ r }: { r: BackfillRow }) {
  const f = r.futuresSampled;
  return (
    <div className="bf-detail">
      <p className="small">
        <b>{BACKFILL_LABEL}</b>
        {` · cohort ${r.cohort} · Spot rules ${r.rulesVersions.spot} · Futures rules ${r.rulesVersions.futures}`}
      </p>
      <h3>Signal</h3>
      <Kv
        pairs={[
          ['Legacy event id', <code key="e">{r.forwardEventId}</code>],
          ['Backfill id', <code key="b">{r.id}</code>],
          ['CMC id', String(r.cmcId)],
          ['Stars', <Stars key="s" n={r.stars} />],
          ['Crawl (t0)', `${fmtTime(r.crawlAt)} · UTC ${utc(r.crawlAt)}`],
          [
            'Window start',
            r.window
              ? `${fmtExact(r.window.start)} · UTC ${utc(r.window.start)} (${humanize(r.window.source)}, ${(r.window.afterCrawlMs / 1000).toFixed(3)} s after the crawl)`
              : 'not proven',
          ],
          ['Window end', r.window ? `${fmtExact(r.window.end)} · UTC ${utc(r.window.end)}` : '—'],
          ['CMC price at the signal (context only)', `$${r.cmcPriceUsd}`],
        ]}
      />
      <h3>LBank Spot</h3>
      <Kv
        pairs={[
          ['Pair', `${r.pair.symbol ?? 'none'} (${humanize(r.pair.mapping)})`],
          ['Status', <Lab key="s" map={STATUS} k={r.status} />],
          [
            'Reference',
            r.reference.price
              ? `${r.reference.price} · trade ${r.reference.tradeId} at ${fmtExact(r.reference.at)}`
              : humanize(r.reference.status),
          ],
          [
            'Highest',
            r.highest
              ? `${r.highest.price} (${pct(r.highest.pct)}) · trade ${r.highest.tradeId} at ${fmtExact(r.highest.at)}`
              : '—',
          ],
          [
            'Lowest',
            r.lowest
              ? `${r.lowest.price} (${pct(r.lowest.pct)}) · trade ${r.lowest.tradeId} at ${fmtExact(r.lowest.at)}`
              : '—',
          ],
          ['Order', r.order ? humanize(r.order) : '—'],
          [
            'Coverage',
            `${fmtInt(r.coverage.minutesPresent)} of ${fmtInt(r.coverage.minutesExpected)} minutes with a candle, ${fmtInt(r.coverage.minutesTraded)} traded, ${r.coverage.gaps.length} gap(s)`,
          ],
          r.reasons.length > 0 && ['Reasons', r.reasons.map(reasonText).join('; ')],
          r.flags.length > 0 && ['Flags', r.flags.map(reasonText).join('; ')],
          ['Spot listing at the signal', NOT_AVAILABLE],
        ]}
      />
      <h3>LBank Futures (1-minute MARKET candles)</h3>
      {f ? (
        <Kv
          pairs={[
            ['Contract', `${f.contract ?? 'none'} (${humanize(f.mapping)})`],
            ['Status', <Lab key="s" map={BF_FUT} k={f.status} />],
            [
              'Reconstructed reference',
              f.reconstructedReference
                ? `${f.reconstructedReference.price} = OPEN of the ${fmtExact(f.reconstructedReference.at)} candle (${f.reconstructedReference.method})`
                : '—',
            ],
            [
              'Highest 1-minute high',
              f.highest
                ? `${f.highest.price} (${pct(f.highest.pct)}) · minute ${fmtExact(f.highest.minuteAt)}`
                : '—',
            ],
            [
              'Lowest 1-minute low',
              f.lowest
                ? `${f.lowest.price} (${pct(f.lowest.pct)}) · minute ${fmtExact(f.lowest.minuteAt)}`
                : '—',
            ],
            [
              'Coverage',
              `${fmtInt(f.candles.minutesPresent)} of ${fmtInt(f.candles.minutesExpected)} whole minutes with a candle, ${fmtInt(f.candles.minutesTraded)} traded, ${f.candles.gaps.length} gap(s)`,
            ],
            f.reasons.length > 0 && ['Reasons', f.reasons.map(reasonText).join('; ')],
            f.flags.length > 0 && ['Flags', f.flags.map(reasonText).join('; ')],
            ['First observed quote', NOT_AVAILABLE],
          ]}
        />
      ) : (
        <p className="muted">Not built yet.</p>
      )}
      <p className="muted small">
        {`${NOT_AVAILABLE}: ${r.notAvailableForBackfill.fields.join(', ')} (live-only: publication requests, observed quotes and fetch bookkeeping).`}
      </p>
    </div>
  );
}

const openDetail = (r: BackfillRow) =>
  void infoDialog(`${r.symbol} ${r.stars}★ · ${BACKFILL_LABEL}`, <Detail key={r.id} r={r} />, {
    wide: true,
  });

export default function LegacyLbank() {
  const [q, setQ] = useQueryState({
    bfVenue: 'spot',
    bfStatus: '',
    bfFutures: '',
    bfStars: '',
    bfSort: 'detected',
    bfDir: 'desc',
    bfQ: '',
    bfPage: '1',
  });
  const venue = VENUES.some(([k]) => k === q.bfVenue) ? q.bfVenue : 'spot';
  const page = Math.max(1, Number(q.bfPage) || 1);
  const [data, setData] = useState<BackfillPage | null>(null);
  const [summary, setSummary] = useState<BackfillSummary | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [search, setSearch] = useState(q.bfQ);
  const timer = useRef<number | null>(null);

  useEffect(() => {
    let live = true;
    const p = new URLSearchParams({
      sort: SORTS.includes(q.bfSort) ? q.bfSort : 'detected',
      dir: q.bfDir === 'asc' ? 'asc' : 'desc',
      limit: String(PAGE),
      offset: String((page - 1) * PAGE),
    });
    if (q.bfStatus) p.set('status', q.bfStatus);
    if (q.bfFutures) p.set('futures', q.bfFutures);
    if (q.bfStars) p.set('stars', q.bfStars);
    if (q.bfQ) p.set('search', q.bfQ);
    Promise.all([
      api<BackfillPage>(`legacy-observations?${p.toString()}`),
      api<BackfillSummary>('legacy-observations/summary'),
    ]).then(
      ([d, s]) => {
        if (!live) return;
        setData(d);
        setSummary(s);
        setError(null);
      },
      (e: unknown) => live && setError(e),
    );
    return () => {
      live = false;
    };
  }, [q.bfStatus, q.bfFutures, q.bfStars, q.bfQ, q.bfSort, q.bfDir, page]);

  const onSearch = useCallback(
    (e: ChangeEvent<HTMLInputElement>) => {
      const v = e.target.value;
      setSearch(v);
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setQ({ bfQ: v.trim(), bfPage: null }), 300);
    },
    [setQ],
  );

  const cols =
    venue === 'futures' ? futuresCols() : venue === 'compare' ? compareCols() : spotCols();
  const count = (m: Record<string, number> | undefined) =>
    m
      ? Object.entries(m)
          .map(([k, n]) => `${humanize(k)} ${fmtInt(n)}`)
          .join(' · ')
      : '';

  return (
    <>
      <p className="bf-banner small">
        <b>{BACKFILL_LABEL}</b>
        {
          ' · the old signals of 10–24 Nov 2026, measured afterwards on LBank data: Spot by the live rules (verified trades), Futures from 1-minute MARKET candles with a reconstructed reference. Not live observations; never mixed with them.'
        }
      </p>
      {summary ? (
        <p className="muted small">
          {`${fmtInt(summary.total)} events · Spot: ${count(summary.spot)} · Futures: ${count(summary.futures)}`}
        </p>
      ) : null}
      <div className="toolbar">
        <SearchField label="Filter events" value={search} onChange={onSearch} />
        <Seg
          label="Market"
          items={VENUES}
          value={venue}
          onPick={(v) => setQ({ bfVenue: v }, { push: true })}
        />
        <label className="select-field">
          <span>Spot status</span>
          <select
            value={q.bfStatus}
            onChange={(e) => setQ({ bfStatus: e.target.value, bfPage: null }, { push: true })}
          >
            {SPOT_STATUSES.map((k) => (
              <option key={k} value={k}>
                {k ? (STATUS[k]?.[1] ?? k) : 'All'}
              </option>
            ))}
          </select>
        </label>
        <label className="select-field">
          <span>Futures status</span>
          <select
            value={q.bfFutures}
            onChange={(e) => setQ({ bfFutures: e.target.value, bfPage: null }, { push: true })}
          >
            {FUT_STATUSES.map((k) => (
              <option key={k} value={k}>
                {k ? (BF_FUT[k]?.[1] ?? k) : 'All'}
              </option>
            ))}
          </select>
        </label>
        <label className="select-field">
          <span>Sort</span>
          <select
            value={q.bfSort}
            onChange={(e) => setQ({ bfSort: e.target.value, bfPage: null }, { push: true })}
          >
            {SORTS.map((k) => (
              <option key={k} value={k}>
                {humanize(k)}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="btn"
          onClick={() => setQ({ bfDir: q.bfDir === 'asc' ? 'desc' : 'asc' }, { push: true })}
        >
          {q.bfDir === 'asc' ? 'Ascending' : 'Descending'}
        </button>
        <Seg
          label="Stars"
          items={STARS}
          value={q.bfStars}
          onPick={(v) => setQ({ bfStars: v, bfPage: null }, { push: true })}
        />
      </div>
      {error && !data ? <LoadError error={error} /> : null}
      {!data && !error ? <SkeletonTable rows={10} /> : null}
      {data ? (
        <>
          <Table
            cols={cols}
            rows={data.rows}
            rowKey={(r) => r.id}
            onRow={(r) => openDetail(r)}
            empty="No backfilled event matches. The backfill may not have built these events yet."
          />
          <div className="pager">
            <Pager
              page={page - 1}
              pageSize={PAGE}
              total={data.total}
              unit="events"
              onPage={(p) => setQ({ bfPage: p + 1 }, { push: true })}
            />
          </div>
        </>
      ) : null}
    </>
  );
}
