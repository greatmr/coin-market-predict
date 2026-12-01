import { describe, expect, it } from 'vitest';

import { D } from '../../common/utils/decimal.js';

import { ObservationPathQuerySchema } from '../dashboard/dto/observation.dto.js';

import type { Bar } from './observation-rules.js';
import {
  MINUTE_KIND,
  type QuotePoint,
  type SpotLine,
  type SpotLineInput,
  candleColumns,
  candleTail,
  fnv1a,
  lineAnchor,
  lineTail,
  mergeQuotes,
  parseHave,
  pathSignature,
  prefixHash,
  quoteColumns,
  quoteGaps,
  spotGaps,
  spotLine,
} from './price-path.js';

/** Every value is SYNTHETIC. */
const MIN = 60_000;
const H = 3_600_000;
const ms = (iso: string) => Date.parse(iso);
const START = ms('2030-01-02T00:15:32.457Z'); // inside its minute, as on production
const SM = ms('2030-01-02T00:15:00.000Z');
const W = { startMs: START, endMs: START + 168 * H };
const m = (k: number) => SM + k * MIN;

/** A candle: close `c`, volume `v` ('0' = no trade); open / high / low default to the close. */
const bar = (openMs: number, c: string, v = '1', o = c, h = c, l = c): Bar => ({
  openMs,
  open: new D(o),
  high: new D(h),
  low: new D(l),
  close: new D(c),
  volume: new D(v),
});
const traded = (openMs: number, c: string) => bar(openMs, c, '3');
const quiet = (openMs: number, c = '1') => bar(openMs, c, '0');

const line = (over: Partial<SpotLineInput>): SpotLine =>
  spotLine({
    window: W,
    dataThroughMs: m(10),
    anchor: { fromMinuteMs: SM, basis: 'REFERENCE_MINUTE' },
    bars: [],
    lastVerified: new Map(),
    ...over,
  });

describe('lineAnchor: the first minute whose end-of-minute price is after t = 0', () => {
  it('the reference in the partial start minute: that minute, inclusive (its last trade is after it)', () => {
    expect(lineAnchor(W, START + 7_666, [])).toEqual({
      fromMinuteMs: SM,
      basis: 'REFERENCE_MINUTE',
    });
  });

  it('a reference exactly on a minute boundary: that minute', () => {
    const w = { startMs: m(1), endMs: m(1) + 168 * H };
    expect(lineAnchor(w, m(1), [])).toEqual({ fromMinuteMs: m(1), basis: 'REFERENCE_MINUTE' });
    expect(lineAnchor(W, m(3), [])).toEqual({ fromMinuteMs: m(3), basis: 'REFERENCE_MINUTE' });
  });

  it('a delayed reference: the minute of the reference trade', () => {
    expect(lineAnchor(W, m(3) + 30_000, [quiet(m(1)), quiet(m(2))])).toEqual({
      fromMinuteMs: m(3),
      basis: 'REFERENCE_MINUTE',
    });
  });

  it('reference unknown: the first WHOLE minute with trades (the partial start minute never counts)', () => {
    const bars = [traded(SM, '7'), quiet(m(1)), traded(m(2), '1.05'), traded(m(3), '1.1')];
    expect(lineAnchor(W, null, bars)).toEqual({
      fromMinuteMs: m(2),
      basis: 'FIRST_TRADED_MINUTE',
    });
    // A start exactly on a minute boundary: that minute is whole.
    const w = { startMs: m(2), endMs: m(2) + 168 * H };
    expect(lineAnchor(w, null, [traded(m(2), '1')])?.fromMinuteMs).toBe(m(2));
  });

  it('no reference and no traded whole minute: no anchor', () => {
    expect(lineAnchor(W, null, [])).toBeNull();
    expect(lineAnchor(W, null, [traded(SM, '7'), quiet(m(1)), quiet(m(2))])).toBeNull();
  });
});

