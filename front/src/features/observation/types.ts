// API shapes of the LBank Spot Price Observation (GET /api/observations…, rules lbank-spot-obs-2).
// Prices and percentages are exact decimal strings from the server; they are formatted for display
// only. Every price is an LBank Spot trade; the CMC price is context.

export type ObsStatus =
  | 'ACTIVE'
  | 'FINAL'
  | 'PARTIAL'
  | 'DATA_UNAVAILABLE'
  | 'MAPPING_AMBIGUOUS'
  | 'ELIGIBILITY_UNKNOWN'
  | 'NO_TRADES'
  | 'UNVERIFIABLE';

export type Eligibility =
  | 'PENDING'
  | 'SPOT_AND_FUTURES'
  | 'SPOT_ONLY'
  | 'SPOT_FUTURES_UNKNOWN'
  | 'SPOT_UNAVAILABLE'
  | 'SPOT_UNKNOWN'
  | 'MAPPING_AMBIGUOUS';

export type ObsSort =
  | 'detected'
  | 'start'
  | 'stars'
  | 'points'
  | 'highest'
  | 'lowest'
  | 'referenceDelay'
  | 'coverage'
  | 'symbol'
  | 'futuresHighest'
  | 'futuresLowest';

export type FuturesStatus =
  | 'PENDING'
  | 'ACTIVE'
  | 'CLOSED'
  | 'NO_REFERENCE'
  | 'HISTORY_UNAVAILABLE'
  | 'NO_CONTRACT'
  | 'MAPPING_AMBIGUOUS'
  | 'MAPPING_UNKNOWN';

/** A Futures trade known only by its price and a time bracket (strictly after / before). */
export interface Bracketed {
  price: string;
  after: string;
  before: string;
}

/** An observed Futures quote: our request's times and the price LBank returned (no trade time). */
export interface ObservedQuote {
  price: string;
  /** Response received (the displayed delay ends here). */
  observedAt: string;
  requestQueuedAt: string | null;
  requestStartedAt: string;
  storedAt: string;
  delayMs: number;
  publicationToRequestMs: number;
  requestToResponseMs: number;
  source: 'PUBLICATION' | 'RETRY' | 'TICK' | string;
  failedAttemptsBefore: number;
  /** LBank's snapshot refresh time: NOT the time of the underlying trade. */
  lbankSnapshotAt: string | null;
  endpoint: string;
  pollId: string;
}

/** The Futures side: observed quotes (lbank-futures-quote-1) or the older turnover-bracket method. */
export interface FuturesSampled {
  rulesVersion: string;
  method: 'OBSERVED_QUOTE' | 'LEGACY_TURNOVER_BRACKET';
  status: FuturesStatus;
  provisional: boolean;
  mapping: 'PENDING' | 'OK' | 'AMBIGUOUS' | 'NONE' | 'UNKNOWN' | string;
  contract: string | null;
  reasons: string[];
  flags: string[];
  quote: ObservedQuote | null;
  /** Legacy method only. */
  reference: Bracketed | null;
  highest: {
    price: string;
    pct: string | null;
    observedAt?: string;
    after?: string;
    before?: string;
  } | null;
  lowest: {
    price: string;
    pct: string | null;
    observedAt?: string;
    after?: string;
    before?: string;
  } | null;
  /** Window start → our response receipt of the highest observed quote (unavailable: old method). */
  timeToHigh: TimeToHigh;
  postFixQuote: ObservedQuote | null;
  /** Read once after the first quote: a later book, never the book at the quote's moment. */
  book: {
    ok: boolean;
    error: string | null;
    bestBid: string | null;
    bestAsk: string | null;
    requestStartedAt: string | null;
    responseReceivedAt: string;
    /** Book response − first quote response (ms). */
    afterQuoteMs: number | null;
  } | null;
  samplesInWindow: number;
  bracketedInWindow: number;
  /** Longest interval without an observation, in `throughBasis` time. */
  maxGapMs: number;
  /** The time base of the through time and the longest gap (each method keeps its own). */
  throughBasis: TimeBasis;
  /** Observed-quote method: our latest eligible response's receipt. */
  observedThrough: string | null;
  /** Old method: LBank's snapshot refresh time of the latest folded snapshot (not a trade time). */
  lbankSnapshotThrough: string | null;
  evidenceClass: FuturesEvidenceClass;
  immediateEntry: boolean;
  lastUpdateAt: string | null;
  valuesChangedAt: string | null;
  finalizedAt: string | null;
}

