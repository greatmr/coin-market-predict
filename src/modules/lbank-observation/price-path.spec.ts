import { describe, expect, it } from 'vitest';

import { D } from '../../common/utils/decimal.js';

import { ObservationPathQuerySchema } from '../dashboard/dto/observation.dto.js';

import type { Bar } from './observation-rules.js';
import {
  MAX_BUCKETS,
  MIN_ALL_MS,
  type PathDomain,
  type QuotePoint,
  type SpotSeriesInput,
  bucketMsFor,
  mergeQuotes,
  pathDomain,
  quoteBuckets,
  quoteGaps,
  spotAnchor,
  spotSeries,
} from './price-path.js';

/** Every value is SYNTHETIC. */
const MIN = 60_000;
const H = 3_600_000;
const ms = (iso: string) => Date.parse(iso);
const START = ms('2030-01-02T00:15:32.457Z'); // inside its minute, as on production
const SM = ms('2030-01-02T00:15:00.000Z');
const W = { startMs: START, endMs: START + 168 * H };
const m = (k: number) => SM + k * MIN;

const bar = (openMs: number, o: string, h: string, l: string, c: string, v: string): Bar => ({
  openMs,
  open: new D(o),
  high: new D(h),
  low: new D(l),
  close: new D(c),
  volume: new D(v),
});

describe('pathDomain: the shared time axis from t = 0', () => {
  it('each preset starts at the window start and spans its length', () => {
    const now = START + 3 * H;
    expect(pathDomain('15m', W, now)).toEqual({ fromMs: START, toMs: START + 15 * MIN });
    expect(pathDomain('1h', W, now)).toEqual({ fromMs: START, toMs: START + H });
    expect(pathDomain('24h', W, now)).toEqual({ fromMs: START, toMs: START + 24 * H });
  });

  it("'all' runs to now, never shorter than 15 minutes, and is the whole window once it ended", () => {
    expect(pathDomain('all', W, START + 5 * MIN)).toEqual({
      fromMs: START,
      toMs: START + MIN_ALL_MS,
    });
    expect(pathDomain('all', W, START + 3 * H + 7)).toEqual({
      fromMs: START,
      toMs: START + 3 * H + 7,
    });
    expect(pathDomain('all', W, W.endMs + 5 * H)).toEqual({ fromMs: START, toMs: W.endMs });
    expect(pathDomain('all', W, W.endMs)).toEqual({ fromMs: START, toMs: W.endMs });
  });

  it('never runs past the window end', () => {
    const short = { startMs: START, endMs: START + 30 * MIN };
    expect(pathDomain('1h', short, START)).toEqual({ fromMs: START, toMs: short.endMs });
    expect(pathDomain('24h', short, START)).toEqual({ fromMs: START, toMs: short.endMs });
    expect(pathDomain('all', short, START + H)).toEqual({ fromMs: START, toMs: short.endMs });
  });
});

describe('bucketMsFor: the narrowest interval that keeps a range readable', () => {
  const span = (msLong: number): PathDomain => ({ fromMs: START, toMs: START + msLong });
  it.each([
    ['15 min', 15 * MIN, 1],
    ['1 h', H, 1],
    ['exactly 6 h', 6 * H, 1],
    ['6 h + 1 ms', 6 * H + 1, 2],
    ['6 h + 1 min', 6 * H + MIN, 2],
    ['24 h', 24 * H, 5],
    ['72 h', 72 * H, 15],
    ['168 h', 168 * H, 30],
  ])('%s → %i-minute intervals', (_label, long, minutes) => {
    const b = bucketMsFor(span(long));
    expect(b).toBe(minutes * MIN);
    expect(Math.ceil(long / b)).toBeLessThanOrEqual(MAX_BUCKETS);
  });
});

