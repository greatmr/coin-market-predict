// The Overview's top unique coins (Tasks 5.1 / 5.2, docs § 8d): one row per CMC id of the selected venue, ranked by the
// server AFTER grouping the whole filtered set. Every value in a row is its representative event's
// (the coin's highest eligible observed rise): never one event's high with another's low, stars,
// times or status. "View N signals" opens the coin's complete matching history under the same
// venue and filters (GET /api/observations/top-rises/history with the ranking's asOf), each event
// with its own Details and Chart.
import { Fragment, type MouseEvent, useEffect, useState } from 'react';

import { Logo, SkeletonTable, Stars } from '../../components/ui';
import { api, errorMessage } from '../../lib/api';
import { fmtInt, fmtPct, fmtTime } from '../../lib/format';

import { openObservationDetail } from '../observation/ObservationDetail';
import { openObservationChart } from '../observation/PriceChart';
import { FUTURES_TO_HIGH_NOTE } from '../observation/labels';
import type { ObservationRow } from '../observation/types';

import { both } from './SystemPulse';
import type { RiseFilters } from './TopRises';
import { NOT_RANKED_TEXT, StatusCell, TimeToHighCell, pctClass, venueValues } from './riseCells';
import type { RiseVenue, TopRiseCoins, TopRiseHistory } from './types';

/** History rows shown before "View all": the rest is one click away, never dropped. */
const HISTORY_PREVIEW = 6;

const signalsWord = (n: number) => `${fmtInt(n)} signal${n === 1 ? '' : 's'}`;

function ActionButtons({ r, venue }: { r: ObservationRow; venue: RiseVenue }) {
  const stop = (e: MouseEvent) => e.stopPropagation();
  return (
    <>
      <button
        type="button"
        className="btn small"
        onClick={(e) => {
          stop(e);
          openObservationDetail(r);
        }}
        title={`Details of this event (observation ${r.id})`}
      >
        Details
      </button>
      {r.window ? (
        <button
          type="button"
          className="btn small"
          onClick={(e) => {
            stop(e);
            openObservationChart(r);
          }}
          title={`${venue === 'spot' ? 'Spot' : 'Futures'} and the other venue’s price paths over this event’s own window`}
        >
          Chart
        </button>
      ) : (
        <span className="muted small" title="No proven window start yet: nothing to chart">
          Chart unavailable
        </span>
      )}
    </>
  );
}

