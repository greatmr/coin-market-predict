// Vocabulary of the LBank Spot observation (docs/lbank-spot-observation.md § 4–6, rules
// lbank-spot-obs-2): statuses, Spot / Futures evidence classes, start provenance, gap states, review
// flags and reason codes in plain words. Codes without an entry fall back to `humanize`, never to
// the raw code.
import { type StatusMap, humanize } from '../../lib/constants';
import { fmtExact } from '../../lib/format';

import { LISTING_REASON } from '../forward/labels';

import type { TimeToHigh } from './types';

export const STATUS: StatusMap = {
  ACTIVE: ['accent', 'Active'],
  FINAL: ['good', 'Final'],
  NO_TRADES: ['', 'No trades in window'],
  PARTIAL: ['warning', 'Partial'],
  UNVERIFIABLE: ['serious', 'Unverifiable'],
  DATA_UNAVAILABLE: ['serious', 'Data unavailable'],
  MAPPING_AMBIGUOUS: ['serious', 'Mapping ambiguous'],
  ELIGIBILITY_UNKNOWN: ['warning', 'Eligibility unknown'],
};

/** Spot / Futures evidence classes. Futures is listing evidence from snapshots, never a Futures price. */
export const ELIGIBILITY: StatusMap = {
  PENDING: ['', 'Pending'],
  SPOT_AND_FUTURES: ['good', 'Spot · Futures listed (snapshots)'],
  SPOT_ONLY: ['accent', 'Spot · Futures not listed (snapshots)'],
  SPOT_FUTURES_UNKNOWN: ['', 'Spot · Futures unknown'],
  SPOT_UNAVAILABLE: ['serious', 'Spot unavailable'],
  SPOT_UNKNOWN: ['warning', 'Spot unknown'],
  MAPPING_AMBIGUOUS: ['serious', 'Mapping ambiguous'],
};

/** How the LBank pair was tied to the CMC id. */
export const MAPPING_TEXT: Record<string, string> = {
  PENDING: 'not decided yet',
  OK: 'matched by CMC id',
  AMBIGUOUS: 'not certain',
  NONE: 'no LBank pair',
};

/** Spot availability at the signal; Unknown is its own state, never Yes or No. */
export const LISTING_TEXT: Record<string, string> = {
  YES: 'yes',
  NO: 'no',
  UNKNOWN: 'unknown',
};

/** Futures listing evidence from a snapshot before and one after the signal (not proof at the instant). */
export const FUTURES_TEXT: Record<string, string> = {
  YES: 'listed in both snapshots around the signal',
  NO: 'in neither snapshot around the signal',
  UNKNOWN: 'unknown (snapshots missing or disagree)',
};

export const TRADING_TEXT: Record<string, string> = {
  TRADES_OBSERVED: 'traded within an hour of the start',
  NO_RECENT_TRADES: 'no trade within an hour of the start',
  UNKNOWN: 'trading unknown',
};

/** How the window start was proven. */
export const TIMING_TEXT: Record<string, string> = {
  SCAN_COMMIT: 'Review Queue published (scan committed and served)',
  EVENT_COMMIT: 'no scan record: when the event itself was committed',
  JOB_FIRST_SEEN: 'no record: when the observation job first saw it',
};

export const ORDER: Record<string, string> = {
  HIGH_FIRST: 'the highest trade came first',
  LOW_FIRST: 'the lowest trade came first',
  SAME_MS: 'highest and lowest in the same millisecond: order unknown',
};

export const GAP_TEXT: Record<string, string> = {
  NO_BAR: 'LBank answered without a candle (completeness not established)',
  FETCH_FAILED: 'request failed, timed out or was rate-limited',
  NOT_FETCHED: 'not fetched yet',
  PAIR_UNSUPPORTED: 'LBank no longer serves the pair',
  TRADES_UNVERIFIED: 'trades of a needed minute not verified',
};

/**
 * Review flags: [short label, plain explanation]. Interpretation aids, not proof of an error; a
 * flagged observation stays in every count. Overlapping windows are not a flag (see Overlaps).
 */