describe('spotAnchor: no candle that can carry a price from before t = 0', () => {
  it('reference in the partial start minute: candles from the next whole minute', () => {
    expect(spotAnchor(W, START + 7_666, [])).toEqual({
      drawFromMs: m(1),
      basis: 'REFERENCE_MINUTE',
    });
  });

  it('a start exactly on a minute: that minute holds the reference but its OPEN is the previous close', () => {
    const w = { startMs: SM, endMs: SM + 168 * H };
    expect(spotAnchor(w, SM + 500, [])).toEqual({ drawFromMs: m(1), basis: 'REFERENCE_MINUTE' });
  });

  it('a delayed reference (a later minute): candles from the minute after it', () => {
    expect(spotAnchor(W, m(3) + 12_000, [])).toEqual({
      drawFromMs: m(4),
      basis: 'REFERENCE_MINUTE',
    });
  });

  it('reference unknown: after the first WHOLE minute with trades (the partial start minute never counts)', () => {
    const bars = [
      bar(m(0), '7', '7', '1', '1', '3'), // the start minute: may hold only pre-start trades
      bar(m(1), '1', '1', '1', '1', '0'),
      bar(m(2), '1', '1.2', '0.9', '1.1', '2'),
      bar(m(3), '1.1', '1.1', '1.1', '1.1', '1'),
    ];
    expect(spotAnchor(W, null, bars)).toEqual({
      drawFromMs: m(3),
      basis: 'FIRST_TRADED_MINUTE',
    });
    // On a minute boundary the start minute is whole: its close is a trade after t = 0.
    const w = { startMs: SM, endMs: SM + 168 * H };
    expect(spotAnchor(w, null, bars)).toEqual({ drawFromMs: m(1), basis: 'FIRST_TRADED_MINUTE' });
  });

  it('nothing traded after t = 0 yet: no candle can be drawn', () => {
    expect(spotAnchor(W, null, [])).toBeNull();
    expect(
      spotAnchor(W, null, [bar(m(0), '1', '9', '1', '1', '4'), bar(m(1), '1', '1', '1', '1', '0')]),
    ).toBeNull();
  });
});

