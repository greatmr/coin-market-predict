import { describe, expect, it } from 'vitest';

import {
  iranDayStarts,
  iranTime,
  minutesText,
  pct,
  price,
  skipList,
  sortBy,
  timeLeft,
  tone,
  usdt,
} from './lab-format';

describe('Backtest Lab display helpers', () => {
  it('shows Iran time (UTC+3:30) of a UTC instant, the day changing at 20:30 UTC', () => {
    expect(iranTime('2026-12-08T12:58:34.633Z')).toBe('2026-12-08 16:28');
    expect(iranTime('2026-12-08T12:58:34.633Z', { seconds: true })).toBe('2026-12-08 16:28:34');
    expect(iranTime('2026-12-08T20:29:59.999Z')).toBe('2026-12-08 23:59');
    expect(iranTime(Date.parse('2026-12-08T20:30:00.000Z'))).toBe('2026-12-09 00:00');
    expect(iranTime(null)).toBe('—');
    expect(iranTime('not a time')).toBe('—');
  });

  it('formats USDT and percent with a sign, and prices with six significant digits', () => {
    expect(usdt(12.345)).toBe('+12.35 USDT');
    expect(usdt(-5)).toBe('−5.00 USDT');
    expect(usdt(-0.004)).toBe('0.00 USDT');
    expect(usdt(1234.5, { signed: false, unit: false })).toBe('1,234.50');
    expect(pct(3.254)).toBe('+3.25%');
    expect(pct(-0.8, { digits: 1 })).toBe('−0.8%');
    expect(pct(null)).toBe('—');
    expect(price(1.2345)).toBe('1.2345');
    expect(price(0.000012345)).toBe('0.000012345');
    expect(price(12345.678)).toBe('12345.7');
    expect(price(100)).toBe('100');
    expect(tone(0.004)).toBe('');
    expect(tone(-2)).toBe('lab-neg');
  });

  it('counts down to the time exit', () => {
    expect(timeLeft(3 * 3_600_000 + 5 * 60_000 + 30_000)).toBe('3 h 05 min');
    expect(timeLeft(12 * 60_000 + 7_000)).toBe('12 min 07 s');
    expect(timeLeft(0)).toBe('due');
  });

  it('writes minutes as minutes, hours or days', () => {
    expect(minutesText(0)).toBe('0 min');
    expect(minutesText(59)).toBe('59 min');
    expect(minutesText(60)).toBe('1 h 00 min');
    expect(minutesText(1439)).toBe('23 h 59 min');
    expect(minutesText(10604)).toBe('7 d 08 h');
  });

  it('finds the Iran day starts (20:30 UTC) inside a span', () => {
    const days = iranDayStarts(
      Date.parse('2026-11-27T12:07:00Z'),
      Date.parse('2026-11-29T20:30:00Z'),
    );
    expect(days.map((t) => new Date(t).toISOString())).toEqual([
      '2026-11-27T20:30:00.000Z',
      '2026-11-28T20:30:00.000Z',
      '2026-11-29T20:30:00.000Z',
    ]);
    expect(
      iranDayStarts(Date.parse('2026-11-27T20:31:00Z'), Date.parse('2026-11-28T20:29:00Z')),
    ).toEqual([]);
  });

  it('sorts with nulls last in both directions, stable among equals', () => {
    const rows = [
      { k: 'a', v: 2 },
      { k: 'b', v: null },
      { k: 'c', v: 5 },
      { k: 'd', v: 2 },
    ];
    expect(sortBy(rows, (r) => r.v, 'desc').map((r) => r.k)).toEqual(['c', 'a', 'd', 'b']);
    expect(sortBy(rows, (r) => r.v, 'asc').map((r) => r.k)).toEqual(['a', 'd', 'c', 'b']);
  });

  it('lists skip reasons, largest first', () => {
    expect(
      skipList({
        events: { NO_FUTURES_CONTRACT: 7 },
        engine: { NO_DATA_AT_ENTRY: 1 },
        filtered: 12,
        unknown: 0,
        account: { MAX_OPEN: 3, SAME_COIN: 0, NO_MARGIN: 0 },
      }),
    ).toEqual([
      ['NOT_SELECTED', 12],
      ['NO_FUTURES_CONTRACT', 7],
      ['MAX_OPEN', 3],
      ['NO_DATA_AT_ENTRY', 1],
    ]);
  });
});