export const FLAG: Record<string, [string, string]> = {
  REFERENCE_DELAYED: [
    'Delayed',
    'At least one whole minute after the window start passed without a trade before the reference trade.',
  ],
  REFERENCE_SAME_MS_TIE: [
    'Same-ms tie',
    'Other trades share the reference’s millisecond at another price (LBank’s order used)',
  ],
  SINGLE_TRADE_HIGH: [
    'Thin high',
    'The highest verified price occurred in a minute with exactly one trade.',
  ],
  SINGLE_TRADE_LOW: [
    'Thin low',
    'The lowest verified price occurred in a minute with exactly one trade.',
  ],
  FUTURES_PRICE_DEVIATION_FROM_CMC: [
    'Futures vs CMC',
    'The Futures reference differs more than 25 % from the CMC price: check the contract is this coin.',
  ],
  PRICE_DEVIATION_FROM_CMC: [
    'CMC deviation',
    'The reference differs more than 25 % from the CMC price: review the pair',
  ],
  MAPPING_SNAPSHOT_OLD: [
    'Old mapping',
    'CMC’s LBank list behind the pair was older than its refresh period at the signal',
  ],
};

/** The Futures side: observed quotes (lbank-futures-quote-1); older rows lbank-futures-sampled-1. */
export const FUTURES_QUOTE_LABEL = 'First Futures price observed after signal';

/** What sent the request behind an observed quote. */
export const QUOTE_SOURCE_TEXT: Record<string, string> = {
  PUBLICATION: 'the request fired when the Review Queue was published',
  RETRY: 'a prompt retry after the publication request failed or lacked the contract',
  TICK: 'the minute sampler (no earlier request returned a valid price)',
};

/**
 * What the stored records establish about a Futures entry (old and new methods kept apart). Only
 * “Immediate quote” counts as an immediate Futures entry.
 */
export const FUT_EVIDENCE: Record<string, [string, string]> = {
  IMMEDIATE_QUOTE: [
    'Immediate quote',
    'First observed price from the request fired when the Review Queue was published (or its prompt retry). Counted as an immediate Futures entry.',
  ],
  TICK_QUOTE: [
    'Minute-sample quote',
    'The publication request failed or lacked the contract, so the first observed price came from the minute sampler: valid, but not an immediate entry.',
  ],
  QUOTE_PENDING: ['No price yet', 'Observed-quote method: no valid Futures price observed yet.'],
  NO_QUOTE: [
    'No price',
    'Observed-quote method: no valid Futures price inside the window, or the contract stayed unknown.',
  ],
  NO_CONTRACT: ['No contract', 'No single LBank Futures contract for this coin.'],
  LEGACY_BEFORE_COLLECTION: [
    'Old method · before collection',
    'Old method: the window started before Futures collection began (no Futures request was stored at or before the start), so no Futures price at the signal exists.',
  ],
  LEGACY_FIRST_RESPONSE_RETAINED: [
    'Old method · first response kept',
    'Old method: the first response our sampler received after the signal was kept, so the first observed price is establishable — from a minute sample, not an immediate request (Details → Futures).',
  ],
  LEGACY_FIRST_RESPONSE_LOST: [
    'Old method · first response lost',
    'Old method: the first response after the signal was not kept for this contract (storage defect fixed 2026-11-27), so the first observed price cannot be reconstructed.',
  ],
  LEGACY_UNRESOLVED: [
    'Old method · unresolved',
    'Old method: no successful Futures response after the start was found.',
  ],
};

/** What a Futures "through" time (and its longest gap) is measured in; never converted. */
export const TIME_BASIS: Record<string, [string, string]> = {
  OUR_RESPONSE_RECEIVED: [
    'observed through',
    'when our latest eligible response was received (our clock)',
  ],
  LBANK_SNAPSHOT_TIME: [
    'LBank snapshot time through',
    'old method: LBank’s snapshot refresh time (lastTime) of the latest snapshot — LBank’s clock, not our receipt and not a trade time',
  ],
};

/** A signed difference: "+9 min 02 s", "−1.000 s", "±0 s". */
export function diffText(ms: number): string {
  if (ms === 0) return '±0 s';
  return ms > 0 ? delayText(ms) : `−${spanText(-ms)}`;
}

export const FUT_STATUS: StatusMap = {
  PENDING: ['', 'Pending'],
  ACTIVE: ['accent', 'Sampling'],
  CLOSED: ['good', 'Closed (sampled)'],
  NO_REFERENCE: ['warning', 'No observed price'],
  HISTORY_UNAVAILABLE: ['', 'Not sampled at start'],
  NO_CONTRACT: ['', 'No Futures contract'],
  MAPPING_AMBIGUOUS: ['serious', 'Contract ambiguous'],
  MAPPING_UNKNOWN: ['warning', 'Contract unknown'],
};

