import { describe, expect, it } from 'vitest';

import { D } from '../../common/utils/decimal.js';

import {
  type CandleNeed,
  type FuturesBar,
  V3_KLINE_MAX,
  lbankV3ResponseStatus,
  minuteRange,
  needIntervals,
  parseFuturesKlineResponse,
  planCandleFetches,
} from './futures-candle.js';

const MIN = 60_000;
const T = (iso: string) => Date.parse(iso);

/** A bar from text values (open, high, low, close, qty). */
function bar(openIso: string, o: string, h: string, l: string, c: string, q = '1'): FuturesBar {
  return {
    openMs: T(openIso),
    open: new D(o),
    high: new D(h),
    low: new D(l),
    close: new D(c),
    qty: new D(q),
    amount: new D(q).times(c),
  };
}

const body = (list: unknown[], code = 200, message = 'Success') =>
  JSON.stringify({ code, message, data: { list }, extras: null });

describe('parseFuturesKlineResponse (V3 market klines)', () => {
  const row = (ms: number, o: string, h: string, l: string, c: string) => ({
    timestamp: String(ms),
    open: o,
    high: h,
    low: l,
    close: c,
    qty: '2.5',
    amount: '153.75',
  });

  it('keeps exact digits, sorts, drops duplicates and stores only closed minutes', () => {
    const m = T('2026-12-01T12:09:00Z');
    const r = parseFuturesKlineResponse(
      body([
        row(m + MIN, '0.0612', '0.0614', '0.0611', '0.06130'),
        row(m, '0.0610', '0.0612', '0.0609', '0.0612'),
        row(m, '0.0610', '0.0612', '0.0609', '0.0612'),
      ]),
      m + 2 * MIN + 4_000,
    );
    expect(r.kind).toBe('ok');
    if (r.kind !== 'ok') return;
    expect(r.bars.map((b) => b.openMs)).toEqual([m, m + MIN]);
    expect(r.duplicates).toBe(1);
    expect(r.unordered).toBe(true);
    expect(r.bars[1]!.close.toFixed()).toBe('0.0613');
    // The second minute ended 4 s before receipt: inside the 5 s margin, so not closed yet.
    expect(r.closed.map((b) => b.openMs)).toEqual([m]);
  });

  it('refuses rows whose open or close lies outside high / low', () => {
    const m = T('2026-12-01T12:09:00Z');
    const r = parseFuturesKlineResponse(
      body([row(m, '0.0620', '0.0614', '0.0611', '0.0613')]),
      m + 9 * MIN,
    );
    expect(r.kind === 'ok' && r.invalid).toEqual([
      { index: 0, reason: 'open or close outside high / low' },
    ]);
  });

  it('an unknown contract is unsupported; a gateway error or malformed body is an error', () => {
    expect(parseFuturesKlineResponse(body([], 404, 'symbol not found: X'), 0).kind).toBe(
      'unsupported',
    );
    const e = parseFuturesKlineResponse(
      JSON.stringify({ code: 1710005, message: 'Timestamp missing', data: null }),
      0,
    );
    expect(e).toMatchObject({ kind: 'error', code: 1710005, message: 'Timestamp missing' });
    expect(parseFuturesKlineResponse('<html>', 0).kind).toBe('error');
  });

  it('maps V3 application codes for the HTTP client', () => {
    expect(lbankV3ResponseStatus(200, body([]))).toBe(200);
    expect(lbankV3ResponseStatus(200, body([], 404, 'symbol not found'))).toBe(200);
    expect(lbankV3ResponseStatus(200, body([], 1710005, 'Timestamp missing'))).toBe(400);
    expect(lbankV3ResponseStatus(200, body([], 9999, 'Request too frequent'))).toBe(429);
    expect(lbankV3ResponseStatus(200, body([], 2012001, 'invalid type'))).toBe(502);
    expect(lbankV3ResponseStatus(503, '')).toBe(503);
  });
});

