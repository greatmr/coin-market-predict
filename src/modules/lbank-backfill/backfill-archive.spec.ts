import { describe, expect, it } from 'vitest';

import { D } from '../../common/utils/decimal.js';

import { csvLine } from '../lbank-observation/candle-store.service.js';
import type { FuturesBar } from '../lbank-observation/futures-candle.js';
import type { Bar } from '../lbank-observation/observation-rules.js';

import {
  FUTURES_ENCODING,
  SPOT_ENCODING,
  archiveHolds,
  decodeFuturesDay,
  decodeSpotDay,
  encodeFuturesDay,
  encodeSpotDay,
  futuresCsvLine,
  mergeBars,
} from './backfill-archive.js';

const M = 60_000;
const DAY0 = Date.parse('2026-11-12T00:00:00Z');
// Exact digits that a float would lose; all synthetic.
const spot = (k: number, close = '0.000012345678901234'): Bar => ({
  openMs: DAY0 + k * M,
  open: new D('0.000012300000000001'),
  high: new D('0.000013'),
  low: new D('0.0000119'),
  close: new D(close),
  volume: new D(k % 2 ? '0' : '1234.5'),
});
const fut = (k: number): FuturesBar => ({
  openMs: DAY0 + k * M,
  open: new D('1.10'),
  high: new D('1.25'),
  low: new D('1.05'),
  close: new D('1.2'),
  qty: new D(k % 3 ? '7' : '0'),
  amount: new D('8.4'),
});

describe('backfill day archives', () => {
  it('round-trips Spot bars with their exact digits, in the live format', () => {
    const bars = [spot(2), spot(0), spot(1)];
    const e = encodeSpotDay(bars);
    expect(e).toMatchObject({
      utcDate: '2026-11-12',
      bars: 3,
      tradedBars: 2,
      encoding: SPOT_ENCODING,
    });
    expect(e.firstMinute.getTime()).toBe(DAY0);
    expect(e.lastMinute.getTime()).toBe(DAY0 + 2 * M);
    const back = decodeSpotDay(e);
    expect(back.map(csvLine)).toEqual([spot(0), spot(1), spot(2)].map(csvLine));
    expect(back[0]!.close.toFixed()).toBe('0.000012345678901234');
    expect(e.content.length).toBeLessThan(e.rawBytes);
  });

  it('round-trips Futures bars with quantity and amount', () => {
    const e = encodeFuturesDay([fut(0), fut(1)]);
    expect(e).toMatchObject({ encoding: FUTURES_ENCODING, bars: 2, tradedBars: 1 });
    expect(decodeFuturesDay(e).map(futuresCsvLine)).toEqual([fut(0), fut(1)].map(futuresCsvLine));
  });

  it('refuses a day that spans two UTC dates, a wrong encoding and altered content', () => {
    expect(() => encodeSpotDay([spot(0), spot(1440)])).toThrow(/one UTC day/);
    const e = encodeFuturesDay([fut(0)]);
    expect(() => decodeFuturesDay({ ...e, encoding: SPOT_ENCODING })).toThrow(/encoding/);
    expect(() => decodeFuturesDay({ ...e, contentSha256: 'x' })).toThrow(/SHA-256/);
  });

  it('lets raw rows go only when the archive holds every one with the same digits', () => {
    const archived = decodeSpotDay(encodeSpotDay([spot(0), spot(1)]));
    expect(archiveHolds(archived, [spot(0), spot(1)], csvLine)).toBe(true);
    expect(archiveHolds(archived, [spot(0), spot(1, '0.0000123')], csvLine)).toBe(false);
    expect(archiveHolds(archived, [spot(5)], csvLine)).toBe(false);
  });

  it('merges archives and raw rows by minute inside the range (raw wins), ascending', () => {
    const merged = mergeBars(
      [spot(0), spot(1), spot(2)],
      [spot(2, '1'), spot(3)],
      DAY0 + M,
      DAY0 + 4 * M,
    );
    expect(merged.map((b) => (b.openMs - DAY0) / M)).toEqual([1, 2, 3]);
    expect(merged[1]!.close.toFixed()).toBe('1');
  });
});