export type TimeBasis = 'OUR_RESPONSE_RECEIVED' | 'LBANK_SNAPSHOT_TIME';

/**
 * Time to observed high (docs § 5a): this window's own start → the evidence of its highest price,
 * from stored instants. Spot: the highest verified trade; Futures: our response receipt of the highest
 * observed quote. Unavailable (with a reason) instead of an estimate.
 */
export interface TimeToHigh {
  status: 'AVAILABLE' | 'UNAVAILABLE';
  /** Evidence − window start (ms, ≥ 0); null when unavailable. */
  ms: number | null;
  from: string | null;
  evidenceAt: string | null;
  basis: 'SPOT_TRADE_TIME' | 'FUTURES_RESPONSE_RECEIVED';
  /** A later, higher price can still change the high and this time. */
  provisional: boolean;
  reason: string | null;
}

export type FuturesEvidenceClass =
  | 'IMMEDIATE_QUOTE'
  | 'TICK_QUOTE'
  | 'QUOTE_PENDING'
  | 'NO_QUOTE'
  | 'NO_CONTRACT'
  | 'LEGACY_BEFORE_COLLECTION'
  | 'LEGACY_FIRST_RESPONSE_RETAINED'
  | 'LEGACY_FIRST_RESPONSE_LOST'
  | 'LEGACY_UNRESOLVED';

/** The pair's latest price in the Spot price request fired at publication (indicative only). */
export interface IndicativeSpotQuote {
  price: string;
  pair: string;
  requestQueuedAt: string;
  requestStartedAt: string;
  observedAt: string;
  storedAt: string;
  delayMs: number;
  /** LBank's response time: not a trade time. */
  lbankResponseAt: string | null;
  requestId: string;
  endpoint: string;
}

/** The two publication requests side by side (initiated together, never simultaneous). */
export interface PublicationQuotes {
  futuresSource: string;
  futuresRequestStartedAt: string;
  spotRequestStartedAt: string;
  sentDifferenceMs: number;
  futuresObservedAt: string;
  spotObservedAt: string;
  receivedDifferenceMs: number;
  queuedTogether: boolean;
}

/** How far each venue's data reaches, in its own time base, and how far apart. */
export interface CoverageTimes {
  spotDataThrough: string | null;
  spotLastFetchAt: string | null;
  futuresThrough: string | null;
  futuresBasis: TimeBasis | null;
  differenceMs: number | null;
  differs: boolean;
}

export interface Gap {
  from: string;
  to: string;
  state: string;
  detail?: string;
}

export interface Extreme {
  price: string;
  at: string;
  tradeId: string;
  pct: string | null;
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
  /** t0: the hourly CMC crawl start (identity and routing only). */
  crawlAt: string;
  cmcQuoteAt: string;
  cmcPriceUsd: string;
  /** [start, end): from the proven moment the signal was usable, exactly 168 h. */
  window: {
    start: string;
    end: string;
    source: 'SCAN_COMMIT' | 'EVENT_COMMIT' | 'JOB_FIRST_SEEN' | string;
    uncertain: boolean;
    afterCrawlMs: number;
  } | null;
  pair: { symbol: string | null; quote: string | null; mapping: string };
  eligibility: Eligibility;
  eligibilityLabel: string;
  spot: string;
  spotTrading: string | null;
  futures: string;
  reference: {
    status: 'PENDING' | 'VERIFIED' | 'NO_TRADE' | 'UNVERIFIED' | string;
    tradeId: string | null;
    at: string | null;
    price: string | null;
    qty: string | null;
    delayMs: number | null;
    delayed: boolean | null;
  };
  highest: Extreme | null;
  /** Window start → the highest verified Spot trade. */
  timeToHigh: TimeToHigh;
  lowest: Extreme | null;
  lowBeforeHighest: { price: string; at: string; tradeId: string | null } | null;
  order: 'HIGH_FIRST' | 'LOW_FIRST' | 'SAME_MS' | null;
  extremesProven: boolean;
  coverage: {
    minutesExpected: number | null;
    minutesPresent: number;
    minutesTraded: number;
    minutesMissing: number;
    complete: boolean;
    gaps: Gap[];
  };
  freshness: {
    dataThrough: string | null;
    lastSourceFetchAt: string | null;
    lastFetchAttemptAt: string | null;
    lastFetchError: string | null;
    retryUntil: string | null;
    lastRecomputedAt: string | null;
  };
  flags: string[];
  status: ObsStatus;
  provisional: boolean;
  reasons: string[];
  finalizedAt: string | null;
  rulesVersion: string;
  resultVersion: number;
  coinEvents: number;
  overlapping: number;
  isLive: boolean;
  /** Futures listing evidence is `futures`; the Futures result is this. */
  futuresSampled: FuturesSampled | null;
  /** Indicative Spot quote at publication: never the Spot reference, a return or an extreme. */
  spotIndicative: IndicativeSpotQuote | null;
  publicationQuotes: PublicationQuotes | null;
  coverageTimes: CoverageTimes;
}

