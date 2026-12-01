import { MINUTE_MS } from './observation.constants.js';

/**
 * Cadence of the LBank Spot observation job (docs/lbank-spot-observation.md § 7a, ADR-0015). Pure
 * scheduling arithmetic: which pairs a one-minute cycle advances, how many LBank requests it may send,
 * and when a failed trade check is asked again. None of it is a measurement rule: no price, reference,
 * extreme, coverage count or status depends on it — only how soon a closed minute is fetched.
 */

/** A minute cycle starts no new LBank request after this (it must end before the next one starts). */
export const SPOT_CYCLE_MAX_MS = 45_000;

/**
 * Requests per minute left for other lanes when the Spot cycle sizes itself: the Futures minute
 * sample, order books and publication quotes (immediate / prompt lanes go first anyway; this keeps
 * the rate limit from being the Spot job's alone).
 */
export const SPOT_RATE_RESERVE_PER_MINUTE = 6;

/**
 * Requests per remaining minute of the month kept out of the Spot cycles' share of the monthly budget:
 * the Futures sample (1 / min) and publication quotes. Exhausting the shared budget would stop the
 * Futures sampler too, so Spot spreads what is left over the rest of the month instead.
 */
export const BUDGET_RESERVE_PER_MINUTE = 2;

/** Trade-check minutes one pair may use in one minute cycle (the full sweep keeps its 40). */
export const TRADE_MINUTES_PER_PAIR_PER_CYCLE = 8;

/** A failed trade check (fetch error, trades below candle, paging) is asked again after this … */
export const CHECK_RETRY_BASE_MS = MINUTE_MS;
/** … doubling per attempt up to this. The 15-minute full sweep retries every gap regardless. */
export const CHECK_RETRY_MAX_MS = 30 * MINUTE_MS;

export interface AllowanceInput {
  requestsPerMinute: number;
  monthlyBudget: number;
  /** Requests already counted this calendar month (UTC) on the shared LBank client. */
  budgetUsed: number;
  nowMs: number;
}

export interface Allowance {
  /** LBank requests this cycle may send (candles, trade pages, gap re-requests). */
  requests: number;
  /** Which limit set it: the per-minute rate or the monthly budget spread over the minutes left. */
  limitedBy: 'rate' | 'budget';
  rateRequests: number;
  budgetRequests: number;
  minutesLeftInMonth: number;
}

/** Requests one minute cycle may send: the smaller of its rate share and its budget share. */
export function cycleAllowance(i: AllowanceInput): Allowance {
  const rateRequests = Math.max(
    1,
    Math.floor(
      ((i.requestsPerMinute - SPOT_RATE_RESERVE_PER_MINUTE) * SPOT_CYCLE_MAX_MS) / MINUTE_MS,
    ),
  );
  const now = new Date(i.nowMs);
  const monthEnd = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  const minutesLeftInMonth = Math.max(1, Math.ceil((monthEnd - i.nowMs) / MINUTE_MS));
  const spendable = i.monthlyBudget - i.budgetUsed - minutesLeftInMonth * BUDGET_RESERVE_PER_MINUTE;
  const budgetRequests = Math.max(0, Math.floor(spendable / minutesLeftInMonth));
  return budgetRequests < rateRequests
    ? {
        requests: budgetRequests,
        limitedBy: 'budget',
        rateRequests,
        budgetRequests,
        minutesLeftInMonth,
      }
    : {
        requests: rateRequests,
        limitedBy: 'rate',
        rateRequests,
        budgetRequests,
        minutesLeftInMonth,
      };
}

export interface PairState {
  id: number;
  /** Exclusive end of the minutes LBank has answered for the pair (null: never fetched). */
  syncedUntilMs: number | null;
  /** An observation of the pair still searches its reference (a young window: served first). */
  referencePending: boolean;
}

/**
 * The order a cycle serves pairs in: reference searches first, then the stalest series. With more
 * due pairs than the cycle's allowance, the ones left out are the freshest, and they come first in the
 * next cycle: the lag spreads evenly and stays bounded instead of piling up on some pairs.
 */
export function orderPairs<T extends PairState>(pairs: readonly T[]): T[] {
  return [...pairs].sort(
    (a, b) =>
      Number(b.referencePending) - Number(a.referencePending) ||
      (a.syncedUntilMs ?? -Infinity) - (b.syncedUntilMs ?? -Infinity) ||
      a.id - b.id,
  );
}

/**
 * Whether a minute cycle asks a failed trade check again: one minute after the first attempt,
 * doubling per attempt up to 30 minutes, so a minute LBank keeps failing does not cost a request
 * every minute. A minute never checked is always due.
 */
export function checkRetryDue(
  c: { attempts: number; checkedAtMs?: number | null } | undefined,
  nowMs: number,
): boolean {
  if (!c || c.checkedAtMs === null || c.checkedAtMs === undefined) return true;
  const wait = Math.min(
    CHECK_RETRY_MAX_MS,
    CHECK_RETRY_BASE_MS * 2 ** Math.max(0, Math.min(10, c.attempts - 1)),
  );
  return nowMs - c.checkedAtMs >= wait;
}

/**
 * Minutes a pair can advance now: the exclusive end of the newest minute closed on our clock
 * (now less the closed-bar margin, floored) and inside its windows, against what LBank has answered.
 * Zero: nothing new to fetch this cycle.
 */
export function minutesBehind(
  syncedUntilMs: number | null,
  closedNowMs: number,
  windowEndMinuteExclusiveMs: number,
): number {
  const target = Math.min(closedNowMs, windowEndMinuteExclusiveMs);
  if (syncedUntilMs === null) return Number.POSITIVE_INFINITY;
  return Math.max(0, Math.floor((target - syncedUntilMs) / MINUTE_MS));
}

/**
 * Sustainable cadence for `pairs` pairs that each need one candle request per cycle plus about
 * `checksPerMinute` trade pages in total: minutes between two fetches of the same pair. 1 means
 * every pair advances every minute.
 */
export function sustainableCadenceMinutes(
  pairs: number,
  checksPerMinute: number,
  allowance: number,
): number {
  if (pairs <= 0) return 1;
  const forCandles = Math.max(0, allowance - checksPerMinute);
  if (forCandles <= 0) return Number.POSITIVE_INFINITY;
  return Math.max(1, Math.ceil(pairs / forCandles));
}
