// "Top 5 unique coins by observed rise" (Task 5.2, docs § 8d): one venue at a time (Spot or
// Futures); the server filters, groups by CMC id, picks each coin's representative and ranks over
// the whole filtered set, and only then keeps the first five (GET /api/observations/top-rises/coins).
// Each row shows the selected venue's values of ONE event against that venue's own reference; every
// event stays reachable through "View N signals" and the full LBank observation page.
import { Link } from 'react-router';

import { SkeletonTable } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { humanize } from '../../lib/constants';
import { fmtExact, fmtInt } from '../../lib/format';
import { pathOf } from '../../lib/routes';

import CoinsView from './CoinsView';
import { NOT_RANKED_TEXT } from './riseCells';
import type { RiseSince, RiseStatus, RiseVenue, TopRiseCoins } from './types';

/** The Overview shows at most this many coins; the ranking behind it covers every matching event. */
export const TOP_COINS = 5;

export interface RiseFilters {
  venue: RiseVenue;
  status: RiseStatus;
  since: RiseSince;
  stars: string;
}

/** The filters a ranking response answers: a response for others is never shown. */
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

const notRankedText = (notRanked: Record<string, number>) =>
  Object.entries(notRanked)
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${fmtInt(n)} ${NOT_RANKED_TEXT[k] ?? humanize(k).toLowerCase()}`)
    .join(', ');

export default function TopRises({
  coins,
  error,
  loading,
  filters,
  onFilters,
  changed,
  checkedAt,
}: {
  coins: TopRiseCoins | null;
  error: unknown;
  loading: boolean;
  filters: RiseFilters;
  onFilters: (f: Partial<RiseFilters>) => void;
  /** Row keys whose displayed values changed at the last automatic reload (briefly highlighted). */
  changed: ReadonlySet<string>;
  checkedAt: number | null;
}) {
  const venue = filters.venue;
  const market = venue === 'spot' ? 'LBank Spot' : 'LBank Futures';
  const fullPage = `${pathOf('observation')}${venue === 'futures' ? '?venue=futures' : ''}`;
  return (
    <section className="panel ov-rises" aria-labelledby="ov-rises-h">
      <div className="ov-rises-head">
        <h2 id="ov-rises-h">Top 5 unique coins by observed rise</h2>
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
        Each coin (CMC id) is shown by its highest eligible observed rise, ranked over every
        matching signal. Overlapping signals may share the same market move; a representative is
        chosen in hindsight and is not an independent gain.
      </p>

      {error && !coins ? (
        <div className="error">Could not load the ranking: {errorMessage(error)}</div>
      ) : !coins ? (
        <SkeletonTable rows={TOP_COINS} label="Loading the ranking…" />
      ) : !coins.coins.length ? (
        <div className="empty">
          {`No coin has a ranked ${market} observed high in this selection`}
          {filters.status === 'final'
            ? venue === 'spot'
              ? ': no event is Final yet (a window lasts 168 h, and Final needs fully verified coverage).'
              : ': no Futures window is Closed yet (a window lasts 168 h).'
            : '.'}
        </div>
      ) : (
        <CoinsView
          key={filterKey(filters)}
          data={coins}
          filters={filters}
          changed={changed}
          loading={loading}
        />
      )}

      <div className="ov-rises-foot small">
        {coins ? <CoinsFoot data={coins} market={market} /> : null}
        <p>
          <Link className="ov-all-link" to={fullPage}>
            View all LBank observation events
          </Link>
        </p>
        <p className="muted">
          {`Research observation only: observed highs and lows are ${venue === 'spot' ? 'verified LBank Spot trades' : 'LBank Futures prices sampled about once a minute'}, each against its own reference — not executable returns, realised profit or a signal. Provisional rows (*) can still change; `}
          {venue === 'spot'
            ? 'Final rows have fully verified coverage.'
            : 'Closed rows are as observed (never Final).'}
          {checkedAt ? ` Checked ${fmtExact(new Date(checkedAt).toISOString())}.` : ''}
        </p>
      </div>
    </section>
  );
}

function CoinsFoot({ data, market }: { data: TopRiseCoins; market: string }) {
  const c = data.counts;
  return (
    <p>
      {`${fmtInt(c.matchingEvents)} ${market} events match the market and filters; ${fmtInt(c.rankEligibleEvents)} are rank-eligible, from ${fmtInt(c.eligibleAssets)} distinct coins. `}
      {data.coins.length
        ? `Showing the top ${fmtInt(data.coins.length)} of ${fmtInt(c.eligibleAssets)} coins, ranked by each coin’s highest eligible observed rise, then the earlier signal start, then the observation id. `
        : 'No coin qualifies, so none is shown. '}
      {`Rules ${data.rulesVersion}.`}
      {c.assetsWithoutEligible
        ? ` ${fmtInt(c.assetsWithoutEligible)} coin${c.assetsWithoutEligible === 1 ? '' : 's'} with matching events but none rank-eligible (not ranked).`
        : ''}
      {Object.keys(data.notRanked).length
        ? ` Matching events not ranked: ${notRankedText(data.notRanked)}.`
        : ''}
      {c.noVenueRow
        ? ` ${fmtInt(c.noVenueRow)} events of this period have no Futures observation at all (outside this market).`
        : ''}
    </p>
  );
}
