import { describe, expect, it } from 'vitest';

import {
  BUDGET_RESERVE_PER_MINUTE,
  CHECK_RETRY_MAX_MS,
  SPOT_CYCLE_MAX_MS,
  SPOT_RATE_RESERVE_PER_MINUTE,
  checkRetryDue,
  cycleAllowance,
  minutesBehind,
  orderPairs,
  sustainableCadenceMinutes,
} from './spot-cadence.js';

const M = 60_000;
const T = Date.parse('2026-12-01T00:00:00.000Z');

describe('cycleAllowance', () => {
  it('rate share: (rpm − reserve) over the cycle bound', () => {
    const a = cycleAllowance({
      requestsPerMinute: 60,
      monthlyBudget: 1e9,
      budgetUsed: 0,
      nowMs: T,
    });
    expect(a.limitedBy).toBe('rate');
    expect(a.requests).toBe(
      Math.floor(((60 - SPOT_RATE_RESERVE_PER_MINUTE) * SPOT_CYCLE_MAX_MS) / M),
    );
  });

  it('budget share: what is left this month, less the per-minute reserve, spread evenly', () => {
    // 1 Dec 00:00 UTC: 31 days = 44 640 minutes left. 400 000 − 44 640 × 2 = 310 720 → 6 / minute.
    const a = cycleAllowance({
      requestsPerMinute: 60,
      monthlyBudget: 400_000,
      budgetUsed: 0,
      nowMs: T,
    });
    expect(a.minutesLeftInMonth).toBe(44_640);
    expect(a.limitedBy).toBe('budget');
    expect(a.requests).toBe(Math.floor((400_000 - 44_640 * BUDGET_RESERVE_PER_MINUTE) / 44_640));
    expect(a.requests).toBe(6);
  });

  it('never negative when the budget is used up; the reserve stays for Futures', () => {
    const a = cycleAllowance({
      requestsPerMinute: 60,
      monthlyBudget: 400_000,
      budgetUsed: 399_999,
      nowMs: T + 10 * 86_400_000,
    });
    expect(a.requests).toBe(0);
    expect(a.limitedBy).toBe('budget');
  });

  it('the last minute of the month still divides by at least one minute', () => {
    const a = cycleAllowance({
      requestsPerMinute: 60,
      monthlyBudget: 1000,
      budgetUsed: 0,
      nowMs: Date.parse('2026-12-31T23:59:59.999Z'),
    });
    expect(a.minutesLeftInMonth).toBe(1);
    expect(a.requests).toBe(a.rateRequests);
  });
});

describe('orderPairs', () => {
  it('reference searches first, then the stalest series, never-fetched before all', () => {
    const order = orderPairs([
      { id: 1, syncedUntilMs: T, referencePending: false },
      { id: 2, syncedUntilMs: T - 30 * M, referencePending: false },
      { id: 3, syncedUntilMs: T, referencePending: true },
      { id: 4, syncedUntilMs: null, referencePending: false },
      { id: 5, syncedUntilMs: T - 30 * M, referencePending: false },
    ]).map((p) => p.id);
    expect(order).toEqual([3, 4, 2, 5, 1]);
  });

  it('a pair deferred by one cycle is the stalest in the next one (no starvation)', () => {
    // Allowance 2: cycle 1 serves the two stalest; the third then leads cycle 2.
    let pairs = [
      { id: 1, syncedUntilMs: T - 3 * M, referencePending: false },
      { id: 2, syncedUntilMs: T - 2 * M, referencePending: false },
      { id: 3, syncedUntilMs: T - 1 * M, referencePending: false },
    ];
    const served = orderPairs(pairs).slice(0, 2);
    expect(served.map((p) => p.id)).toEqual([1, 2]);
    pairs = pairs.map((p) => (served.includes(p) ? { ...p, syncedUntilMs: T } : p));
    expect(orderPairs(pairs)[0]!.id).toBe(3);
  });
});

describe('checkRetryDue', () => {
  it('a minute never checked is due', () => {
    expect(checkRetryDue(undefined, T)).toBe(true);
    expect(checkRetryDue({ attempts: 0, checkedAtMs: null }, T)).toBe(true);
  });

  it('backs off 1, 2, 4 … minutes, capped at 30', () => {
    expect(checkRetryDue({ attempts: 1, checkedAtMs: T }, T + M - 1)).toBe(false);
    expect(checkRetryDue({ attempts: 1, checkedAtMs: T }, T + M)).toBe(true);
    expect(checkRetryDue({ attempts: 2, checkedAtMs: T }, T + 2 * M - 1)).toBe(false);
    expect(checkRetryDue({ attempts: 3, checkedAtMs: T }, T + 4 * M)).toBe(true);
    expect(checkRetryDue({ attempts: 40, checkedAtMs: T }, T + CHECK_RETRY_MAX_MS - 1)).toBe(false);
    expect(checkRetryDue({ attempts: 40, checkedAtMs: T }, T + CHECK_RETRY_MAX_MS)).toBe(true);
  });
});

describe('minutesBehind', () => {
  it('counts whole closed minutes not yet answered, capped at the window end', () => {
    expect(minutesBehind(T, T, T + 10 * M)).toBe(0);
    expect(minutesBehind(T - M, T, T + 10 * M)).toBe(1);
    expect(minutesBehind(T - 41 * M, T, T + 10 * M)).toBe(41);
    // Window ended at T − 5 min and answered through it: nothing more to fetch.
    expect(minutesBehind(T - 5 * M, T, T - 5 * M)).toBe(0);
    expect(minutesBehind(null, T, T + M)).toBe(Number.POSITIVE_INFINITY);
  });
});

describe('sustainableCadenceMinutes', () => {
  it('one minute while every pair fits in the allowance after trade pages', () => {
    expect(sustainableCadenceMinutes(30, 5, 45)).toBe(1);
    expect(sustainableCadenceMinutes(40, 5, 45)).toBe(1);
  });

  it('stretches to ceil(pairs / candle share) beyond it, never infinite while candles fit', () => {
    expect(sustainableCadenceMinutes(225, 5, 45)).toBe(6);
    expect(sustainableCadenceMinutes(225, 0, 6)).toBe(38);
    expect(sustainableCadenceMinutes(10, 6, 6)).toBe(Number.POSITIVE_INFINITY);
  });
});