/** Why a Futures value is missing, in words (the exact limitation, never a guess). */
export const FUT_STATUS_TEXT: Record<string, string> = {
  PENDING: 'waiting for the first valid Futures price, the window start or the contract mapping',
  ACTIVE: 'window running: observed values are provisional',
  CLOSED: 'window over: values as observed (never FINAL)',
  NO_REFERENCE: 'window over without any valid Futures price observed inside it',
  HISTORY_UNAVAILABLE:
    'the contract was not being sampled at the window start, and LBank publishes no Futures trade or candle history to fill it',
  NO_FUTURES_CONTRACT: 'no LBank Futures contract for this coin',
  NO_CONTRACT: 'no LBank Futures contract for this coin',
  MAPPING_AMBIGUOUS: 'the contract cannot be tied to this CMC id',
  MAPPING_UNKNOWN: 'the listing evidence needed for the mapping was not captured',
};

const REASON: Record<string, string> = {
  FUTURES_MAPPING_PENDING: 'Futures contract not mapped yet',
  FUTURES_EVIDENCE_MISSING: 'Futures listing evidence was not captured near the signal',
  FUTURES_LIST_UNKNOWN: 'CMC’s LBank Futures list was not verified at the signal',
  NO_FUTURES_CONTRACT: 'no LBank Futures contract for this coin',
  FUTURES_TICKER_ONLY:
    'LBank lists a contract with this ticker, but CMC does not attribute it to this coin',
  FUTURES_NOT_IN_LBANK_LIST:
    'the contract CMC attributes to this coin is not in LBank’s latest market data (checked again with each response)',
  MULTIPLE_FUTURES_CONTRACTS: 'several Futures contracts are attributed to this coin',
  FUTURES_NOT_SAMPLED_AT_START:
    'the contract was not sampled at the window start (LBank serves no Futures history)',
  FUTURES_REFERENCE_PENDING: 'old method: no turnover-rise snapshot pair inside the window yet',
  NO_BRACKETED_FUTURES_TRADE: 'old method: no turnover-rise snapshot pair inside the window',
  FUTURES_QUOTE_PENDING: 'no valid Futures price observed after the signal yet (retrying)',
  NO_FUTURES_QUOTE_IN_WINDOW: 'no valid Futures price observed inside the window',
  CONTRACT_MISSING_FROM_MARKET_DATA: 'the contract disappeared from LBank’s market data',
  MAPPING_PENDING: 'LBank pair not decided yet',
  NO_USDT_PAIR: 'no LBank USDT pair for this coin',
  MULTIPLE_USDT_PAIRS: 'several LBank USDT pairs: not certain which is this coin',
  PAIR_SYMBOL_UNVERIFIED: 'the LBank symbol cannot be confirmed from CoinMarketCap',
  PRICE_DEVIATION_FROM_CMC:
    'LBank price differs more than 25 % from CoinMarketCap: review the pair',
  PAIR_UNSUPPORTED_BY_API: 'LBank no longer serves this pair (delisted or unknown)',
  SPOT_NOT_LISTED_AT_SIGNAL: 'not listed on LBank Spot at the signal',
  SPOT_EVIDENCE_MISSING: 'no evidence whether Spot traded at the signal',
  SPOT_EVIDENCE_CONFLICT: 'Spot evidence at the signal disagrees',
  NO_TRADES_NEAR_SIGNAL: 'no trade within an hour of the start',
  FUTURES_SNAPSHOT_MISSING: 'LBank’s Futures list was not read near the signal',
  FUTURES_EVIDENCE_CONFLICT: 'Futures snapshots before and after the signal disagree',
  FUTURES_TICKER_UNVERIFIED: 'a Futures contract with this ticker may be another coin',
  FUTURES_NO_RECENT_VOLUME: 'Futures contract without recent volume',
  FUTURES_LIST: 'Futures list',
  TIMING_PENDING: 'the moment the signal was usable is not established yet',
  REFERENCE_PENDING: 'the first trade after the start is not verified yet',
  REFERENCE_UNVERIFIED: 'no provable first trade after the start',
  WINDOW_OPEN: 'window still running: values are provisional',
  FETCH_PENDING: 'latest minutes not fetched yet',
  FETCH_INCOMPLETE: 'window not fully fetched or verified after the retries',
  FETCH_ERROR: 'the last LBank request failed; it is retried',
  MISSING_BARS: 'LBank answered some minutes without a candle',
  TRADES_UNVERIFIED: 'the trades of a needed minute could not be verified',
  VERIFICATION_PENDING: 'trades of a needed minute not checked yet',
  NO_TRADES_IN_WINDOW: 'no trade in the whole window',
  // rules v1 (audit rows only)
  ENTRY_PENDING: 'entry minute not fetched yet (rules v1)',
  ENTRY_UNAVAILABLE: 'no LBank minute after the signal (rules v1)',
  ENTRY_TOO_LATE: 'first LBank minute more than 2 minutes after the signal (rules v1)',
  ENTRY_STALE: 'no trade in the hour before entry (rules v1)',
};

