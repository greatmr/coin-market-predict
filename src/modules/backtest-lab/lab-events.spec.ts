import { describe, expect, it } from 'vitest';

import { FUTURES_QUOTE_RULES_VERSION } from '../lbank-observation/futures-quote-rules.js';

import { requireLabAdapter } from './engine.js';
import {
  type LabBar,
  type LabObsRow,
  buildCandles,
  byStartThenId,
  ceilMin,
  floorMin,
  longestHole,
  planEvent,
  toLabEvent,
} from './lab-events.js';
import { MINUTE_MS } from './lab.constants.js';

const M = MINUTE_MS;
const H = 3_600_000;
/** Synthetic observation start, not on a minute boundary (10:07:06.250). */
const START = Date.parse('2026-12-01T10:07:06.250Z');
const FIRST = ceilMin(START);

const row = (over: Partial<LabObsRow> = {}): LabObsRow => ({
  id: '00000000-0000-4000-8000-000000000001',
  symbol: 'SYNTH',
  cmcId: '990001',
  stars: 3,
  points: '85.5',
  startMs: START,
  startUs: String(START * 1000 + 123),
  endMs: START + 168 * H,
  fStatus: 'ACTIVE',
  fRules: FUTURES_QUOTE_RULES_VERSION,
  fMapping: 'OK',
  contract: 'SYNTHUSDT',
  refPoll: '42',
  refSentMs: START + 100,
  refAtMs: START + 900,
  refPrice: '1.2345',
  syncFromMs: floorMin(START),
  syncUntilMs: FIRST + 30 * M,
  ...over,
});

const plan = (r: LabObsRow, nowMs = START + 30 * 24 * H) => {
  const p = planEvent(r, nowMs);
  if (!('plan' in p)) throw new Error(`skipped: ${p.skip}`);
  return p.plan;
};

const bar = (ms: number, h: string, l: string, c: string, traded = true): LabBar => ({
  ms,
  h,
  l,
  c,
  traded,
});

