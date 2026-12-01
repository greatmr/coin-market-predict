/**
 * Time to observed high (operator request 2026-12-01, docs/lbank-spot-observation.md § 5a): the time
 * from an observation's own window start to the evidence of its highest price, per venue, from stored
 * instants (UTC epoch ms). Derived when read and never stored: no rule, reference, extreme, coverage,
 * status or finality depends on it, so a FINAL (Spot) or CLOSED (Futures) row, which is frozen, keeps
 * the same value. Pure: no database.
 *
 *  - Spot (lbank-spot-obs-2): the time of the verified trade that set the highest (ties: the earliest
 *    trade at that price).
 *  - Futures (lbank-futures-quote-1): when our response carrying the highest observed lastPrice
 *    arrived (ties: the earliest receipt). Prices are observed about once a minute, so this is the
 *    time until we observed that price, not the moment the market first reached it.
 *  - Older Futures rows (lbank-futures-sampled-1): unavailable. Their highest is a turnover-rise
 *    bracket timed by LBank's snapshot clock, not an observed time.
 *
 * Never estimated: when the window start, the reference, the highest or its evidence time is
 * missing, or the evidence is not inside [reference, end) of this very window, the result is
 * UNAVAILABLE with a reason, and no duration is given.
 */

export const TIME_TO_HIGH_REASON = {
  noWindowStart: 'NO_WINDOW_START',
  noReference: 'NO_REFERENCE',
  noHighest: 'NO_HIGHEST',
  noEvidenceTime: 'NO_EVIDENCE_TIME',
  outsideWindow: 'EVIDENCE_OUTSIDE_WINDOW',
  beforeReference: 'EVIDENCE_BEFORE_REFERENCE',
  oldMethod: 'FUTURES_OLD_METHOD',
} as const;
export type TimeToHighReason = (typeof TIME_TO_HIGH_REASON)[keyof typeof TIME_TO_HIGH_REASON];

/** What the evidence instant is (each venue keeps its own kind of time). */
export type TimeToHighBasis = 'SPOT_TRADE_TIME' | 'FUTURES_RESPONSE_RECEIVED';

export interface TimeToHighInput {
  basis: TimeToHighBasis;
  /** This observation's own window [startMs, endMs). */
  startMs: number | null;
  endMs: number | null;
  /** Evidence time of a valid reference (Spot: its trade; Futures: its response); null = none. */
  referenceMs: number | null;
  /** A highest price is stored. */
  hasHighest: boolean;
  /** Evidence time of the highest; null = not recorded. */
  highestMs: number | null;
  /** The venue's result is not final yet (Spot: not FINAL; Futures: not CLOSED). */
  provisional: boolean;
  /** Set when the venue's method records no observed time for its highest (older Futures rows). */
  unavailable?: TimeToHighReason | null;
}

export interface TimeToHigh {
  status: 'AVAILABLE' | 'UNAVAILABLE';
  /** Evidence − window start in ms (≥ 0); null when unavailable. */
  ms: number | null;
  /** The window start the time is measured from (this observation's own). */
  from: string | null;
  /** The evidence instant; null when unavailable. */
  evidenceAt: string | null;
  basis: TimeToHighBasis;
  /** A later, higher price can still change both the high and this time. */
  provisional: boolean;
  reason: TimeToHighReason | null;
}

const finite = (v: number | null): number | null => (v !== null && Number.isFinite(v) ? v : null);
const iso = (v: number | null) => (v === null ? null : new Date(v).toISOString());

export function timeToHigh(i: TimeToHighInput): TimeToHigh {
  const start = finite(i.startMs);
  const end = finite(i.endMs);
  const ref = finite(i.referenceMs);
  const high = finite(i.highestMs);
  const result = (reason: TimeToHighReason | null): TimeToHigh => ({
    status: reason ? 'UNAVAILABLE' : 'AVAILABLE',
    ms: reason ? null : high! - start!,
    from: iso(start),
    evidenceAt: reason ? null : iso(high),
    basis: i.basis,
    provisional: i.provisional,
    reason,
  });
  const R = TIME_TO_HIGH_REASON;
  if (i.unavailable) return result(i.unavailable);
  if (start === null || end === null) return result(R.noWindowStart);
  if (ref === null) return result(R.noReference);
  if (!i.hasHighest) return result(R.noHighest);
  if (high === null) return result(R.noEvidenceTime);
  if (high < start || high >= end) return result(R.outsideWindow);
  // The reference is the first eligible evidence of the window: a highest before it is inconsistent.
  if (high < ref) return result(R.beforeReference);
  return result(null);
}
