/**
 * BTC / ETH market context (docs/market-context.md, docs/adr/0020-market-context.md): stored CMC
 * hourly and daily rows of the two benchmarks, and the context events detected on them. Context
 * for research only: never a Tier 1 input, a star, a score, a signal time or an observation rule.
 */

export const CONTEXT_SYMBOLS = ['BTC', 'ETH'] as const;
export type ContextSymbol = (typeof CONTEXT_SYMBOLS)[number];

/** The id a context series has on the observation routes (`/api/observations/ctx-btc/path`). */
export const CONTEXT_IDS = ['ctx-btc', 'ctx-eth'] as const;
export type ContextId = (typeof CONTEXT_IDS)[number];
export const contextIdOf = (s: ContextSymbol): ContextId => (s === 'BTC' ? 'ctx-btc' : 'ctx-eth');
export const symbolOfContextId = (id: ContextId): ContextSymbol =>
  id === 'ctx-btc' ? 'BTC' : 'ETH';
export const isContextId = (id: string): id is ContextId =>
  (CONTEXT_IDS as readonly string[]).includes(id);

/** `kind` of the context rows in the observation list (`?kind=market_context`). */
export const CONTEXT_KIND = 'market_context';

export const CONTEXT_INTERVALS = ['1h', '1d'] as const;
export type ContextInterval = (typeof CONTEXT_INTERVALS)[number];

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;
export const stepOf = (i: ContextInterval): number => (i === '1h' ? HOUR_MS : DAY_MS);

export const CONTEXT_SOURCES = ['live', 'backfill'] as const;
export type ContextSource = (typeof CONTEXT_SOURCES)[number];

/**
 * A row is `live` when it was first stored at most one interval after its period closed (the hourly
 * job reads each closed hour minutes after it closes); everything else, and every later revision,
 * is `backfill`. Decided once, when the row is inserted.
 */
export function sourceOf(
  periodEnd: Date,
  observedAt: Date,
  interval: ContextInterval,
): ContextSource {
  return observedAt.getTime() - periodEnd.getTime() <= stepOf(interval) ? 'live' : 'backfill';
}

export const CONTEXT_EVENT_TYPES = ['VOLUME_HIGH', 'PRICE_DROP', 'PRICE_PUMP'] as const;
export type ContextEventType = (typeof CONTEXT_EVENT_TYPES)[number];

export interface ContextParams {
  /** Baseline windows in days: the median ratio of the rows strictly before the row. */
  windowsDays: number[];
  /** Multiples recorded per window; VOLUME_HIGH fires when any window reaches the lowest. */
  volumeLevels: string[];
  /** Price-change horizons in hours, with the PRICE_DROP (≤) and PRICE_PUMP (≥) levels in %. */
  priceHorizonsHours: number[];
  dropPct: Record<string, string>;
  pumpPct: Record<string, string>;
}

/**
 * The event parameters (operator handoff, 2026-12-06). A change is a new version: events are stored
 * per version and never recomputed in place.
 */
export const CONTEXT_PARAMS_VERSION = 'market-context-1';
export const CONTEXT_PARAMS: ContextParams = {
  windowsDays: [3, 7, 14, 30],
  volumeLevels: ['1.2', '1.5', '2'],
  priceHorizonsHours: [1, 6, 24],
  dropPct: { '1': '-2', '6': '-3', '24': '-5' },
  pumpPct: { '1': '2', '6': '3', '24': '5' },
};

/** Lookback the longest window and the longest horizon need before an hour (31 days). */
export const LOOKBACK_MS = 31 * DAY_MS;

/**
 * Backfill stops at this date (no crypto price data is older); the route answering with nothing
 * older than what is stored ends it earlier.
 */
export const BACKFILL_FLOOR = new Date('2009-01-01T00:00:00.000Z');