function HistoryPanel({
  coin,
  filters,
  asOf,
  onClose,
  panelId,
}: {
  coin: TopRiseCoins['coins'][number];
  filters: RiseFilters;
  asOf: string;
  onClose: () => void;
  panelId: string;
}) {
  const venue = filters.venue;
  const [data, setData] = useState<TopRiseHistory | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [all, setAll] = useState(false);
  useEffect(() => {
    // A response for an older asOf (a later automatic reload already asked again) is dropped.
    let live = true;
    const q = new URLSearchParams({
      venue,
      status: filters.status,
      since: filters.since,
      cmcId: String(coin.cmcId),
      asOf,
    });
    if (filters.stars) q.set('stars', filters.stars);
    api<TopRiseHistory>(`observations/top-rises/history?${q}`)
      .then((h) => {
        if (!live) return;
        setData(h);
        setError(null);
      })
      .catch((e: unknown) => {
        if (live) setError(e);
      });
    return () => {
      live = false;
    };
  }, [venue, filters.status, filters.since, filters.stars, coin.cmcId, asOf]);

  const rows = data ? (all ? data.events : data.events.slice(0, HISTORY_PREVIEW)) : [];
  return (
    <div className="ov-hist" id={panelId} role="region" aria-label={`${coin.symbol} signals`}>
      <div className="ov-hist-head">
        <div>
          <b>{coin.symbol}</b> <span className="muted">{coin.name || 'name unavailable'}</span>
          <span className="muted">{` · CMC id ${coin.cmcId} · ${venue === 'spot' ? 'LBank Spot' : 'LBank Futures'}`}</span>
          <div className="small">
            {data
              ? `${signalsWord(data.total)} match these filters (${fmtInt(data.rankEligible)} rank-eligible).`
              : `${signalsWord(coin.signals)} match these filters.`}{' '}
            <span className="muted">
              Each event has its own reference and observation window. Several events may share the
              same market move.
            </span>
          </div>
        </div>
        <button type="button" className="btn small" onClick={onClose} aria-controls={panelId}>
          Close
        </button>
      </div>
      {error && !data ? (
        <div className="error">Could not load this coin’s signals: {errorMessage(error)}</div>
      ) : !data ? (
        <SkeletonTable rows={Math.min(coin.signals, 4)} label="Loading this coin’s signals…" />
      ) : (
        <>
          <table className="ov-table ov-hist-table">
            <caption className="sr-only">{`${coin.symbol}: every matching ${venue} signal`}</caption>
            <thead>
              <tr>
                <th scope="col">Signal start</th>
                <th scope="col">Stars</th>
                <th scope="col" className="num">
                  Observed high vs ref
                </th>
                <th scope="col">Status</th>
                <th scope="col">
                  <span className="sr-only">Role</span>
                </th>
                <th scope="col">
                  <span className="sr-only">Open</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ row: r, rankable, reason }) => {
                const v = venueValues(r, venue);
                const rep = r.id === data.representativeId;
                return (
                  <tr key={r.id} className={rep ? 'ov-hist-rep' : undefined}>
                    <td
                      data-label="Signal start"
                      title={`Window start ${both(r.window?.start)}\nWindow end ${both(r.window?.end)}\nEvent ${r.eventId}\nObservation ${r.id}`}
                    >
                      {r.window ? fmtTime(r.window.start) : 'Not proven yet'}
                    </td>
                    <td data-label="Stars">
                      <Stars n={r.stars} />
                    </td>
                    <td
                      className={`num ${rankable ? `strong ${pctClass(v.highPct)}` : 'muted'}`}
                      data-label="Observed high vs ref"
                      title={
                        rankable
                          ? `High ${v.highPrice ?? '—'} at ${both(v.highAt)}\nReference ${v.ref ?? '—'} at ${both(v.refAt)}\n${v.rules}`
                          : `Not ranked: ${NOT_RANKED_TEXT[reason ?? ''] ?? reason}`
                      }
                    >
                      {rankable ? fmtPct(v.highPct) : 'Unavailable'}
                    </td>
                    <td data-label="Status">
                      <StatusCell venue={venue} v={v} />
                      {!rankable ? (
                        <span className="muted small ov-hist-why">
                          {`not ranked: ${NOT_RANKED_TEXT[reason ?? ''] ?? reason}`}
                        </span>
                      ) : null}
                    </td>
                    <td data-label={rep ? 'Role' : undefined}>
                      {rep ? <span className="ov-rep-tag">Representative signal</span> : null}
                    </td>
                    <td className="ov-actions">
                      <ActionButtons r={r} venue={venue} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {data.events.length > HISTORY_PREVIEW ? (
            <div className="ov-hist-more small">
              <span className="muted">
                {`Showing ${fmtInt(rows.length)} of ${fmtInt(data.events.length)}`}
              </span>
              <button
                type="button"
                className="btn small"
                onClick={() => setAll((x) => !x)}
                aria-expanded={all}
              >
                {all ? 'Show fewer' : `View all ${fmtInt(data.events.length)}`}
              </button>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

export default function CoinsView({
  data,
  filters,
  changed,
  loading,
}: {
  data: TopRiseCoins;
  /** Keyed by the filters in the parent: a filter change closes any open history. */
  filters: RiseFilters;
  changed: ReadonlySet<string>;
  loading: boolean;
}) {
  const venue = filters.venue;
  const market = venue === 'spot' ? 'LBank Spot' : 'LBank Futures';
  const [open, setOpen] = useState<number | null>(null);
  const toggle = (cmcId: number) => setOpen((o) => (o === cmcId ? null : cmcId));
  return (
    <div className="table-wrap" aria-busy={loading}>
      <table className="ov-table ov-coins">
        <caption className="sr-only">
          {`Coins ranked by their highest eligible ${market} observed rise vs that event’s own reference, descending; one representative signal per coin`}
        </caption>
        <thead>
          <tr>
            <th scope="col" className="num">
              #
            </th>
            <th scope="col">Coin</th>
            <th
              scope="col"
              className="num"
              title="Matching signals of this coin under these filters"
            >
              Signals
            </th>
            <th scope="col" title="The representative signal’s window start">
              Signal start
            </th>
            <th scope="col">Stars</th>
            <th
              scope="col"
              className="num"
              title={`The representative signal’s highest ${venue === 'spot' ? 'verified LBank Spot trade' : 'observed LBank Futures price'} vs its own reference. Not a sum or average of the coin’s signals.`}
            >
              Best observed high vs ref
            </th>
            <th
              scope="col"
              className="num"
              title={venue === 'futures' ? FUTURES_TO_HIGH_NOTE : undefined}
            >
              {venue === 'spot' ? 'Time to high' : 'Time to observed high'}
            </th>
            <th scope="col" className="num">
              Observed low vs ref
            </th>
            <th scope="col">{venue === 'spot' ? 'Data through' : 'Observed through'}</th>
            <th scope="col">Status</th>
            <th scope="col">
              <span className="sr-only">Signals</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {data.coins.map((c) => {
            const r = c.representative;
            const v = venueValues(r, venue);
            const isOpen = open === c.cmcId;
            const panelId = `ov-hist-${venue}-${c.cmcId}`;
            return (
              <Fragment key={c.cmcId}>
                <tr
                  className={`ov-coin-row${isOpen ? ' open' : ''}${changed.has(`c${c.cmcId}`) ? ' ov-changed' : ''}`}
                  onClick={(e) => {
                    // Buttons and links inside the row act on their own.
                    if ((e.target as HTMLElement).closest('button, a')) return;
                    toggle(c.cmcId);
                  }}
                >
                  <td className="num muted ov-rank" data-label="#">
                    {c.rank}
                  </td>
                  <td className="ov-coin-cell" data-label="Coin">
                    <div className="ov-coin">
                      <Logo cmcId={c.cmcId} size={24} />
                      <div>
                        <b className="ov-sym" title={`CMC id ${c.cmcId}`}>
                          {c.symbol}
                        </b>
                        <span className="ov-name">{c.name || 'Name unavailable'}</span>
                      </div>
                    </div>
                  </td>
                  <td className="num" data-label="Signals">
                    {fmtInt(c.signals)}
                  </td>
                  <td
                    data-label="Signal start"
                    title={`Representative signal\nWindow start ${both(r.window?.start)}\nWindow end ${both(r.window?.end)}\nEvent ${r.eventId}\nObservation ${r.id}`}
                  >
                    {r.window ? fmtTime(r.window.start) : '—'}
                  </td>
                  <td data-label="Stars">
                    <Stars n={r.stars} />
                  </td>
                  <td
                    className={`num strong ${pctClass(v.highPct)}`}
                    data-label="Best observed high vs ref"
                    title={`Representative signal (observation ${r.id})\nHigh ${v.highPrice ?? '—'} at ${both(v.highAt)}\nReference ${v.ref ?? '—'} at ${both(v.refAt)}\n${v.rules}`}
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
                    title={`Low ${v.lowPrice ?? '—'} of the representative signal (not a stop)`}
                  >
                    {fmtPct(v.lowPct)}
                  </td>
                  <td
                    data-label={venue === 'spot' ? 'Data through' : 'Observed through'}
                    title={
                      venue === 'spot'
                        ? `Representative signal: one-minute candles fetched through ${both(v.through)} (exclusive)`
                        : `Representative signal: our latest eligible response received ${both(v.through)}`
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
                      className="btn small ov-view-signals"
                      aria-expanded={isOpen}
                      aria-controls={panelId}
                      onClick={() => toggle(c.cmcId)}
                    >
                      {`${isOpen ? 'Hide' : 'View'} ${signalsWord(c.signals)}`}
                    </button>
                  </td>
                </tr>
                {isOpen ? (
                  <tr className="ov-hist-tr">
                    <td colSpan={11}>
                      <HistoryPanel
                        coin={c}
                        filters={filters}
                        asOf={data.asOf}
                        onClose={() => setOpen(null)}
                        panelId={panelId}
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
  );
}