describe('Backtest Lab events from the stored observation (README § 4.1–4.2)', () => {
  it('reads the window from ceil(start) to the candle read-through, never past the end or the forming minute', () => {
    const p = plan(row());
    expect(p.firstMs).toBe(Date.parse('2026-12-01T10:08:00.000Z'));
    expect(p.untilMs).toBe(FIRST + 30 * M);
    expect(p.ref).toEqual({ t: START + 900, p: 1.2345 });
    expect(p.contract).toBe('SYNTHUSDT');
    // The minute that is still forming (now 10:17:59) is never read.
    expect(plan(row(), Date.parse('2026-12-01T10:17:59.999Z')).untilMs).toBe(
      Date.parse('2026-12-01T10:17:00.000Z'),
    );
    // Read through past the window: the window's last whole minute ends it.
    const end = START + 168 * H;
    expect(plan(row({ syncUntilMs: end + 5 * H })).untilMs).toBe(floorMin(end));
    // Nothing read yet: an empty range at the first minute.
    expect(plan(row({ syncUntilMs: floorMin(START) })).untilMs).toBe(FIRST);
  });

  it.each([
    [{ startMs: null }, 'NO_WINDOW'],
    [{ endMs: null }, 'NO_WINDOW'],
    [{ fStatus: null }, 'NO_FUTURES_ROW'],
    [{ fRules: 'lbank-futures-sampled-1' }, 'FUTURES_OLD_METHOD'],
    [{ fStatus: 'NO_CONTRACT' }, 'NO_FUTURES_CONTRACT'],
    [{ fMapping: 'NONE' }, 'NO_FUTURES_CONTRACT'],
    [{ fStatus: 'MAPPING_AMBIGUOUS' }, 'FUTURES_MAPPING_AMBIGUOUS'],
    [{ fStatus: 'MAPPING_UNKNOWN' }, 'FUTURES_MAPPING_UNKNOWN'],
    [{ fMapping: 'PENDING' }, 'FUTURES_MAPPING_PENDING'],
    [{ contract: null }, 'FUTURES_MAPPING_PENDING'],
    [{ refPoll: null }, 'NO_REFERENCE'],
    [{ refSentMs: null }, 'NO_REFERENCE'],
    [{ refAtMs: null }, 'NO_REFERENCE'],
    [{ refPrice: null }, 'NO_REFERENCE'],
    [{ refPrice: '0' }, 'NO_REFERENCE'],
    [{ syncFromMs: null, syncUntilMs: null }, 'CANDLES_NOT_READ'],
    // Candles read only from a later minute: the window's first minutes are not covered.
    [{ syncFromMs: FIRST + M }, 'CANDLES_NOT_READ'],
  ] as Array<[Partial<LabObsRow>, string]>)('%o is not a usable event: %s', (over, reason) => {
    expect(planEvent(row(over), START + 24 * H)).toEqual({ skip: reason });
  });

  it('builds one candle per traded minute at its minute START, open = previous traded close', () => {
    const bars = [
      bar(FIRST, '1.3', '1.1', '1.2'),
      // FIRST + 1 min: no stored candle at all
      bar(FIRST + 2 * M, '1.2', '1.2', '1.2', false), // no trade: no candle, no invented price
      bar(FIRST + 3 * M, '1.5', '1.25', '1.4'), // open 1.2 is below its low: low becomes 1.2
      bar(FIRST + 4 * M, '1.6', '0', '1.5'), // a non-positive price is not a candle
      bar(FIRST + 5 * M, '1.45', '1.3', '1.35'),
      bar(FIRST + 6 * M, '9', '9', '9'), // at untilMs: not read
    ];
    const c = buildCandles(bars, FIRST, FIRST + 6 * M);
    expect(c.missing).toEqual([FIRST + M]);
    expect(c.path).not.toBeNull();
    const p = c.path!;
    expect(p.n).toBe(3);
    expect(p.dur).toBe(M);
    expect(Array.from(p.t)).toEqual([FIRST, FIRST + 3 * M, FIRST + 5 * M]);
    expect(Array.from(p.o)).toEqual([1.2, 1.2, 1.4]);
    expect(Array.from(p.h)).toEqual([1.3, 1.5, 1.45]);
    expect(Array.from(p.l)).toEqual([1.1, 1.2, 1.3]);
    expect(Array.from(p.c)).toEqual([1.2, 1.4, 1.35]);
    expect(buildCandles([], FIRST, FIRST + 6 * M)).toEqual({
      path: null,
      missing: [0, 1, 2, 3, 4, 5].map((i) => FIRST + i * M),
    });
  });

  /** The Research API's candle columns of these bars (price-path.ts `candleColumns`). */
  const columns = (bars: LabBar[], from: number, to: number) => {
    const at = new Map(bars.map((b) => [b.ms, b]));
    const cols = {
      m0: new Date(from).toISOString(),
      kinds: '',
      highs: [] as string[],
      lows: [] as string[],
      closes: [] as string[],
    };
    for (let m = from; m < to; m += M) {
      const b = at.get(m);
      if (!b) {
        cols.kinds += 'M';
        continue;
      }
      cols.kinds += b.traded ? 'T' : 'Z';
      cols.highs.push(b.h);
      cols.lows.push(b.l);
      cols.closes.push(b.c);
    }
    return cols;
  };
  const adapterCandles = (bars: LabBar[], from: number, to: number) => {
    const ev = requireLabAdapter().toEvent(
      {
        id: 'x',
        symbol: 'SYNTH',
        cmcId: 990001,
        stars: 3,
        window: {
          start: new Date(START).toISOString(),
          end: new Date(START + 168 * H).toISOString(),
        },
        futuresSampled: { contract: 'SYNTHUSDT', status: 'ACTIVE' },
      },
      {
        futures: {
          candles: columns(bars, from, to),
          reference: { price: '1.2345', at: new Date(START + 900).toISOString() },
          points: null,
          status: 'ACTIVE',
        },
      },
    );
    return ev.fut!.candles!;
  };
  const arrays = (p: {
    t: ArrayLike<number>;
    o: ArrayLike<number>;
    h: ArrayLike<number>;
    l: ArrayLike<number>;
    c: ArrayLike<number>;
  }) => [p.t, p.o, p.h, p.l, p.c].map((a) => Array.from(a));

  /** A synthetic minute series: every third minute without a trade. */
  const series = (n: number, skip: (i: number) => boolean = () => false) =>
    Array.from({ length: n }, (_, i) => i)
      .filter((i) => !skip(i))
      .map((i) => {
        const c = (1 + Math.sin(i / 3) / 10).toFixed(6);
        return bar(
          FIRST + i * M,
          (Number(c) * 1.004).toFixed(6),
          (Number(c) * 0.995).toFixed(6),
          c,
          i % 3 !== 2,
        );
      });

  it('equals the Lab adapter (api.js toEvent) minute for minute when no minute is missing', () => {
    const bars = series(40);
    expect(arrays(buildCandles(bars, FIRST, FIRST + 40 * M).path!)).toEqual(
      arrays(adapterCandles(bars, FIRST, FIRST + 40 * M)),
    );
  });

  it('stays on the right minute after a minute with no stored candle (api.js does not: reported to the Lab)', () => {
    const bars = series(40, (i) => i === 10);
    const mine = buildCandles(bars, FIRST, FIRST + 40 * M).path!;
    const byMinute = new Map(bars.map((b) => [b.ms, Number(b.c)]));
    for (let i = 0; i < mine.n; i++) expect(mine.c[i]).toBe(byMinute.get(mine.t[i]!));
    expect(Array.from(mine.t)).not.toContain(FIRST + 10 * M);
    // The adapter indexes the columns by minute although they skip missing minutes.
    expect(arrays(adapterCandles(bars, FIRST, FIRST + 40 * M))).not.toEqual(arrays(mine));
  });

  it('gives the README § 4.2 event: Futures only, start = observation_start, end = start + 168 h', () => {
    const p = plan(row());
    const c = buildCandles([bar(FIRST, '1.3', '1.1', '1.2')], FIRST, p.untilMs).path;
    expect(toLabEvent(p, c)).toEqual({
      id: '00000000-0000-4000-8000-000000000001',
      sym: 'SYNTH',
      cmc: '990001',
      stars: 3,
      start: START,
      end: START + 168 * H,
      atSignal: { points: 85.5 },
      fut: { ref: { t: START + 900, p: 1.2345 }, status: 'ACTIVE', candles: c, quotes: null },
      spot: null,
    });
    expect(toLabEvent(plan(row({ points: null })), null).atSignal).toEqual({ points: null });
  });

  it('orders events by start, then id', () => {
    const list = [
      { id: 'b', start: 2 },
      { id: 'c', start: 1 },
      { id: 'a', start: 2 },
    ];
    expect(list.sort(byStartThenId).map((e) => e.id)).toEqual(['c', 'a', 'b']);
  });

  it('measures the longest run of minutes without a candle (README § 4.4 data gap)', () => {
    const t = [FIRST, FIRST + M, FIRST + 5 * M, FIRST + 6 * M];
    // [10:08, 10:15): 10:10–10:12 have no candle (3 minutes; 10:11 was never stored).
    expect(longestHole(t, [FIRST + 3 * M], FIRST, FIRST + 7 * M)).toEqual({
      minutes: 3,
      missing: 1,
    });
    // Entry and exit inside minutes: whole minutes from the entry's minute through the exit's.
    expect(longestHole(t, [], FIRST + 30_000, FIRST + 6 * M + 1)).toEqual({
      minutes: 3,
      missing: 0,
    });
    // An open trade read through a later minute: the tail counts.
    expect(longestHole(t, [], FIRST, FIRST + 40 * M)).toEqual({ minutes: 33, missing: 0 });
    expect(longestHole([], [FIRST], FIRST, FIRST + 31 * M)).toEqual({ minutes: 31, missing: 1 });
  });
});
