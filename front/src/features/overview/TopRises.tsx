// "Top observed rises after signal": one venue at a time (Spot or Futures), ranked by the server
// over the whole filtered set (GET /api/observations/top-rises, docs § 8d). Each row shows only the
// selected venue's values against that venue's own reference; Details and Chart open the event's
// existing dialogs.
import { Link } from 'react-router';

import { Logo, SkeletonTable, Stars } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { humanize } from '../../lib/constants';
import { fmtExact, fmtInt, fmtPct, fmtTime, num } from '../../lib/format';
import { pathOf } from '../../lib/routes';

import { openObservationDetail } from '../observation/ObservationDetail';
import { openObservationChart } from '../observation/PriceChart';
import {
  FUTURES_TO_HIGH_NOTE,
  TIME_TO_HIGH_REASON,
  exactSpanText,
  toHighText,
} from '../observation/labels';
import type { ObservationRow, TimeToHigh } from '../observation/types';

import { Badge, type Tone, both } from './SystemPulse';
import type { RiseSince, RiseStatus, RiseVenue, TopRises as TopRisesData } from './types';

export interface RiseFilters {
  venue: RiseVenue;
  status: RiseStatus;
  since: RiseSince;
  stars: string;
}

const SINCE: readonly (readonly [RiseSince, string])[] = [
  ['24h', 'Last 24 h'],
  ['7d', 'Last 7 days'],
  ['30d', 'Last 30 days'],
  ['all', 'All'],
];
const STARS: readonly (readonly [string, string])[] = [
  ['', 'Any'],
  ['3', '3★'],
  ['2', '2★'],
  ['1', '1★'],
];
const statusItems = (v: RiseVenue): readonly (readonly [RiseStatus, string])[] => [
  ['all', 'All'],
  ['active', 'Provisional (active)'],
  ['final', v === 'spot' ? 'Final' : 'Closed'],
];

/** Why rows are not ranked, in words (the venue's own status or the missing input). */
const NOT_RANKED_TEXT: Record<string, string> = {
  NO_WINDOW_START: 'window start not proven',
  NO_REFERENCE: 'no valid reference',
  NO_HIGHEST: 'no highest yet',
  NO_FUTURES_ROW: 'no Futures row',
  FUTURES_OLD_METHOD: 'older Futures method',
  PARTIAL: 'Partial (incomplete coverage)',
  DATA_UNAVAILABLE: 'Spot data unavailable',
  NO_TRADES: 'no trades in window',
  UNVERIFIABLE: 'unverifiable',
  MAPPING_AMBIGUOUS: 'mapping ambiguous',
  ELIGIBILITY_UNKNOWN: 'eligibility unknown',
  NO_CONTRACT: 'no Futures contract',
  PENDING: 'waiting for a first Futures price',
  HISTORY_UNAVAILABLE: 'not sampled at start',
  MAPPING_UNKNOWN: 'contract unknown',
};

interface VenueValues {
  highPct: string | null;
  lowPct: string | null;
  highPrice: string | null;
  lowPrice: string | null;
  highAt: string | null;
  ref: string | null;
  refAt: string | null;
  through: string | null;
  status: string;
  tth: TimeToHigh | null;
  rules: string;
  gaps: boolean;
}