export interface Timeline {
  crawlAt: string;
  pipelineRunId: string | null;
  pipelineStages: Array<{
    stage: string;
    status: string;
    startedAt: string;
    finishedAt: string | null;
    durationMs: number | null;
    attempts: number;
  }>;
  publishedAt: string | null;
  eventCommittedAt: string | null;
  startMinuteReadableAt: string | null;
  referenceTradeAt: string | null;
  marketDelayMs: number | null;
  referenceCheck: {
    minute: string;
    status: string;
    firstCheckedAt: string;
    checkedAt: string;
    attempts: number;
    stampedWithRunStart: boolean;
    run: { id: string; trigger: string; startedAt: string; finishedAt: string | null } | null;
  } | null;
  processingDelayMs: number | null;
}

export interface PublicationRequest {
  requestId: string;
  queuedAt: string | null;
  startedAt: string | null;
  receivedAt: string | null;
  storedAt: string | null;
  ok: boolean;
  error: string | null;
}

/** GET /api/observations/:id */
export interface ObservationDetail extends ObservationRow {
  displayedRulesVersion: string;
  /** Every request fired for this event's publication, both venues, with their real times. */
  publicationRequests: {
    futures: Array<PublicationRequest & { trigger: string; attempt: number }>;
    spot: Array<
      PublicationRequest & {
        endpoint: string;
        lbankResponseAt: string | null;
        pairs: number;
        failedAttempts: Array<{ sentAt: string | null; failedAt: string; message: string }>;
      }
    >;
  };
  event: {
    detectedUtcDate: string;
    crawlAt: string;
    cmcQuoteAt: string;
    sourceBatchId: string;
    slotTime: string;
    createdAt: string;
    rank: number | null;
    rulesetVersion: string;
  };
  timeline: Timeline;
  futuresAudit: {
    failedAttempts?: Array<{
      requestId: string;
      trigger: string;
      attempt: number;
      requestStartedAt: string | null;
      failedAt: string;
      error: string | null;
    }>;
    legacyReplay?: {
      firstEligibleRequestId: string;
      firstEligibleRequestStartedAt: string | null;
      firstEligibleRequestSentNotBefore: string;
      firstEligibleResponseAt: string;
      contractRowRetained: boolean;
      retainedPrice: string | null;
      correctedReferenceEstablished: boolean;
      reconstructedDelayMs: number | null;
      note: string;
    } | null;
  } | null;
  futuresEvidence: {
    priceSource: string;
    mappingEvidence: Record<string, unknown>;
    fold: Record<string, unknown>;
    createdAt: string;
    lastSample: Record<string, unknown> | null;
  } | null;
  actionableEvidence: Record<string, unknown> | null;
  referenceEvidence: Record<string, unknown> | null;
  extremesEvidence: Record<string, ExtremeEvidence | null> | null;
  flagsEvidence: Record<string, unknown> | null;
  evidenceSha256: string | null;
  mappingEvidence: Record<string, unknown> | null;
  eligibilityEvidence: Record<string, unknown> | null;
  pairState: Record<string, unknown> | null;
  legacyV1: Record<string, unknown> | null;
  rulesChanges: Array<{
    from: string;
    to: string;
    fromStatus: string;
    fromResultVersion: number;
    fromFinalizedAt: string | null;
    changedAt: string;
    reason: string;
  }>;
  results: Array<{
    version: number;
    status: string;
    rulesVersion: string;
    highestReturnPct: string | null;
    lowestReturnPct: string | null;
    referencePrice: string | null;
    observationStart: string | null;
    flags: string[];
    v1MaxRisePct: string | null;
    v1MaxDropPct: string | null;
    evidenceSha256: string | null;
    computedAt: string;
    reasons: string[];
  }>;
}

