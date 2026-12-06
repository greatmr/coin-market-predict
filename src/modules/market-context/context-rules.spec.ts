import { describe, expect, it } from 'vitest';

import { D } from '../../common/utils/decimal.js';

import {
  type ContextPoint,
  detectEvents,
  episodesOf,
  evaluateSeries,
  gapsOf,
  median,
  pctChange,
  ratioOf,
} from './context-rules.js';
import { CONTEXT_PARAMS, HOUR_MS } from './market-context.constants.js';

const T0 = Date.parse('2026-11-01T00:00:00.000Z');
const OPTS = {
  step: HOUR_MS,
  windowsDays: [3, 7, 14, 30],
  levels: ['1.2', '1.5', '2'],
  horizons: [1, 6, 24],
};

/** `hours` hourly rows from T0, ratio 0.01 (volume 1, cap 100), close 100 unless overridden. */
function series(
  hours: number,
  over: (i: number) => Partial<{ volume: string; cap: string; close: string }> = () => ({}),
): ContextPoint[] {
  return Array.from({ length: hours }, (_, i) => {
    const o = over(i);
    return {
      t: T0 + i * HOUR_MS,
      close: new D(o.close ?? '100'),
      volume: new D(o.volume ?? '1'),
      marketCap: new D(o.cap ?? '100'),
      source: 'backfill' as const,
      rowId: i + 1,
    };
  });
}

const last = (n: number) => T0 + (n - 1) * HOUR_MS;

describe('ratioOf / pctChange / median', () => {
  it('needs a positive volume and market cap', () => {
    expect(ratioOf(null, new D(1)).reason).toBe('volume_missing');
    expect(ratioOf(new D(0), new D(1)).reason).toBe('volume_not_positive');
    expect(ratioOf(new D(1), new D(0)).reason).toBe('market_cap_not_positive');
    expect(ratioOf(new D(3), new D(4)).ratio!.toFixed()).toBe('0.75');
  });

  it('computes % change exactly and refuses non-positive inputs', () => {
    expect(pctChange(new D('98'), new D('100'))!.toFixed()).toBe('-2');
    expect(pctChange(new D('1'), new D('0'))).toBeNull();
  });

  it('takes the mean of the two middle values for an even count', () => {
    expect(median([new D(4), new D(1), new D(3), new D(2)])!.toFixed()).toBe('2.5');
    expect(median([new D(5), new D(1), new D(3)])!.toFixed()).toBe('3');
    expect(median([])).toBeNull();
  });
});