describe('spotSeries: what a Spot chart may draw', () => {
  // Start 00:15:32.457. 00:15 partial (a pre-start 7); 00:16–00:17 quiet (they repeat a pre-start
  // price); 00:18 holds the delayed reference; 00:19–00:20 traded; 00:21 missing with a stored
  // NO_BAR gap; 00:22 missing without one; 00:23 quiet after the reference; 00:24 traded.
  const bars = [
    bar(m(0), '1', '7', '1', '1.5', '3'),
    bar(m(1), '1.5', '1.5', '1.5', '1.5', '0'),
    bar(m(2), '1.5', '1.5', '1.5', '1.5', '0'),
    bar(m(3), '1.5', '1.5', '1', '1', '1'),
    bar(m(4), '1.0', '1.2', '0.9', '1.1', '0.1'),
    bar(m(5), '1.1', '1.3', '1.0', '1.2', '0.2'),
    bar(m(8), '1.2', '1.2', '1.2', '1.2', '0'),
    bar(m(9), '1.2', '1.25', '1.15', '1.2', '0.3'),
  ];
  const input = (over: Partial<SpotSeriesInput> = {}): SpotSeriesInput => ({
    window: W,
    domain: pathDomain('15m', W, START + H),
    bucketMs: MIN,
    dataThroughMs: m(10),
    anchor: spotAnchor(W, m(3) + 10_000, bars),
    bars,
    storedGaps: [{ from: m(6), to: m(7), state: 'NO_BAR' }],
    highest: new D('1.3'),
    lowest: new D('0.9'),
    ...over,
  });

  it('one-minute candles only after the reference minute; earlier minutes are counted, never drawn', () => {
    const s = spotSeries(input());
    // The grid starts at the first whole minute: the partial start minute is never a candle.
    expect(s.buckets.map((b) => b.t)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9].map(m));
    expect(s.buckets.some((b) => b.t === m(0))).toBe(false);
    const at = (k: number) => s.buckets.find((b) => b.t === m(k))!;
    expect(at(1)).toMatchObject({ n: 0, quiet: 1, tradesOnly: 0, o: null, h: null, v: null });
    expect(at(2)).toMatchObject({ n: 0, quiet: 1, o: null });
    expect(at(3)).toMatchObject({ n: 0, quiet: 0, tradesOnly: 1, o: null, l: null });
    expect(at(4)).toEqual({
      t: m(4),
      u: m(5),
      o: '1',
      h: '1.2',
      l: '0.9',
      c: '1.1',
      v: '0.1',
      n: 1,
      traded: 1,
      quiet: 0,
      tradesOnly: 0,
      missing: 0,
    });
    expect(at(6)).toMatchObject({ n: 0, missing: 1, o: null });
    expect(at(7)).toMatchObject({ n: 0, missing: 1 });
    // A quiet minute after the reference repeats a price from after t = 0: drawn, not traded.
    expect(at(8)).toMatchObject({ n: 1, traded: 0, quiet: 0, o: '1.2', h: '1.2', v: '0' });
    expect(s.buckets.at(-1)!.t).toBe(m(9)); // nothing at or after the data-through time (00:25)
    expect(s.beyond).toEqual([]);
  });

  it('missing minutes become gaps with the stored state that covers them, else NO_CANDLE', () => {
    expect(spotSeries(input()).gaps).toEqual([
      { from: m(6), to: m(7), state: 'NO_BAR' },
      { from: m(7), to: m(8), state: 'NO_CANDLE' },
    ]);
    // Equal states merge into one run; the partial start minute's own gap is listed too.
    const s = spotSeries(
      input({
        bars: bars.filter((b) => b.openMs !== m(0)),
        storedGaps: [{ from: m(6), to: m(8), state: 'FETCH_FAILED' }],
      }),
    );
    expect(s.gaps).toEqual([
      { from: m(0), to: m(1), state: 'NO_CANDLE' },
      { from: m(6), to: m(8), state: 'FETCH_FAILED' },
    ]);
  });

  it('several minutes per interval: exact open, high, low, close and volume of the drawn candles', () => {
    const s = spotSeries(
      input({ domain: { fromMs: START, toMs: START + 24 * H }, bucketMs: 5 * MIN }),
    );
    expect(s.buckets).toEqual([
      {
        t: m(1),
        u: m(6),
        o: '1',
        h: '1.3',
        l: '0.9',
        c: '1.2',
        v: '0.3', // 0.1 + 0.2, exact
        n: 2,
        traded: 2,
        quiet: 2,
        tradesOnly: 1,
        missing: 0,
      },
      {
        t: m(6),
        u: m(10), // the data-through time, not the nominal interval end
        o: '1.2',
        h: '1.25',
        l: '1.15',
        c: '1.2',
        v: '0.3',
        n: 2,
        traded: 1,
        quiet: 0,
        tradesOnly: 0,
        missing: 2,
      },
    ]);
  });

  it('the partial last minute and anything past the data-through time are never drawn', () => {
    const w = { startMs: START, endMs: START + 5 * MIN }; // ends inside minute 00:20
    const b = [
      bar(m(0), '1', '1', '1', '1', '1'),
      bar(m(1), '1', '1.1', '1', '1', '1'),
      bar(m(2), '1', '1.1', '1', '1', '1'),
      bar(m(3), '1', '1.1', '1', '1', '1'),
      bar(m(4), '1', '1.1', '1', '1', '1'),
      bar(m(5), '1', '9', '0.1', '1', '3'), // the end minute: trades after the end
    ];
    const all = spotSeries({
      window: w,
      domain: { fromMs: START, toMs: w.endMs },
      bucketMs: MIN,
      dataThroughMs: m(6),
      anchor: spotAnchor(w, START + 1_000, b),
      bars: b,
      storedGaps: [],
      highest: new D('1.1'),
      lowest: new D('1'),
    });
    expect(all.buckets.map((x) => x.t)).toEqual([m(1), m(2), m(3), m(4)]);
    expect(all.buckets.some((x) => x.h === '9' || x.l === '0.1')).toBe(false);
    expect(all.beyond).toEqual([]);
    const early = spotSeries({
      window: w,
      domain: { fromMs: START, toMs: w.endMs },
      bucketMs: MIN,
      dataThroughMs: m(3),
      anchor: spotAnchor(w, START + 1_000, b),
      bars: b,
      storedGaps: [],
      highest: null,
      lowest: null,
    });
    expect(early.buckets.map((x) => [x.t, x.u])).toEqual([
      [m(1), m(2)],
      [m(2), m(3)],
    ]);
    expect(early.gaps).toEqual([]);
  });

  it('a drawn range beyond a verified extreme is reported, never hidden', () => {
    const s = spotSeries(input({ highest: new D('1.25'), lowest: new D('0.95') }));
    expect(s.beyond).toEqual([
      { t: m(4), side: 'LOW' },
      { t: m(5), side: 'HIGH' },
    ]);
  });

  it('nothing fetched yet: no candle, no gap', () => {
    const s = spotSeries(input({ dataThroughMs: null, bars: [], anchor: null }));
    expect(s).toEqual({ buckets: [], gaps: [], beyond: [] });
  });
});

