// Cells shared by the Overview's two ranking views (All signal events, Unique coins): the selected
// venue's values of ONE event against that venue's own reference, never mixed across events.
import { humanize } from '../../lib/constants';
import { num } from '../../lib/format';

import {
  FUTURES_TO_HIGH_NOTE,
  TIME_TO_HIGH_REASON,
  exactSpanText,
  toHighText,
} from '../observation/labels';
import type { ObservationRow, TimeToHigh } from '../observation/types';

import { Badge, type Tone, both } from './SystemPulse';
import type { RiseVenue } from './types';

/** Why rows are not ranked, in words (the venue's own status or the missing input). */
export const NOT_RANKED_TEXT: Record<string, string> = {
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

export interface VenueValues {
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
export function venueValues(r: ObservationRow, venue: RiseVenue): VenueValues {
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

export function statusBadge(
  venue: RiseVenue,
  status: string,
  gaps: boolean,
): [Tone, string, string] {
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

export function TimeToHighCell({ t, venue }: { t: TimeToHigh | null; venue: RiseVenue }) {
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

export const pctClass = (p: string | null) => {
  const v = num(p);
  return v === null ? 'muted' : v > 0 ? 'ov-up' : v < 0 ? 'ov-down' : '';
};

/** The status badge of one event's venue values. */
export function StatusCell({ venue, v }: { venue: RiseVenue; v: VenueValues }) {
  const [tone, word, why] = statusBadge(venue, v.status, v.gaps);
  return (
    <Badge tone={tone} title={why}>
      {word}
    </Badge>
  );
}