/** The selected venue's values only: a Spot row never shows a Futures value and vice versa. */
function venueValues(r: ObservationRow, venue: RiseVenue): VenueValues {
  if (venue === 'spot')
    return {
      highPct: r.highest?.pct ?? null,
      lowPct: r.lowest?.pct ?? null,
      highPrice: r.highest?.price ?? null,
      lowPrice: r.lowest?.price ?? null,
      highAt: r.highest?.at ?? null,
      ref: r.reference.price,
      refAt: r.reference.at,
      through: r.freshness.dataThrough,
      status: r.status,
      tth: r.timeToHigh,
      rules: r.rulesVersion,
      gaps: !r.coverage.complete && r.coverage.gaps.length > 0,
    };
  const f = r.futuresSampled;
  return {
    highPct: f?.highest?.pct ?? null,
    lowPct: f?.lowest?.pct ?? null,
    highPrice: f?.highest?.price ?? null,
    lowPrice: f?.lowest?.price ?? null,
    highAt: f?.highest?.observedAt ?? null,
    ref: f?.quote?.price ?? null,
    refAt: f?.quote?.observedAt ?? null,
    through: f?.observedThrough ?? null,
    status: f?.status ?? 'NONE',
    tth: f?.timeToHigh ?? null,
    rules: f?.rulesVersion ?? '—',
    gaps: false,
  };
}

function statusBadge(venue: RiseVenue, status: string, gaps: boolean): [Tone, string, string] {
  if (status === 'FINAL')
    return [
      'good',
      'Final',
      'Final: the window is over and its coverage was fully verified; values no longer change.',
    ];
  if (status === 'CLOSED')
    return [
      'good',
      'Closed',
      'Closed: the Futures window is over; values as observed (once-a-minute samples), never “Final”.',
    ];
  if (status === 'ACTIVE')
    return [
      'warn',
      gaps ? 'Provisional · gaps' : 'Provisional',
      `Provisional: the ${venue === 'spot' ? 'Spot' : 'Futures'} window is running; the high, the low, the time to high and this ranking can still change.${gaps ? '\nCoverage gaps so far: retried until the window end + 24 h.' : ''}`,
    ];
  return ['none', humanize(status), humanize(status)];
}

function TimeToHighCell({ t, venue }: { t: TimeToHigh | null; venue: RiseVenue }) {
  if (!t || t.status !== 'AVAILABLE' || t.ms === null)
    return (
      <span
        className="muted"
        title={`Unavailable: ${TIME_TO_HIGH_REASON[t?.reason ?? ''] ?? humanize(t?.reason ?? 'no data').toLowerCase()}. Never estimated.`}
      >
        Unavailable
      </span>
    );
  return (
    <span
      title={`${exactSpanText(t.ms)} from this event’s window start ${both(t.from)} to ${venue === 'spot' ? 'the verified Spot trade that set the highest (equal highs: the earliest)' : 'our response carrying the highest observed Futures price (equal highs: the earliest)'} at ${both(t.evidenceAt)}.${venue === 'futures' ? `\n${FUTURES_TO_HIGH_NOTE}` : ''}${t.provisional ? '\nProvisional: can still change.' : ''}`}
    >
      {toHighText(t.ms)}
      {t.provisional ? <span className="muted">*</span> : null}
    </span>
  );
}

const pctClass = (p: string | null) => {
  const v = num(p);
  return v === null ? 'muted' : v > 0 ? 'ov-up' : v < 0 ? 'ov-down' : '';
};