describe('minuteRange (rules lbank-futures-candle-1)', () => {
  // CASHCAT-like window: start 11:00:15.478, so the first whole minute is 11:01.
  const window = { startMs: T('2026-12-01T11:00:15.478Z'), endMs: T('2026-12-08T11:00:15.478Z') };
  const ref = '0.0575';

  it('uses only whole minutes inside the window; the start minute is never read', () => {
    const r = minuteRange({
      window,
      referencePrice: ref,
      bars: [
        // The start minute holds trades from before t = 0: its high is ignored.
        bar('2026-12-01T11:00:00Z', '0.0570', '0.0700', '0.0570', '0.0575'),
        bar('2026-12-01T11:01:00Z', '0.0575', '0.0580', '0.0574', '0.0578'),
        bar('2026-12-01T11:02:00Z', '0.0578', '0.0579', '0.0571', '0.0572'),
      ],
      throughMs: T('2026-12-01T11:03:00Z'),
    });
    expect(r.firstMinuteMs).toBe(T('2026-12-01T11:01:00Z'));
    expect(r.endMinuteMs).toBe(T('2026-12-08T11:00:00Z'));
    expect(r.highest).toMatchObject({ price: '0.058', minuteMs: T('2026-12-01T11:01:00Z') });
    expect(r.lowest).toMatchObject({ price: '0.0571', minuteMs: T('2026-12-01T11:02:00Z') });
    expect(r.order).toBe('HIGH_MINUTE_FIRST');
    expect(r.status).toBe('RUNNING');
    expect([r.expected, r.present, r.missing, r.traded]).toEqual([2, 2, 0, 2]);
  });

  it('a high inside the minute, above its close, is the minute-level high', () => {
    const r = minuteRange({
      window,
      referencePrice: ref,
      bars: [
        bar('2026-12-01T11:01:00Z', '0.0575', '0.0576', '0.0574', '0.0575'),
        // Traded up to 0.0614 and closed at 0.0606: the quote line never sees 0.0614.
        bar('2026-12-01T11:02:00Z', '0.0575', '0.0614', '0.0575', '0.0606'),
      ],
      throughMs: T('2026-12-01T11:03:00Z'),
    });
    expect(r.highest?.price).toBe('0.0614');
    // 100 × (0.0614 / 0.0575 − 1), rounded as stored returns are.
    // 6.7826086956521739130434782608695… to 30 places, trailing zero dropped (as stored values).
    expect(r.highest?.pct).toBe('6.78260869565217391304347826087');
  });

  it('never lets the open carried from before t = 0 be an extreme', () => {
    const r = minuteRange({
      window,
      referencePrice: ref,
      bars: [
        // No trade: a flat bar at the last price before t = 0.
        bar('2026-12-01T11:01:00Z', '0.0600', '0.0600', '0.0600', '0.0600', '0'),
        // First traded bar: its high is its open (0.0600, from before t = 0): its close is used.
        bar('2026-12-01T11:02:00Z', '0.0600', '0.0600', '0.0580', '0.0590'),
        bar('2026-12-01T11:03:00Z', '0.0590', '0.0595', '0.0589', '0.0591'),
      ],
      throughMs: T('2026-12-01T11:04:00Z'),
    });
    expect(r.highest).toMatchObject({ price: '0.0595', minuteMs: T('2026-12-01T11:03:00Z') });
    expect(r.lowest).toMatchObject({ price: '0.058', minuteMs: T('2026-12-01T11:02:00Z') });
    expect(r.firstTradedMinuteMs).toBe(T('2026-12-01T11:02:00Z'));
    expect(r.traded).toBe(2);
  });

  it('after the first traded bar an open is this window’s own price', () => {
    const r = minuteRange({
      window,
      referencePrice: ref,
      bars: [
        bar('2026-12-01T11:01:00Z', '0.0575', '0.0599', '0.0575', '0.0599'),
        // Its high is its open: the previous minute's close, a trade inside the window.
        bar('2026-12-01T11:02:00Z', '0.0599', '0.0599', '0.0590', '0.0591'),
      ],
      throughMs: T('2026-12-01T11:03:00Z'),
    });
    // The earliest minute reaching it is reported.
    expect(r.highest).toMatchObject({ price: '0.0599', minuteMs: T('2026-12-01T11:01:00Z') });
  });

  it('high and low in one minute: their order is not claimed', () => {
    const r = minuteRange({
      window,
      referencePrice: ref,
      bars: [bar('2026-12-01T11:01:00Z', '0.0575', '0.0590', '0.0560', '0.0570')],
      throughMs: T('2026-12-01T11:02:00Z'),
    });
    expect(r.order).toBe('SAME_MINUTE');
  });

  it('a missing minute is a gap: INCOMPLETE once the window is read to its end', () => {
    const short = { startMs: T('2026-12-01T11:00:15.478Z'), endMs: T('2026-12-01T11:04:15.478Z') };
    const r = minuteRange({
      window: short,
      referencePrice: ref,
      bars: [
        bar('2026-12-01T11:01:00Z', '0.0575', '0.0580', '0.0574', '0.0578'),
        bar('2026-12-01T11:03:00Z', '0.0578', '0.0579', '0.0577', '0.0578'),
        // The end minute (11:04) holds trades after the end: never read.
        bar('2026-12-01T11:04:00Z', '0.0578', '0.0700', '0.0400', '0.0578'),
      ],
      throughMs: T('2026-12-01T11:05:00Z'),
    });
    expect(r.endMinuteMs).toBe(T('2026-12-01T11:04:00Z'));
    expect(r.gaps).toEqual([{ from: T('2026-12-01T11:02:00Z'), to: T('2026-12-01T11:03:00Z') }]);
    expect([r.expected, r.present, r.missing]).toEqual([3, 2, 1]);
    expect(r.status).toBe('INCOMPLETE');
    expect(r.highest?.price).toBe('0.058');
  });

  it('every minute stored to the end: COMPLETE; nothing traded yet: NO_DATA', () => {
    const short = { startMs: T('2026-12-01T11:00:15.478Z'), endMs: T('2026-12-01T11:03:15.478Z') };
    const bars = [
      bar('2026-12-01T11:01:00Z', '0.0575', '0.0580', '0.0574', '0.0578'),
      bar('2026-12-01T11:02:00Z', '0.0578', '0.0579', '0.0577', '0.0578'),
    ];
    expect(
      minuteRange({
        window: short,
        referencePrice: ref,
        bars,
        throughMs: T('2026-12-01T11:04:00Z'),
      }).status,
    ).toBe('COMPLETE');
    expect(
      minuteRange({ window: short, referencePrice: ref, bars: [], throughMs: null }).status,
    ).toBe('NO_DATA');
    expect(
      minuteRange({
        window: short,
        referencePrice: null,
        bars,
        throughMs: T('2026-12-01T11:04:00Z'),
      }).highest?.pct,
    ).toBeNull();
  });

  it('overlapping events on one contract read the same bars inside their own windows', () => {
    const bars = [
      bar('2026-12-01T11:01:00Z', '0.0575', '0.0614', '0.0570', '0.0600'),
      // Its high is its open: minute 11:01's close, before the later event's t = 0.
      bar('2026-12-01T11:02:00Z', '0.0600', '0.0600', '0.0590', '0.0598'),
      bar('2026-12-01T11:03:00Z', '0.0598', '0.0603', '0.0597', '0.0602'),
    ];
    const through = T('2026-12-01T11:04:00Z');
    const early = minuteRange({ window, referencePrice: ref, bars, throughMs: through });
    // A later event on the same coin starts inside minute 11:01: its first whole minute is 11:02.
    const later = minuteRange({
      window: { startMs: T('2026-12-01T11:01:30Z'), endMs: T('2026-12-08T11:01:30Z') },
      referencePrice: '0.0600',
      bars,
      throughMs: through,
    });
    expect(early.highest).toMatchObject({ price: '0.0614', minuteMs: T('2026-12-01T11:01:00Z') });
    expect(later.firstMinuteMs).toBe(T('2026-12-01T11:02:00Z'));
    // 11:02's high equals its open, carried from minute 11:01 (before this event's t = 0).
    expect(later.highest).toMatchObject({ price: '0.0603', minuteMs: T('2026-12-01T11:03:00Z') });
    expect(later.highest?.pct).toBe('0.5');
  });
});

