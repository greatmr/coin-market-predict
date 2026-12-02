import { D } from '../../common/utils/decimal.js';

import { FUTURES_QUOTE_RULES_VERSION } from './futures-quote-rules.js';

/**
 * "Top observed rises after signal" (Overview, Task 5; docs/lbank-spot-observation.md § 8d): the
 * events of ONE venue ranked by that venue's stored highest return vs that same venue's own
 * reference. Read-only and derived when read: no rule, stored value, status or cadence depends on
 * it. Pure (no database): the read service hands it every candidate of the filtered set, so the
 * ranking never rests on a loaded page.
 *
 * Rankable (each venue on its own, never mixed):
 *  - Spot (lbank-spot-obs-2): status ACTIVE (provisional) or FINAL, a VERIFIED reference trade, a
 *    stored highest return and a proven window start.
 *  - Futures (lbank-futures-quote-1 only): status ACTIVE (provisional) or CLOSED (window over, as
 *    observed: Futures' completed status, never "Final"), a first observed quote as reference, a
 *    stored highest return and a proven window start. Older-method rows (turnover brackets) are a
 *    different measurement and are never ranked with these.
 * Everything else is counted as not ranked, with its reason, never silently dropped.
 *
 * Order: highest return descending (exact decimals); ties: the earlier window start first, then the
 * observation id (ascending), so equal values always come in the same order.
 */
export const TOP_RISE_VENUES = ['spot', 'futures'] as const;
export type TopRiseVenue = (typeof TOP_RISE_VENUES)[number];

/** `active` = still provisional; `final` = the venue's completed status (Spot FINAL, Futures CLOSED). */
export const TOP_RISE_STATUS_FILTERS = ['all', 'active', 'final'] as const;
export type TopRiseStatusFilter = (typeof TOP_RISE_STATUS_FILTERS)[number];

/** Lookback on the window start (the proven publication), measured back from the request time. */
export const TOP_RISE_LOOKBACKS = ['24h', '7d', '30d', 'all'] as const;
export type TopRiseLookback = (typeof TOP_RISE_LOOKBACKS)[number];
export const LOOKBACK_MS: Record<Exclude<TopRiseLookback, 'all'>, number> = {
  '24h': 24 * 3_600_000,
  '7d': 7 * 24 * 3_600_000,
  '30d': 30 * 24 * 3_600_000,
};

export const TOP_RISE_LIMIT_MAX = 50;

export const NOT_RANKED_REASON = {
  noWindowStart: 'NO_WINDOW_START',
  noReference: 'NO_REFERENCE',
  noHighest: 'NO_HIGHEST',
  noFuturesRow: 'NO_FUTURES_ROW',
  oldMethod: 'FUTURES_OLD_METHOD',
} as const;

export interface TopRiseCandidate {
  id: string;
  /** Proven window start (epoch ms); null = not proven yet. */
  startMs: number | null;
  /** The venue's status; null = no row for the venue (Futures). */
  status: string | null;
  /** Futures only: the row's rules version. */
  rulesVersion?: string | null;
  /** The venue's own reference is valid (Spot: VERIFIED trade with a price; Futures: a first quote). */
  referenceOk: boolean;
  /** Stored highest return vs that reference, in percent (exact decimal text); null = none. */
  highestPct: string | null;
}

export type TopRisePhase = 'active' | 'final';

export function classifyTopRise(
  venue: TopRiseVenue,
  c: TopRiseCandidate,
): { rankable: true; phase: TopRisePhase } | { rankable: false; reason: string } {
  const R = NOT_RANKED_REASON;
  let phase: TopRisePhase | null;
  if (venue === 'spot') {
    phase = c.status === 'ACTIVE' ? 'active' : c.status === 'FINAL' ? 'final' : null;
    if (!phase) return { rankable: false, reason: c.status ?? R.noReference };
  } else {
    if (c.status === null) return { rankable: false, reason: R.noFuturesRow };
    if (c.rulesVersion !== FUTURES_QUOTE_RULES_VERSION)
      return { rankable: false, reason: R.oldMethod };
    phase = c.status === 'ACTIVE' ? 'active' : c.status === 'CLOSED' ? 'final' : null;
    if (!phase) return { rankable: false, reason: c.status };
  }
  if (c.startMs === null || !Number.isFinite(c.startMs))
    return { rankable: false, reason: R.noWindowStart };
  if (!c.referenceOk) return { rankable: false, reason: R.noReference };
  if (c.highestPct === null || c.highestPct === '') return { rankable: false, reason: R.noHighest };
  return { rankable: true, phase };
}

export interface TopRiseRanking {
  /** Ids of the ranked rows, best first, at most `limit`. */
  ids: string[];
  /** Rankable rows that pass the status filter (the full ranked set, before the limit). */
  ranked: number;
  /** Of those, how many are still provisional and how many have the venue's completed status. */
  byPhase: Record<TopRisePhase, number>;
  /** Rows of the same lookback and stars that cannot be ranked, by reason (status filter ignored). */
  notRanked: Record<string, number>;
}

export function rankTopRises(
  venue: TopRiseVenue,
  candidates: readonly TopRiseCandidate[],
  status: TopRiseStatusFilter,
  limit: number,
): TopRiseRanking {
  const rows: Array<{ c: TopRiseCandidate; pct: InstanceType<typeof D> }> = [];
  const byPhase: Record<TopRisePhase, number> = { active: 0, final: 0 };
  const notRanked: Record<string, number> = {};
  for (const c of candidates) {
    const k = classifyTopRise(venue, c);
    if (!k.rankable) {
      notRanked[k.reason] = (notRanked[k.reason] ?? 0) + 1;
      continue;
    }
    if (status !== 'all' && status !== k.phase) continue;
    byPhase[k.phase] += 1;
    rows.push({ c, pct: new D(c.highestPct!) });
  }
  rows.sort(
    (a, b) =>
      b.pct.comparedTo(a.pct) ||
      a.c.startMs! - b.c.startMs! ||
      (a.c.id < b.c.id ? -1 : a.c.id > b.c.id ? 1 : 0),
  );
  const n = Math.max(1, Math.min(TOP_RISE_LIMIT_MAX, Math.floor(limit)));
  return { ids: rows.slice(0, n).map((r) => r.c.id), ranked: rows.length, byPhase, notRanked };
}
