/**
 * LBank backfill of the legacy forward-test signals (docs/lbank-backfill.md, ADR-0023; the owner's
 * prompt of 2026-12-12). DATA ONLY: LBank's public 1-minute Spot and Futures candles and the Spot
 * trades the Spot rules need, rebuilt after the fact for the 2,373 star events detected before the
 * cutover (2026-11-10 19:48 to 2026-11-24 23:07 UTC), plus the same candles for the 7 days before every
 * current signal. No strategy, backtest, simulation or trade result. Its own tables, client, budget and
 * job: it never writes a live observation, candle, trade or rules row, and the live pages never read it.
 */

/** The cohort of every backfilled observation (one per legacy forward-test event). */
export const BACKFILL_COHORT = 'legacy-2026-11';

/**
 * Spot values: the live rules `lbank-spot-obs-2` (observation-rules.ts, observation-assess.ts),
 * unchanged, applied after the fact to stored candles and verified trades. Its own version name so a
 * backfilled value is never counted as a live one.
 */
export const BACKFILL_SPOT_RULES_VERSION = 'lbank-spot-obs-2-backfill';

/**
 * Futures values: the live minute-level range `lbank-futures-candle-1` (futures-candle.ts `minuteRange`)
 * on the backfilled MARKET 1-minute candles, against a reconstructed reference (below) instead of an
 * observed quote. Its own version name.
 */
export const BACKFILL_FUTURES_RULES_VERSION = 'lbank-futures-candle-backfill-1';

/** `futuresSampled.method` and `.evidenceClass` of a backfilled observation. */
export const BACKFILL_FUTURES_METHOD = 'CANDLE_BACKFILL';
export const BACKFILL_FUTURES_EVIDENCE = 'CANDLE_BACKFILL';

/**
 * The reconstructed Futures reference: the OPEN of the MARKET 1-minute candle containing window.start.
 * LBank's OPEN is the previous minute's close, i.e. the last traded price before that minute began —
 * not an observed quote, a trade at or after the start, or a fill.
 */
export const RECONSTRUCTED_REFERENCE_METHOD = 'open_of_start_minute';

/**
 * How window.start was set (stored per observation), by the live rule `actionableTiming` on the
 * legacy event's own records: SCAN_COMMIT = the scan stage of the pipeline run whose forward trigger
 * created the event finished (the Review Queue was committed and served before it); EVENT_COMMIT = no
 * such record, the forward event row's insert time (later than the publication: uncertain).
 */
export const START_METHODS = ['SCAN_COMMIT', 'EVENT_COMMIT'] as const;
export type StartMethod = (typeof START_METHODS)[number];

/** The candles downloaded: one continuous range per pair and contract, from here to the plan's end. */
export const BACKFILL_FROM = '2026-11-03T00:00:00.000Z';

/** Candles served before a window start (`pre` blocks): exactly 7 days. */
export const PRE_WINDOW_MS = 7 * 86_400_000;

/** Provider rows of the backfill's own clients (own pace, budget, circuit; never the live ones). */
export const BACKFILL_SPOT_PROVIDER = 'lbank_spot_backfill';
export const BACKFILL_V3_PROVIDER = 'lbank_v3_backfill';
/** The live clients whose health decides a pause (see `backfill-gate.ts`). */
export const LIVE_LBANK_PROVIDERS = ['lbank_spot', 'lbank_v3'] as const;

/** A tick sends no new LBank request after this (the next tick starts a minute later). */
export const TICK_MAX_MS = 45_000;

/** Attempts per candle page / trade-check minute before it is left as a gap (then retried once more at the end). */
export const MAX_ATTEMPTS = 4;

/** Flags of a backfilled observation (never a status, never an exclusion). */
export const BF_FLAG = {
  /** The CMC LBank Futures list behind the contract was fetched after the signal (no earlier list). */
  futuresListAfterSignal: 'FUTURES_LIST_AFTER_SIGNAL',
  /** window.start is not the scan commit (see `startMethod`). */
  startNotScanCommit: 'START_NOT_SCAN_COMMIT',
} as const;

/** Reasons of the Futures side (alongside the live FUTURES_* reason codes). */
export const BF_REASON = {
  noCandles: 'NO_FUTURES_CANDLES_IN_WINDOW',
  candlesIncomplete: 'FUTURES_CANDLES_INCOMPLETE',
  noStartCandle: 'NO_CANDLE_AT_START_MINUTE',
  contractUnsupported: 'FUTURES_CONTRACT_UNSUPPORTED',
  noCmcList: 'NO_CMC_FUTURES_LIST',
} as const;

/** Text on every backfilled number: rebuilt after the fact, never live. */
export const BACKFILL_LABEL = 'LBank backfill (rebuilt after the fact)';
/** What a field that only live collection can have shows instead of a value. */
export const NOT_AVAILABLE = 'not available for backfill';

export const MINUTE_MS = 60_000;

/** Phases of the job, in order. */
export const BACKFILL_PHASES = ['plan', 'candles', 'verify', 'build', 'done'] as const;
export type BackfillPhase = (typeof BACKFILL_PHASES)[number];
