// `GET /api/lab/forward` (docs/backtest-lab.md § 6, PROMPT § 6): the stored PAPER accounts of the
// Lab's frozen strategies (A, B, C, S, E), backtest and forward phase. Field names are stable (the Lab may read them). Times are UTC ISO; prices
// and USDT values are the engine's Numbers, for display only.

export type LabSide = 'long' | 'short';
export type LabPhase = 'backtest' | 'forward';
export type LabSkipReason = 'MAX_OPEN' | 'SAME_COIN' | 'NO_MARGIN';

export interface LabSkips {
  /** Observations that are not usable events (no Futures candles or reference), by reason. */
  events: Record<string, number>;
  /** Usable events the engine did not enter, by reason. */
  engine: Record<string, number>;
  filtered: number;
  unknown: number;
  account: Record<LabSkipReason, number>;
}

export interface LabMetrics {
  /**
   * Whole and backtest: the starting 1000 USDT. Forward: the equity at the freeze (the backtest phase's
   * equity, its positions counted to their exit or, still open, their last price), so the forward
   * phase ends at the whole account's equity.
   */
  capitalUsdt: number;
  equityUsdt: number;
  netUsdt: number;
  netPct: number | null;
  realizedUsdt: number;
  unrealizedUsdt: number;
  ruleTrades: number;
  positions: number;
  closed: number;
  open: number;
  wins: number;
  winPct: number | null;
  maxDrawdownUsdt: number;
  maxDrawdownPct: number;
  worstCase: number;
  liquidated: number;
  dataGaps: number;
  skips: LabSkips;
}

export interface LabDay {
  /** Iran date (UTC+3:30) of the entries. */
  day: string;
  positions: number;
  forward: number;
  open: number;
  pnlUsdt: number;
  pct: number | null;
}

export interface LabTrade {
  eventId: string;
  symbol: string;
  cmcId: number;
  stars: number;
  side: LabSide;
  phase: LabPhase;
  eventStart: string;
  entryAt: string;
  entryPrice: number;
  exitAt: string | null;
  exitPrice: number | null;
  markAt: string | null;
  markPrice: number | null;
  reason: string;
  status: 'OPEN' | 'CLOSED';
  retPct: number;
  taken: boolean;
  skipReason: LabSkipReason | null;
  marginUsdt: number | null;
  resultUsdt: number | null;
  worstCase: boolean;
  liquidated: boolean;
  gapMinutes: number;
  missingMinutes: number;
  dataGap: boolean;
  /** Result in R (return on the initial risk), as the engine gives it. */
  rMult: number | null;
  leverage: number | null;
}

export interface LabQuote {
  price: number;
  at: string;
}

export interface LabStop {
  kind: string;
  pct: number;
  price: number;
  since: string;
}

export interface LabTarget {
  n: number;
  pct: number;
  fraction: number;
  price: number;
  filledAt: string | null;
}

export interface LabOpenPosition extends LabTrade {
  currentPrice: number;
  currentAt: string;
  unrealizedPct: number;
  unrealizedUsdt: number;
  stop: LabStop | null;
  /** How many times the stop moved after the entry (trailing, break-even). */
  stopMoves: number;
  targets: LabTarget[];
  liquidationPrice: number | null;
  timeExitAt: string;
  timeLeftMs: number;
  minutesSinceMark: number;
  dataGapNow: boolean;
  latestQuote: LabQuote | null;
}

export interface LabCosts {
  mmrPct: number;
  feePct: number;
  slipPct: number;
  fundPct8h: number;
  gapFill: boolean;
}

export interface LabStrategy {
  key: string;
  id: string;
  name: string;
  label: string;
  reliable: false;
  hash: string;
  /** The table's hash equals the Lab's hash of its original frozen file (PROMPT § 1.1). */
  hashVerified: boolean;
  frozenAt: string;
  ruleText: string;
  text: string;
  costs: LabCosts;
  side: LabSide;
  leverage: number;
  marginUsdt: number;
  maxOpen: number | null;
  holdHours: number;
  entryDelayMinutes: number;
  state: 'OK' | 'NOT_COMPUTED';
  computedAt: string | null;
  lastRun: string | null;
  dataThrough: string | null;
  eventsChecked: number;
  eventsUsable: number;
  whole: LabMetrics | null;
  /** The backtest phase alone (events started at or before frozenAt), from 1000 USDT. */
  backtest: LabMetrics | null;
  forward: (LabMetrics & { since: string }) | null;
  /** [t ms, equity USDT]: realized after each exit; the last point includes open positions when `curveOpenTail`. */
  curve: Array<[number, number]>;
  curveOpenTail: boolean;
  days: LabDay[];
  daysByPhase: { backtest: LabDay[]; forward: LabDay[] };
  open: LabOpenPosition[];
  trades: LabTrade[];
}

export interface LabForward {
  version: string;
  paperOnly: true;
  reliable: false;
  banner: string;
  limits: string[];
  sig: string;
  unchanged: false;
  now: string;
  lastRun: string | null;
  dataThrough: string | null;
  firstSignalAt: string;
  capitalUsdt: number;
  costs: LabCosts;
  displayUtcOffsetMinutes: number;
  dataGapMinutes: number;
  worker: { enabled: boolean; cron: string };
  engine: { ok: boolean; problem: string | null; sha256: string | null; version: string };
  /** The latest `lab:check` (PROMPT § 7.1–7.4), or null before the first. */
  acceptance: LabAcceptance | null;
  strategies: LabStrategy[];
}

/** One recorded run of the acceptance checks (`backtest_check`). */
export interface LabAcceptance {
  id: string;
  at: string;
  passed: boolean;
  engineVersion: string;
  engineSha256: string;
  /** Run on the engine and strategies the worker runs now. */
  currentEngine: boolean;
  testSim: { passed: boolean; passes: number; fails: number };
  golden: boolean;
  repeat: boolean;
  lookAhead: boolean;
  /** False when no trade was OPEN at the time (nothing to remove). */
  lookAheadTested: boolean;
  dataThrough: string | null;
  /** The whole report, as `lab:check` printed it. */
  report: string;
}

export interface LabUnchanged {
  unchanged: true;
  sig: string;
  now: string;
  lastRun: string | null;
  dataThrough: string | null;
  live: Record<string, LabQuote>;
}

/** `GET /api/lab/trades/:strategy/:eventId/chart` (PROMPT § 5.8): one rule trade and its candles. */
export interface LabTradeChart {
  strategy: string;
  hash: string;
  frozenAt: string;
  holdHours: number;
  trade: LabTrade;
  detail: {
    lev: number;
    legs: Array<{ fraction: number; pct: number; price: number; at: string; reason: string }>;
    targets: LabTarget[];
    stop: LabStop | null;
    /** Where the stop was over time (SL / BE / TRAIL / MOVE); none on rows stored before lab-forward-2. */
    stopPath?: Array<{ at: string; pct: number; price: number; kind: string }>;
    tpCount?: number;
    tpHits?: Array<{ n: number; pct: number; price: number; at: string }>;
    rMult?: number | null;
    riskPct?: number | null;
    liquidationPrice: number | null;
    liqDistPct: number | null;
    timeExitAt: string;
  };
  window: { start: string; end: string };
  /** The event's closed 1-minute candles as the engine read them; `t` = minute start (UTC ms). */
  candles: {
    t: number[];
    o: number[];
    h: number[];
    l: number[];
    c: number[];
    through: string;
  } | null;
  candlesProblem: string | null;
}