describe('evaluateSeries', () => {
  it('uses only earlier rows: the row itself and later rows never move its baseline', () => {
    const n = 31 * 24 + 1;
    const base = series(n);
    const spiked = series(n + 5, (i) => (i >= n - 1 ? { volume: '5' } : {}));
    const [a] = evaluateSeries(base, [last(n)], OPTS);
    const [b] = evaluateSeries(spiked, [last(n)], OPTS);
    for (const [i, w] of a!.windows.entries())
      expect(w.medianRatio!.eq(b!.windows[i]!.medianRatio!)).toBe(true);
    expect(a!.windows[3]!.multiple!.toFixed()).toBe('1');
    expect(b!.windows[3]!.multiple!.toFixed()).toBe('5');
  });

  it('makes a window N/A when one hour inside it is missing, and only that window', () => {
    const n = 31 * 24 + 1;
    const gapAt = n - 1 - 5 * 24; // inside 7/14/30 days, outside 3 days
    const pts = series(n).filter((_, i) => i !== gapAt);
    const [e] = evaluateSeries(pts, [last(n)], OPTS);
    expect(e!.windows.map((w) => w.naReason)).toEqual([
      null,
      'rows_missing',
      'rows_missing',
      'rows_missing',
    ]);
    expect(e!.windows[1]!.missing).toBe(1);
  });

  it('records each level reached, with the exact 1.2 boundary included', () => {
    const n = 31 * 24 + 1;
    const pts = series(n, (i) => (i === n - 1 ? { volume: '1.2' } : {}));
    const [e] = evaluateSeries(pts, [last(n)], OPTS);
    expect(e!.windows.every((w) => w.multiple!.toFixed() === '1.2')).toBe(true);
    expect(e!.windows[0]!.levels).toEqual(['1.2']);
    const ev = detectEvents(e!, CONTEXT_PARAMS);
    expect(ev.map((x) => x.type)).toEqual(['VOLUME_HIGH']);
    expect(ev[0]!.hits).toEqual({ '3': ['1.2'], '7': ['1.2'], '14': ['1.2'], '30': ['1.2'] });
  });

  it('just below 1.2 fires nothing', () => {
    const n = 31 * 24 + 1;
    const pts = series(n, (i) => (i === n - 1 ? { volume: '1.19999999' } : {}));
    const [e] = evaluateSeries(pts, [last(n)], OPTS);
    expect(detectEvents(e!, CONTEXT_PARAMS)).toEqual([]);
  });

  it('agrees with a naive median at every hour (the sliding window is exact)', () => {
    const n = 4 * 24 + 10;
    const pts = series(n, (i) => ({ volume: String(((i * 7919) % 97) + 1) }));
    const targets = pts.map((p) => p.t);
    const got = evaluateSeries(pts, targets, { ...OPTS, windowsDays: [3] });
    for (const e of got) {
      const prior = pts.filter((p) => p.t < e.t && p.t >= e.t - 72 * HOUR_MS);
      const want =
        prior.length === 72 ? median(prior.map((p) => p.volume!.div(p.marketCap!))) : null;
      if (want === null) expect(e.windows[0]!.medianRatio).toBeNull();
      else expect(e.windows[0]!.medianRatio!.eq(want)).toBe(true);
    }
  });

  it('price events fire at exactly the level and not past it', () => {
    const n = 25;
    const pts = series(n, (i) => (i === n - 1 ? { close: '98' } : {}));
    const [e] = evaluateSeries(pts, [last(n)], OPTS);
    expect(e!.changes['1']!.toFixed()).toBe('-2');
    const ev = detectEvents(e!, CONTEXT_PARAMS);
    expect(ev).toEqual([{ type: 'PRICE_DROP', hits: { horizons: ['1'] } }]);
    const up = series(n, (i) => (i === n - 1 ? { close: '105' } : {}));
    const [u] = evaluateSeries(up, [last(n)], OPTS);
    expect(detectEvents(u!, CONTEXT_PARAMS)).toEqual([
      { type: 'PRICE_PUMP', hits: { horizons: ['1', '6', '24'] } },
    ]);
  });

  it('a change needs the earlier row: missing → null, no event', () => {
    const pts = series(3).filter((_, i) => i !== 1);
    const [e] = evaluateSeries(pts, [last(3)], OPTS);
    expect(e!.changes['1']).toBeNull();
  });
});

describe('episodesOf', () => {
  const ev = (h: number, m = '1.3') => ({
    t: T0 + h * HOUR_MS,
    maxMultiple: new D(m),
    minChange: new D(-1),
    maxChange: new D(1),
  });

  it('merges consecutive hours and ends an episode at the first hour without the event', () => {
    const eps = episodesOf([ev(0), ev(1, '2.1'), ev(2), ev(5)], HOUR_MS, T0 + 6 * HOUR_MS);
    expect(eps.map((e) => [e.hours, e.endT === null])).toEqual([
      [3, false],
      [1, false],
    ]);
    expect(eps[0]!.peakMultiple!.toFixed()).toBe('2.1');
    expect(eps[0]!.endT).toBe(T0 + 3 * HOUR_MS);
  });

  it('keeps the episode open while its last hour is the latest evaluated one', () => {
    const eps = episodesOf([ev(4), ev(5)], HOUR_MS, T0 + 5 * HOUR_MS);
    expect(eps[0]!.endT).toBeNull();
  });
});

describe('gapsOf', () => {
  it('lists missing periods as [from, to)', () => {
    const ts = [0, 1, 4, 5].map((h) => T0 + h * HOUR_MS);
    expect(gapsOf(ts, HOUR_MS)).toEqual([{ from: T0 + 2 * HOUR_MS, to: T0 + 4 * HOUR_MS }]);
  });
});
