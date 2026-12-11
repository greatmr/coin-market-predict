import { describe, expect, it } from 'vitest';

import {
  END_MARK_ROOM,
  HOUR,
  MINUTE,
  MIN_SPAN,
  chartBounds,
  endMarkPlace,
  nearestCandle,
  pan,
  priceRange,
  spreadLabels,
  stopSteps,
  timeTicks,
  tradeView,
  triggerCandle,
  zoom,
} from './trade-chart';

const T0 = Date.parse('2026-12-10T10:00:00.000Z');
const window = { a: T0, b: T0 + 168 * HOUR };

describe('Backtest Lab trade chart helpers (PROMPT § 5.8)', () => {
  it('first shows 10 minutes before the entry to 6 hours after the exit, inside the bounds', () => {
    const entry = T0 + 2 * HOUR;
    expect(tradeView(entry, entry + HOUR, false, window)).toEqual({
      a: entry - 10 * MINUTE,
      b: entry + 7 * HOUR,
    });
    expect(tradeView(T0 + 166 * HOUR, T0 + 167 * HOUR, false, window).b).toBe(window.b);
    // An open trade: to its last candle's end, nothing after it.
    expect(tradeView(entry, entry + HOUR, true, window)).toEqual({
      a: entry - 10 * MINUTE,
      b: entry + HOUR,
    });
    // ... and never shorter than the shortest span.
    expect(tradeView(entry, entry + 2 * MINUTE, true, window)).toEqual({
      a: entry - 10 * MINUTE,
      b: entry - 10 * MINUTE + MIN_SPAN,
    });
  });

  it('reaches 10 minutes before an entry at the window start; "Whole window" is the window and its candles', () => {
    // Entry at the first Futures price, 2 s after the start; candles from the first whole minute.
    const entry = T0 + 2000;
    const candles = [T0 + MINUTE, T0 + 2 * MINUTE, T0 + 3 * MINUTE];
    const { bounds, whole } = chartBounds(window, candles, entry, T0 + 4 * MINUTE);
    expect(whole).toEqual(window);
    expect(bounds).toEqual({ a: entry - 10 * MINUTE, b: window.b });
    expect(tradeView(entry, T0 + 4 * MINUTE, false, bounds).a).toBe(entry - 10 * MINUTE);
    // Candles past the window end widen both.
    const late = chartBounds(window, [window.b + 5 * MINUTE], entry, window.b);
    expect(late.whole.b).toBe(window.b + 6 * MINUTE);
    expect(late.bounds.b).toBe(late.whole.b);
  });

  it('zooms around a point and pans, never past the window or under the shortest span', () => {
    const v = { a: T0 + HOUR, b: T0 + 3 * HOUR };
    expect(zoom(v, 0.5, T0 + 2 * HOUR, window)).toEqual({
      a: T0 + 1.5 * HOUR,
      b: T0 + 2.5 * HOUR,
    });
    expect(
      zoom(v, 0.0001, T0 + 2 * HOUR, window).b - zoom(v, 0.0001, T0 + 2 * HOUR, window).a,
    ).toBe(MIN_SPAN);
    expect(zoom(v, 1000, T0, window)).toEqual(window);
    expect(pan(v, -5 * HOUR, window)).toEqual({ a: T0, b: T0 + 2 * HOUR });
    expect(pan(v, 500 * HOUR, window)).toEqual({ a: window.b - 2 * HOUR, b: window.b });
  });

  const k = {
    t: [T0, T0 + MINUTE, T0 + 2 * MINUTE, T0 + 10 * MINUTE],
    h: [1.1, 1.3, 1.2, 1.5],
    l: [0.9, 1.0, 1.05, 1.4],
    c: [1.0, 1.2, 1.1, 1.45],
  };

  it('scales prices to the candles of the view, and to the levels when they are in scale', () => {
    const r = priceRange(k, { a: T0 + MINUTE, b: T0 + 3 * MINUTE })!;
    // Candles 1 and 2 overlap the view (candle 0 ends exactly at its start).
    expect(r.lo).toBeCloseTo(1.0 - 0.3 * 0.06, 12);
    expect(r.hi).toBeCloseTo(1.3 + 0.3 * 0.06, 12);
    const withLevels = priceRange(k, { a: T0 + MINUTE, b: T0 + 3 * MINUTE }, [0.8, 2])!;
    expect([withLevels.lo < 0.8, withLevels.hi > 2]).toEqual([true, true]);
    expect(priceRange(k, { a: T0 + 20 * MINUTE, b: T0 + 30 * MINUTE })).toBeNull();
  });

  it('finds the candle under the pointer by its minute end, and the stop trigger candle', () => {
    expect(nearestCandle(k.t, T0 + 2 * MINUTE + 10_000)).toBe(1);
    expect(nearestCandle(k.t, T0 + 9 * MINUTE)).toBe(3);
    expect(nearestCandle([], T0)).toBe(-1);
    // The engine exits at a minute end: the candle ending then triggered the stop.
    expect(triggerCandle(k.t, T0 + 3 * MINUTE)).toBe(2);
    expect(triggerCandle(k.t, T0 + 11 * MINUTE)).toBe(3);
    // Inside a gap: the last candle that started before the exit.
    expect(triggerCandle(k.t, T0 + 6 * MINUTE)).toBe(2);
  });

  it('draws the moving stop as steps held until the next move, the last until the end', () => {
    const at = (m: number) => new Date(T0 + m * MINUTE).toISOString();
    expect(
      stopSteps(
        [
          { at: at(0), price: 95, kind: 'SL' },
          { at: at(30), price: 100.3, kind: 'BE' },
          { at: at(50), price: 104, kind: 'TRAIL' },
        ],
        T0 + 90 * MINUTE,
      ),
    ).toEqual([
      { from: T0, to: T0 + 30 * MINUTE, price: 95, kind: 'SL' },
      { from: T0 + 30 * MINUTE, to: T0 + 50 * MINUTE, price: 100.3, kind: 'BE' },
      { from: T0 + 50 * MINUTE, to: T0 + 90 * MINUTE, price: 104, kind: 'TRAIL' },
    ]);
  });

  it('puts time ticks on Iran-aligned steps and keeps level labels apart', () => {
    // 6 h over 660 px: one tick per hour, on Iran whole hours (UTC+3:30 → hh:30 UTC).
    const ticks = timeTicks({ a: T0, b: T0 + 6 * HOUR }, 660, 210);
    expect(ticks.length).toBe(6);
    expect(new Date(ticks[0]!).toISOString()).toBe('2026-12-10T10:30:00.000Z');
    expect(spreadLabels([100, 104, 300], 15, 10, 200)).toEqual([100, 115, 200]);
    expect(spreadLabels([195, 198], 15, 10, 200)).toEqual([185, 200]);
  });

  it('writes LAST / EXIT left of its dot near the right edge, clear of the level labels', () => {
    // Plot from x 76 to 1042 (as in the browser); the level labels start at right + 4.
    expect(endMarkPlace(500, 1042)).toEqual({ x: 506, anchor: 'start' });
    expect(endMarkPlace(1042 - END_MARK_ROOM, 1042)).toEqual({ x: 1008, anchor: 'start' });
    expect(endMarkPlace(1042 - END_MARK_ROOM + 1, 1042)).toEqual({ x: 995, anchor: 'end' });
    // An open trade's first view ends at its last candle: the LAST dot is at the right edge.
    expect(endMarkPlace(1042, 1042)).toEqual({ x: 1034, anchor: 'end' });
  });
});