describe('needIntervals', () => {
  it('merges overlapping windows and keeps separate ones apart', () => {
    const w = (s: string, e: string) => ({ startMs: T(s), endMs: T(e) });
    expect(
      needIntervals([
        w('2026-12-01T11:00:15.478Z', '2026-12-08T11:00:15.478Z'),
        w('2026-11-27T12:07:06.454Z', '2026-12-04T12:07:06.454Z'),
        w('2026-12-20T09:07:01Z', '2026-12-27T09:07:01Z'),
      ]),
    ).toEqual([
      { fromMs: T('2026-11-27T12:07:00Z'), toMs: T('2026-12-08T11:01:00Z') },
      { fromMs: T('2026-12-20T09:07:00Z'), toMs: T('2026-12-27T09:08:00Z') },
    ]);
  });
});

describe('planCandleFetches', () => {
  const now = T('2026-12-01T15:00:20Z');
  const opts = {
    youngMs: 6 * 3_600_000,
    youngEveryMs: 5 * MIN,
    oldEveryMs: 15 * MIN,
    backlogMs: 60 * MIN,
    unsupportedEveryMs: 60 * MIN,
    dueSlackMs: MIN,
    maxRequests: 50,
  };
  const need = (over: Partial<CandleNeed>): CandleNeed => ({
    contract: 'CASHCATUSDT',
    intervals: [{ fromMs: T('2026-12-01T14:00:00Z'), toMs: T('2026-12-08T14:01:00Z') }],
    newestStartMs: T('2026-12-01T14:00:15Z'),
    syncFromMs: null,
    syncedUntilMs: null,
    lastFetchMs: null,
    unsupported: false,
    ...over,
  });

  it('a new contract is read from its first window minute to the last closed minute', () => {
    const [r] = planCandleFetches([need({})], now, opts);
    expect(r).toEqual({
      contract: 'CASHCATUSDT',
      fromMs: T('2026-12-01T14:00:00Z'),
      toMs: T('2026-12-01T15:00:00Z'),
      startTimeMs: T('2026-12-01T14:59:00Z'),
      limit: 60,
    });
  });

  it('a long backfill is split into requests of at most 1000 minutes', () => {
    const r = planCandleFetches(
      [
        need({
          intervals: [{ fromMs: T('2026-11-27T12:00:00Z'), toMs: T('2026-12-08T14:01:00Z') }],
        }),
      ],
      now,
      opts,
    );
    expect(r.length).toBe(
      Math.ceil((T('2026-12-01T15:00:00Z') - T('2026-11-27T12:00:00Z')) / MIN / V3_KLINE_MAX),
    );
    expect(r.every((x) => x.limit <= V3_KLINE_MAX && x.startTimeMs === x.toMs - MIN)).toBe(true);
    expect(r.slice(1).every((x, i) => x.fromMs === r[i]!.toMs)).toBe(true);
  });

  it('minutes between two windows are never read', () => {
    const r = planCandleFetches(
      [
        need({
          intervals: [
            { fromMs: T('2026-12-01T10:00:00Z'), toMs: T('2026-12-01T10:30:00Z') },
            { fromMs: T('2026-12-01T14:00:00Z'), toMs: T('2026-12-08T14:01:00Z') },
          ],
        }),
      ],
      now,
      opts,
    );
    expect(r.map((x) => [x.fromMs, x.toMs])).toEqual([
      [T('2026-12-01T10:00:00Z'), T('2026-12-01T10:30:00Z')],
      [T('2026-12-01T14:00:00Z'), T('2026-12-01T15:00:00Z')],
    ]);
  });

  it('young windows every 5 minutes, older ones every 15, a backlog every run', () => {
    const synced = {
      syncFromMs: T('2026-12-01T14:00:00Z'),
      syncedUntilMs: T('2026-12-01T14:57:00Z'),
      lastFetchMs: T('2026-12-01T14:57:10Z'),
    };
    expect(planCandleFetches([need(synced)], now, opts)).toEqual([]);
    expect(
      planCandleFetches([need({ ...synced, lastFetchMs: T('2026-12-01T14:55:00Z') })], now, opts),
    ).toHaveLength(1);
    const old = { newestStartMs: T('2026-11-30T09:00:00Z') };
    expect(
      planCandleFetches(
        [need({ ...synced, ...old, lastFetchMs: T('2026-12-01T14:50:00Z') })],
        now,
        opts,
      ),
    ).toEqual([]);
    expect(
      planCandleFetches(
        [need({ ...synced, ...old, lastFetchMs: T('2026-12-01T14:45:00Z') })],
        now,
        opts,
      ),
    ).toHaveLength(1);
    const behind = { ...synced, ...old, syncedUntilMs: T('2026-12-01T13:30:00Z') };
    expect(
      planCandleFetches(
        [
          need({
            ...behind,
            intervals: [{ fromMs: T('2026-12-01T12:00:00Z'), toMs: T('2026-12-08T14:01:00Z') }],
            syncFromMs: T('2026-12-01T12:00:00Z'),
          }),
        ],
        now,
        opts,
      ),
    ).toHaveLength(1);
  });

  it('a contract read late in the previous run is still due one interval later', () => {
    // Read 12 s after the previous run started (it waited behind other requests): 4 min 48 s later.
    const late = {
      syncFromMs: T('2026-12-01T14:00:00Z'),
      syncedUntilMs: T('2026-12-01T14:55:00Z'),
      lastFetchMs: T('2026-12-01T14:55:32Z'),
    };
    expect(planCandleFetches([need(late)], now, opts)).toHaveLength(1);
    const old = { ...late, newestStartMs: T('2026-11-30T09:00:00Z') };
    expect(
      planCandleFetches([need({ ...old, lastFetchMs: T('2026-12-01T14:45:32Z') })], now, opts),
    ).toHaveLength(1);
    expect(
      planCandleFetches([need({ ...old, lastFetchMs: T('2026-12-01T14:50:32Z') })], now, opts),
    ).toEqual([]);
  });

  it('nothing past the window end; a window before the stored range restarts there', () => {
    const ended = need({
      intervals: [{ fromMs: T('2026-12-01T14:00:00Z'), toMs: T('2026-12-01T14:30:00Z') }],
      syncFromMs: T('2026-12-01T14:00:00Z'),
      syncedUntilMs: T('2026-12-01T14:30:00Z'),
      lastFetchMs: T('2026-12-01T14:31:00Z'),
    });
    expect(planCandleFetches([ended], now, opts)).toEqual([]);
    const earlier = need({
      intervals: [{ fromMs: T('2026-12-01T13:00:00Z'), toMs: T('2026-12-08T14:01:00Z') }],
      syncFromMs: T('2026-12-01T14:00:00Z'),
      syncedUntilMs: T('2026-12-01T14:59:00Z'),
      lastFetchMs: T('2026-12-01T14:59:10Z'),
    });
    expect(planCandleFetches([earlier], now, opts)[0]?.fromMs).toBe(T('2026-12-01T13:00:00Z'));
  });

  it('an unsupported contract is asked again only after an hour', () => {
    const u = need({ unsupported: true, lastFetchMs: T('2026-12-01T14:30:00Z') });
    expect(planCandleFetches([u], now, opts)).toEqual([]);
    expect(
      planCandleFetches([{ ...u, lastFetchMs: T('2026-12-01T13:59:00Z') }], now, opts),
    ).toHaveLength(1);
  });

  it('stalest first, at most maxRequests', () => {
    const a = need({
      contract: 'AUSDT',
      intervals: [{ fromMs: T('2026-12-01T13:00:00Z'), toMs: T('2026-12-08T13:01:00Z') }],
    });
    const b = need({
      contract: 'BUSDT',
      intervals: [{ fromMs: T('2026-12-01T10:00:00Z'), toMs: T('2026-12-08T10:01:00Z') }],
    });
    const r = planCandleFetches([a, b], now, { ...opts, maxRequests: 1 });
    expect(r.map((x) => x.contract)).toEqual(['BUSDT']);
  });
});