/** A reason code, e.g. `FUTURES_LIST:LIST_STALE`, in words. */
export function obsReasonText(code: string): string {
  const [k = '', detail] = code.split(':');
  const base = REASON[k] ?? humanize(k);
  if (!detail) return base;
  return `${base}: ${LISTING_REASON[detail] ?? humanize(detail).toLowerCase()}`;
}

/** A duration without sign: "0.660 s", "8 min 32 s", "2 h 05 min". */
export const spanText = (ms: number): string => delayText(Math.max(0, ms)).slice(1);

/** "+7.67 s", "+12 min 04 s", "+45 min 37 s" (exact value in the tooltip). */
export function delayText(ms: number): string {
  if (ms < 60_000) return `+${(ms / 1000).toFixed(ms < 10_000 ? 3 : 1)} s`;
  const t = Math.round(ms / 1000);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  return h
    ? `+${h} h ${String(m).padStart(2, '0')} min`
    : `+${m} min ${String(s).padStart(2, '0')} s`;
}

// ── Time to observed high (docs § 5a) ───────────────────────────────────────────────────────

/**
 * A short elapsed time for a table cell: "2 h 13 m", "41 m 07 s", "12 s", "0.6 s". Truncated, never
 * rounded up, so it never shows more time than passed; the exact value is in tooltips and Details.
 */
export function toHighText(ms: number): string {
  const v = Math.max(0, ms);
  if (v < 10_000) return `${(Math.floor(v / 100) / 10).toFixed(1)} s`;
  const t = Math.floor(v / 1000);
  if (t < 60) return `${t} s`;
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  return h
    ? `${h} h ${String(m).padStart(2, '0')} m`
    : `${m} m ${String(t % 60).padStart(2, '0')} s`;
}

/** The exact elapsed time: "2 h 13 m 12.345 s", "41 m 07.000 s", "0.660 s". */
export function exactSpanText(ms: number): string {
  const v = Math.max(0, Math.floor(ms));
  const h = Math.floor(v / 3_600_000);
  const m = Math.floor((v % 3_600_000) / 60_000);
  const s = ((v % 60_000) / 1000).toFixed(3);
  if (h) return `${h} h ${String(m).padStart(2, '0')} m ${s.padStart(6, '0')} s`;
  return m ? `${m} m ${s.padStart(6, '0')} s` : `${s} s`;
}

/** Why a time to observed high is unavailable (never estimated). */
export const TIME_TO_HIGH_REASON: Record<string, string> = {
  NO_WINDOW_START: 'the window start is not proven yet',
  NO_REFERENCE: 'no valid reference, so there is no observed high to time',
  NO_HIGHEST: 'no highest price yet',
  NO_EVIDENCE_TIME: 'the highest price has no recorded evidence time',
  EVIDENCE_OUTSIDE_WINDOW:
    'the recorded evidence time lies outside this window (a data inconsistency, so no time is shown)',
  EVIDENCE_BEFORE_REFERENCE:
    'the recorded evidence time is earlier than the reference (a data inconsistency, so no time is shown)',
  FUTURES_OLD_METHOD:
    'an old-method row: its highest is a bound between two LBank snapshots, timed by LBank’s clock, not a price we observed at a known moment',
};

/** Futures caveat wherever its time to high is shown (tooltip, Details, help). */
export const FUTURES_TO_HIGH_NOTE =
  'Futures prices are observed about once a minute, so this is the time until we observed this high, not the moment the market first reached that price.';

const TO_HIGH_EVIDENCE: Record<TimeToHigh['basis'], string> = {
  SPOT_TRADE_TIME: 'the highest verified LBank Spot trade (equal highs: the earliest trade)',
  FUTURES_RESPONSE_RECEIVED:
    'our response that carried the highest observed Futures price (equal highs: the earliest response)',
};

/** "2 h 13 m to high" (provisional: marked *), or "to high: Unavailable". */
export function toHighLine(t: TimeToHigh): string {
  return t.status === 'AVAILABLE' && t.ms !== null
    ? `${toHighText(t.ms)} to high${t.provisional ? '*' : ''}`
    : 'to high: Unavailable';
}

/**
 * How settled the value is, from its venue's status: [short word, explanation]. A Spot PARTIAL row is
 * not Final but is frozen (its window and retries are over), so it is not "still changing".
 */