describe('spotLine: one point per completed minute, at its end', () => {
  it('V = the last verified trade (even when the candle close differs), C = candle close, Q repeats the previous point', () => {
    // m(0): verified, the candle missed the minute's final trade (close 1.01, last trade 1.02);
    // m(1): traded, not read → its close; m(2): no trade → repeats 1.05 (not its own close 1).
    const l = line({
      bars: [
        bar(SM, '1.01', '4', '1', '7', '1.01'),
        traded(m(1), '1.05'),
        quiet(m(2), '1'),
        traded(m(3), '0.98'),
      ],
      lastVerified: new Map([
        [SM, { timeMs: SM + 50_000, price: '1.02' }],
        [m(3), { timeMs: m(3) + 40_000, price: '0.98' }],
      ]),
      dataThroughMs: m(4),
    });
    expect(l).toEqual({
      m0: SM,
      kinds: 'VCQV',
      prices: ['1.02', '1.05', '1.05', '0.98'],
      tradeTimes: [SM + 50_000, m(3) + 40_000],
      // The candles' own high and low (hover detail): the start minute's include trades before t = 0.
      highs: ['7', '1.05', '1', '0.98'],
      lows: ['1.01', '1.05', '1', '0.98'],
    });
  });

  it('M breaks the line; a quiet minute right after it uses its own (carried) candle close', () => {
    const l = line({
      bars: [traded(SM, '1.3'), quiet(m(3), '1.2'), traded(m(4), '1.25')],
      dataThroughMs: m(5),
    });
    expect(l.kinds).toBe('CMMQC');
    expect(l.prices).toEqual(['1.3', '1.2', '1.25']);
    expect(l.tradeTimes).toEqual([]);
  });

  it('B before the anchor, whatever the candle holds; a missing minute stays M even before it', () => {
    // Delayed reference in m(3): the start minute's trades were all before t = 0.
    const l = line({
      anchor: { fromMinuteMs: m(3), basis: 'REFERENCE_MINUTE' },
      bars: [traded(SM, '7'), quiet(m(1), '7'), traded(m(3), '1.01'), traded(m(4), '1.02')],
      lastVerified: new Map([[m(3), { timeMs: m(3) + 30_000, price: '1.01' }]]),
      dataThroughMs: m(5),
    });
    expect(l.kinds).toBe('BBMVC');
    expect(l.prices).toEqual(['1.01', '1.02']);
    expect(l.prices).not.toContain('7');
  });

  it('no anchor yet: every stored minute is B, nothing is drawn', () => {
    const l = line({ anchor: null, bars: [traded(SM, '7'), quiet(m(1))], dataThroughMs: m(2) });
    expect(l).toEqual({ m0: SM, kinds: 'BB', prices: [], tradeTimes: [], highs: [], lows: [] });
  });

  it('the partial start minute has a point only when it is the anchor', () => {
    const bars = [traded(SM, '1.4'), traded(m(1), '1.5')];
    expect(line({ bars, dataThroughMs: m(2) }).kinds).toBe('CC');
    expect(
      line({ bars, dataThroughMs: m(2), anchor: { fromMinuteMs: m(1), basis: 'REFERENCE_MINUTE' } })
        .kinds,
    ).toBe('BC');
  });

  it('never the minute holding the window end, never at or past the data-through', () => {
    const short = { startMs: START, endMs: START + 5 * MIN }; // ends inside m(5)
    const bars = Array.from({ length: 8 }, (_, k) => traded(m(k), `1.${k}`));
    const l = line({ window: short, bars, dataThroughMs: m(8) });
    expect(l.kinds).toBe('CCCCC'); // m(0) … m(4): m(5) holds the end
    expect(l.prices).not.toContain('1.5');
    expect(line({ bars, dataThroughMs: m(3) }).kinds).toBe('CCC');
    expect(line({ bars, dataThroughMs: m(3) + 59_999 }).kinds).toBe('CCC');
    expect(line({ bars, dataThroughMs: null })).toEqual({
      m0: SM,
      kinds: '',
      prices: [],
      tradeTimes: [],
      highs: [],
      lows: [],
    });
  });

  it('keeps the exact digits (no float rounding)', () => {
    const l = line({
      bars: [traded(SM, '0.123456789012345678'), traded(m(1), '123456789.00000001')],
      lastVerified: new Map([[m(1), { timeMs: m(1) + 1, price: '123456789.00000002' }]]),
      dataThroughMs: m(2),
    });
    expect(l.prices).toEqual(['0.123456789012345678', '123456789.00000002']);
  });

  it('the minute kinds are the documented letters', () => {
    expect(MINUTE_KIND).toEqual({
      verified: 'V',
      close: 'C',
      quiet: 'Q',
      before: 'B',
      missing: 'M',
    });
  });
});

