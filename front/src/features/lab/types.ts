// `GET /api/lab/forward` (docs/backtest-lab.md § 5): the stored PAPER forward test of the Lab's
// frozen strategies (A, B, C, S, E). Field names are stable (the Lab may read them). Times are UTC ISO; prices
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
}

export interface LabQuote {
  price: number;
  at: string;
}

export interface LabOpenPosition extends LabTrade {
  currentPrice: number;
  currentAt: string;
  unrealizedPct: number;
  unrealizedUsdt: number;
  stop: { kind: string; pct: number; price: number; since: string } | null;
  targets: Array<{
    n: number;
    pct: number;
    fraction: number;
    price: number;
    filledAt: string | null;
  }>;
  liquidationPrice: number | null;
  timeExitAt: string;
  timeLeftMs: number;
  minutesSinceMark: number;
  dataGapNow: boolean;
  latestQuote: LabQuote | null;
}

export interface LabStrategy {
  key: string;
  name: string;
  label: string;
  reliable: false;
  hash: string;
  /** False: the Lab's frozen file does not reproduce `hash` (accepted as delivered; asked the Lab). */
  hashVerified: boolean;
  frozenAt: string;
  ruleText: string;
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
  forward: (LabMetrics & { since: string }) | null;
  /** [t ms, equity USDT]: realized after each exit; the last point includes open positions when `curveOpenTail`. */
  curve: Array<[number, number]>;
  curveOpenTail: boolean;
  days: LabDay[];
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
  costs: { mmrPct: number; feePct: number; slipPct: number; fundPct8h: number; gapFill: boolean };
  displayUtcOffsetMinutes: number;
  dataGapMinutes: number;
  worker: { enabled: boolean; cron: string };
  engine: { ok: boolean; problem: string | null; sha256: string | null };
  strategies: LabStrategy[];
}

export interface LabUnchanged {
  unchanged: true;
  sig: string;
  now: string;
  lastRun: string | null;
  dataThrough: string | null;
  live: Record<string, LabQuote>;
}