export interface ExtremeEvidence {
  best: { id: string; time: string; price: string; qty: string } | null;
  minute: string | null;
  proven: boolean;
  checked: Array<{ minute: string; candle: string; traded: string | null; check: string }>;
  blocking: Array<{ from: string; to: string; kind: string; state: string }>;
}

/** GET /api/observations/:id/overlaps */
export interface ObservationOverlaps {
  observation: ObservationRow;
  coin: { cmcId: number; events: number };
  overlaps: (ObservationRow & {
    relation: 'same_utc_day' | 'earlier' | 'later';
    overlapStart: string;
    overlapEnd: string;
    overlapHours: string;
  })[];
}

/** One later published signal of the same coin inside a window (docs § 8b). */
export interface SubsequentSignal {
  observationId: string;
  eventId: string;
  cmcId: number;
  stars: number;
  /** Its actionable publication (its own window start), exact UTC with microseconds. */
  publishedAt: string;
  sinceBaseStartMs: number;
  /** Delays (ms) from stored instants only; null when an instant is not stored. */
  times: {
    spotReferenceTradeDelayMs: number | null;
    futuresRequestDelayMs: number | null;
    futuresResponseDelayMs: number | null;
    futuresStorageDelayMs: number | null;
  };
  /** The event's own observation row. */
  row: ObservationRow;
}

/** GET /api/observations/:id/subsequent */
export interface SubsequentSignals {
  base: {
    observationId: string;
    eventId: string;
    cmcId: number;
    symbol: string;
    window: { start: string; end: string } | null;
  };
  signals: SubsequentSignal[];
  unplaced: Array<{ observationId: string; stars: number; crawlAt: string }>;
}

/** GET /api/storage (health:read) */
export interface StorageReport {
  measuredAt: string;
  databaseBytes: number;
  tables: {
    name: string;
    totalBytes: number;
    tableBytes: number;
    indexBytes: number;
    rowsEstimate: number | null;
  }[];
  retention: { detailDays: number; snapshotDays: number; candleDays: number };
}

export interface ObservationPage {
  rows: ObservationRow[];
  total: number;
}

export interface StatsJson {
  n: number;
  mean: string | null;
  median: string | null;
  p25: string | null;
  p75: string | null;
  min: string | null;
  max: string | null;
}

export interface Count {
  events: number;
  coins: number;
}

export interface ObservationSummary {
  priceSource: string;
  rulesVersion: string;
  windowHours: number;
  retryHours: number;
  cutover: {
    providerId: string;
    cutoverAt: string | null;
    setAt: string | null;
    setBy: string | null;
    note: string | null;
    passed: boolean;
  };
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
    oldestOpenDataThrough: string | null;
    oldestOpenLagMs: number | null;
    lastSourceFetchAt: string | null;
    pairsWithFetchErrors: number;
    observationsAwaitingVerification: number;
  };
  summary: {
    rulesVersion: string;
    total: Count;
    byStatus: Record<ObsStatus, Count>;
    byEligibility: Record<Eligibility, Count>;
    final: Count & {
      highest: StatsJson;
      lowest: StatsJson;
      byStars: Array<Count & { key: string; highest: StatsJson; lowest: StatsJson }>;
      byEligibility: Array<
        Count & { key: string; label: string; highest: StatsJson; lowest: StatsJson }
      >;
      flagged: { singleTrade: Count; delayedReference: Count };
    };
    provisional: Count;
    partial: Count;
    noTrades: Count;
    unverifiable: Count;
    unmeasured: Count;
    correlation: {
      coinsWithSeveralEvents: number;
      eventsOfThoseCoins: number;
      overlappingPairs: number;
    };
  };
  futures: {
    rulesVersion: string;
    priceSource: string;
    byStatus: Partial<Record<FuturesStatus, number>>;
    byMethod: {
      OBSERVED_QUOTE: Partial<Record<FuturesStatus, number>>;
      LEGACY_TURNOVER_BRACKET: Partial<Record<FuturesStatus, number>>;
    };
    lastPoll: {
      fetchedAt: string;
      serverAt: string | null;
      ok: boolean;
      error: string | null;
    } | null;
    /** Old and new methods apart: only IMMEDIATE_QUOTE is an immediate Futures entry. */
    byEvidence: Record<FuturesEvidenceClass, number>;
    immediateEntries: number;
    freshness: {
      openObservedRows: number;
      oldestOpenObservedThrough: string | null;
      latestObservedThrough: string | null;
      lastValuesChangeAt: string | null;
    };
  };
  deletions: ObservationDeletion[];
}

