// "Top observed rises after signal": one venue at a time (Spot or Futures), ranked by the server
// over the whole filtered set (docs § 8d). Two views of the same events: "Unique coins" (default:
// one row per CMC id, its best eligible event; GET /api/observations/top-rises/coins) and "All
// signal events" (every event; GET /api/observations/top-rises). Each row shows only the selected
// venue's values of ONE event against that venue's own reference; Details and Chart open that
// event's existing dialogs.
import { Link } from 'react-router';

import { Logo, SkeletonTable, Stars } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { humanize } from '../../lib/constants';
import { fmtExact, fmtInt, fmtPct, fmtTime } from '../../lib/format';
import { pathOf } from '../../lib/routes';

import { openObservationDetail } from '../observation/ObservationDetail';
import { openObservationChart } from '../observation/PriceChart';
import { FUTURES_TO_HIGH_NOTE } from '../observation/labels';

import CoinsView from './CoinsView';
import { both } from './SystemPulse';
import { NOT_RANKED_TEXT, StatusCell, TimeToHighCell, pctClass, venueValues } from './riseCells';
import type {
  RiseSince,
  RiseStatus,
  RiseVenue,
  RiseView,
  TopRiseCoins,
  TopRises as TopRisesData,
} from './types';

export interface RiseFilters {
  view: RiseView;
  venue: RiseVenue;
  status: RiseStatus;
  since: RiseSince;
  stars: string;
}

/** The filters a ranking response answers (the view aside): a response for others is never shown. */
export const filterKey = (f: RiseFilters) => `${f.venue}|${f.status}|${f.since}|${f.stars}`;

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

export const notRankedText = (notRanked: Record<string, number>) =>
  Object.entries(notRanked)
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${fmtInt(n)} ${NOT_RANKED_TEXT[k] ?? humanize(k).toLowerCase()}`)
    .join(', ');

function EventsTable({
  shown,
  venue,
  market,
  changed,
  loading,
}: {
  shown: TopRisesData;
  venue: RiseVenue;
  market: string;
  changed: ReadonlySet<string>;
  loading: boolean;
}) {
  return (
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
                  <StatusCell venue={venue} v={v} />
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
  );
}

export default function TopRises({
  events,
  coins,
  error,
  loading,
  filters,
  onFilters,
  changed,
  checkedAt,
}: {
  events: TopRisesData | null;
  coins: TopRiseCoins | null;
  error: unknown;
  loading: boolean;
  filters: RiseFilters;
  onFilters: (f: Partial<RiseFilters>) => void;
  /** Row keys whose displayed values changed at the last automatic reload (briefly highlighted). */
  changed: ReadonlySet<string>;
  checkedAt: number | null;
}) {
  const { venue, view } = filters;
  const market = venue === 'spot' ? 'LBank Spot' : 'LBank Futures';
  const shown = view === 'events' ? events : coins;
  const fullTable = `${pathOf('observation')}?venue=${venue}&sort=${venue === 'spot' ? 'highest' : 'futuresHighest'}&dir=desc${filters.stars ? `&stars=${filters.stars}` : ''}`;
  const empty = shown
    ? view === 'events'
      ? !(shown as TopRisesData).rows.length
      : !(shown as TopRiseCoins).coins.length
    : false;
  return (
    <section className="panel ov-rises" aria-labelledby="ov-rises-h">
      <div className="ov-rises-head">
        <h2 id="ov-rises-h">Top observed rises after signal</h2>
        <div className="ov-tabs ov-view" role="group" aria-label="View">
          {(
            [
              ['coins', 'Unique coins'],
              ['events', 'All signal events'],
            ] as const
          ).map(([k, t]) => (
            <button
              key={k}
              type="button"
              aria-pressed={view === k}
              className={view === k ? 'on' : undefined}
              onClick={() => onFilters({ view: k })}
            >
              {t}
            </button>
          ))}
        </div>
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
      <p className="ov-view-note small muted">
        {view === 'coins'
          ? 'Representative row = highest eligible observed rise per coin (CMC id). Overlapping signals may share the same market move; a representative is chosen in hindsight and is not an independent gain.'
          : 'Research view: each signal is a separate event; repeated coins are expected, and overlapping windows may be the same market move.'}
      </p>

      {error && !shown ? (
        <div className="error">Could not load the ranking: {errorMessage(error)}</div>
      ) : !shown ? (
        <SkeletonTable rows={6} label="Loading the ranking…" />
      ) : empty ? (
        <div className="empty">
          {`No ${market} event in this selection has a ranked observed high`}
          {filters.status === 'final'
            ? venue === 'spot'
              ? ': no event is Final yet (a window lasts 168 h, and Final needs fully verified coverage).'
              : ': no Futures window is Closed yet (a window lasts 168 h).'
            : '.'}
        </div>
      ) : view === 'events' ? (
        <EventsTable
          shown={shown as TopRisesData}
          venue={venue}
          market={market}
          changed={changed}
          loading={loading}
        />
      ) : (
        <CoinsView
          key={filterKey(filters)}
          data={shown as TopRiseCoins}
          filters={filters}
          changed={changed}
          loading={loading}
        />
      )}

      {shown ? (
        <div className="ov-rises-foot small">
          {view === 'events' ? (
            <p>
              {`${fmtInt((shown as TopRisesData).ranked)} ${market} events ranked (${fmtInt((shown as TopRisesData).byPhase.active)} provisional, ${fmtInt((shown as TopRisesData).byPhase.final)} ${venue === 'spot' ? 'final' : 'closed'}); top ${fmtInt((shown as TopRisesData).rows.length)} shown, ranked by the observed high vs the ${market} reference, then the earlier signal start. Rules ${shown.rulesVersion}.`}
              {Object.keys(shown.notRanked).length
                ? ` Not ranked in this period and stars: ${notRankedText(shown.notRanked)}.`
                : ''}{' '}
              <Link to={fullTable}>
                Open the full {venue === 'spot' ? 'Spot' : 'Futures'} table
              </Link>
            </p>
          ) : (
            <CoinsFoot data={shown as TopRiseCoins} market={market} fullTable={fullTable} />
          )}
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

function CoinsFoot({
  data,
  market,
  fullTable,
}: {
  data: TopRiseCoins;
  market: string;
  fullTable: string;
}) {
  const c = data.counts;
  return (
    <p>
      {`${fmtInt(c.matchingEvents)} matching ${market} events, ${fmtInt(c.rankEligibleEvents)} rank-eligible, from ${fmtInt(c.eligibleAssets)} distinct coins; ${fmtInt(data.coins.length)} coins shown, each by its highest eligible observed rise, then the earlier signal start, then the observation id. Rules ${data.rulesVersion}.`}
      {c.assetsWithoutEligible
        ? ` ${fmtInt(c.assetsWithoutEligible)} coin${c.assetsWithoutEligible === 1 ? '' : 's'} with matching events but none rank-eligible (not listed).`
        : ''}
      {Object.keys(data.notRanked).length
        ? ` Matching events not ranked: ${notRankedText(data.notRanked)}.`
        : ''}
      {c.noVenueRow
        ? ` ${fmtInt(c.noVenueRow)} events of this period have no Futures observation at all (outside this market).`
        : ''}{' '}
      <Link to={fullTable}>Open the full {market === 'LBank Spot' ? 'Spot' : 'Futures'} table</Link>
    </p>
  );
}
