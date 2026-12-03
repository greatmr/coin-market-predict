import { Inject, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';

import { dec } from '../../common/utils/decimal.js';

import { APP_CONFIG, type AppConfig } from '../../config/index.js';

import { CutoverService, type CutoverStatus } from '../star-events/cutover.service.js';

import { ObsRun } from './entities/obs-run.entity.js';
import { ObservationResult } from './entities/observation-result.entity.js';
import { ObsRulesChange } from './entities/rules-change.entity.js';
import { type MinuteRange, candleReadThrough, minuteRange } from './futures-candle.js';
import { FuturesCandleService } from './futures-candle.service.js';
import { FUTURES_QUOTE_PRICE_SOURCE, FUTURES_QUOTE_RULES_VERSION } from './futures-quote-rules.js';
import { FUTURES_PRICE_SOURCE, type FuturesStatus } from './futures-rules.js';
import {
  type ExportMarket,
  type ExportRow,
  type StatusGroupFilter,
  exportRowsOf,
  filterExportRows,
  sortExportRows,
  tehranDateRange,
} from './observation-export.js';
import {
  type CoverageTimes,
  FUTURES_EVIDENCE_CLASSES,
  type FuturesEvidenceClass,
  type FuturesTimeBasis,
  coverageTimes,
  futuresEvidence,
  futuresThrough,
} from './observation-freshness.js';
import { type ObservationSummary, type Stats, summarize } from './observation-stats.js';
import {
  CLOSED_BAR_MARGIN_MS,
  type CoverageFilter,
  ELIGIBILITY_LABEL,
  type EligibilityClass,
  FINALIZE_RETRY_MS,
  type FlagFilter,
  OBSERVATION_RULES_V1,
  OBSERVATION_RULES_VERSION,
  OBS_FLAG,
  type ObsSortKey,
  type ObservationStatus,
  PRICE_SOURCE,
  WINDOW_HOURS,
} from './observation.constants.js';
import { microsIso, signalTimes, subsequentSignals } from './subsequent-signals.js';
import { TIME_TO_HIGH_REASON, type TimeToHigh, timeToHigh } from './time-to-high.js';
import {
  LOOKBACK_MS,
  type TopRiseCoinCandidate,
  type TopRiseCoinRanking,
  type TopRiseLookback,
  type TopRiseRanking,
  type TopRiseStatusFilter,
  type TopRiseVenue,
  rankTopRiseCoins,
  rankTopRises,
  topRiseHistory,
} from './top-rises.js';

export interface ObservationQuery {
  status?: ObservationStatus;
  eligibility?: EligibilityClass;
  stars?: number;
  coverage?: CoverageFilter;
  flags?: FlagFilter;
  futures?: FuturesStatus;
  /** Crawl time (t0, the event's UTC date) at or after / before (ISO). */
  from?: string;
  to?: string;
  search?: string;
  sort?: ObsSortKey;
  dir?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
}

/** Filters of the Excel export (docs § 8e); all combined with AND. */
export interface ObservationExportFilter {
  cmcId?: number;
  /** Asia/Tehran calendar dates, inclusive, of the window start (`observation_start`). */
  from?: string;
  to?: string;
  market: ExportMarket;
  stars?: number;
  group: StatusGroupFilter;
}

export interface ObservationRow {
  id: string;
  eventId: string;
  cmcId: number;
  symbol: string;
  name: string;
  slug: string | null;
  stars: number;
  points: number | null;
  scoreComplete: boolean | null;
  /** t0: the hourly CMC crawl start (event identity, UTC date and routing; never the window start). */
  crawlAt: string;
  /** The CMC quote time behind the signal (provenance). */
  cmcQuoteAt: string;
  /** CMC USD price at detection: context and identity check only, never an LBank price. */
  cmcPriceUsd: string;
  /** The observation window: from the proven usable time, exactly 168 h. */
  window: {
    start: string;
    end: string;
    source: string;
    uncertain: boolean;
    afterCrawlMs: number;
  } | null;
  pair: { symbol: string | null; quote: string | null; mapping: string };
  eligibility: EligibilityClass;
  eligibilityLabel: string;
  spot: string;
  spotTrading: string | null;
  /** Futures listing evidence from snapshots around the signal (never a Futures price). */
  futures: string;
  reference: {
    status: string;
    tradeId: string | null;
    at: string | null;
    price: string | null;
    qty: string | null;
    delayMs: number | null;
    delayed: boolean | null;
  };
  highest: { price: string; at: string; tradeId: string; pct: string | null } | null;
  /** Window start → the highest verified trade (docs § 5a); read-time, never stored. */
  timeToHigh: TimeToHigh;
  lowest: { price: string; at: string; tradeId: string; pct: string | null } | null;
  lowBeforeHighest: { price: string; at: string; tradeId: string | null } | null;
  order: string | null;
  extremesProven: boolean;
  coverage: {
    minutesExpected: number | null;
    minutesPresent: number;
    minutesTraded: number;
    minutesMissing: number;
    /** No gap so far (candle or trade evidence). */
    complete: boolean;
    gaps: Array<{ from: string; to: string; state: string; detail?: string }>;
  };
  freshness: {
    /** Exclusive end of the window part the candles were fetched through. */
    dataThrough: string | null;
    lastSourceFetchAt: string | null;
    lastFetchAttemptAt: string | null;
    lastFetchError: string | null;
    /** Gaps are retried until then; afterwards the status is terminal. */
    retryUntil: string | null;
    /** The last recomputation (not data freshness). */
    lastRecomputedAt: string | null;
  };
  flags: string[];
  status: ObservationStatus;
  /** Not FINAL: values are provisional or partial and never in final statistics. */
  provisional: boolean;
  reasons: string[];
  finalizedAt: string | null;
  rulesVersion: string;
  resultVersion: number;
  /** Events of the same coin in the observation table, and of them those whose windows overlap this one. */
  coinEvents: number;
  overlapping: number;
  isLive: boolean;
  /**
   * The LBank Futures side (rules `lbank-futures-quote-1`, older rows `lbank-futures-sampled-1`): its
   * own contract, reference, observed values and status, relative to its own reference only. Null
   * until the row exists. (`futures` above stays the listing evidence.)
   */
  futuresSampled: FuturesView | null;
  /**
   * Indicative LBank Spot quote at publication (requested together with the Futures quote): context
   * for a same-moment comparison only — never the Spot reference, a Spot return or extreme.
   */
  spotIndicative: IndicativeSpotQuote | null;
  /** The two publication requests side by side: initiated together, never simultaneous. */
  publicationQuotes: PublicationQuotes | null;
  /** How far each venue's data reaches (each in its own time base) and how far apart that is. */
  coverageTimes: CoverageTimes;
}

/**
 * Later published signals of the same coin inside one observation's window (docs § 8b): read-only
 * chart annotations. Times are exact UTC with microseconds; delays in ms rest on stored instants only.
 */
export interface SubsequentSignals {
  base: {
    observationId: string;
    eventId: string;
    cmcId: number;
    symbol: string;
    /** Null until the window start (the publication) is proven: no signal can be placed then. */
    window: { start: string; end: string } | null;
  };
  /** By publication time, then observation id; one entry per event. */
  signals: Array<{
    observationId: string;
    eventId: string;
    cmcId: number;
    stars: number;
    /** The event's actionable publication (`actionable_at`, its own window start), µs precision. */
    publishedAt: string;
    sinceBaseStartMs: number;
    times: ReturnType<typeof signalTimes>;
    /** The event's own observation (Spot reference, Futures side, statuses, rules versions). */
    row: ObservationRow;
  }>;
  /** Same-coin events after this one's crawl whose publication time is not proven yet (not placed). */
  unplaced: Array<{ observationId: string; stars: number; crawlAt: string }>;
}

/** The pair's latest price in the Spot price request fired at publication (no trade time). */
export interface IndicativeSpotQuote {
  price: string;
  pair: string;
  requestQueuedAt: string;
  requestStartedAt: string;
  /** Response received (our clock). */
  observedAt: string;
  storedAt: string;
  /** Response receipt − actionable start. */
  delayMs: number;
  /** LBank's response time (`ts`): not the time of a trade. */
  lbankResponseAt: string | null;
  requestId: string;
  endpoint: string;
}

/** Futures and Spot publication requests compared (times from our clock; LBank gives no trade time). */
export interface PublicationQuotes {
  /** What sent the Futures quote's request (PUBLICATION, RETRY or TICK). */
  futuresSource: string;
  futuresRequestStartedAt: string;
  spotRequestStartedAt: string;
  /** Spot send − Futures send (ms): the client paces request starts, so never 0. */
  sentDifferenceMs: number;
  futuresObservedAt: string;
  spotObservedAt: string;
  /** Spot response − Futures response (ms). */
  receivedDifferenceMs: number;
  /** Both requests were queued at the same moment (the publication). */
  queuedTogether: boolean;
}

/** An observed Futures quote: our request's times and the price LBank returned (no trade time). */
export interface ObservedQuote {
  price: string;
  /** Response received: the time the quote was observed (the displayed delay ends here). */
  observedAt: string;
  requestQueuedAt: string | null;
  requestStartedAt: string;
  storedAt: string;
  /** Response receipt − actionable start (the displayed delay). */
  delayMs: number;
  /** Request sent − actionable start. */
  publicationToRequestMs: number;
  /** Response received − request sent. */
  requestToResponseMs: number;
  /** What sent the request: the publication, a prompt retry, or the minute tick. */
  source: string;
  failedAttemptsBefore: number;
  /** LBank's snapshot refresh time (`lastTime`): NOT the time of the underlying trade. */
  lbankSnapshotAt: string | null;
  endpoint: string;
  pollId: string;
}

export interface FuturesView {
  rulesVersion: string;
  /** OBSERVED_QUOTE (lbank-futures-quote-1) or LEGACY_TURNOVER_BRACKET (lbank-futures-sampled-1). */
  method: 'OBSERVED_QUOTE' | 'LEGACY_TURNOVER_BRACKET';
  status: string;
  provisional: boolean;
  mapping: string;
  contract: string | null;
  reasons: string[];
  flags: string[];
  /** Observed-quote method: the first Futures price observed after the signal. */
  quote: ObservedQuote | null;
  /** Legacy method only: the snapshot pair with rising 24 h turnover that set the old reference. */
  reference: { price: string; after: string; before: string } | null;
  /**
   * Observed method: the highest / lowest observed price (`observedAt` = response receipt).
   * Legacy method: bounds from turnover-rise snapshot pairs (`after` / `before`).
   */
  highest: {
    price: string;
    pct: string | null;
    observedAt?: string;
    after?: string;
    before?: string;
  } | null;
  /**
   * Window start → our response receipt of the highest observed quote (docs § 5a): the time until we
   * observed that price (sampled about once a minute), not when the market first reached it.
   * Unavailable for old-method rows.
   */
  timeToHigh: TimeToHigh;
  lowest: {
    price: string;
    pct: string | null;
    observedAt?: string;
    after?: string;
    before?: string;
  } | null;
  /** Legacy rows still running at the fix: the first price observed after it (never their entry). */
  postFixQuote: ObservedQuote | null;
  /**
   * Order-book context read once after the first quote (indicative, never a price input). It is a
   * later book than the quote's moment: `afterQuoteMs` = its response − the quote's response.
   */
  book: {
    ok: boolean;
    error: string | null;
    bestBid: string | null;
    bestAsk: string | null;
    requestStartedAt: string | null;
    responseReceivedAt: string;
    afterQuoteMs: number | null;
  } | null;
  samplesInWindow: number;
  bracketedInWindow: number;
  /** Longest interval without an observation, in `throughBasis` time. */
  maxGapMs: number;
  /** The time base of `observedThrough` / `lbankSnapshotThrough` and `maxGapMs` (never converted). */
  throughBasis: FuturesTimeBasis;
  /** Observed-quote method: our latest eligible response's receipt. Null for old-method rows. */
  observedThrough: string | null;
  /** Old method: LBank's snapshot refresh time of the latest folded snapshot (not a trade time). */
  lbankSnapshotThrough: string | null;
  /** What the stored records establish about the Futures entry (old and new methods apart). */
  evidenceClass: FuturesEvidenceClass;
  /** Counted as an immediate Futures entry (IMMEDIATE_QUOTE only). */
  immediateEntry: boolean;
  lastUpdateAt: string | null;
  /** When a displayed value last changed (trigger; null before 2026-11-27's M020 until a change). */
  valuesChangedAt: string | null;
  finalizedAt: string | null;
}

interface RawRow {
  id: string;
  event_id: string;
  cmc_id: number;
  symbol: string;
  name: string;
  slug: string | null;
  star_count: number;
  weighted_pass_points: number | null;
  score_complete: boolean | null;
  t0: Date;
  source_updated_at: Date;
  cmc_price_usd: string;
  actionable_source: string | null;
  actionable_evidence: Record<string, unknown> | null;
  observation_start: Date | null;
  observation_end: Date | null;
  pair_symbol: string | null;
  quote_asset: string | null;
  mapping_status: string;
  eligibility: EligibilityClass;
  spot_status: string;
  spot_trading: string | null;
  futures_status: string;
  reference_status: string;
  reference_trade_id: string | null;
  reference_at: Date | null;
  reference_price: string | null;
  reference_qty: string | null;
  reference_delay_ms: number | null;
  reference_delayed: boolean | null;
  highest_price: string | null;
  highest_at: Date | null;
  highest_trade_id: string | null;
  highest_return_pct: string | null;
  lowest_price: string | null;
  lowest_at: Date | null;
  lowest_trade_id: string | null;
  lowest_return_pct: string | null;
  low_before_highest_price: string | null;
  low_before_highest_at: Date | null;
  low_before_highest_trade_id: string | null;
  extremes_order: string | null;
  extremes_proven: boolean;
  minutes_expected: number | null;
  minutes_present: number;
  minutes_traded: number;
  minutes_missing: number;
  gaps: Array<{ from: string; to: string; state: string; detail?: string }> | null;
  data_through: Date | null;
  last_source_fetch_at: Date | null;
  last_fetch_attempt_at: Date | null;
  last_fetch_error: string | null;
  retry_until: Date | null;
  flags: string[];
  status: ObservationStatus;
  reasons: string[];
  last_update_at: Date | null;
  finalized_at: Date | null;
  rules_version: string;
  result_version: number;
  is_live: boolean;
  coin_events: string;
  overlapping: string;
  f_rules_version: string | null;
  f_status: string | null;
  f_mapping_status: string | null;
  f_contract: string | null;
  f_reasons: string[] | null;
  f_flags: string[] | null;
  f_reference_price: string | null;
  f_reference_after: Date | null;
  f_reference_before: Date | null;
  f_highest_price: string | null;
  f_highest_after: Date | null;
  f_highest_before: Date | null;
  f_highest_return_pct: string | null;
  f_lowest_price: string | null;
  f_lowest_after: Date | null;
  f_lowest_before: Date | null;
  f_lowest_return_pct: string | null;
  f_samples_in_window: number | null;
  f_bracketed_in_window: number | null;
  f_max_gap_ms: string | null;
  f_sampled_through: Date | null;
  f_last_update_at: Date | null;
  f_finalized_at: Date | null;
  f_highest_observed_at: Date | null;
  f_lowest_observed_at: Date | null;
  f_values_changed_at: Date | null;
  fq_entry: QuoteJson | null;
  fq_post_fix: QuoteJson | null;
  fq_book: {
    ok: boolean;
    error: string | null;
    best_bid: string | null;
    best_ask: string | null;
    request_started_at: string | null;
    response_received_at: string;
  } | null;
  /** Old method: the first successful response after the start and the contract's retained price. */
  f_legacy_first: { poll: string; fetched_at: string; price: string | null } | null;
  /** The first successful Futures request ever stored (when collection began). */
  f_first_poll_at: Date | null;
  sq_quote: {
    price: string;
    pair_symbol: string;
    actionable_start: string;
    request_queued_at: string;
    request_started_at: string;
    response_received_at: string;
    lbank_server_at: string | null;
    stored_at: string;
    request_id: string;
    endpoint: string;
  } | null;
}

interface QuoteJson {
  price: string;
  actionable_start: string;
  request_queued_at: string | null;
  request_started_at: string;
  response_received_at: string;
  stored_at: string;
  source: string;
  failed_attempts_before: number;
  quote_refreshed_at: string | null;
  endpoint: string;
  poll_id: string;
}

function observedQuote(q: QuoteJson | null): ObservedQuote | null {
  if (!q) return null;
  const start = Date.parse(q.actionable_start);
  const sent = Date.parse(q.request_started_at);
  const recv = Date.parse(q.response_received_at);
  const iso = (v: string | null) => (v ? new Date(v).toISOString() : null);
  return {
    price: plainText(q.price)!,
    observedAt: new Date(recv).toISOString(),
    requestQueuedAt: iso(q.request_queued_at),
    requestStartedAt: new Date(sent).toISOString(),
    storedAt: new Date(q.stored_at).toISOString(),
    delayMs: recv - start,
    publicationToRequestMs: sent - start,
    requestToResponseMs: recv - sent,
    source: q.source,
    failedAttemptsBefore: q.failed_attempts_before,
    lbankSnapshotAt: iso(q.quote_refreshed_at),
    endpoint: q.endpoint,
    pollId: String(q.poll_id),
  };
}

function futuresView(r: RawRow): FuturesView {
  const observed = r.f_rules_version === FUTURES_QUOTE_RULES_VERSION;
  const bracket = (price: string | null, after: Date | null, before: Date | null) =>
    price !== null && after && before
      ? { price: plainText(price)!, after: after.toISOString(), before: before.toISOString() }
      : null;
  const obsExt = (price: string | null, at: Date | null, pct: string | null) =>
    price !== null && at
      ? { price: plainText(price)!, observedAt: at.toISOString(), pct: plainText(pct) }
      : null;
  const legacyHi = bracket(r.f_highest_price, r.f_highest_after, r.f_highest_before);
  const legacyLo = bracket(r.f_lowest_price, r.f_lowest_after, r.f_lowest_before);
  const quote = observed ? observedQuote(r.fq_entry) : null;
  const through = futuresThrough(r.f_rules_version!, isoOf(r.f_sampled_through));
  const entryReceived = r.fq_entry ? Date.parse(r.fq_entry.response_received_at) : null;
  const evidence = futuresEvidence({
    rulesVersion: r.f_rules_version!,
    mapping: r.f_mapping_status!,
    contract: r.f_contract,
    status: r.f_status!,
    entrySource: observed ? (r.fq_entry?.source ?? null) : null,
    startMs: r.observation_start?.getTime() ?? null,
    firstPollMs: r.f_first_poll_at ? new Date(r.f_first_poll_at).getTime() : null,
    legacyFirst: r.f_legacy_first ? { retained: r.f_legacy_first.price !== null } : null,
  });
  return {
    rulesVersion: r.f_rules_version!,
    method: observed ? 'OBSERVED_QUOTE' : 'LEGACY_TURNOVER_BRACKET',
    status: r.f_status!,
    provisional: r.f_status !== 'CLOSED',
    mapping: r.f_mapping_status!,
    contract: r.f_contract,
    reasons: r.f_reasons ?? [],
    flags: r.f_flags ?? [],
    quote,
    reference: observed
      ? null
      : bracket(r.f_reference_price, r.f_reference_after, r.f_reference_before),
    highest: observed
      ? quote && obsExt(r.f_highest_price, r.f_highest_observed_at, r.f_highest_return_pct)
      : legacyHi && { ...legacyHi, pct: plainText(r.f_highest_return_pct) },
    timeToHigh: timeToHigh({
      basis: 'FUTURES_RESPONSE_RECEIVED',
      startMs: r.observation_start?.getTime() ?? null,
      endMs: r.observation_end?.getTime() ?? null,
      referenceMs: quote ? Date.parse(quote.observedAt) : null,
      hasHighest: r.f_highest_price !== null,
      highestMs: r.f_highest_observed_at?.getTime() ?? null,
      provisional: r.f_status !== 'CLOSED',
      unavailable: observed ? null : TIME_TO_HIGH_REASON.oldMethod,
    }),
    lowest: observed
      ? quote && obsExt(r.f_lowest_price, r.f_lowest_observed_at, r.f_lowest_return_pct)
      : legacyLo && { ...legacyLo, pct: plainText(r.f_lowest_return_pct) },
    postFixQuote: observed ? null : observedQuote(r.fq_post_fix),
    book: r.fq_book
      ? {
          ok: r.fq_book.ok,
          error: r.fq_book.error,
          bestBid: r.fq_book.best_bid === null ? null : plainText(r.fq_book.best_bid),
          bestAsk: r.fq_book.best_ask === null ? null : plainText(r.fq_book.best_ask),
          requestStartedAt: r.fq_book.request_started_at
            ? new Date(r.fq_book.request_started_at).toISOString()
            : null,
          responseReceivedAt: new Date(r.fq_book.response_received_at).toISOString(),
          afterQuoteMs:
            entryReceived === null
              ? null
              : Date.parse(r.fq_book.response_received_at) - entryReceived,
        }
      : null,
    samplesInWindow: r.f_samples_in_window ?? 0,
    bracketedInWindow: r.f_bracketed_in_window ?? 0,
    maxGapMs: Number(r.f_max_gap_ms ?? 0),
    throughBasis: through.basis,
    observedThrough: through.observedThrough,
    lbankSnapshotThrough: through.lbankSnapshotThrough,
    evidenceClass: evidence.evidenceClass,
    immediateEntry: evidence.immediateEntry,
    lastUpdateAt: isoOf(r.f_last_update_at),
    valuesChangedAt: isoOf(r.f_values_changed_at),
    finalizedAt: isoOf(r.f_finalized_at),
  };
}

function spotIndicative(r: RawRow): IndicativeSpotQuote | null {
  const q = r.sq_quote;
  if (!q) return null;
  const iso = (v: string) => new Date(v).toISOString();
  return {
    price: plainText(q.price)!,
    pair: q.pair_symbol,
    requestQueuedAt: iso(q.request_queued_at),
    requestStartedAt: iso(q.request_started_at),
    observedAt: iso(q.response_received_at),
    storedAt: iso(q.stored_at),
    delayMs: Date.parse(q.response_received_at) - Date.parse(q.actionable_start),
    lbankResponseAt: q.lbank_server_at ? iso(q.lbank_server_at) : null,
    requestId: q.request_id,
    endpoint: q.endpoint,
  };
}

function publicationQuotes(
  f: FuturesView | null,
  s: IndicativeSpotQuote | null,
): PublicationQuotes | null {
  const q = f?.quote;
  if (!q || !s) return null;
  return {
    futuresSource: q.source,
    futuresRequestStartedAt: q.requestStartedAt,
    spotRequestStartedAt: s.requestStartedAt,
    sentDifferenceMs: Date.parse(s.requestStartedAt) - Date.parse(q.requestStartedAt),
    futuresObservedAt: q.observedAt,
    spotObservedAt: s.observedAt,
    receivedDifferenceMs: Date.parse(s.observedAt) - Date.parse(q.observedAt),
    queuedTogether:
      !!q.requestQueuedAt && Date.parse(q.requestQueuedAt) === Date.parse(s.requestQueuedAt),
  };
}

/** The Futures columns of the CSV (see FUTURES_CSV_HEADER), one method per row. */
function futuresCells(f: FuturesView | null): unknown[] {
  if (!f) return Array.from({ length: FUTURES_CSV_HEADER.length }, () => null);
  const legacy = f.method === 'LEGACY_TURNOVER_BRACKET';
  const q = f.quote;
  const pf = f.postFixQuote;
  return [
    f.rulesVersion,
    legacy ? FUTURES_PRICE_SOURCE : FUTURES_QUOTE_PRICE_SOURCE,
    f.status,
    f.provisional,
    f.reasons.join(' '),
    f.mapping,
    f.contract,
    legacy ? f.reference?.price : q?.price,
    legacy ? f.reference?.after : null,
    legacy ? f.reference?.before : null,
    legacy ? f.highest?.price : null,
    legacy ? f.highest?.after : null,
    legacy ? f.highest?.before : null,
    legacy ? f.highest?.pct : null,
    legacy ? f.lowest?.price : null,
    legacy ? f.lowest?.after : null,
    legacy ? f.lowest?.before : null,
    legacy ? f.lowest?.pct : null,
    f.samplesInWindow,
    legacy ? f.bracketedInWindow : null,
    f.maxGapMs,
    f.throughBasis,
    f.observedThrough,
    f.lbankSnapshotThrough,
    f.flags.join(' '),
    f.finalizedAt,
    // Observed-quote method (lbank-futures-quote-1).
    f.method,
    f.evidenceClass,
    f.immediateEntry,
    q?.price,
    q?.observedAt,
    q?.requestQueuedAt,
    q?.requestStartedAt,
    q?.storedAt,
    q?.delayMs,
    q?.publicationToRequestMs,
    q?.requestToResponseMs,
    q?.source,
    q?.failedAttemptsBefore,
    q?.lbankSnapshotAt,
    q?.pollId,
    legacy ? null : f.highest?.price,
    legacy ? null : f.highest?.observedAt,
    legacy ? null : f.highest?.pct,
    f.timeToHigh.ms,
    f.timeToHigh.status,
    f.timeToHigh.reason,
    legacy ? null : f.lowest?.price,
    legacy ? null : f.lowest?.observedAt,
    legacy ? null : f.lowest?.pct,
    pf?.price,
    pf?.observedAt,
    pf?.delayMs,
    f.book?.bestBid,
    f.book?.bestAsk,
    f.book?.requestStartedAt,
    f.book?.responseReceivedAt,
    f.book?.afterQuoteMs,
    f.book?.error,
  ];
}

/** Indicative Spot quote at publication, the two publication requests, and coverage times. */
function contextCells(r: ObservationRow): unknown[] {
  const s = r.spotIndicative;
  const p = r.publicationQuotes;
  const c = r.coverageTimes;
  return [
    s?.price,
    s?.pair,
    s?.requestQueuedAt,
    s?.requestStartedAt,
    s?.observedAt,
    s?.lbankResponseAt,
    s?.delayMs,
    s?.requestId,
    p?.sentDifferenceMs,
    p?.receivedDifferenceMs,
    p?.queuedTogether,
    c.futuresThrough,
    c.futuresBasis,
    c.differenceMs,
    c.differenceMs === null ? null : c.differs,
  ];
}

export const CONTEXT_CSV_HEADER = [
  // Indicative only: never the Spot reference (a verified trade), a Spot return or an extreme.
  'spot_indicative_price_at_publication',
  'spot_indicative_pair',
  'spot_indicative_request_queued_utc',
  'spot_indicative_request_started_utc',
  'spot_indicative_response_utc',
  'spot_indicative_lbank_response_time_utc_not_trade_time',
  'spot_indicative_delay_ms',
  'spot_indicative_request_id',
  // Spot − Futures publication request (our clock; the client paces starts, never simultaneous).
  'publication_spot_minus_futures_sent_ms',
  'publication_spot_minus_futures_response_ms',
  'publication_requests_queued_together',
  // How far each venue's data reaches: Spot = data_through_utc (candles), Futures in its own basis.
  'coverage_futures_through_utc',
  'coverage_futures_time_basis',
  'coverage_futures_minus_spot_data_through_ms',
  'coverage_differs_over_1_min',
] as const;

export const FUTURES_CSV_HEADER = [
  'futures_rules_version',
  'futures_price_source',
  'futures_status',
  'futures_provisional',
  'futures_reasons',
  'futures_mapping',
  'futures_contract',
  'futures_reference_price',
  // Legacy method (lbank-futures-sampled-1) only: the turnover-rise snapshot pair and its bounds.
  'futures_reference_trade_after_utc',
  'futures_reference_trade_before_utc',
  'futures_highest_sampled_price',
  'futures_highest_after_utc',
  'futures_highest_before_utc',
  'futures_highest_return_pct_lower_bound',
  'futures_lowest_sampled_price',
  'futures_lowest_after_utc',
  'futures_lowest_before_utc',
  'futures_lowest_return_pct_upper_bound',
  'futures_samples_in_window',
  'futures_bracketed_trades_in_window',
  'futures_max_sampling_gap_ms',
  // The time base of the gap and of the through time below (never converted between methods).
  'futures_time_basis',
  'futures_observed_through_utc_our_response_received',
  'futures_old_method_through_utc_lbank_snapshot_time',
  'futures_flags',
  'futures_finalized_at_utc',
  // Observed-quote method (lbank-futures-quote-1): our request's times; LBank gives no trade time.
  'futures_method',
  // What the records establish about the entry; only IMMEDIATE_QUOTE is an immediate Futures entry.
  'futures_evidence_class',
  'futures_immediate_entry',
  'futures_first_observed_price',
  'futures_first_observed_response_utc',
  'futures_first_observed_request_queued_utc',
  'futures_first_observed_request_started_utc',
  'futures_first_observed_stored_utc',
  'futures_first_observed_delay_ms',
  'futures_publication_to_request_ms',
  'futures_request_to_response_ms',
  'futures_first_observed_request_source',
  'futures_failed_attempts_before',
  'futures_lbank_snapshot_time_utc_not_trade_time',
  'futures_first_observed_request_id',
  'futures_highest_observed_price',
  'futures_highest_observed_response_utc',
  'futures_highest_observed_return_pct',
  // Window start → that response's receipt: the time until we observed the high (sampled about
  // once a minute), not when the market first reached it; empty with a reason when unavailable.
  'futures_time_to_observed_high_ms',
  'futures_time_to_observed_high_status',
  'futures_time_to_observed_high_reason',
  'futures_lowest_observed_price',
  'futures_lowest_observed_response_utc',
  'futures_lowest_observed_return_pct',
  // Legacy rows still open at the fix: first price observed after it (not an entry reference).
  'futures_post_fix_observed_price',
  'futures_post_fix_observed_response_utc',
  'futures_post_fix_observed_delay_ms',
  // Order-book context (indicative only; never a reference or a fill).
  'futures_book_best_bid',
  'futures_book_best_ask',
  'futures_book_request_started_utc',
  'futures_book_response_utc',
  // A later book than the quote: its response − the first quote's response.
  'futures_book_response_after_quote_ms',
  'futures_book_error',
] as const;

/** Exact decimal text without trailing zeros (display); null stays null. */
const plainText = (v: string | null): string | null => (v === null ? null : dec(v)!.toFixed());
const isoOf = (d: Date | null | undefined) => (d ? d.toISOString() : null);

const SORT_SQL: Record<ObsSortKey, string> = {
  detected: 'o.t0',
  start: 'o.observation_start',
  stars: 'e.star_count',
  points: 'e.weighted_pass_points',
  highest: 'o.highest_return_pct',
  lowest: 'o.lowest_return_pct',
  referenceDelay: 'o.reference_delay_ms',
  coverage: '(o.minutes_present::numeric / NULLIF(o.minutes_expected, 0))',
  symbol: 'e.symbol',
  futuresHighest: 'f.highest_return_pct',
  futuresLowest: 'f.lowest_return_pct',
};

/** The v2 window of a row, falling back to the crawl-based v1 window while the start is unknown. */
const START_SQL = 'coalesce(o.observation_start, o.t0)';
const END_SQL = 'coalesce(o.observation_end, o.window_end)';

/**
 * Read-only queries of the LBank Spot Price Observation for the dashboard API, the CLI and the
 * export (rules v2). Every price is an LBank Spot trade (`PRICE_SOURCE`); the CMC price is labelled
 * context. Exact decimal strings throughout; nothing here writes.
 */
@Injectable()
export class ObservationReadService {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    private readonly cutover: CutoverService,
    private readonly futuresCandles: FuturesCandleService,
  ) {}

  get providerId() {
    return this.cfg.DATA_SOURCE;
  }

  private where(q: ObservationQuery): { sql: string; params: unknown[] } {
    const params: unknown[] = [this.providerId];
    const parts = ['o.provider_id = $1'];
    const add = (sql: string, v: unknown) => {
      params.push(v);
      parts.push(sql.replaceAll('?', `$${params.length}`));
    };
    if (q.status) add('o.status = ?', q.status);
    if (q.eligibility) add('o.eligibility = ?', q.eligibility);
    if (q.stars) add('e.star_count = ?', q.stars);
    if (q.coverage === 'complete')
      parts.push(`jsonb_array_length(o.gaps) = 0 AND o.minutes_present > 0`);
    if (q.coverage === 'partial') parts.push(`jsonb_array_length(o.gaps) > 0`);
    if (q.flags === 'any') parts.push('cardinality(o.flags) > 0');
    if (q.flags === 'none') parts.push('cardinality(o.flags) = 0');
    if (q.flags === 'spike')
      add('o.flags && ?::text[]', [OBS_FLAG.singleTradeHigh, OBS_FLAG.singleTradeLow]);
    if (q.flags === 'delayed') add('? = ANY (o.flags)', OBS_FLAG.referenceDelayed);
    if (q.futures) add('f.status = ?', q.futures);
    if (q.from) add('o.t0 >= ?', new Date(q.from));
    if (q.to) add('o.t0 < ?', new Date(q.to));
    if (q.search) {
      const s = q.search.trim();
      if (/^\d+$/.test(s)) add('e.cmc_id = ?', Number(s));
      else
        add(
          '(e.symbol ILIKE ? OR e.name ILIKE ? OR o.pair_symbol ILIKE ?)',
          `%${s.replace(/[%_\\]/g, '\\$&')}%`,
        );
    }
    return { sql: parts.join(' AND '), params };
  }

  private select(where: string, tail: string) {
    return `SELECT o.*, e.cmc_id, e.symbol, e.name, e.slug, e.star_count, e.weighted_pass_points, e.score_complete,
                   e.source_updated_at, e.cmc_price_usd::text AS cmc_price_usd,
                   o.reference_price::text AS reference_price, o.reference_qty::text AS reference_qty,
                   o.highest_price::text AS highest_price, o.lowest_price::text AS lowest_price,
                   o.highest_return_pct::text AS highest_return_pct, o.lowest_return_pct::text AS lowest_return_pct,
                   o.low_before_highest_price::text AS low_before_highest_price,
                   (SELECT count(*) FROM lbank_observation o2 JOIN lbank_obs_event e2 ON e2.id = o2.event_id
                     WHERE o2.provider_id = o.provider_id AND e2.cmc_id = e.cmc_id) AS coin_events,
                   (SELECT count(*) FROM lbank_observation o2 JOIN lbank_obs_event e2 ON e2.id = o2.event_id
                     WHERE o2.provider_id = o.provider_id AND e2.cmc_id = e.cmc_id AND o2.id <> o.id
                       AND coalesce(o2.observation_start, o2.t0) < ${END_SQL}
                       AND ${START_SQL} < coalesce(o2.observation_end, o2.window_end)) AS overlapping,
                   f.rules_version AS f_rules_version, f.status AS f_status,
                   f.mapping_status AS f_mapping_status, f.contract AS f_contract,
                   f.reasons AS f_reasons, f.flags AS f_flags,
                   f.reference_price::text AS f_reference_price, f.reference_after AS f_reference_after,
                   f.reference_before AS f_reference_before,
                   f.highest_price::text AS f_highest_price, f.highest_after AS f_highest_after,
                   f.highest_before AS f_highest_before, f.highest_return_pct::text AS f_highest_return_pct,
                   f.lowest_price::text AS f_lowest_price, f.lowest_after AS f_lowest_after,
                   f.lowest_before AS f_lowest_before, f.lowest_return_pct::text AS f_lowest_return_pct,
                   f.samples_in_window AS f_samples_in_window, f.bracketed_in_window AS f_bracketed_in_window,
                   f.max_gap_ms::text AS f_max_gap_ms, f.sampled_through AS f_sampled_through,
                   f.last_update_at AS f_last_update_at, f.finalized_at AS f_finalized_at,
                   f.highest_observed_at AS f_highest_observed_at, f.lowest_observed_at AS f_lowest_observed_at,
                   f.values_changed_at AS f_values_changed_at,
                   (SELECT min(fetched_at) FROM lbank_futures_poll WHERE ok) AS f_first_poll_at,
                   -- Old method: the first successful response provably sent after the start (send time,
                   -- or for minute ticks before 2026-11-27 the tick's minute) and the contract's kept row.
                   CASE WHEN f.rules_version <> '${FUTURES_QUOTE_RULES_VERSION}' AND f.contract IS NOT NULL
                             AND o.observation_start >= (SELECT min(fetched_at) FROM lbank_futures_poll WHERE ok) THEN
                     (SELECT json_build_object('poll', p.id::text, 'fetched_at', p.fetched_at,
                             'price', (SELECT s.last_price::text FROM lbank_futures_sample s
                                        WHERE s.contract = f.contract
                                          AND (s.poll_id = p.id OR (s.poll_id IS NULL AND s.fetched_at = p.fetched_at))
                                        LIMIT 1))
                        FROM lbank_futures_poll p
                       WHERE p.ok AND p.fetched_at >= o.observation_start
                         AND (p.request_started_at >= o.observation_start
                              OR (p.request_started_at IS NULL AND date_trunc('minute', p.fetched_at) >= o.observation_start))
                       ORDER BY p.fetched_at LIMIT 1)
                   END AS f_legacy_first,
                   (SELECT row_to_json(x) FROM (SELECT q.price::text AS price, q.pair_symbol, q.actionable_start,
                           q.request_queued_at, q.request_started_at, q.response_received_at, q.lbank_server_at,
                           q.stored_at, q.request_id::text AS request_id, rq.endpoint
                      FROM lbank_spot_indicative_quote q JOIN lbank_spot_price_request rq ON rq.id = q.request_id
                     WHERE q.observation_id = o.id) x) AS sq_quote,
                   (SELECT row_to_json(q) FROM (SELECT r.last_price::text AS price, r.actionable_start, r.request_queued_at,
                           r.request_started_at, r.response_received_at, r.stored_at, r.source, r.failed_attempts_before,
                           r.quote_refreshed_at, r.endpoint, r.poll_id::text AS poll_id
                      FROM lbank_futures_reference r WHERE r.futures_observation_id = f.id AND r.kind = 'ENTRY') q) AS fq_entry,
                   (SELECT row_to_json(q) FROM (SELECT r.last_price::text AS price, r.actionable_start, r.request_queued_at,
                           r.request_started_at, r.response_received_at, r.stored_at, r.source, r.failed_attempts_before,
                           r.quote_refreshed_at, r.endpoint, r.poll_id::text AS poll_id
                      FROM lbank_futures_reference r WHERE r.futures_observation_id = f.id AND r.kind = 'POST_FIX') q) AS fq_post_fix,
                   (SELECT row_to_json(b) FROM (SELECT ok, error, best_bid::text AS best_bid, best_ask::text AS best_ask,
                           request_started_at, response_received_at
                      FROM lbank_futures_book WHERE futures_observation_id = f.id ORDER BY id LIMIT 1) b) AS fq_book
              FROM lbank_observation o JOIN lbank_obs_event e ON e.id = o.event_id
              LEFT JOIN lbank_futures_observation f ON f.observation_id = o.id
             WHERE ${where} ${tail}`;
  }

  private toRow(r: RawRow): ObservationRow {
    const ev = r.actionable_evidence ?? {};
    const gaps = r.gaps ?? [];
    const fut = r.f_status ? futuresView(r) : null;
    const spot = spotIndicative(r);
    return {
      id: r.id,
      eventId: r.event_id,
      cmcId: r.cmc_id,
      symbol: r.symbol,
      name: r.name,
      slug: r.slug,
      stars: r.star_count,
      points: r.weighted_pass_points,
      scoreComplete: r.score_complete,
      crawlAt: r.t0.toISOString(),
      cmcQuoteAt: r.source_updated_at.toISOString(),
      cmcPriceUsd: plainText(r.cmc_price_usd)!,
      window:
        r.observation_start && r.observation_end
          ? {
              start: r.observation_start.toISOString(),
              end: r.observation_end.toISOString(),
              source: r.actionable_source ?? 'UNKNOWN',
              uncertain: ev.uncertain === true,
              afterCrawlMs: r.observation_start.getTime() - r.t0.getTime(),
            }
          : null,
      pair: { symbol: r.pair_symbol, quote: r.quote_asset, mapping: r.mapping_status },
      eligibility: r.eligibility,
      eligibilityLabel: ELIGIBILITY_LABEL[r.eligibility],
      spot: r.spot_status,
      spotTrading: r.spot_trading,
      futures: r.futures_status,
      reference: {
        status: r.reference_status,
        tradeId: r.reference_trade_id,
        at: isoOf(r.reference_at),
        price: plainText(r.reference_price),
        qty: plainText(r.reference_qty),
        delayMs: r.reference_delay_ms,
        delayed: r.reference_delayed,
      },
      highest:
        r.highest_price !== null && r.highest_at && r.highest_trade_id
          ? {
              price: plainText(r.highest_price)!,
              at: r.highest_at.toISOString(),
              tradeId: r.highest_trade_id,
              pct: plainText(r.highest_return_pct),
            }
          : null,
      timeToHigh: timeToHigh({
        basis: 'SPOT_TRADE_TIME',
        startMs: r.observation_start?.getTime() ?? null,
        endMs: r.observation_end?.getTime() ?? null,
        referenceMs:
          r.reference_status === 'VERIFIED' && r.reference_price !== null && r.reference_at
            ? r.reference_at.getTime()
            : null,
        hasHighest: r.highest_price !== null,
        // The evidence is the identified trade; a time without its trade id is not evidence.
        highestMs: r.highest_at && r.highest_trade_id ? r.highest_at.getTime() : null,
        provisional: r.status !== 'FINAL',
      }),
      lowest:
        r.lowest_price !== null && r.lowest_at && r.lowest_trade_id
          ? {
              price: plainText(r.lowest_price)!,
              at: r.lowest_at.toISOString(),
              tradeId: r.lowest_trade_id,
              pct: plainText(r.lowest_return_pct),
            }
          : null,
      lowBeforeHighest:
        r.low_before_highest_price !== null && r.low_before_highest_at
          ? {
              price: plainText(r.low_before_highest_price)!,
              at: r.low_before_highest_at.toISOString(),
              tradeId: r.low_before_highest_trade_id,
            }
          : null,
      order: r.extremes_order,
      extremesProven: r.extremes_proven,
      coverage: {
        minutesExpected: r.minutes_expected,
        minutesPresent: r.minutes_present,
        minutesTraded: r.minutes_traded,
        minutesMissing: r.minutes_missing,
        complete: gaps.length === 0 && r.minutes_present > 0,
        gaps,
      },
      freshness: {
        dataThrough: isoOf(r.data_through),
        lastSourceFetchAt: isoOf(r.last_source_fetch_at),
        lastFetchAttemptAt: isoOf(r.last_fetch_attempt_at),
        lastFetchError: r.last_fetch_error,
        retryUntil: isoOf(r.retry_until),
        lastRecomputedAt: isoOf(r.last_update_at),
      },
      flags: r.flags ?? [],
      status: r.status,
      provisional: r.status !== 'FINAL',
      reasons: r.reasons,
      finalizedAt: isoOf(r.finalized_at),
      rulesVersion: r.rules_version,
      resultVersion: r.result_version,
      coinEvents: Number(r.coin_events),
      overlapping: Number(r.overlapping),
      isLive: r.is_live,
      futuresSampled: fut,
      spotIndicative: spot,
      publicationQuotes: publicationQuotes(fut, spot),
      coverageTimes: coverageTimes({
        spotDataThrough: isoOf(r.data_through),
        spotLastFetchAt: isoOf(r.last_source_fetch_at),
        futuresThrough: fut ? (fut.observedThrough ?? fut.lbankSnapshotThrough) : null,
        futuresBasis: fut ? fut.throughBasis : null,
      }),
    };
  }

  async list(q: ObservationQuery): Promise<{ rows: ObservationRow[]; total: number }> {
    const w = this.where(q);
    const sort = SORT_SQL[q.sort ?? 'detected'];
    const dir = q.dir === 'asc' ? 'ASC' : 'DESC';
    const limit = Math.min(500, Math.max(1, q.limit ?? 100));
    const offset = Math.max(0, q.offset ?? 0);
    const [{ n }] = (await this.db.query(
      `SELECT count(*)::int AS n FROM lbank_observation o JOIN lbank_obs_event e ON e.id = o.event_id
         LEFT JOIN lbank_futures_observation f ON f.observation_id = o.id WHERE ${w.sql}`,
      w.params,
    )) as [{ n: number }];
    const rows = (await this.db.query(
      this.select(
        w.sql,
        `ORDER BY ${sort} ${dir} NULLS LAST, o.t0 DESC, o.id LIMIT ${limit} OFFSET ${offset}`,
      ),
      w.params,
    )) as RawRow[];
    return { rows: rows.map((r) => this.toRow(r)), total: n };
  }

  async summary(q: Omit<ObservationQuery, 'sort' | 'dir' | 'limit' | 'offset'> = {}): Promise<{
    priceSource: string;
    rulesVersion: string;
    windowHours: number;
    retryHours: number;
    cutover: CutoverStatus;
    lastRun: {
      id: string;
      trigger: string;
      status: string;
      startedAt: string;
      finishedAt: string | null;
      notes: string[];
      fetchedNewData: boolean | null;
      candlesStored: number | null;
      tradeMinutesChecked: number | null;
    } | null;
    lastSuccessfulRunAt: string | null;
    freshness: {
      activeObservations: number;
      /** The oldest fetched-through time among windows still open, and its lag behind now. */
      oldestOpenDataThrough: string | null;
      oldestOpenLagMs: number | null;
      lastSourceFetchAt: string | null;
      pairsWithFetchErrors: number;
      observationsAwaitingVerification: number;
    };
    summary: ReturnType<typeof serializeSummary>;
    futures: {
      rulesVersion: string;
      priceSource: string;
      byStatus: Record<string, number>;
      byMethod: {
        OBSERVED_QUOTE: Record<string, number>;
        LEGACY_TURNOVER_BRACKET: Record<string, number>;
      };
      lastPoll: {
        fetchedAt: string;
        serverAt: string | null;
        ok: boolean;
        error: string | null;
      } | null;
      /** What the records establish per row (old and new methods apart; see FuturesEvidenceClass). */
      byEvidence: Record<FuturesEvidenceClass, number>;
      /** Rows counted as an immediate Futures entry (IMMEDIATE_QUOTE only). */
      immediateEntries: number;
      /** Observed-quote rows still open, and how far they are observed (our response receipt). */
      freshness: {
        openObservedRows: number;
        oldestOpenObservedThrough: string | null;
        latestObservedThrough: string | null;
        lastValuesChangeAt: string | null;
      };
    };
    /** Operator-approved deletions of earlier cohorts (M021): removed from every count above. */
    deletions: Array<{
      id: string;
      throughBatchId: string;
      throughCrawledAt: string;
      deletedAt: string;
      batches: number;
      events: number;
      reason: string;
    }>;
  }> {
    const w = this.where(q);
    const futRows = (await this.db.query(
      `SELECT f.rules_version, f.status, count(*)::int AS n
         FROM lbank_observation o JOIN lbank_obs_event e ON e.id = o.event_id
         JOIN lbank_futures_observation f ON f.observation_id = o.id WHERE ${w.sql}
        GROUP BY f.rules_version, f.status`,
      w.params,
    )) as Array<{ rules_version: string; status: string; n: number }>;
    const [poll] = (await this.db.query(
      `SELECT fetched_at, server_at, ok, error FROM lbank_futures_poll ORDER BY fetched_at DESC LIMIT 1`,
    )) as Array<{ fetched_at: Date; server_at: Date | null; ok: boolean; error: string | null }>;
    const evRows = (await this.db.query(
      `WITH fp AS (SELECT min(fetched_at) AS at FROM lbank_futures_poll WHERE ok)
       SELECT f.rules_version, f.mapping_status, f.contract, f.status, o.observation_start, fp.at AS first_poll_at,
              (SELECT r.source FROM lbank_futures_reference r WHERE r.futures_observation_id = f.id AND r.kind = 'ENTRY') AS entry_source,
              CASE WHEN f.rules_version <> '${FUTURES_QUOTE_RULES_VERSION}' AND f.contract IS NOT NULL
                        AND o.observation_start >= fp.at THEN
                (SELECT json_build_object('price', (SELECT s.last_price::text FROM lbank_futures_sample s
                          WHERE s.contract = f.contract
                            AND (s.poll_id = p.id OR (s.poll_id IS NULL AND s.fetched_at = p.fetched_at)) LIMIT 1))
                   FROM lbank_futures_poll p
                  WHERE p.ok AND p.fetched_at >= o.observation_start
                    AND (p.request_started_at >= o.observation_start
                         OR (p.request_started_at IS NULL AND date_trunc('minute', p.fetched_at) >= o.observation_start))
                  ORDER BY p.fetched_at LIMIT 1)
              END AS legacy_first
         FROM lbank_observation o JOIN lbank_obs_event e ON e.id = o.event_id
         JOIN lbank_futures_observation f ON f.observation_id = o.id CROSS JOIN fp WHERE ${w.sql}`,
      w.params,
    )) as Array<{
      rules_version: string;
      mapping_status: string;
      contract: string | null;
      status: string;
      observation_start: Date | null;
      first_poll_at: Date | null;
      entry_source: string | null;
      legacy_first: { price: string | null } | null;
    }>;
    const byEvidence = Object.fromEntries(FUTURES_EVIDENCE_CLASSES.map((c) => [c, 0])) as Record<
      FuturesEvidenceClass,
      number
    >;
    for (const x of evRows)
      byEvidence[
        futuresEvidence({
          rulesVersion: x.rules_version,
          mapping: x.mapping_status,
          contract: x.contract,
          status: x.status,
          entrySource: x.rules_version === FUTURES_QUOTE_RULES_VERSION ? x.entry_source : null,
          startMs: x.observation_start?.getTime() ?? null,
          firstPollMs: x.first_poll_at?.getTime() ?? null,
          legacyFirst: x.legacy_first ? { retained: x.legacy_first.price !== null } : null,
        }).evidenceClass
      ]++;
    const deletions = (await this.db.query(
      `SELECT c.id::text, c.through_batch_id, c.through_crawled_at, c.deleted_at, c.reason,
              count(d.batch_id)::int AS batches, coalesce(sum(d.events), 0)::int AS events
         FROM lbank_obs_cohort_deletion c LEFT JOIN lbank_obs_deleted_batch d ON d.deletion_id = c.id
        WHERE c.provider_id = $1 GROUP BY c.id ORDER BY c.deleted_at`,
      [this.providerId],
    )) as Array<{
      id: string;
      through_batch_id: string;
      through_crawled_at: Date;
      deleted_at: Date;
      reason: string;
      batches: number;
      events: number;
    }>;
    const [ffresh] = (await this.db.query(
      `SELECT count(*) FILTER (WHERE f.finalized_at IS NULL AND f.mapping_status = 'OK')::int AS open_rows,
              min(f.sampled_through) FILTER (WHERE f.finalized_at IS NULL AND f.mapping_status = 'OK') AS oldest,
              max(f.sampled_through) AS latest,
              (SELECT max(values_changed_at) FROM lbank_futures_observation WHERE provider_id = $1) AS changed
         FROM lbank_futures_observation f WHERE f.provider_id = $1 AND f.rules_version = $2`,
      [this.providerId, FUTURES_QUOTE_RULES_VERSION],
    )) as [{ open_rows: number; oldest: Date | null; latest: Date | null; changed: Date | null }];
    const rows = (await this.db.query(
      `SELECT o.id, e.cmc_id, e.star_count, o.status, o.rules_version, o.eligibility,
              o.observation_start, o.observation_end, o.flags,
              o.highest_return_pct::text AS highest_return_pct, o.lowest_return_pct::text AS lowest_return_pct
         FROM lbank_observation o JOIN lbank_obs_event e ON e.id = o.event_id
         LEFT JOIN lbank_futures_observation f ON f.observation_id = o.id WHERE ${w.sql}`,
      w.params,
    )) as Array<{
      id: string;
      cmc_id: number;
      star_count: number;
      status: ObservationStatus;
      rules_version: string;
      eligibility: EligibilityClass;
      observation_start: Date | null;
      observation_end: Date | null;
      flags: string[];
      highest_return_pct: string | null;
      lowest_return_pct: string | null;
    }>;
    const s = summarize(
      rows.map((r) => ({
        id: r.id,
        cmcId: r.cmc_id,
        stars: r.star_count,
        status: r.status,
        rulesVersion: r.rules_version,
        eligibility: r.eligibility,
        startMs: r.observation_start?.getTime() ?? null,
        endMs: r.observation_end?.getTime() ?? null,
        highestPct: dec(r.highest_return_pct),
        lowestPct: dec(r.lowest_return_pct),
        flags: r.flags ?? [],
      })),
    );
    const runs = this.db.getRepository(ObsRun);
    const last = await runs.findOne({
      where: { providerId: this.providerId },
      order: { startedAt: 'DESC' },
    });
    const ok = await runs.findOne({
      where: [
        { providerId: this.providerId, status: 'succeeded' },
        { providerId: this.providerId, status: 'partial' },
      ],
      order: { startedAt: 'DESC' },
    });
    const now = new Date();
    const [fresh] = (await this.db.query(
      `SELECT count(*) FILTER (WHERE o.status = 'ACTIVE')::int AS active,
              min(o.data_through) FILTER (WHERE o.status = 'ACTIVE' AND o.observation_end > $2) AS oldest,
              count(*) FILTER (WHERE o.status = 'ACTIVE' AND 'VERIFICATION_PENDING' = ANY (o.reasons))::int AS awaiting
         FROM lbank_observation o WHERE o.provider_id = $1`,
      [this.providerId, now],
    )) as [{ active: number; oldest: Date | null; awaiting: number }];
    const [pairs] = (await this.db.query(
      `SELECT max(greatest(p.last_success_at, p.trades_last_success_at)) AS last_ok,
              count(*) FILTER (WHERE p.last_fetch_status IN ('error', 'unsupported'))::int AS errors
         FROM lbank_spot_pair p
        WHERE EXISTS (SELECT 1 FROM lbank_observation o WHERE o.pair_id = p.id AND o.finalized_at IS NULL)`,
    )) as [{ last_ok: Date | null; errors: number }];
    const counts = (last?.counts ?? null) as {
      fetchedNewData?: boolean;
      pairs?: { stored?: number };
      trades?: { minutesChecked?: number };
    } | null;
    return {
      priceSource: PRICE_SOURCE,
      rulesVersion: OBSERVATION_RULES_VERSION,
      windowHours: WINDOW_HOURS,
      retryHours: FINALIZE_RETRY_MS / 3_600_000,
      cutover: await this.cutover.status(this.providerId, now),
      lastRun: last
        ? {
            id: last.id,
            trigger: last.trigger,
            status: last.status,
            startedAt: last.startedAt.toISOString(),
            finishedAt: isoOf(last.finishedAt),
            notes: last.notes,
            fetchedNewData: counts?.fetchedNewData ?? null,
            candlesStored: counts?.pairs?.stored ?? null,
            tradeMinutesChecked: counts?.trades?.minutesChecked ?? null,
          }
        : null,
      lastSuccessfulRunAt: ok ? (ok.finishedAt ?? ok.startedAt).toISOString() : null,
      freshness: {
        activeObservations: fresh.active,
        oldestOpenDataThrough: isoOf(fresh.oldest),
        oldestOpenLagMs: fresh.oldest ? now.getTime() - new Date(fresh.oldest).getTime() : null,
        lastSourceFetchAt: isoOf(pairs?.last_ok ?? null),
        pairsWithFetchErrors: pairs?.errors ?? 0,
        observationsAwaitingVerification: fresh.awaiting,
      },
      summary: serializeSummary(s),
      futures: {
        rulesVersion: FUTURES_QUOTE_RULES_VERSION,
        priceSource: FUTURES_QUOTE_PRICE_SOURCE,
        byStatus: futRows.reduce<Record<string, number>>(
          (a, r) => ({ ...a, [r.status]: (a[r.status] ?? 0) + r.n }),
          {},
        ),
        // Never pooled: observed-quote results and the older turnover-bracket results apart.
        byMethod: {
          OBSERVED_QUOTE: Object.fromEntries(
            futRows
              .filter((r) => r.rules_version === FUTURES_QUOTE_RULES_VERSION)
              .map((r) => [r.status, r.n]),
          ),
          LEGACY_TURNOVER_BRACKET: Object.fromEntries(
            futRows
              .filter((r) => r.rules_version !== FUTURES_QUOTE_RULES_VERSION)
              .map((r) => [r.status, r.n]),
          ),
        },
        lastPoll: poll
          ? {
              fetchedAt: poll.fetched_at.toISOString(),
              serverAt: isoOf(poll.server_at),
              ok: poll.ok,
              error: poll.error,
            }
          : null,
        byEvidence,
        immediateEntries: byEvidence.IMMEDIATE_QUOTE,
        freshness: {
          openObservedRows: ffresh.open_rows,
          oldestOpenObservedThrough: isoOf(ffresh.oldest),
          latestObservedThrough: isoOf(ffresh.latest),
          lastValuesChangeAt: isoOf(ffresh.changed),
        },
      },
      deletions: deletions.map((d) => ({
        id: d.id,
        throughBatchId: d.through_batch_id,
        throughCrawledAt: d.through_crawled_at.toISOString(),
        deletedAt: d.deleted_at.toISOString(),
        batches: d.batches,
        events: d.events,
        reason: d.reason,
      })),
    };
  }

  async detail(id: string): Promise<(ObservationRow & Record<string, unknown>) | null> {
    const rows = (await this.db.query(this.select('o.id = $1 AND o.provider_id = $2', ''), [
      id,
      this.providerId,
    ])) as RawRow[];
    if (!rows[0]) return null;
    const ev = (await this.db.query(
      `SELECT e.*, e.cmc_price_usd::text AS cmc_price_usd FROM lbank_obs_event e WHERE e.id = $1`,
      [rows[0].event_id],
    )) as Array<Record<string, unknown>>;
    const obs = (await this.db.query(
      `SELECT mapping_evidence, eligibility_evidence, eligibility_checked_at, pair_id, actionable_at,
              actionable_evidence, reference_evidence, extremes_evidence, flags_evidence, evidence_sha256,
              window_end, entry_at, entry_price::text AS entry_price, entry_delay_ms, entry_stale,
              high_price::text AS high_price, high_bar_at, low_price::text AS low_price, low_bar_at,
              max_rise_pct::text AS max_rise_pct, max_drop_pct::text AS max_drop_pct, covered_bars, expected_bars
         FROM lbank_observation WHERE id = $1`,
      [id],
    )) as Array<Record<string, unknown> & { pair_id: number | null }>;
    const o = obs[0]!;
    const pair = o.pair_id
      ? ((
          (await this.db.query(
            `SELECT symbol, base, quote, first_bar_at, synced_until, last_fetch_at, last_success_at,
                    last_fetch_status, last_error, unsupported_since, trades_last_attempt_at,
                    trades_last_success_at, trades_last_error
               FROM lbank_spot_pair WHERE id = $1`,
            [o.pair_id],
          )) as Array<Record<string, unknown>>
        )[0] ?? null)
      : null;
    const results = await this.db
      .getRepository(ObservationResult)
      .find({ where: { observationId: id }, order: { resultVersion: 'ASC' } });
    const changes = await this.db
      .getRepository(ObsRulesChange)
      .find({ where: { observationId: id }, order: { changedAt: 'ASC' } });
    const e = ev[0] ?? {};
    const row = this.toRow(rows[0]);
    const timeline = await this.timeline(row, o, e);
    const [fut] = (await this.db.query(
      `SELECT f.mapping_evidence, f.fold, f.created_at,
              (SELECT row_to_json(x) FROM (
                 SELECT s.server_at, s.fetched_at, s.last_price::text, s.high_24h::text, s.low_24h::text,
                        s.turnover_24h::text
                   FROM lbank_futures_sample s WHERE s.contract = f.contract
                  ORDER BY s.server_at DESC LIMIT 1) x) AS last_sample
         FROM lbank_futures_observation f WHERE f.observation_id = $1`,
      [id],
    )) as Array<{
      mapping_evidence: Record<string, unknown>;
      fold: Record<string, unknown>;
      created_at: Date;
      last_sample: Record<string, unknown> | null;
    }>;
    const hasV1 =
      o.entry_price !== null || changes.some((c) => c.fromRulesVersion === OBSERVATION_RULES_V1);
    // Every request fired for this event's publication (both venues), with its real times.
    const batchId = typeof e.source_batch_id === 'string' ? e.source_batch_id : null;
    const futuresRequests = batchId
      ? ((await this.db.query(
          `SELECT id::text, trigger, attempt, request_queued_at, request_started_at, fetched_at, stored_at, ok, error
             FROM lbank_futures_poll WHERE batch_id = $1
            ORDER BY coalesce(request_started_at, fetched_at), id LIMIT 20`,
          [batchId],
        )) as Array<Record<string, unknown>>)
      : [];
    const spotRequests = batchId
      ? ((await this.db.query(
          `SELECT id::text, endpoint, request_queued_at, request_started_at, response_received_at, stored_at, ok,
                  error, failed_attempts, lbank_server_at, pairs
             FROM lbank_spot_price_request WHERE batch_id = $1 ORDER BY id LIMIT 20`,
          [batchId],
        )) as Array<Record<string, unknown>>)
      : [];
    const t = (v: unknown) => (v instanceof Date ? v.toISOString() : null);
    return {
      ...row,
      displayedRulesVersion: row.rulesVersion,
      publicationRequests: {
        futures: futuresRequests.map((x) => ({
          requestId: x.id,
          trigger: x.trigger,
          attempt: x.attempt,
          queuedAt: t(x.request_queued_at),
          startedAt: t(x.request_started_at),
          receivedAt: t(x.fetched_at),
          storedAt: t(x.stored_at),
          ok: x.ok,
          error: x.error,
        })),
        spot: spotRequests.map((x) => ({
          requestId: x.id,
          endpoint: x.endpoint,
          queuedAt: t(x.request_queued_at),
          startedAt: t(x.request_started_at),
          receivedAt: t(x.response_received_at),
          storedAt: t(x.stored_at),
          ok: x.ok,
          error: x.error,
          failedAttempts: x.failed_attempts,
          lbankResponseAt: t(x.lbank_server_at),
          pairs: x.pairs,
        })),
      },
      event: {
        detectedUtcDate: e.detected_utc_date,
        crawlAt: e.detected_at,
        cmcQuoteAt: e.source_updated_at,
        sourceBatchId: e.source_batch_id,
        slotTime: e.slot_time,
        createdAt: e.created_at,
        rank: e.rank,
        pass: [e.pass_3d, e.pass_7d, e.pass_30d],
        multiples: [e.multiple_3d, e.multiple_7d, e.multiple_30d],
        currentVmc: e.current_vmc,
        weightedStrength: e.weighted_strength,
        rankingRulesetVersion: e.ranking_ruleset_version,
        rulesetVersion: e.ruleset_version,
        lbankPairs: e.lbank_pairs,
      },
      timeline,
      futuresAudit: await this.futuresAudit(row),
      futuresEvidence: fut
        ? {
            priceSource:
              row.futuresSampled?.method === 'OBSERVED_QUOTE'
                ? FUTURES_QUOTE_PRICE_SOURCE
                : FUTURES_PRICE_SOURCE,
            mappingEvidence: fut.mapping_evidence,
            fold: fut.fold,
            createdAt: fut.created_at.toISOString(),
            // LBank's own rolling 24 h figures at the latest snapshot: context, never a window value.
            lastSample: fut.last_sample,
          }
        : null,
      actionableEvidence: o.actionable_evidence ?? null,
      referenceEvidence: o.reference_evidence ?? null,
      extremesEvidence: o.extremes_evidence ?? null,
      flagsEvidence: o.flags_evidence ?? null,
      evidenceSha256: o.evidence_sha256 ?? null,
      mappingEvidence: o.mapping_evidence ?? null,
      eligibilityEvidence: o.eligibility_evidence ?? null,
      eligibilityCheckedAt: isoOf((o.eligibility_checked_at as Date | null) ?? null),
      pairState: pair,
      legacyV1: hasV1
        ? {
            note: 'rules lbank-spot-obs-1 audit values (candle OPEN at the crawl time); they never drive a displayed value',
            windowEnd: isoOf(o.window_end as Date | null),
            entryAt: isoOf(o.entry_at as Date | null),
            entryPrice: plainText(o.entry_price as string | null),
            entryDelayMs: o.entry_delay_ms,
            entryStale: o.entry_stale,
            highPrice: plainText(o.high_price as string | null),
            highBarAt: isoOf(o.high_bar_at as Date | null),
            lowPrice: plainText(o.low_price as string | null),
            lowBarAt: isoOf(o.low_bar_at as Date | null),
            maxRisePct: plainText(o.max_rise_pct as string | null),
            maxDropPct: plainText(o.max_drop_pct as string | null),
            coveredBars: o.covered_bars,
            expectedBars: o.expected_bars,
          }
        : null,
      rulesChanges: changes.map((c) => ({
        from: c.fromRulesVersion,
        to: c.toRulesVersion,
        fromStatus: c.fromStatus,
        fromResultVersion: c.fromResultVersion,
        fromFinalizedAt: isoOf(c.fromFinalizedAt),
        changedAt: c.changedAt.toISOString(),
        reason: c.reason,
        previous: c.previous,
      })),
      results: results.map((r) => ({
        version: r.resultVersion,
        status: r.status,
        eligibility: r.eligibility,
        reasons: r.reasons,
        rulesVersion: r.rulesVersion,
        highestReturnPct: r.highestReturnPct?.toFixed() ?? null,
        lowestReturnPct: r.lowestReturnPct?.toFixed() ?? null,
        referencePrice: r.referencePrice?.toFixed() ?? null,
        observationStart: isoOf(r.observationStart),
        flags: r.flags,
        v1MaxRisePct: r.maxRisePct?.toFixed() ?? null,
        v1MaxDropPct: r.maxDropPct?.toFixed() ?? null,
        evidenceSha256: r.evidenceSha256 ?? r.seriesSha256,
        computedAt: r.computedAt.toISOString(),
      })),
    };
  }

  /**
   * When each step happened (Issue: "Reference pending for minutes, then a sub-second delay"): three
   * different delays, never one number. Market delay = start → reference trade (a rule value);
   * processing delay = trade → its minute's trade list verified by the job; display delay = the run
   * finished (stored) → the page loaded (the page adds its own load time). Plus the pipeline stages
   * of the publishing run, which explain the crawl → start interval (e.g. the 00:07 UTC daily stage).
   */
  private async timeline(
    row: ObservationRow,
    o: Record<string, unknown> & { pair_id: number | null },
    e: Record<string, unknown>,
  ) {
    const ae = (o.actionable_evidence ?? {}) as Record<string, unknown>;
    const runId = typeof ae.pipelineRunId === 'string' ? ae.pipelineRunId : null;
    const stages = runId
      ? ((await this.db.query(
          `SELECT stage, status, started_at, finished_at, attempts FROM pipeline_stage
            WHERE run_id = $1 ORDER BY started_at`,
          [runId],
        )) as Array<{
          stage: string;
          status: string;
          started_at: Date;
          finished_at: Date | null;
          attempts: number;
        }>)
      : [];
    let check: {
      minute: string;
      status: string;
      firstCheckedAt: string;
      checkedAt: string;
      attempts: number;
      stampedWithRunStart: boolean;
      run: { id: string; trigger: string; startedAt: string; finishedAt: string | null } | null;
    } | null = null;
    if (row.reference.at && o.pair_id !== null) {
      const minute = new Date(Math.floor(Date.parse(row.reference.at) / 60_000) * 60_000);
      const [m] = (await this.db.query(
        `SELECT m.status, m.first_checked_at, m.checked_at, m.attempts,
                r.id AS run_id, r.trigger, r.started_at, r.finished_at
           FROM lbank_spot_trade_minute m
           LEFT JOIN LATERAL (
             SELECT id, trigger, started_at, finished_at FROM lbank_obs_run
              -- Runs are serialized (lease): the latest one started by the check made it.
              WHERE provider_id = $3 AND started_at <= m.checked_at
              ORDER BY started_at DESC LIMIT 1) r ON true
          WHERE m.pair_id = $1 AND m.minute_at = $2`,
        [o.pair_id, minute, this.providerId],
      )) as Array<{
        status: string;
        first_checked_at: Date;
        checked_at: Date;
        attempts: number;
        run_id: string | null;
        trigger: string | null;
        started_at: Date | null;
        finished_at: Date | null;
      }>;
      if (m)
        check = {
          minute: minute.toISOString(),
          status: m.status,
          firstCheckedAt: m.first_checked_at.toISOString(),
          checkedAt: m.checked_at.toISOString(),
          attempts: m.attempts,
          // Before 2026-11-27 a check was stamped with its run's start: the actual read lies between
          // the run's start and its finish.
          stampedWithRunStart: !!m.started_at && m.started_at.getTime() === m.checked_at.getTime(),
          run: m.run_id
            ? {
                id: m.run_id,
                trigger: m.trigger!,
                startedAt: m.started_at!.toISOString(),
                finishedAt: isoOf(m.finished_at),
              }
            : null,
        };
    }
    const start = row.window ? Date.parse(row.window.start) : null;
    return {
      crawlAt: row.crawlAt,
      pipelineRunId: runId,
      pipelineStages: stages.map((s) => ({
        stage: s.stage,
        status: s.status,
        startedAt: s.started_at.toISOString(),
        finishedAt: isoOf(s.finished_at),
        durationMs: s.finished_at ? s.finished_at.getTime() - s.started_at.getTime() : null,
        attempts: s.attempts,
      })),
      publishedAt: row.window?.start ?? null,
      eventCommittedAt: e.created_at instanceof Date ? e.created_at.toISOString() : null,
      // The start minute's candle is final (and its trades checkable) from here on.
      startMinuteReadableAt:
        start === null
          ? null
          : new Date(
              Math.floor(start / 60_000) * 60_000 + 60_000 + CLOSED_BAR_MARGIN_MS,
            ).toISOString(),
      referenceTradeAt: row.reference.at,
      marketDelayMs: row.reference.delayMs,
      referenceCheck: check,
      processingDelayMs:
        check && row.reference.at
          ? Date.parse(check.checkedAt) - Date.parse(row.reference.at)
          : null,
    };
  }

  /**
   * Futures audit of one observation. Observed-quote rows: every failed request attempt between the
   * start and the first observed quote. Legacy rows: what the retained records can prove about the
   * first price our system observed after the signal (read only; nothing is rewritten): the first
   * successful request provably sent after the start (its send time is recorded, or for minute ticks
   * before the fix bounded by the tick's minute) and whether the contract's row from it was kept.
   */
  private async futuresAudit(row: ObservationRow) {
    const f = row.futuresSampled;
    if (!f || !row.window || !f.contract) return null;
    const start = new Date(row.window.start);
    if (f.method === 'OBSERVED_QUOTE') {
      const failed = (await this.db.query(
        `SELECT id::text, trigger, attempt, request_started_at, fetched_at, error FROM lbank_futures_poll
          WHERE NOT ok AND coalesce(request_started_at, fetched_at) >= $1
            AND ($2::timestamptz IS NULL OR coalesce(request_started_at, fetched_at) < $2)
          ORDER BY fetched_at LIMIT 20`,
        [start, f.quote ? new Date(f.quote.requestStartedAt) : null],
      )) as Array<{
        id: string;
        trigger: string;
        attempt: number;
        request_started_at: Date | null;
        fetched_at: Date;
        error: string | null;
      }>;
      return {
        failedAttempts: failed.map((x) => ({
          requestId: x.id,
          trigger: x.trigger,
          attempt: x.attempt,
          requestStartedAt: isoOf(x.request_started_at),
          failedAt: x.fetched_at.toISOString(),
          error: x.error,
        })),
      };
    }
    const [first] = (await this.db.query(
      `SELECT p.id::text, p.request_started_at, p.fetched_at,
              (SELECT s.last_price::text FROM lbank_futures_sample s
                WHERE s.contract = $2 AND (s.poll_id = p.id OR (s.poll_id IS NULL AND s.fetched_at = p.fetched_at))
                LIMIT 1) AS price
         FROM lbank_futures_poll p
        WHERE p.ok AND (p.request_started_at >= $1 OR (p.request_started_at IS NULL AND date_trunc('minute', p.fetched_at) >= $1))
        ORDER BY p.fetched_at LIMIT 1`,
      [start, f.contract],
    )) as Array<{
      id: string;
      request_started_at: Date | null;
      fetched_at: Date;
      price: string | null;
    }>;
    const firstRetained = first?.price !== null && first?.price !== undefined;
    return {
      legacyReplay: first
        ? {
            firstEligibleRequestId: first.id,
            firstEligibleRequestStartedAt: isoOf(first.request_started_at),
            firstEligibleRequestSentNotBefore: first.request_started_at
              ? first.request_started_at.toISOString()
              : new Date(Math.floor(first.fetched_at.getTime() / 60_000) * 60_000).toISOString(),
            firstEligibleResponseAt: first.fetched_at.toISOString(),
            contractRowRetained: firstRetained,
            retainedPrice: firstRetained ? plainText(first.price) : null,
            // Every request is in the poll log, so a retained first eligible response proves the
            // first observed price; its delay is exact (response receipt), its send time bounded.
            correctedReferenceEstablished: firstRetained,
            reconstructedDelayMs: firstRetained
              ? first.fetched_at.getTime() - start.getTime()
              : null,
            note: firstRetained
              ? 'Reconstructed under the corrected rule from retained records: the first response our sampler received after the signal (a minute tick, not an immediate request; its exact send time was not recorded before 2026-11-27, only bounded by the tick minute). Shown apart: the event keeps its original-method reference and is excluded from clean observed-quote comparisons.'
              : 'The first response our sampler received after the signal was not retained for this contract (snapshot storage defect fixed 2026-11-27), so the first observed price after the signal cannot be established; the original-method result is kept with this limitation.',
          }
        : null,
    };
  }

  /**
   * Cheap change tokens for the page's refresh (polled every 15 s per open page; a few indexed max /
   * count reads). `spotToken` moves only when a displayed Spot value changes (trigger-maintained
   * `values_changed_at`, M022: status, reference, extremes, coverage, gaps, data-through) or a row is
   * created — not on the minute cycles' re-evaluations that change nothing (docs § 7a);
   * `futuresToken` moves only when a displayed Futures value changes (trigger-maintained
   * `values_changed_at`: reference, extremes, status, coverage, data-through), when a Futures quote,
   * order book, indicative Spot quote or Futures 1-minute candle is stored, or when a Futures row is
   * created — not on the minute re-evaluations that change nothing.
   */
  async version(): Promise<{
    lastRunId: string | null;
    lastRunStatus: string | null;
    lastRunFinishedAt: string | null;
    lastChangeAt: string | null;
    observations: number;
    futures: {
      lastValuesChangeAt: string | null;
      rows: number;
      lastQuoteStoredAt: string | null;
      lastBookStoredAt: string | null;
      lastSpotQuoteStoredAt: string | null;
      /** The last time Futures 1-minute candles were stored (docs § 13d). */
      lastCandleStoredAt: string | null;
      oldestOpenObservedThrough: string | null;
      lastPoll: { fetchedAt: string; ok: boolean } | null;
    };
    spot: {
      lastValuesChangeAt: string | null;
      /** Exclusive end of the fetched closed minutes: the oldest and newest open window. */
      oldestOpenDataThrough: string | null;
      newestOpenDataThrough: string | null;
      /** The last Spot run's cadence record (minute cycle or sweep). */
      lastCycle: {
        trigger: string;
        startedAt: string;
        finishedAt: string | null;
        closedThrough: string | null;
        pairsActive: number | null;
        pairsDue: number | null;
        pairsDeferred: number | null;
        requestsUsed: number | null;
        allowance: number | null;
        limitedBy: string | null;
        queueWaitMsMax: number | null;
        finishedInMs: number | null;
      } | null;
    };
    spotToken: string;
    futuresToken: string;
  }> {
    const [r] = (await this.db.query(
      `SELECT (SELECT max(updated_at) FROM lbank_observation WHERE provider_id = $1) AS changed,
              (SELECT max(values_changed_at) FROM lbank_observation WHERE provider_id = $1) AS s_changed,
              (SELECT count(*)::int FROM lbank_observation WHERE provider_id = $1) AS n,
              (SELECT min(data_through) FROM lbank_observation
                WHERE provider_id = $1 AND status = 'ACTIVE' AND observation_end > now()) AS s_oldest,
              (SELECT max(data_through) FROM lbank_observation
                WHERE provider_id = $1 AND status = 'ACTIVE' AND observation_end > now()) AS s_newest,
              x.id, x.status, x.finished_at, x.trigger, x.started_at, x.cadence,
              (SELECT max(values_changed_at) FROM lbank_futures_observation WHERE provider_id = $1) AS f_changed,
              (SELECT count(*)::int FROM lbank_futures_observation WHERE provider_id = $1) AS f_rows,
              (SELECT max(stored_at) FROM lbank_futures_reference) AS f_quotes,
              (SELECT max(stored_at) FROM lbank_futures_book) AS f_books,
              (SELECT max(stored_at) FROM lbank_spot_indicative_quote) AS s_quotes,
              (SELECT max(last_stored_at) FROM lbank_futures_candle_sync) AS f_candles,
              (SELECT min(sampled_through) FROM lbank_futures_observation
                WHERE provider_id = $1 AND finalized_at IS NULL AND rules_version = $2 AND mapping_status = 'OK') AS f_oldest,
              (SELECT row_to_json(p) FROM (SELECT fetched_at, ok FROM lbank_futures_poll ORDER BY fetched_at DESC LIMIT 1) p) AS last_poll
         FROM (SELECT 1) one
         LEFT JOIN LATERAL (SELECT id, status, finished_at, trigger, started_at, counts->'cadence' AS cadence
                              FROM lbank_obs_run WHERE provider_id = $1
                             ORDER BY started_at DESC LIMIT 1) x ON true`,
      [this.providerId, FUTURES_QUOTE_RULES_VERSION],
    )) as Array<{
      changed: Date | null;
      s_changed: Date | null;
      n: number;
      s_oldest: Date | null;
      s_newest: Date | null;
      id: string | null;
      status: string | null;
      finished_at: Date | null;
      trigger: string | null;
      started_at: Date | null;
      cadence: {
        closedThrough?: string;
        pairsActive?: number;
        pairsDue?: number;
        pairsDeferred?: number;
        requestsUsed?: number;
        allowance?: { requests?: number; limitedBy?: string } | null;
        requests?: { queueWaitMsMax?: number } | null;
        finishedInMs?: number;
      } | null;
      f_changed: Date | null;
      f_rows: number;
      f_quotes: Date | null;
      f_books: Date | null;
      s_quotes: Date | null;
      f_candles: Date | null;
      f_oldest: Date | null;
      last_poll: { fetched_at: string; ok: boolean } | null;
    }>;
    const v = {
      lastRunId: r?.id ?? null,
      lastRunStatus: r?.status ?? null,
      lastRunFinishedAt: isoOf(r?.finished_at),
      lastChangeAt: isoOf(r?.changed),
      observations: r?.n ?? 0,
      futures: {
        lastValuesChangeAt: isoOf(r?.f_changed),
        rows: r?.f_rows ?? 0,
        lastQuoteStoredAt: isoOf(r?.f_quotes),
        lastBookStoredAt: isoOf(r?.f_books),
        lastSpotQuoteStoredAt: isoOf(r?.s_quotes),
        lastCandleStoredAt: isoOf(r?.f_candles),
        oldestOpenObservedThrough: isoOf(r?.f_oldest),
        lastPoll: r?.last_poll
          ? { fetchedAt: new Date(r.last_poll.fetched_at).toISOString(), ok: r.last_poll.ok }
          : null,
      },
    };
    const cad = r?.cadence ?? null;
    const spot = {
      lastValuesChangeAt: isoOf(r?.s_changed),
      oldestOpenDataThrough: isoOf(r?.s_oldest),
      newestOpenDataThrough: isoOf(r?.s_newest),
      lastCycle:
        r?.id && r.started_at
          ? {
              trigger: r.trigger ?? '',
              startedAt: new Date(r.started_at).toISOString(),
              finishedAt: isoOf(r.finished_at),
              closedThrough: cad?.closedThrough ?? null,
              pairsActive: cad?.pairsActive ?? null,
              pairsDue: cad?.pairsDue ?? null,
              pairsDeferred: cad?.pairsDeferred ?? null,
              requestsUsed: cad?.requestsUsed ?? null,
              allowance: cad?.allowance?.requests ?? null,
              limitedBy: cad?.allowance?.limitedBy ?? null,
              queueWaitMsMax: cad?.requests?.queueWaitMsMax ?? null,
              finishedInMs: cad?.finishedInMs ?? null,
            }
          : null,
    };
    return {
      ...v,
      spot,
      spotToken: [spot.lastValuesChangeAt, v.observations].join('|'),
      futuresToken: [
        v.futures.lastValuesChangeAt,
        v.futures.rows,
        v.futures.lastQuoteStoredAt,
        v.futures.lastBookStoredAt,
        v.futures.lastSpotQuoteStoredAt,
        v.futures.lastCandleStoredAt,
      ].join('|'),
    };
  }

  /**
   * The same coin's other observations whose windows share at least one moment with this one's
   * (correlated: one price path), with the shared interval. Null when the observation is unknown.
   */
  async overlaps(id: string): Promise<{
    observation: ObservationRow;
    coin: { cmcId: number; events: number };
    overlaps: Array<
      ObservationRow & {
        relation: 'same_utc_day' | 'earlier' | 'later';
        overlapStart: string;
        overlapEnd: string;
        overlapHours: string;
      }
    >;
  } | null> {
    const [me] = (await this.db.query(this.select('o.id = $1 AND o.provider_id = $2', ''), [
      id,
      this.providerId,
    ])) as RawRow[];
    if (!me) return null;
    const meStart = me.observation_start ?? me.t0;
    const meEnd = me.observation_end ?? new Date(me.t0.getTime() + WINDOW_HOURS * 3_600_000);
    const others = (await this.db.query(
      this.select(
        `o.provider_id = $1 AND e.cmc_id = $2 AND o.id <> $3 AND ${START_SQL} < $4 AND $5 < ${END_SQL}`,
        'ORDER BY o.t0, o.id',
      ),
      [this.providerId, me.cmc_id, me.id, meEnd, meStart],
    )) as RawRow[];
    const day = (d: Date) => d.toISOString().slice(0, 10);
    return {
      observation: this.toRow(me),
      coin: { cmcId: me.cmc_id, events: Number(me.coin_events) },
      overlaps: others.map((x) => {
        const xs = x.observation_start ?? x.t0;
        const xe = x.observation_end ?? new Date(x.t0.getTime() + WINDOW_HOURS * 3_600_000);
        const start = Math.max(xs.getTime(), meStart.getTime());
        const end = Math.min(xe.getTime(), meEnd.getTime());
        return {
          ...this.toRow(x),
          relation: day(x.t0) === day(me.t0) ? 'same_utc_day' : x.t0 < me.t0 ? 'earlier' : 'later',
          overlapStart: new Date(start).toISOString(),
          overlapEnd: new Date(end).toISOString(),
          // Display only (hours of shared window), never a strategy input.
          overlapHours: ((end - start) / 3_600_000).toFixed(1),
        };
      }),
    };
  }

  /**
   * The same coin's later published signals inside this observation's window (docs § 8b): every
   * other event of the same CMC id whose actionable publication lies strictly between this window's
   * start and end, compared in microseconds, each with its own observation row (its own Spot and
   * Futures references and statuses). Read-only; an annotation for the Chart view, never a rule
   * input. Null when the observation is unknown.
   */
  async subsequentSignals(id: string): Promise<SubsequentSignals | null> {
    const [b] = (await this.db.query(
      `SELECT o.id, o.event_id, e.cmc_id, e.symbol, o.t0,
              (extract(epoch FROM o.observation_start) * 1000000)::bigint::text AS start_us,
              (extract(epoch FROM o.observation_end) * 1000000)::bigint::text AS end_us
         FROM lbank_observation o JOIN lbank_obs_event e ON e.id = o.event_id
        WHERE o.id = $1 AND o.provider_id = $2`,
      [id, this.providerId],
    )) as Array<{
      id: string;
      event_id: string;
      cmc_id: number;
      symbol: string;
      t0: Date;
      start_us: string | null;
      end_us: string | null;
    }>;
    if (!b) return null;
    const out: SubsequentSignals = {
      base: {
        observationId: b.id,
        eventId: b.event_id,
        cmcId: b.cmc_id,
        symbol: b.symbol,
        window:
          b.start_us && b.end_us
            ? { start: microsIso(BigInt(b.start_us)), end: microsIso(BigInt(b.end_us)) }
            : null,
      },
      signals: [],
      unplaced: [],
    };
    if (!b.start_us || !b.end_us) return out;
    const base = {
      observationId: b.id,
      cmcId: b.cmc_id,
      startUs: BigInt(b.start_us),
      endUs: BigInt(b.end_us),
    };
    // Candidates by CMC id (never the symbol), bounds inclusive here; the strict rule is applied
    // below on exact microseconds. Events whose publication is not proven yet are listed apart.
    const cands = (await this.db.query(
      `SELECT o.id, e.cmc_id, e.star_count, e.detected_at,
              (extract(epoch FROM o.actionable_at) * 1000000)::bigint::text AS published_us
         FROM lbank_observation o JOIN lbank_obs_event e ON e.id = o.event_id
        WHERE o.provider_id = $1 AND e.cmc_id = $2 AND o.id <> $3
          AND ((o.actionable_at >= (SELECT observation_start FROM lbank_observation WHERE id = $3)
                AND o.actionable_at <= (SELECT observation_end FROM lbank_observation WHERE id = $3))
            OR (o.actionable_at IS NULL AND e.detected_at >= $4
                AND e.detected_at < (SELECT observation_end FROM lbank_observation WHERE id = $3)))`,
      [this.providerId, b.cmc_id, b.id, b.t0],
    )) as Array<{
      id: string;
      cmc_id: number;
      star_count: number;
      detected_at: Date;
      published_us: string | null;
    }>;
    out.unplaced = cands
      .filter((c) => c.published_us === null)
      .map((c) => ({
        observationId: c.id,
        stars: c.star_count,
        crawlAt: c.detected_at.toISOString(),
      }));
    const eligible = subsequentSignals(
      base,
      cands.map((c) => ({
        observationId: c.id,
        cmcId: c.cmc_id,
        publishedUs: c.published_us === null ? null : BigInt(c.published_us),
      })),
    );
    if (!eligible.length) return out;
    const rows = (await this.db.query(this.select('o.provider_id = $1 AND o.id = ANY($2)', ''), [
      this.providerId,
      eligible.map((c) => c.observationId),
    ])) as RawRow[];
    const byId = new Map(rows.map((r) => [r.id, this.toRow(r)]));
    for (const c of eligible) {
      const row = byId.get(c.observationId);
      if (!row) continue;
      const q = row.futuresSampled?.method === 'OBSERVED_QUOTE' ? row.futuresSampled.quote : null;
      out.signals.push({
        observationId: row.id,
        eventId: row.eventId,
        cmcId: row.cmcId,
        stars: row.stars,
        publishedAt: microsIso(c.publishedUs!),
        sinceBaseStartMs: Number((c.publishedUs! - base.startUs) / 1000n),
        times: signalTimes({
          publishedUs: c.publishedUs!,
          spot: {
            referenceAt: row.reference.status === 'VERIFIED' ? row.reference.at : null,
          },
          futures: q
            ? {
                requestStartedAt: q.requestStartedAt,
                responseReceivedAt: q.observedAt,
                storedAt: q.storedAt,
              }
            : null,
        }),
        row,
      });
    }
    return out;
  }

  /** Every filtered observation as CSV (full precision; one row per event; rules v2 values). */
  async csv(q: Omit<ObservationQuery, 'limit' | 'offset'>): Promise<string> {
    const header = [
      'observation_id',
      'event_id',
      'cmc_id',
      'symbol',
      'name',
      'stars',
      'weighted_pass_points',
      'cmc_crawl_time_utc',
      'cmc_quote_time_utc',
      'cmc_price_usd_context',
      'observation_start_utc',
      'observation_end_utc',
      'start_proven_by',
      'start_after_crawl_ms',
      'start_timing_uncertain',
      'price_source',
      'lbank_pair',
      'quote_asset',
      'mapping_status',
      'reference_status',
      'reference_trade_id',
      'reference_time_utc',
      'reference_price',
      'reference_qty',
      'reference_delay_ms',
      'reference_delayed',
      'highest_price',
      'highest_time_utc',
      'highest_trade_id',
      'highest_return_pct',
      // Window start → the highest verified trade (highest_time_utc); empty with a reason when unavailable.
      'time_to_observed_high_ms',
      'time_to_observed_high_status',
      'time_to_observed_high_reason',
      'lowest_price',
      'lowest_time_utc',
      'lowest_trade_id',
      'lowest_return_pct',
      'extremes_order',
      'low_before_highest',
      'low_before_highest_time_utc',
      'extremes_proven',
      'minutes_expected',
      'minutes_present',
      'minutes_traded',
      'minutes_missing',
      'gaps',
      'data_through_utc',
      'last_source_fetch_utc',
      'last_fetch_attempt_utc',
      'last_fetch_error',
      'retry_until_utc',
      'spot_futures_class',
      'spot_status',
      'spot_trading',
      'futures_listing_evidence',
      'flags',
      'status',
      'provisional',
      'reasons',
      'coin_events',
      'overlapping_events',
      'last_recomputed_utc',
      'finalized_at_utc',
      'rules_version',
      'result_version',
      'data_label',
      // The Futures side: its own rules, contract and values (never Spot data).
      ...FUTURES_CSV_HEADER,
      ...CONTEXT_CSV_HEADER,
    ];
    // CSV cell: formula-like text is defused with a leading quote; numbers (also negative) stay as they are.
    const cell = (v: unknown) => {
      let t = v === null || v === undefined ? '' : String(v);
      if (/^[=+@\t\r]/.test(t) || (t.startsWith('-') && !/^-\d+(\.\d+)?$/.test(t))) t = `'${t}`;
      return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
    };
    const lines = [header.join(',')];
    let offset = 0;
    for (;;) {
      const page = await this.list({ ...q, limit: 500, offset });
      for (const r of page.rows)
        lines.push(
          [
            r.id,
            r.eventId,
            r.cmcId,
            r.symbol,
            r.name,
            r.stars,
            r.points,
            r.crawlAt,
            r.cmcQuoteAt,
            r.cmcPriceUsd,
            r.window?.start,
            r.window?.end,
            r.window?.source,
            r.window?.afterCrawlMs,
            r.window?.uncertain,
            PRICE_SOURCE,
            r.pair.symbol,
            r.pair.quote,
            r.pair.mapping,
            r.reference.status,
            r.reference.tradeId,
            r.reference.at,
            r.reference.price,
            r.reference.qty,
            r.reference.delayMs,
            r.reference.delayed,
            r.highest?.price,
            r.highest?.at,
            r.highest?.tradeId,
            r.highest?.pct,
            r.timeToHigh.ms,
            r.timeToHigh.status,
            r.timeToHigh.reason,
            r.lowest?.price,
            r.lowest?.at,
            r.lowest?.tradeId,
            r.lowest?.pct,
            r.order,
            r.lowBeforeHighest?.price,
            r.lowBeforeHighest?.at,
            r.extremesProven,
            r.coverage.minutesExpected,
            r.coverage.minutesPresent,
            r.coverage.minutesTraded,
            r.coverage.minutesMissing,
            r.coverage.gaps
              .map((g) => `${g.from}/${g.to}:${g.state}${g.detail ? `(${g.detail})` : ''}`)
              .join(' '),
            r.freshness.dataThrough,
            r.freshness.lastSourceFetchAt,
            r.freshness.lastFetchAttemptAt,
            r.freshness.lastFetchError,
            r.freshness.retryUntil,
            r.eligibilityLabel,
            r.spot,
            r.spotTrading,
            r.futures,
            r.flags.join(' '),
            r.status,
            r.provisional,
            r.reasons.join(' '),
            r.coinEvents,
            r.overlapping,
            r.freshness.lastRecomputedAt,
            r.finalizedAt,
            r.rulesVersion,
            r.resultVersion,
            r.isLive ? 'LIVE' : 'SYNTHETIC',
            ...futuresCells(r.futuresSampled),
            ...contextCells(r),
          ]
            .map(cell)
            .join(','),
        );
      offset += page.rows.length;
      if (!page.rows.length || offset >= page.total) break;
    }
    return `${lines.join('\n')}\n`;
  }

  /**
   * The Excel export's sheet rows (docs § 8e) from ONE read-only snapshot: the page's own row read
   * (`select` / `toRow`), the Futures 1-minute candle range by the Chart view's rule, then market and
   * status group per sheet row. Event filters: CMC id, stars and the window start (`observation_start`)
   * within Asia/Tehran calendar dates. Nothing is written; no page size applies.
   */
  async exportRows(f: ObservationExportFilter, now: Date = new Date()): Promise<ExportRow[]> {
    return this.db.transaction('REPEATABLE READ', async (m) => {
      await m.query('SET TRANSACTION READ ONLY');
      const params: unknown[] = [this.providerId];
      const parts = ['o.provider_id = $1'];
      const add = (sql: string, v: unknown) => {
        params.push(v);
        parts.push(sql.replaceAll('?', `$${params.length}`));
      };
      if (f.cmcId) add('e.cmc_id = ?', f.cmcId);
      if (f.stars) add('e.star_count = ?', f.stars);
      const { fromAt, toAt } = tehranDateRange(f.from, f.to);
      if (fromAt) add('o.observation_start >= ?', fromAt);
      if (toAt) add('o.observation_start < ?', toAt);
      const raw = (await m.query(
        this.select(parts.join(' AND '), 'ORDER BY o.observation_start DESC NULLS LAST, o.id'),
        params,
      )) as RawRow[];
      const obs = raw.map((r) => this.toRow(r));
      const candles =
        f.market === 'spot' ? new Map<string, MinuteRange>() : await this.exportCandles(obs, m);
      const rows = obs.flatMap((r) => exportRowsOf(r, candles.get(r.id) ?? null, now.getTime()));
      return sortExportRows(filterExportRows(rows, f));
    });
  }

  /**
   * The minute-level range of each observation's Futures 1-minute candles, read as the Chart view
   * reads it (`PricePathService.candleView`): only observed-quote rows with a mapped contract and a
   * proven window, through the contract's sync record, against the first observed quote. Bars are
   * loaded once per contract.
   */
  private async exportCandles(
    obs: readonly ObservationRow[],
    m: Pick<DataSource, 'query'>,
  ): Promise<Map<string, MinuteRange>> {
    const byContract = new Map<string, ObservationRow[]>();
    for (const r of obs) {
      const f = r.futuresSampled;
      if (
        !r.window ||
        !f ||
        f.method !== 'OBSERVED_QUOTE' ||
        ['NO_CONTRACT', 'MAPPING_AMBIGUOUS', 'MAPPING_UNKNOWN'].includes(f.status) ||
        f.mapping !== 'OK' ||
        !f.contract
      )
        continue;
      byContract.set(f.contract, [...(byContract.get(f.contract) ?? []), r]);
    }
    const out = new Map<string, MinuteRange>();
    if (!byContract.size) return out;
    const syncs = (await m.query(
      `SELECT contract, from_minute, synced_until FROM lbank_futures_candle_sync WHERE contract = ANY($1)`,
      [[...byContract.keys()]],
    )) as Array<{ contract: string; from_minute: Date | null; synced_until: Date | null }>;
    const sync = new Map<string, { fromMs: number; untilMs: number }>();
    for (const x of syncs)
      if (x.from_minute && x.synced_until)
        sync.set(x.contract, {
          fromMs: x.from_minute.getTime(),
          untilMs: x.synced_until.getTime(),
        });
    const MIN = 60_000;
    for (const [contract, rows] of byContract) {
      const reads: Array<{ r: ObservationRow; startMs: number; endMs: number; through: number }> =
        [];
      for (const r of rows) {
        const startMs = Date.parse(r.window!.start);
        const through = candleReadThrough(sync.get(contract) ?? null, startMs);
        if (through !== null) reads.push({ r, startMs, endMs: Date.parse(r.window!.end), through });
      }
      if (!reads.length) continue;
      // The union of what the windows read: [first whole minute, min(end minute, read-through)).
      let from = Infinity;
      let to = -Infinity;
      for (const x of reads) {
        const first = Math.ceil(x.startMs / MIN) * MIN;
        const until = Math.min(Math.floor(x.endMs / MIN) * MIN, Math.floor(x.through / MIN) * MIN);
        from = Math.min(from, first);
        to = Math.max(to, first, until);
      }
      const bars = await this.futuresCandles.load(contract, from, to, m);
      for (const x of reads)
        out.set(
          x.r.id,
          minuteRange({
            window: { startMs: x.startMs, endMs: x.endMs },
            referencePrice: x.r.futuresSampled!.quote?.price ?? null,
            bars,
            throughMs: x.through,
          }),
        );
    }
    return out;
  }

  /**
   * Coins with at least one observation whose symbol or name contains `search` (or whose CMC id it
   * is): one entry per CMC id with its latest symbol and name, for the export dialog's coin choice.
   */
  async exportCoins(
    search: string,
  ): Promise<Array<{ cmcId: number; symbol: string; name: string; events: number }>> {
    const s = search.trim();
    const id = /^\d{1,9}$/.test(s) ? Number(s) : null;
    const rows = (await this.db.query(
      `SELECT e.cmc_id, (array_agg(e.symbol ORDER BY o.t0 DESC))[1] AS symbol,
              (array_agg(e.name ORDER BY o.t0 DESC))[1] AS name, count(*)::int AS events
         FROM lbank_observation o JOIN lbank_obs_event e ON e.id = o.event_id
        WHERE o.provider_id = $1 AND (e.symbol ILIKE $2 OR e.name ILIKE $2 OR e.cmc_id = $3)
        GROUP BY e.cmc_id
        ORDER BY bool_or(upper(e.symbol) = upper($4)) DESC, count(*) DESC, e.cmc_id
        LIMIT 25`,
      [this.providerId, `%${s.replace(/[%_\\]/g, '\\$&')}%`, id, s],
    )) as Array<{ cmc_id: number; symbol: string; name: string; events: number }>;
    return rows.map((r) => ({ cmcId: r.cmc_id, symbol: r.symbol, name: r.name, events: r.events }));
  }

  /**
   * Overview ranking (docs § 8d): one venue's events by that venue's highest return vs its own
   * reference, over every candidate of the lookback and stars filters (`rankTopRises` decides what
   * ranks and in which order); the full rows of the top `limit` only. The other venue's values are
   * in the rows (Details and Chart need them) but never decide this venue's order or eligibility.
   */
  async topRises(q: {
    venue: TopRiseVenue;
    status: TopRiseStatusFilter;
    since: TopRiseLookback;
    stars?: number;
    limit: number;
    now?: Date;
  }): Promise<{
    venue: TopRiseVenue;
    status: TopRiseStatusFilter;
    since: TopRiseLookback;
    stars: number | null;
    /** The lookback's lower bound on the window start (UTC); null = all. */
    sinceAt: string | null;
    asOf: string;
    rulesVersion: string;
    ranked: number;
    byPhase: TopRiseRanking['byPhase'];
    notRanked: Record<string, number>;
    rows: ObservationRow[];
  }> {
    const now = q.now ?? new Date();
    const { sinceAt, candidates } = await this.topRiseCandidates(q.venue, q.since, q.stars, now);
    const rank = rankTopRises(q.venue, candidates, q.status, q.limit);
    const rows = await this.rowsInOrder(rank.ids);
    return {
      venue: q.venue,
      status: q.status,
      since: q.since,
      stars: q.stars ?? null,
      sinceAt: isoOf(sinceAt),
      asOf: now.toISOString(),
      rulesVersion: q.venue === 'spot' ? OBSERVATION_RULES_VERSION : FUTURES_QUOTE_RULES_VERSION,
      ranked: rank.ranked,
      byPhase: rank.byPhase,
      notRanked: rank.notRanked,
      rows,
    };
  }

  /**
   * Every candidate of one venue under the lookback and stars filters (and, for a coin's history,
   * one CMC id): the light columns the ranking rules need, one query, no page. The window-start
   * lookback is measured back from `now`; a row without a proven start is outside every bounded
   * lookback (it is counted under "all").
   */
  private async topRiseCandidates(
    venue: TopRiseVenue,
    since: TopRiseLookback,
    stars: number | undefined,
    now: Date,
    cmcId?: number,
  ): Promise<{ sinceAt: Date | null; candidates: TopRiseCoinCandidate[] }> {
    const params: unknown[] = [this.providerId];
    const parts = ['o.provider_id = $1'];
    if (stars) {
      params.push(stars);
      parts.push(`e.star_count = $${params.length}`);
    }
    const sinceAt = since === 'all' ? null : new Date(now.getTime() - LOOKBACK_MS[since]);
    if (sinceAt) {
      params.push(sinceAt);
      parts.push(`o.observation_start >= $${params.length}`);
    }
    if (cmcId !== undefined) {
      params.push(cmcId);
      parts.push(`e.cmc_id = $${params.length}`);
    }
    const raw = (await this.db.query(
      `SELECT o.id, e.cmc_id, o.observation_start, o.status, o.reference_status,
              o.reference_price IS NOT NULL AS ref_price, o.highest_return_pct::text AS high,
              f.rules_version AS f_rules, f.status AS f_status,
              f.reference_price IS NOT NULL AS f_ref, f.highest_return_pct::text AS f_high
         FROM lbank_observation o JOIN lbank_obs_event e ON e.id = o.event_id
         LEFT JOIN lbank_futures_observation f ON f.observation_id = o.id
        WHERE ${parts.join(' AND ')}`,
      params,
    )) as Array<{
      id: string;
      cmc_id: number;
      observation_start: Date | null;
      status: string;
      reference_status: string;
      ref_price: boolean;
      high: string | null;
      f_rules: string | null;
      f_status: string | null;
      f_ref: boolean | null;
      f_high: string | null;
    }>;
    const candidates: TopRiseCoinCandidate[] = raw.map((r) =>
      venue === 'spot'
        ? {
            id: r.id,
            cmcId: Number(r.cmc_id),
            startMs: r.observation_start?.getTime() ?? null,
            status: r.status,
            referenceOk: r.reference_status === 'VERIFIED' && r.ref_price,
            highestPct: r.high,
          }
        : {
            id: r.id,
            cmcId: Number(r.cmc_id),
            startMs: r.observation_start?.getTime() ?? null,
            status: r.f_status,
            rulesVersion: r.f_rules,
            referenceOk: r.f_ref === true,
            highestPct: r.f_high,
          },
    );
    return { sinceAt, candidates };
  }

  /** Full rows of these observations, in the given order (one query). */
  private async rowsInOrder(ids: readonly string[]): Promise<ObservationRow[]> {
    if (!ids.length) return [];
    const rows = (await this.db.query(this.select('o.id = ANY($1::uuid[])', ''), [
      ids,
    ])) as RawRow[];
    const byId = new Map(rows.map((r) => [r.id, this.toRow(r)]));
    return ids.map((id) => byId.get(id)).filter((r): r is ObservationRow => !!r);
  }

  /**
   * Overview "Unique coins" (docs § 8d, Task 5.1): one row per CMC id, the representative being the
   * coin's best rank-eligible event of the venue (`rankTopRiseCoins`: filter → group → representative
   * → rank → limit, over every candidate). Each coin carries its representative's full row only: every
   * shown value is that one event's. `asOf` fixes the lookback bound so the coin's history request
   * reads the same population.
   */
  async topRiseCoins(q: {
    venue: TopRiseVenue;
    status: TopRiseStatusFilter;
    since: TopRiseLookback;
    stars?: number;
    limit: number;
    now?: Date;
  }): Promise<{
    venue: TopRiseVenue;
    status: TopRiseStatusFilter;
    since: TopRiseLookback;
    stars: number | null;
    sinceAt: string | null;
    asOf: string;
    rulesVersion: string;
    counts: TopRiseCoinRanking['counts'];
    notRanked: Record<string, number>;
    coins: Array<{
      rank: number;
      cmcId: number;
      symbol: string;
      name: string;
      /** Distinct matching events of this CMC id (all of them, ranked or not). */
      signals: number;
      rankEligible: number;
      representativeId: string;
      representative: ObservationRow;
    }>;
  }> {
    const now = q.now ?? new Date();
    const { sinceAt, candidates } = await this.topRiseCandidates(q.venue, q.since, q.stars, now);
    const rank = rankTopRiseCoins(q.venue, candidates, q.status, q.limit);
    const rows = await this.rowsInOrder(rank.coins.map((c) => c.representativeId));
    const byId = new Map(rows.map((r) => [r.id, r]));
    return {
      venue: q.venue,
      status: q.status,
      since: q.since,
      stars: q.stars ?? null,
      sinceAt: isoOf(sinceAt),
      asOf: now.toISOString(),
      rulesVersion: q.venue === 'spot' ? OBSERVATION_RULES_VERSION : FUTURES_QUOTE_RULES_VERSION,
      counts: rank.counts,
      notRanked: rank.notRanked,
      coins: rank.coins.flatMap((c, i) => {
        const r = byId.get(c.representativeId);
        // The representative's own row; its CMC id is the group's by construction.
        return r && r.cmcId === c.cmcId
          ? [
              {
                rank: i + 1,
                cmcId: c.cmcId,
                symbol: r.symbol,
                name: r.name,
                signals: c.matching,
                rankEligible: c.rankEligible,
                representativeId: c.representativeId,
                representative: r,
              },
            ]
          : [];
      }),
    };
  }

  /**
   * One coin's matching events for the Overview's "View N signals" (docs § 8d): the same venue and
   * filters as `topRiseCoins`, with its `asOf` so the lookback bound is the same, every event (never
   * truncated), rank-eligible first in ranking order, then the unrankable ones with their reason.
   */
  async topRiseHistory(q: {
    venue: TopRiseVenue;
    status: TopRiseStatusFilter;
    since: TopRiseLookback;
    stars?: number;
    cmcId: number;
    asOf?: Date;
  }): Promise<{
    venue: TopRiseVenue;
    status: TopRiseStatusFilter;
    since: TopRiseLookback;
    stars: number | null;
    cmcId: number;
    sinceAt: string | null;
    asOf: string;
    total: number;
    rankEligible: number;
    representativeId: string | null;
    events: Array<{ rankable: boolean; reason: string | null; row: ObservationRow }>;
  }> {
    const now = q.asOf ?? new Date();
    const { sinceAt, candidates } = await this.topRiseCandidates(
      q.venue,
      q.since,
      q.stars,
      now,
      q.cmcId,
    );
    const h = topRiseHistory(q.venue, candidates, q.status);
    const rows = await this.rowsInOrder(h.items.map((i) => i.id));
    const byId = new Map(rows.map((r) => [r.id, r]));
    const events = h.items.flatMap((i) => {
      const row = byId.get(i.id);
      return row ? [{ rankable: i.rankable, reason: i.reason, row }] : [];
    });
    return {
      venue: q.venue,
      status: q.status,
      since: q.since,
      stars: q.stars ?? null,
      cmcId: q.cmcId,
      sinceAt: isoOf(sinceAt),
      asOf: now.toISOString(),
      total: events.length,
      rankEligible: events.filter((e) => e.rankable).length,
      representativeId: h.representativeId,
      events,
    };
  }

  /**
   * Overview attention checks: each a count with its own stored definition (no combined score).
   * Spot: open windows with coverage gaps so far, ACTIVE rows still waiting for trade checks
   * (`VERIFICATION_PENDING`), pairs of open observations whose last LBank fetch failed or is
   * unsupported (the summary's definitions). Futures: the last minute request's outcome.
   */
  async attention(): Promise<{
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
  }> {
    const now = new Date();
    const [s] = (await this.db.query(
      `SELECT count(*) FILTER (WHERE o.status = 'ACTIVE' AND o.observation_end > $2)::int AS open,
              count(*) FILTER (WHERE o.status = 'ACTIVE' AND jsonb_array_length(o.gaps) > 0)::int AS gaps,
              count(*) FILTER (WHERE o.status = 'ACTIVE' AND 'VERIFICATION_PENDING' = ANY (o.reasons))::int AS awaiting,
              (SELECT count(*)::int FROM lbank_spot_pair p
                WHERE p.last_fetch_status IN ('error', 'unsupported')
                  AND EXISTS (SELECT 1 FROM lbank_observation o2 WHERE o2.pair_id = p.id AND o2.finalized_at IS NULL)) AS errors,
              (SELECT count(*)::int FROM lbank_futures_observation f
                WHERE f.provider_id = $1 AND f.finalized_at IS NULL AND f.rules_version = $3
                  AND f.mapping_status = 'OK') AS f_open,
              (SELECT row_to_json(p) FROM (SELECT fetched_at, ok FROM lbank_futures_poll
                ORDER BY fetched_at DESC LIMIT 1) p) AS last_poll
         FROM lbank_observation o WHERE o.provider_id = $1`,
      [this.providerId, now, FUTURES_QUOTE_RULES_VERSION],
    )) as [
      {
        open: number;
        gaps: number;
        awaiting: number;
        errors: number;
        f_open: number;
        last_poll: { fetched_at: string; ok: boolean } | null;
      },
    ];
    return {
      asOf: now.toISOString(),
      spot: {
        openWindows: s.open,
        activeWithGaps: s.gaps,
        awaitingVerification: s.awaiting,
        pairsWithFetchErrors: s.errors,
      },
      futures: {
        openObservedRows: s.f_open,
        lastPoll: s.last_poll
          ? { fetchedAt: new Date(s.last_poll.fetched_at).toISOString(), ok: s.last_poll.ok }
          : null,
      },
    };
  }

  async runs(limit = 20) {
    const rows = await this.db
      .getRepository(ObsRun)
      .find({ where: { providerId: this.providerId }, order: { startedAt: 'DESC' }, take: limit });
    return rows.map((r) => {
      const c = (r.counts ?? {}) as {
        fetchedNewData?: boolean;
        pairs?: { stored?: number; requests?: number };
        trades?: { minutesChecked?: number; requests?: number };
      };
      return {
        id: r.id,
        trigger: r.trigger,
        status: r.status,
        startedAt: r.startedAt.toISOString(),
        finishedAt: isoOf(r.finishedAt),
        fetchedNewData: c.fetchedNewData ?? null,
        candlesStored: c.pairs?.stored ?? null,
        tradeMinutesChecked: c.trades?.minutesChecked ?? null,
        notes: r.notes,
        error: r.error,
      };
    });
  }

  /**
   * Routing check after the cutover: every published queue row at or after it is an observation
   * event, ignored as a duplicate key, or rejected with reasons; no event is missing its
   * observation; no legacy event was created at or after the cutover; and every observation of the
   * current rules has a proven start no earlier than its crawl time.
   */
  async routingCheck(): Promise<{
    cutover: CutoverStatus;
    batchesAfterCutover: number;
    batchesWithoutIntake: Array<{ batchId: string; slotTime: string; queueStatus: string | null }>;
    intakeRowsUnaccounted: number;
    eventsWithoutObservation: number;
    legacyEventsAfterCutover: number;
    observationEventsBeforeCutover: number;
    duplicateKeysAcrossTrackers: number;
    observationsWithoutStart: number;
    /** Batches whose observations an operator deleted (M021): accounted for, never reopened. */
    deletedBatches: number;
    ok: boolean;
  }> {
    const cutover = await this.cutover.status(this.providerId, new Date());
    const p = [this.providerId];
    const at = cutover.cutoverAt;
    const one = async (sql: string, params: unknown[]) =>
      Number(((await this.db.query(sql, params)) as Array<{ n: string }>)[0]?.n ?? 0);
    const batches = at
      ? ((await this.db.query(
          `SELECT b.id, b.slot_time, r.queue_status FROM crawl_batch b LEFT JOIN scan_run r ON r.batch_id = b.id
            WHERE b.provider_id = $1 AND b.crawled_at >= $2 AND r.status = 'succeeded'`,
          [this.providerId, at],
        )) as Array<{ id: string; slot_time: Date; queue_status: string | null }>)
      : [];
    const intakeBatches = new Set(
      (
        (await this.db.query(
          `SELECT DISTINCT batch_id FROM lbank_obs_intake_run WHERE provider_id = $1
           UNION SELECT d.batch_id FROM lbank_obs_deleted_batch d
             JOIN lbank_obs_cohort_deletion c ON c.id = d.deletion_id WHERE c.provider_id = $1`,
          p,
        )) as Array<{ batch_id: string }>
      ).map((r) => r.batch_id),
    );
    const deletedBatches = await one(
      `SELECT count(*) AS n FROM lbank_obs_deleted_batch d JOIN lbank_obs_cohort_deletion c ON c.id = d.deletion_id
        WHERE c.provider_id = $1`,
      p,
    );
    // Hourly runs record the intake; reprocessing never does (like the legacy trigger, F3).
    const without = batches
      .filter((b) => !intakeBatches.has(b.id) && b.queue_status === 'PUBLISHED')
      .map((b) => ({
        batchId: b.id,
        slotTime: b.slot_time.toISOString(),
        queueStatus: b.queue_status,
      }));
    const unaccounted = await one(
      `SELECT count(*) AS n FROM lbank_obs_intake_run WHERE provider_id = $1 AND queue_rows <> created + ignored + rejected`,
      p,
    );
    const orphans = await one(
      `SELECT count(*) AS n FROM lbank_obs_event e LEFT JOIN lbank_observation o ON o.event_id = e.id WHERE e.provider_id = $1 AND o.id IS NULL`,
      p,
    );
    const legacyAfter = at
      ? await one(
          `SELECT count(*) AS n FROM forward_event WHERE provider_id = $1 AND detected_at >= $2`,
          [this.providerId, at],
        )
      : 0;
    const newBefore = at
      ? await one(
          `SELECT count(*) AS n FROM lbank_obs_event WHERE provider_id = $1 AND detected_at < $2`,
          [this.providerId, at],
        )
      : 0;
    const dupKeys = await one(
      `SELECT count(*) AS n FROM lbank_obs_event n JOIN forward_event f
         ON f.provider_id = n.provider_id AND f.cmc_id = n.cmc_id AND f.detected_utc_date = n.detected_utc_date AND f.star_count = n.star_count
        WHERE n.provider_id = $1`,
      p,
    );
    const withoutStart = await one(
      `SELECT count(*) AS n FROM lbank_observation WHERE provider_id = $1 AND rules_version = $2 AND observation_start IS NULL AND finalized_at IS NULL AND mapping_status = 'OK'`,
      [this.providerId, OBSERVATION_RULES_VERSION],
    );
    return {
      cutover,
      batchesAfterCutover: batches.length,
      batchesWithoutIntake: without,
      intakeRowsUnaccounted: unaccounted,
      eventsWithoutObservation: orphans,
      legacyEventsAfterCutover: legacyAfter,
      observationEventsBeforeCutover: newBefore,
      duplicateKeysAcrossTrackers: dupKeys,
      observationsWithoutStart: withoutStart,
      deletedBatches,
      ok: !without.length && !unaccounted && !orphans && !legacyAfter && !newBefore && !dupKeys,
    };
  }
}

const statsJson = (s: Stats) => ({
  n: s.n,
  mean: s.mean?.toFixed() ?? null,
  median: s.median?.toFixed() ?? null,
  p25: s.p25?.toFixed() ?? null,
  p75: s.p75?.toFixed() ?? null,
  min: s.min?.toFixed() ?? null,
  max: s.max?.toFixed() ?? null,
});

export function serializeSummary(s: ObservationSummary) {
  return {
    ...s,
    final: {
      ...s.final,
      highest: statsJson(s.final.highest),
      lowest: statsJson(s.final.lowest),
      byStars: s.final.byStars.map((g) => ({
        ...g,
        highest: statsJson(g.highest),
        lowest: statsJson(g.lowest),
      })),
      byEligibility: s.final.byEligibility.map((g) => ({
        ...g,
        label: ELIGIBILITY_LABEL[g.key as EligibilityClass],
        highest: statsJson(g.highest),
        lowest: statsJson(g.lowest),
      })),
    },
  };
}