/** Operator-approved deletions of earlier cohorts: removed from every count. */
export interface ObservationDeletion {
  id: string;
  throughBatchId: string;
  throughCrawledAt: string;
  deletedAt: string;
  batches: number;
  events: number;
  reason: string;
}

/** GET /api/observations/version: cheap change tokens, polled every 15 s. */
export interface ObservationVersion {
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
    lastCandleStoredAt?: string | null;
    oldestOpenObservedThrough: string | null;
    lastPoll: { fetchedAt: string; ok: boolean } | null;
  };
  spot: {
    lastValuesChangeAt: string | null;
    /** Exclusive end of the fetched, closed one-minute candles (oldest / newest open window). */
    oldestOpenDataThrough: string | null;
    newestOpenDataThrough: string | null;
    /** The last Spot run (minute cycle or sweep) and what it did. */
    lastCycle: {
      trigger: string;
      startedAt: string;
      finishedAt: string | null;
      /** Newest minute closed on the server's clock at the cycle's start (exclusive end). */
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
  /** Moves only when a displayed Spot value changes or a row is created (reload list and summary). */
  spotToken: string;
  /** Moves only when a displayed Futures value or a publication quote changes (reload the rows). */
  futuresToken: string;
}

export interface LegacyStatus {
  state: 'active' | 'closing' | 'retired';
  cutoverAt: string | null;
  events: number;
  terminal: number;
  pending: number;
  pendingUntil: string | null;
  closures: { FINAL: number; INCOMPLETE: number; DATA_UNAVAILABLE: number };
  reasons: Record<string, number>;
  why: string;
}

/** A stored marker of the Chart view: exact price and instant, and the time from this window's start. */
export interface PathMarker {
  price: string;
  at: string;
  fromStartMs: number;
}

/**
 * The Spot minute line: minute i (open m0 + i min) is plotted at its end. Kinds: V = price of the
 * minute's last verified trade, C = LBank candle close (trades not read), Q = no trade (unchanged),
 * B = before the first trade after t = 0 (not drawn), M = no candle (a break).
 */
export interface SpotLine {
  m0: number;
  kinds: string;
  prices: string[];
  tradeTimes: number[];
  /**
   * LBank's 1-minute candle high and low of every V, C and Q minute (hover detail; OPEN is the
   * previous close, so they can be it; the start minute's include trades before t = 0).
   */
  highs: string[];
  lows: string[];
}

/** One retained record milestone (docs § 8c): a record when it happened, at its own price and time. */
export interface Milestone {
  type: 'HIGH' | 'LOW';
  price: string;
  /** Against the venue's own reference, rounded like the stored returns. */
  pct: string;
  at: string;
  fromStartMs: number;
  /** Spot: the LBank trade id; Futures: the poll id of the observed quote. */
  evidenceId: string;
  sameInstant: boolean;
  /** Earlier records of the same run this one replaced (each was a record when it happened). */
  superseded: number;
  firstOfRun: { price: string; at: string; evidenceId: string } | null;
}

/** Record high / low milestones of one venue: a read-time annotation, never a stored value. */
export interface MilestoneView {
  status: 'DERIVED' | 'INCOMPLETE' | 'AMBIGUOUS' | 'UNAVAILABLE';
  reason: string | null;
  basis: 'SPOT_VERIFIED_TRADES' | 'FUTURES_OBSERVED_QUOTES';
  reference: { price: string; at: string } | null;
  /** Derived over the evidence before this instant. */
  knownThrough: string | null;
  stop: {
    at: string;
    reason: 'NO_CANDLE' | 'TRADES_NOT_VERIFIED' | 'SAME_INSTANT_HIGH_AND_LOW';
    detail: string | null;
  } | null;
  milestones: Milestone[];
  latestHigh: Milestone | null;
  latestLow: Milestone | null;
  records: number;
}

export interface SpotPath {
  available: boolean;
  reason: string | null;
  pair: string | null;
  status: ObsStatus;
  final: boolean;
  rulesVersion: string;
  dataThrough: string | null;
  referenceStatus: string;
  reference: (PathMarker & { tradeId: string; delayed: boolean | null }) | null;
  highest: (PathMarker & { tradeId: string; pct: string | null }) | null;
  lowest: (PathMarker & { tradeId: string; pct: string | null }) | null;
  order: string | null;
  extremesProven: boolean;
  timeToHigh: TimeToHigh;
  timeToLow: TimeToHigh;
  drawFrom: string | null;
  drawBasis: 'REFERENCE_MINUTE' | 'FIRST_TRADED_MINUTE' | null;
  line: SpotLine | null;
  gaps: Array<{ from: number; to: number; state: string }>;
  coverage: { minutesPresent: number; minutesTraded: number; minutesMissing: number };
  /** Record milestones from verified trades only (docs § 8c). */
  milestones: MilestoneView;
}

/**
 * Futures 1-minute candles of the TRADED price (V3 kline `type: market`, docs § 13d) over the window's
 * whole minutes: minute i opens at m0 + i min; kinds T (traded), Z (no trade, a flat bar), M (no
 * stored bar); highs / lows / closes of every T and Z minute, in order.
 */
export interface CandleColumns {
  m0: number;
  kinds: string;
  highs: string[];
  lows: string[];
  closes: string[];
}

/** A minute-level extreme: a candle's high or low; only its minute is known, never the second. */
export interface MinuteExtreme {
  price: string;
  minuteMs: number;
  pct: string | null;
}

/** The highest high / lowest low of a window's whole minutes (rules `lbank-futures-candle-1`). */
export interface MinuteRange {
  rulesVersion: string;
  source: string;
  priceType: string;
  firstMinuteMs: number;
  endMinuteMs: number;
  throughMs: number;
  expected: number;
  present: number;
  missing: number;
  gaps: Array<{ from: number; to: number }>;
  traded: number;
  firstTradedMinuteMs: number | null;
  highest: MinuteExtreme | null;
  lowest: MinuteExtreme | null;
  order: 'HIGH_MINUTE_FIRST' | 'LOW_MINUTE_FIRST' | 'SAME_MINUTE' | null;
  status: 'NO_DATA' | 'RUNNING' | 'COMPLETE' | 'INCOMPLETE';
}

/** Observed quotes as columns: t = receipt − window start (ms), lag = receipt − sent, src P/R/T. */
export interface FuturesPoints {
  t: number[];
  lag: number[];
  p: string[];
  src: string;
}

export interface FuturesPath {
  available: boolean;
  reason: string | null;
  /** CANDLE_BACKFILL: a rebuilt legacy event (GET /api/legacy-observations/:id/path), no quotes. */
  method: 'OBSERVED_QUOTE' | 'LEGACY_TURNOVER_BRACKET' | 'CANDLE_BACKFILL' | null;
  rulesVersion: string | null;
  status: FuturesStatus | null;
  closed: boolean;
  /** Backfill only: OPEN of the 1-minute candle containing the window start (never a quote). */
  reconstructedReference?: { price: string; at: string; method: string } | null;
  contract: string | null;
  observedThrough: string | null;
  reference: (PathMarker & { sentAt: string; source: string; pollId: string }) | null;
  highest: (PathMarker & { pct: string | null }) | null;
  lowest: (PathMarker & { pct: string | null }) | null;
  timeToHigh: TimeToHigh;
  timeToLow: TimeToHigh;
  points: FuturesPoints | null;
  gaps: Array<{ from: number; to: number; trailing: boolean }>;
  candles: CandleColumns | null;
  minuteRange: MinuteRange | null;
  /** NOT_READ_YET, UNSUPPORTED (V3 does not know the contract), or null. */
  candleReason: string | null;
  /** Observed sampled record milestones from the observed quotes (docs § 8c). */
  milestones: MilestoneView;
}

/** GET /api/observations/:id/path: one event's whole-window price path (its Chart view). */
export interface PricePath {
  observationId: string;
  sig: string;
  /** Only the tail after what the chart holds (its first spotFrom minutes / futuresFrom points). */
  delta: { spotFrom: number; futuresFrom: number; candlesFrom: number } | null;
  now: string;
  window: { start: string; end: string } | null;
  windowOpen: boolean;
  /** t = 0 to the latest data-through (open window) or the window end (ended). */
  available: { from: string; to: string } | null;
  spot: SpotPath;
  futures: FuturesPath;
}

export interface PricePathUnchanged {
  observationId: string;
  sig: string;
  unchanged: true;
}