export default function TopRises({
  data,
  error,
  loading,
  filters,
  onFilters,
  changed,
  checkedAt,
}: {
  data: TopRisesData | null;
  error: unknown;
  loading: boolean;
  filters: RiseFilters;
  onFilters: (f: Partial<RiseFilters>) => void;
  /** Ids whose displayed values changed at the last automatic reload (briefly highlighted). */
  changed: ReadonlySet<string>;
  checkedAt: number | null;
}) {
  const venue = filters.venue;
  const market = venue === 'spot' ? 'LBank Spot' : 'LBank Futures';
  const shown = data && data.venue === venue ? data : null;
  const fullTable = `${pathOf('observation')}?venue=${venue}&sort=${venue === 'spot' ? 'highest' : 'futuresHighest'}&dir=desc${filters.stars ? `&stars=${filters.stars}` : ''}`;
  const notRanked = shown ? Object.entries(shown.notRanked).sort((a, b) => b[1] - a[1]) : [];
  return (
    <section className="panel ov-rises" aria-labelledby="ov-rises-h">
      <div className="ov-rises-head">
        <h2 id="ov-rises-h">Top observed rises after signal</h2>
        <div className="ov-tabs" role="tablist" aria-label="Market">
          {(['spot', 'futures'] as const).map((v) => (
            <button
              key={v}
              type="button"
              role="tab"
              aria-selected={venue === v}
              className={venue === v ? 'on' : undefined}
              onClick={() => onFilters({ venue: v })}
            >
              {v === 'spot' ? 'Spot' : 'Futures'}
            </button>
          ))}
        </div>
        <div className="ov-filters">
          <label className="select-field">
            <span>Status</span>
            <select
              value={filters.status}
              onChange={(e) => onFilters({ status: e.target.value as RiseStatus })}
            >
              {statusItems(venue).map(([k, t]) => (
                <option key={k} value={k}>
                  {t}
                </option>
              ))}
            </select>
          </label>
          <label
            className="select-field"
            title="On the window start: when the Review Queue holding the signal was published"
          >
            <span>Signal start</span>
            <select
              value={filters.since}
              onChange={(e) => onFilters({ since: e.target.value as RiseSince })}
            >
              {SINCE.map(([k, t]) => (
                <option key={k} value={k}>
                  {t}
                </option>
              ))}
            </select>
          </label>
          <label className="select-field">
            <span>Stars</span>
            <select value={filters.stars} onChange={(e) => onFilters({ stars: e.target.value })}>
              {STARS.map(([k, t]) => (
                <option key={k} value={k}>
                  {t}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>

      {error && !shown ? (
        <div className="error">Could not load the ranking: {errorMessage(error)}</div>
      ) : !shown ? (
        <SkeletonTable rows={6} label="Loading the ranking…" />
      ) : !shown.rows.length ? (
        <div className="empty">
          {`No ${market} event in this selection has a ranked observed high`}
          {filters.status === 'final'
            ? venue === 'spot'
              ? ': no event is Final yet (a window lasts 168 h, and Final needs fully verified coverage).'
              : ': no Futures window is Closed yet (a window lasts 168 h).'
            : '.'}
        </div>
      ) : (
        <div className="table-wrap" aria-busy={loading}>
          <table className="ov-table">
            <caption className="sr-only">
              {`${market} events ranked by observed high vs the ${market} reference, descending`}
            </caption>
            <thead>
              <tr>
                <th scope="col" className="num">
                  #
                </th>
                <th scope="col">Coin</th>
                <th scope="col">Stars</th>
                <th scope="col">Signal start</th>
                <th
                  scope="col"
                  className="num"
                  title={`Highest ${venue === 'spot' ? 'verified LBank Spot trade' : 'observed LBank Futures price'} vs the same venue’s reference: 100 × (high ÷ reference − 1). An observed price, not a return anyone realised.`}
                >
                  Observed high vs ref
                </th>
                <th
                  scope="col"
                  className="num"
                  title={
                    venue === 'spot'
                      ? 'From the window start to the verified trade that set the highest (equal highs: the earliest).'
                      : `From the window start to our first sampled observation of the highest. ${FUTURES_TO_HIGH_NOTE}`
                  }
                >
                  {venue === 'spot' ? 'Time to high' : 'Time to observed high'}
                </th>
                <th scope="col" className="num">
                  Observed low vs ref
                </th>
                <th scope="col">{venue === 'spot' ? 'Data through' : 'Observed through'}</th>
                <th scope="col">Status</th>
                <th scope="col">
                  <span className="sr-only">Open</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {shown.rows.map((r, i) => {
                const v = venueValues(r, venue);
                const [tone, word, why] = statusBadge(venue, v.status, v.gaps);
                return (
                  <tr key={r.id} className={changed.has(r.id) ? 'ov-changed' : undefined}>
                    <td className="num muted ov-rank" data-label="#">
                      {i + 1}
                    </td>
                    <td className="ov-coin-cell" data-label="Coin">
                      <div className="ov-coin">
                        <Logo cmcId={r.cmcId} size={24} />
                        <div>
                          <b className="ov-sym" title={`${r.name} · CMC id ${r.cmcId}`}>
                            {r.symbol}
                          </b>
                          <span className="ov-market">{venue === 'spot' ? 'Spot' : 'Futures'}</span>
                        </div>
                      </div>
                    </td>
                    <td data-label="Stars">
                      <Stars n={r.stars} />
                    </td>
                    <td
                      data-label="Signal start"
                      title={`Window start (proven publication) ${both(r.window?.start)}\nWindow end ${both(r.window?.end)}\nEvent ${r.eventId}\nObservation ${r.id}`}
                    >
                      {r.window ? fmtTime(r.window.start) : '—'}
                    </td>
                    <td
                      className={`num strong ${pctClass(v.highPct)}`}
                      data-label="Observed high vs ref"
                      title={`High ${v.highPrice ?? '—'} at ${both(v.highAt)}\nReference ${v.ref ?? '—'} at ${both(v.refAt)}\n${v.rules}`}
                    >
                      {fmtPct(v.highPct)}
                    </td>
                    <td
                      className="num"
                      data-label={venue === 'spot' ? 'Time to high' : 'Time to observed high'}
                    >
                      <TimeToHighCell t={v.tth} venue={venue} />
                    </td>
                    <td
                      className={`num ${pctClass(v.lowPct)}`}
                      data-label="Observed low vs ref"
                      title={`Low ${v.lowPrice ?? '—'} (not a stop)`}
                    >
                      {fmtPct(v.lowPct)}
                    </td>
                    <td
                      data-label={venue === 'spot' ? 'Data through' : 'Observed through'}
                      title={
                        venue === 'spot'
                          ? `One-minute candles fetched through ${both(v.through)} (exclusive)`
                          : `Our latest eligible response received ${both(v.through)}`
                      }
                    >
                      {fmtTime(v.through)}
                    </td>
                    <td data-label="Status">
                      <Badge tone={tone} title={why}>
                        {word}
                      </Badge>
                    </td>
                    <td className="ov-actions">
                      <button
                        type="button"
                        className="btn small"
                        onClick={() => openObservationDetail(r)}
                      >
                        Details
                      </button>
                      <button
                        type="button"
                        className="btn small"
                        onClick={() => openObservationChart(r)}
                        title="Spot and Futures price paths over this event’s window"
                      >
                        Chart
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {shown ? (
        <div className="ov-rises-foot small">
          <p>
            {`${fmtInt(shown.ranked)} ${market} events ranked (${fmtInt(shown.byPhase.active)} provisional, ${fmtInt(shown.byPhase.final)} ${venue === 'spot' ? 'final' : 'closed'}); top ${fmtInt(shown.rows.length)} shown, ranked by the observed high vs the ${market} reference, then the earlier signal start. Rules ${shown.rulesVersion}.`}
            {notRanked.length
              ? ` Not ranked in this period and stars: ${notRanked.map(([k, n]) => `${fmtInt(n)} ${NOT_RANKED_TEXT[k] ?? humanize(k).toLowerCase()}`).join(', ')}.`
              : ''}{' '}
            <Link to={fullTable}>Open the full {venue === 'spot' ? 'Spot' : 'Futures'} table</Link>
          </p>
          <p className="muted">
            {`Research observation only: observed highs and lows are ${venue === 'spot' ? 'verified LBank Spot trades' : 'LBank Futures prices sampled about once a minute'}, each against its own reference — not executable returns, realised profit or a signal. Provisional rows (*) can still change; `}
            {venue === 'spot'
              ? 'Final rows have fully verified coverage.'
              : 'Closed rows are as observed (never Final).'}
            {checkedAt ? ` Checked ${fmtExact(new Date(checkedAt).toISOString())}.` : ''}
          </p>
        </div>
      ) : null}
    </section>
  );
}