export function toHighFinality(t: TimeToHigh, status?: string): [string, string] {
  if (!t.provisional)
    return t.basis === 'SPOT_TRADE_TIME'
      ? ['Final', 'Final: this time no longer changes.']
      : [
          'Closed',
          'Closed: the window is over; this time no longer changes (as observed, never Final).',
        ];
  if (status === 'PARTIAL')
    return [
      'Partial',
      'Partial: measured over the verified part of the window only (some minutes could not be fetched or verified); not Final, and no longer updated.',
    ];
  return [
    'Provisional',
    'Provisional: a later, higher price can still change both the high and this time.',
  ];
}

/** "2 h 13 m · Provisional", "· Partial", "· Final" (Spot) / "· Closed" (Futures), or "Unavailable (why)". */
export function toHighValue(t: TimeToHigh, status?: string): string {
  if (t.status !== 'AVAILABLE' || t.ms === null)
    return `Unavailable (${TIME_TO_HIGH_REASON[t.reason ?? ''] ?? humanize(t.reason ?? 'unknown').toLowerCase()})`;
  return `${toHighText(t.ms)} · ${toHighFinality(t, status)[0]}`;
}

/** Tooltip text: the exact span, both instants (display zone), finality and caveats. */
export function toHighTitle(t: TimeToHigh, status?: string): string {
  if (t.status !== 'AVAILABLE' || t.ms === null) return `Time to observed high: ${toHighValue(t)}.`;
  const futures = t.basis === 'FUTURES_RESPONSE_RECEIVED';
  return [
    `Time to observed high: ${exactSpanText(t.ms)}, from this window’s start ${fmtExact(t.from)} to ${TO_HIGH_EVIDENCE[t.basis]} at ${fmtExact(t.evidenceAt)}.`,
    toHighFinality(t, status)[1],
    futures ? FUTURES_TO_HIGH_NOTE : '',
  ]
    .filter(Boolean)
    .join('\n');
}

// ── Price path charts in Details (docs § 8a) ────────────────────────────────────────────────

/** Why the Spot chart has no path: the missing source, never a path made from summary values. */
export const SPOT_PATH_TEXT: Record<string, string> = {
  START_PENDING: 'The window start is not proven yet, so there is no t = 0 to draw from.',
  NO_PAIR:
    'Price path unavailable: no single LBank Spot USDT pair is tied to this CMC id, so no Spot series exists for this event.',
  PAIR_UNSUPPORTED:
    'Price path unavailable: LBank does not serve this pair (error 10008, “currency pair nonsupport”), so no candle or trade was stored for this window. Nothing is drawn from a reference, highest or lowest alone.',
  NO_DATA_YET:
    'No LBank Spot candle after t = 0 is stored yet. Points appear as the minute cycle stores them.',
  NO_TRADE_YET:
    'Candles are stored, but no trade at or after t = 0 is verified yet. Candles are drawn only from the minute after that first trade, so no price from before t = 0 is shown.',
  NO_TRADE: 'Price path unavailable: no trade at or after t = 0 could be verified for this window.',
  NO_DATA: 'Price path unavailable: no LBank Spot data is stored for this window.',
};

/** Why the Futures chart has no path (never filled from Spot or CoinMarketCap prices). */
export const FUTURES_PATH_TEXT: Record<string, string> = {
  NO_FUTURES_ROW: 'The Futures side is not created yet (the sampler adds it within a minute).',
  START_PENDING: 'The window start is not proven yet, so there is no t = 0 to draw from.',
  OLD_METHOD:
    'Price path unavailable for this old-method record (lbank-futures-sampled-1): its values come from turnover-rise snapshot pairs timed by LBank’s snapshot clock, not from observed quotes with a recorded send time. Its values stay as recorded in the Futures section.',
  NO_CONTRACT:
    'No LBank Futures contract is attributed to this CMC id, so there is no Futures series. No Spot or CoinMarketCap price stands in for it.',
  MAPPING_AMBIGUOUS:
    'Price path unavailable: the Futures contract cannot be pinned to this CMC id (a ticker-only match or several contracts), so no Futures price is attributed.',
  MAPPING_UNKNOWN:
    'Price path unavailable: the Futures contract stayed unknown (no CoinMarketCap list as of the crawl, or the contract never appeared in LBank’s responses).',
  MAPPING_PENDING: 'Waiting for the contract to appear in an LBank response sent after t = 0.',
  NO_OBSERVATION_YET:
    'No Futures quote observed after t = 0 yet; the first one becomes the reference.',
  NO_OBSERVATION: 'Price path unavailable: no valid Futures quote was observed inside the window.',
};

/** What sent the request behind one observed Futures quote (short, for tables and hover). */
export const QUOTE_SOURCE_SHORT: Record<string, string> = {
  PUBLICATION: 'publication request',
  RETRY: 'retry of the publication request',
  TICK: 'minute sampler',
};