describe('Futures observed quotes', () => {
  const S = ms('2030-01-02T00:07:05.852Z');
  const q = (t: string | number, p: string, poll: string, s?: number): QuotePoint => {
    const at = typeof t === 'number' ? t : ms(t);
    return { t: at, s: s ?? at - 400, p, src: 'TICK', poll };
  };

  it('mergeQuotes: the reference is added once (its own sample row may be missing), by receipt, then send, then request id', () => {
    const ref: QuotePoint = { ...q(S + 410, '1.02', '7', S + 10), src: 'PUBLICATION' };
    const samples = [q('2030-01-02T00:08:00.400Z', '1.03', '10'), q(S + 410, '1.02', '9', S + 10)];
    expect(mergeQuotes(samples, ref).map((x) => x.poll)).toEqual(['7', '9', '10']);
    // Already among the samples (same request): never twice.
    expect(mergeQuotes([...samples, ref], ref).map((x) => x.poll)).toEqual(['7', '9', '10']);
    expect(mergeQuotes(samples, null).map((x) => x.poll)).toEqual(['9', '10']);
    // Equal receipt and send: request ids compare as numbers, not text ('10' after '9').
    const tie = [q(S + 500, '1', '10', S + 100), q(S + 500, '1', '9', S + 100)];
    expect(mergeQuotes(tie, null).map((x) => x.poll)).toEqual(['9', '10']);
  });

  it('quoteGaps: a gap only when a whole minute passed without an observation', () => {
    const pts = [
      q(S + 400, '1', '1'),
      q('2030-01-02T00:08:00.400Z', '1', '2'),
      q('2030-01-02T00:09:00.400Z', '1', '3'),
      q('2030-01-02T00:11:00.400Z', '1', '4'), // the 00:10 tick is missing
    ];
    expect(quoteGaps(pts, S, ms('2030-01-02T00:12:30.000Z'))).toEqual([
      {
        from: ms('2030-01-02T00:09:00.400Z'),
        to: ms('2030-01-02T00:11:00.400Z'),
        trailing: false,
      },
    ]);
    // After the latest: only once a whole minute has passed.
    expect(quoteGaps(pts, S, ms('2030-01-02T00:12:59.999Z'))).toHaveLength(1);
    expect(quoteGaps(pts, S, ms('2030-01-02T00:13:00.000Z')).at(-1)).toEqual({
      from: ms('2030-01-02T00:11:00.400Z'),
      to: ms('2030-01-02T00:13:00.000Z'),
      trailing: true,
    });
  });

  it('quoteGaps: observations exactly on the minute, and the first observation late after t = 0', () => {
    const on = [q('2030-01-02T00:08:00.000Z', '1', '1'), q('2030-01-02T00:09:00.000Z', '1', '2')];
    expect(quoteGaps(on, ms('2030-01-02T00:07:59.000Z'), ms('2030-01-02T00:09:30.000Z'))).toEqual(
      [],
    );
    const skip = [q('2030-01-02T00:08:00.000Z', '1', '1'), q('2030-01-02T00:10:00.000Z', '1', '2')];
    expect(quoteGaps(skip, ms('2030-01-02T00:07:59.000Z'), ms('2030-01-02T00:10:10.000Z'))).toEqual(
      [
        {
          from: ms('2030-01-02T00:08:00.000Z'),
          to: ms('2030-01-02T00:10:00.000Z'),
          trailing: false,
        },
      ],
    );
    // The publication request failed: the first price arrived two minutes after t = 0.
    const late = [q('2030-01-02T00:09:00.300Z', '1', '1')];
    expect(quoteGaps(late, S, ms('2030-01-02T00:09:10.000Z'))).toEqual([
      { from: S, to: ms('2030-01-02T00:09:00.300Z'), trailing: false },
    ]);
    // Nothing observed at all.
    expect(quoteGaps([], S, S + 3 * MIN)).toEqual([{ from: S, to: S + 3 * MIN, trailing: true }]);
    expect(quoteGaps([], S, S + 30_000)).toEqual([]);
  });

  it('quoteBuckets: the first interval begins at t = 0; ties keep the earliest receipt', () => {
    const w = { startMs: S, endMs: S + 168 * H };
    const grid = ms('2030-01-02T00:08:00.000Z');
    const pts = [
      q(S + 400, '1.02', '1'),
      q('2030-01-02T00:08:00.400Z', '1.05', '2'),
      q('2030-01-02T00:09:00.400Z', '1.05', '3'), // equal high: the earlier one stays
      q('2030-01-02T00:12:59.999Z', '0.99', '4'),
      q('2030-01-02T00:13:00.400Z', '1.01', '5'),
    ];
    expect(quoteBuckets(pts, w, 5 * MIN)).toEqual([
      {
        t: S,
        u: grid + 5 * MIN,
        n: 4,
        first: { t: S + 400, p: '1.02' },
        last: { t: ms('2030-01-02T00:12:59.999Z'), p: '0.99' },
        hi: { t: ms('2030-01-02T00:08:00.400Z'), p: '1.05' },
        lo: { t: ms('2030-01-02T00:12:59.999Z'), p: '0.99' },
      },
      {
        t: grid + 5 * MIN,
        u: grid + 10 * MIN,
        n: 1,
        first: { t: ms('2030-01-02T00:13:00.400Z'), p: '1.01' },
        last: { t: ms('2030-01-02T00:13:00.400Z'), p: '1.01' },
        hi: { t: ms('2030-01-02T00:13:00.400Z'), p: '1.01' },
        lo: { t: ms('2030-01-02T00:13:00.400Z'), p: '1.01' },
      },
    ]);
    // An interval is never longer than the window.
    const short = { startMs: S, endMs: S + 7 * MIN };
    expect(
      quoteBuckets([q('2030-01-02T00:13:30.000Z', '1', '6')], short, 5 * MIN).map((b) => [
        b.t,
        b.u,
      ]),
    ).toEqual([[grid + 5 * MIN, short.endMs]]);
    // Exact comparison: 0.30 and 0.3 are the same price, the earlier observation stays.
    const eq = quoteBuckets([q(S + 1_000, '0.30', '1'), q(S + 2_000, '0.3', '2')], w, 5 * MIN)[0]!;
    expect([eq.hi.t, eq.lo.t]).toEqual([S + 1_000, S + 1_000]);
  });
});

describe('GET /api/observations/:id/path query', () => {
  it('defaults to the first hour and accepts only the presets', () => {
    expect(ObservationPathQuerySchema.parse({})).toEqual({ range: '1h' });
    for (const range of ['15m', '1h', '24h', 'all'])
      expect(ObservationPathQuerySchema.parse({ range })).toEqual({ range });
    expect(ObservationPathQuerySchema.safeParse({ range: '2h' }).success).toBe(false);
    expect(ObservationPathQuerySchema.safeParse({ range: '' }).success).toBe(false);
  });
});