describe('spotGaps: runs of minutes without a candle', () => {
  it('merges equal states only; minutes outside every stored gap are NO_CANDLE', () => {
    const l: SpotLine = {
      m0: SM,
      kinds: 'VMMMCMM',
      prices: ['1', '1'],
      tradeTimes: [SM + 1],
      highs: ['1', '1'],
      lows: ['1', '1'],
    };
    expect(
      spotGaps(l, [
        { from: m(1), to: m(3), state: 'NO_BAR' },
        { from: m(3), to: m(4), state: 'FETCH_FAILED' },
      ]),
    ).toEqual([
      { from: m(1), to: m(3), state: 'NO_BAR' },
      { from: m(3), to: m(4), state: 'FETCH_FAILED' },
      { from: m(5), to: m(7), state: 'NO_CANDLE' },
    ]);
    expect(spotGaps({ ...l, kinds: 'VCCCC' }, [])).toEqual([]);
  });
});

describe('Futures observed quotes', () => {
  const q = (t: number, p: string, poll: string, s = t - 400): QuotePoint => ({
    t,
    s,
    p,
    src: 'TICK',
    poll,
  });

  it('mergeQuotes: the reference without its own sample row joins once, by receipt (then send, then id)', () => {
    const samples = [q(START + 2 * MIN, '1.1', '12'), q(START + MIN, '1', '10')];
    const ref = { ...q(START + 410, '1.02', '9', START + 10), src: 'PUBLICATION' as const };
    expect(mergeQuotes(samples, ref).map((x) => x.poll)).toEqual(['9', '10', '12']);
    expect(mergeQuotes([...samples, ref], ref).map((x) => x.poll)).toEqual(['9', '10', '12']);
    // Same receipt: the earlier send first; same send: the lower request id (as numbers, 9 < 10).
    const tie = [q(START + 5, '1', '10', START + 2), q(START + 5, '1', '9', START + 2)];
    expect(mergeQuotes(tie, null).map((x) => x.poll)).toEqual(['9', '10']);
    const sent = [q(START + 5, '1', '1', START + 3), q(START + 5, '1', '2', START + 1)];
    expect(mergeQuotes(sent, null).map((x) => x.poll)).toEqual(['2', '1']);
  });

  it('quoteGaps: only a whole calendar minute without an observation is a gap', () => {
    const at = (k: number, off: number) => q(m(k) + off, '1', String(k));
    // Every minute observed (publication inside the start minute, ticks just after each minute).
    expect(
      quoteGaps([at(0, 33_000), at(1, 400), at(2, 450), at(3, 420)], START, m(3) + 500),
    ).toEqual([]);
    // Observations exactly on :00.000 one minute apart are not a gap.
    expect(quoteGaps([at(1, 0), at(2, 0), at(3, 0)], m(1), m(3))).toEqual([]);
    // The m(2) tick is missing: from the m(1) observation to the m(3) one.
    expect(quoteGaps([at(1, 400), at(3, 420)], START, m(3) + 500)).toEqual([
      { from: m(1) + 400, to: m(3) + 420, trailing: false },
    ]);
    // Nothing from t = 0 until m(2): a leading gap from the start.
    expect(quoteGaps([at(2, 400)], START, m(2) + 500)).toEqual([
      { from: START, to: m(2) + 400, trailing: false },
    ]);
    // Nothing since m(1) up to now (m(4)): a trailing gap.
    expect(quoteGaps([at(1, 400)], START, m(4) + 10)).toEqual([
      { from: m(1) + 400, to: m(4) + 10, trailing: true },
    ]);
    expect(quoteGaps([at(1, 400)], START, m(2) + 59_999)).toEqual([]);
    expect(quoteGaps([], START, m(1) + 1)).toEqual([]);
    expect(quoteGaps([], START, m(2))).toEqual([{ from: START, to: m(2), trailing: true }]);
  });

  it('quoteColumns: receipt − start, receipt − send, exact price, source letter', () => {
    const pts: QuotePoint[] = [
      { t: START + 410, s: START + 10, p: '1.020', src: 'PUBLICATION', poll: '1' },
      { t: START + 9_000, s: START + 6_500, p: '1.03', src: 'RETRY', poll: '2' },
      { t: m(2) + 700, s: m(2), p: '0.995', src: 'TICK', poll: '3' },
    ];
    expect(quoteColumns(pts, START)).toEqual({
      t: [410, 9_000, m(2) + 700 - START],
      lag: [400, 2_500, 700],
      p: ['1.020', '1.03', '0.995'],
      src: 'PRT',
    });
  });
});

