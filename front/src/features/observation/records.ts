// Record high / low milestones in the Chart view (docs/lbank-spot-observation.md § 8c). Pure text and
// labels for what the API derived: a read-time annotation of the stored evidence, never a stored
// value, a signal or a trade. The overall High / Low stay the stored values shown in the summary.
import { fmtPct } from '../../lib/format';

import type { Milestone, MilestoneView } from './types';

/**
 * A record's % for display: the usual rounding, but a small move keeps two significant digits, so a
 * record never reads as "+0.00%" (the exact value is in the record's details).
 */
export function recordPct(pct: string): string {
  const v = Number(pct);
  if (!Number.isFinite(v) || v === 0 || Math.abs(v) >= 0.1) return fmtPct(pct);
  return `${v > 0 ? '+' : '−'}${Math.abs(v).toPrecision(2)}%`;
}

type Basis = MilestoneView['basis'];

/** Spot: "Record high"; Futures: "Observed sampled record high" (between two quotes nothing is known). */
export function recordName(basis: Basis, type: Milestone['type']): string {
  const t = type === 'HIGH' ? 'high' : 'low';
  return basis === 'SPOT_VERIFIED_TRADES' ? `Record ${t}` : `Observed sampled record ${t}`;
}

/** The chart tag of the i-th retained milestone (0-based): "H1", "L2", … numbered in sequence. */
export const recordTag = (m: Pick<Milestone, 'type'>, i: number) =>
  `${m.type === 'HIGH' ? 'H' : 'L'}${i + 1}`;

/** What the evidence is, in words. */
export const BASIS_TEXT: Record<Basis, string> = {
  SPOT_VERIFIED_TRADES: 'LBank Spot verified trades only (never a candle price)',
  FUTURES_OBSERVED_QUOTES:
    'LBank Futures observed quotes (about one a minute; nothing between two quotes is known)',
};

const UNAVAILABLE_TEXT: Record<string, string> = {
  REFERENCE_PENDING: 'No reference trade yet: records are measured from the reference.',
  REFERENCE_NO_TRADE: 'No reference trade in the window: no records.',
  REFERENCE_UNVERIFIED: 'The reference trade is not verified: no records.',
  REFERENCE_TRADE_NOT_STORED: 'The reference trade is not stored: no records.',
  NO_REFERENCE: 'No observed reference quote yet: records are measured from the reference.',
  START_PENDING: 'The window start is not proven yet.',
  NO_PAIR: 'No LBank Spot pair.',
  NO_FUTURES_ROW: 'No Futures observation for this event.',
  OLD_METHOD: 'Older Futures method (turnover brackets): no observed path, no records.',
  NO_CONTRACT: 'No LBank Futures contract.',
  MAPPING_AMBIGUOUS: 'Futures contract ambiguous.',
  MAPPING_UNKNOWN: 'Futures contract unknown.',
  MAPPING_PENDING: 'Futures contract mapping pending.',
};

export function unavailableText(v: MilestoneView): string {
  return UNAVAILABLE_TEXT[v.reason ?? ''] ?? `Not available (${v.reason ?? 'unknown'}).`;
}

/**
 * Where the derivation stopped and why: everything after it is not known, so no later record is
 * shown (never filled in from a candle or another venue).
 */
export function stopText(v: MilestoneView, fmt: (iso: string) => string): string | null {
  const s = v.stop;
  if (!s) return null;
  const at = fmt(s.at);
  switch (s.reason) {
    case 'NO_CANDLE':
      return `No 1-minute candle stored for the minute from ${at}${s.detail ? ` (${s.detail.toLowerCase().replace(/_/g, ' ')})` : ''}: whether it held a record is not known, so records after it are not shown.`;
    case 'TRADES_NOT_VERIFIED':
      return `The trades of the minute from ${at} are not verified, and its candle reaches beyond the running high or low: a record there cannot be ruled out, so records from it on are not shown.`;
    case 'SAME_INSTANT_HIGH_AND_LOW':
      return `A new high and a new low share the instant ${at}; their order is not recorded, so the sequence from there is ambiguous.`;
  }
}

/** The state line: Provisional while the observation runs; Incomplete / Ambiguous with their stop. */
export function stateText(v: MilestoneView, provisional: boolean): string {
  if (v.status === 'UNAVAILABLE') return 'Unavailable';
  const base = provisional ? 'Provisional' : 'Final';
  if (v.status === 'INCOMPLETE') return `${base} · incomplete evidence`;
  if (v.status === 'AMBIGUOUS') return `${base} · ambiguous order`;
  return base;
}

/** The explicit no-record state (only the reference so far, or no evidence beyond it). */
export function noRecordText(v: MilestoneView, provisional: boolean): string | null {
  if (v.status === 'UNAVAILABLE' || v.milestones.length) return null;
  const until = v.status === 'DERIVED' ? '' : ' before the stop below';
  return provisional
    ? `No record high or low after the reference yet${until}: every price so far equals the reference or stays inside earlier ones.`
    : `No record high or low after the reference${until}.`;
}

/** "Replaced 2 earlier records of this run (first: 1.02 at …)" for a compressed run, else null. */
export function runText(m: Milestone, fmt: (iso: string) => string): string | null {
  if (!m.superseded || !m.firstOfRun) return null;
  const n = m.superseded;
  return `replaced ${n} earlier record${n > 1 ? 's' : ''} of this run (first ${m.firstOfRun.price} at ${fmt(m.firstOfRun.at)})`;
}
