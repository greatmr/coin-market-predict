// Overview-only payload shapes (see backend scan.service.ts countsAndWarnings, venues.service.ts
// LbankListStatus and read-model scanSheet).
import type { Num } from '../../types/api';

import type { ObservationRow } from '../observation/types';

export type Tally = Record<string, number>;

/** scan_run.counts as the scan writes it (everything the overview charts read). */
export interface ScanCountsDetail {
  /** Every coin read in the batch. */
  assets?: number;
  /** Coins ranked 1–1200: stored and screened (absent before D4: every coin was screened). */
  screened?: number;
  /** Coins read but not stored: ranked above 1200 or unranked. */
  outsideUniverse?: number;
  /** Coins whose windows were computed (ELIGIBLE). */
  evaluated?: number;
  eligible?: number;
  /** Missing or ambiguous inputs: fail closed, never evaluated (since vmc-tier1-2). */
  needsReview?: number;
  excluded?: number;
  queue?: number;
  /** Rows stored per coin: the Review Queue. */
  stored?: number;
  stars?: Tally;
  pass?: Partial<Record<'pass3d' | 'pass7d' | 'pass30d', Tally>>;
  current?: Tally;
  lbank?: Tally;
  reasons?: Tally;
}

/** GET /api/lbank `list` (null until a complete list exists). */
export interface LbankList {
  fetchedAt: string;
  pairs: number;
  nextRefreshAt: string;
  stale: boolean;
  lastAttempt: { at: string; status: string; error: string | null } | null;
}

/** The fields of a Review Queue row the queue strip shows (GET /api/scan?sheet=queue). */
export interface QueueRow {
  cmcId: number;
  symbol: string;
  name: string;
  stars: number;
  currentVmc: Num | null;
  capUsd: Num | null;
  queueOrder: number | null;
  pass3d: string | null;
  pass7d: string | null;
  pass30d: string | null;
  multiple3d: Num | null;
  multiple7d: Num | null;
  multiple30d: Num | null;
  review: { finalDecision: string } | null;
}

export interface QueueSheet {
  batchId: string;
  rows: QueueRow[];
}

/** One stacked-bar segment. */
export interface StackSeg {
  value: number;
  tone: string;
  label: string;
}

export type RiseVenue = 'spot' | 'futures';
export type RiseStatus = 'all' | 'active' | 'final';
export type RiseSince = '24h' | '7d' | '30d' | 'all';

/** GET /api/observations/top-rises (docs/lbank-spot-observation.md § 8d). */
export interface TopRises {
  venue: RiseVenue;
  status: RiseStatus;
  since: RiseSince;
  stars: number | null;
  sinceAt: string | null;
  asOf: string;
  rulesVersion: string;
  ranked: number;
  byPhase: { active: number; final: number };
  notRanked: Record<string, number>;
  rows: ObservationRow[];
}

/** GET /api/observations/attention. */
export interface Attention {
  asOf: string;
  spot: {
    openWindows: number;
    activeWithGaps: number;
    awaitingVerification: number;
    pairsWithFetchErrors: number;
  };
  futures: {
    openObservedRows: number;
    lastPoll: { fetchedAt: string; ok: boolean } | null;
  };
}

export type RiseView = 'coins' | 'events';

/** GET /api/observations/top-rises/coins: one row per CMC id (docs § 8d, Task 5.1). */
export interface TopRiseCoins {
  venue: RiseVenue;
  status: RiseStatus;
  since: RiseSince;
  stars: number | null;
  sinceAt: string | null;
  asOf: string;
  rulesVersion: string;
  counts: {
    matchingEvents: number;
    rankEligibleEvents: number;
    eligibleAssets: number;
    assetsWithoutEligible: number;
    noVenueRow: number;
  };
  notRanked: Record<string, number>;
  coins: Array<{
    rank: number;
    cmcId: number;
    symbol: string;
    name: string;
    signals: number;
    rankEligible: number;
    representativeId: string;
    representative: ObservationRow;
  }>;
}

/** GET /api/observations/top-rises/history: one coin's matching events, never truncated. */
export interface TopRiseHistory {
  venue: RiseVenue;
  status: RiseStatus;
  since: RiseSince;
  stars: number | null;
  cmcId: number;
  sinceAt: string | null;
  asOf: string;
  total: number;
  rankEligible: number;
  representativeId: string | null;
  events: Array<{ rankable: boolean; reason: string | null; row: ObservationRow }>;
}