describe('live refresh: prefix hash, tail and signature', () => {
  it('fnv1a is the standard 32-bit FNV-1a (the dashboard computes the same)', () => {
    expect(fnv1a('')).toBe('811c9dc5');
    expect(fnv1a('a')).toBe('e40c292c');
    expect(fnv1a('foobar')).toBe('bf9cf968');
  });

  const full: SpotLine = {
    m0: SM,
    kinds: 'BVCQMCV',
    prices: ['1.02', '1.05', '1.05', '1.1', '0.98'],
    tradeTimes: [m(1) + 50_000, m(6) + 20_000],
    highs: ['1.03', '1.06', '1.05', '1.12', '1.01'],
    lows: ['1.01', '1.04', '1.05', '1.09', '0.97'],
  };
  const fut = { t: [410, 60_700, 125_400, 185_400], p: ['1.02', '1.02', '1.03', '0.995'] };
  const cdl = {
    m0: m(1),
    kinds: 'TZMT',
    highs: ['1.04', '1.02', '1.05'],
    lows: ['1.01', '1.02', '1.0'],
    closes: ['1.02', '1.02', '1.03'],
  };

  it('head + tail rebuild the line at every split', () => {
    for (let k = 0; k <= full.kinds.length; k++) {
      const tail = lineTail(full, k);
      const headKinds = full.kinds.slice(0, k);
      const nPrices = [...headKinds].filter((c) => 'VCQ'.includes(c)).length;
      const nTrades = [...headKinds].filter((c) => c === 'V').length;
      expect(tail.m0).toBe(full.m0);
      expect(headKinds + tail.kinds).toBe(full.kinds);
      expect([...full.prices.slice(0, nPrices), ...tail.prices]).toEqual(full.prices);
      expect([...full.tradeTimes.slice(0, nTrades), ...tail.tradeTimes]).toEqual(full.tradeTimes);
      expect([...full.highs.slice(0, nPrices), ...tail.highs]).toEqual(full.highs);
      expect([...full.lows.slice(0, nPrices), ...tail.lows]).toEqual(full.lows);
    }
    for (let k = 0; k <= cdl.kinds.length; k++) {
      const tail = candleTail(cdl, k);
      const n = [...cdl.kinds.slice(0, k)].filter((c) => c !== 'M').length;
      expect(cdl.kinds.slice(0, k) + tail.kinds).toBe(cdl.kinds);
      expect([...cdl.highs.slice(0, n), ...tail.highs]).toEqual(cdl.highs);
      expect([...cdl.closes.slice(0, n), ...tail.closes]).toEqual(cdl.closes);
    }
  });

  it('the prefix hash depends on the prefix only, and on every part of it', () => {
    const h = prefixHash(full, fut, cdl, 4, 2, 2);
    // A chart holding exactly that prefix computes the same hash.
    const held = {
      kinds: full.kinds.slice(0, 4),
      prices: full.prices.slice(0, 3),
      tradeTimes: full.tradeTimes.slice(0, 1),
      highs: full.highs.slice(0, 3),
      lows: full.lows.slice(0, 3),
    };
    const heldCandles = {
      ...cdl,
      kinds: 'TZ',
      highs: ['1.04', '1.02'],
      lows: ['1.01', '1.02'],
      closes: ['1.02', '1.02'],
    };
    expect(
      prefixHash(held, { t: fut.t.slice(0, 2), p: fut.p.slice(0, 2) }, heldCandles, 4, 2, 2),
    ).toBe(h);
    // Changes after the prefix do not move it.
    expect(
      prefixHash(
        { ...full, kinds: 'BVCQMMM' },
        { ...fut, p: ['1.02', '1.02', '9', '9'] },
        { ...cdl, kinds: 'TZMM' },
        4,
        2,
        2,
      ),
    ).toBe(h);
    // Any change inside it does.
    expect(prefixHash({ ...full, kinds: 'BVVQMCV' }, fut, cdl, 4, 2, 2)).not.toBe(h);
    expect(
      prefixHash({ ...full, prices: ['1.02', '1.06', '1.05', '1.1', '0.98'] }, fut, cdl, 4, 2, 2),
    ).not.toBe(h);
    expect(
      prefixHash({ ...full, tradeTimes: [m(1) + 50_001, m(6) + 20_000] }, fut, cdl, 4, 2, 2),
    ).not.toBe(h);
    expect(
      prefixHash({ ...full, highs: ['1.03', '1.07', '1.05', '1.12', '1.01'] }, fut, cdl, 4, 2, 2),
    ).not.toBe(h);
    expect(
      prefixHash({ ...full, lows: ['1.0', '1.04', '1.05', '1.09', '0.97'] }, fut, cdl, 4, 2, 2),
    ).not.toBe(h);
    expect(prefixHash(full, { ...fut, t: [411, 60_700, 125_400, 185_400] }, cdl, 4, 2, 2)).not.toBe(
      h,
    );
    expect(
      prefixHash(full, { ...fut, p: ['1.021', '1.02', '1.03', '0.995'] }, cdl, 4, 2, 2),
    ).not.toBe(h);
    expect(prefixHash(full, fut, { ...cdl, kinds: 'TTMT' }, 4, 2, 2)).not.toBe(h);
    expect(prefixHash(full, fut, { ...cdl, highs: ['1.05', '1.02', '1.05'] }, 4, 2, 2)).not.toBe(h);
    expect(prefixHash(full, fut, { ...cdl, closes: ['1.02', '1.03', '1.03'] }, 4, 2, 2)).not.toBe(
      h,
    );
    expect(prefixHash(full, fut, cdl, 5, 2, 2)).not.toBe(h);
    expect(prefixHash(full, fut, cdl, 4, 3, 2)).not.toBe(h);
    expect(prefixHash(full, fut, cdl, 4, 2, 3)).not.toBe(h);
    // Nothing held: a fixed value, with or without data.
    expect(prefixHash(null, null, null, 0, 0, 0)).toBe(prefixHash(full, fut, cdl, 0, 0, 0));
  });

  it('parseHave accepts exactly `<spot minutes>.<futures points>.<candle minutes>.<8 hex digits>`', () => {
    expect(parseHave('12.34.56.0123abcd')).toEqual({
      spotMinutes: 12,
      futuresPoints: 34,
      candleMinutes: 56,
      hash: '0123abcd',
    });
    expect(parseHave('0.0.0.00000000')).toEqual({
      spotMinutes: 0,
      futuresPoints: 0,
      candleMinutes: 0,
      hash: '00000000',
    });
    for (const bad of [
      undefined,
      '',
      '1.2',
      '1.2.3',
      // A dashboard from before the candles: never a match, so it gets everything.
      '1.2.0123abcd',
      '1.2.3.0123ABCD',
      '1.2.3.0123abc',
      '1234567.1.1.00000000',
      '-1.2.3.00000000',
    ])
      expect(parseHave(bad)).toBeNull();
  });

  it('candle columns: one kind per minute, values of the stored minutes only', () => {
    const b = (k: number, h: string, l: string, c: string, q: string) => ({
      openMs: m(k),
      high: new D(h),
      low: new D(l),
      close: new D(c),
      qty: new D(q),
    });
    expect(
      candleColumns(
        [
          b(1, '2', '1', '1.5', '3'),
          b(2, '1.5', '1.5', '1.5', '0'),
          b(4, '1.6', '1.4', '1.5', '1'),
        ],
        m(1),
        m(5),
      ),
    ).toEqual({
      m0: m(1),
      kinds: 'TZMT',
      highs: ['2', '1.5', '1.6'],
      lows: ['1', '1.5', '1.4'],
      closes: ['1.5', '1.5', '1.5'],
    });
  });

  it('pathSignature: stable for equal values, moved by any change', () => {
    const a = pathSignature({ x: 1, through: '2030-01-02T00:16:00.000Z' });
    expect(a).toMatch(/^[0-9a-f]{20}$/);
    expect(pathSignature({ x: 1, through: '2030-01-02T00:16:00.000Z' })).toBe(a);
    expect(pathSignature({ x: 1, through: '2030-01-02T00:17:00.000Z' })).not.toBe(a);
  });
});

describe('GET /api/observations/:id/path query', () => {
  it('takes no range: optional `unless` (hex) and `have`; anything else is ignored', () => {
    expect(ObservationPathQuerySchema.parse({})).toEqual({});
    expect(ObservationPathQuerySchema.parse({ unless: '33a614c8ca436eaca47c' })).toEqual({
      unless: '33a614c8ca436eaca47c',
    });
    expect(ObservationPathQuerySchema.parse({ have: '5789.5794.0123abcd' })).toEqual({
      have: '5789.5794.0123abcd',
    });
    // Zod objects drop unknown keys: an old `range` parameter is accepted and has no effect.
    expect(ObservationPathQuerySchema.safeParse({ range: '1h' })).toEqual({
      success: true,
      data: {},
    });
    for (const bad of [
      { unless: 'XYZ' },
      { unless: 'a'.repeat(65) },
      { have: '5789.5794.0123abc' },
      { have: '5789.0123abcd' },
      { have: '1.2.0123ABCD' },
    ])
      expect(ObservationPathQuerySchema.safeParse(bad).success).toBe(false);
  });
});
