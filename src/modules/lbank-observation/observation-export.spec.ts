import { inflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

import { D } from '../../common/utils/decimal.js';

import { type FuturesBar, minuteRange } from './futures-candle.js';
import { FUTURES_STATUSES } from './futures-rules.js';
import {
  COVERAGE_TEXT,
  EXPORT_COLUMNS,
  EXPORT_SCOPE,
  FUTURES_STATUS_GROUP,
  SPOT_STATUS_GROUP,
  exportCells,
  exportFilterText,
  exportRowsOf,
  filterExportRows,
  observationWorkbook,
  sortExportRows,
  statusGroup,
  tehranDateRange,
  tehranSerial,
  tehranText,
} from './observation-export.js';
import type { FuturesView, ObservationRow } from './observation-read.service.js';
import { OBSERVATION_STATUSES } from './observation.constants.js';

// Synthetic fixtures (CMC ids ≥ 990001): never real events.
const START = '2026-12-01T10:07:05.480Z';
const END = '2026-12-08T10:07:05.480Z';
const NOW = Date.parse('2026-12-03T08:00:00Z');

function futures(over: Partial<FuturesView> = {}): FuturesView {
  return {
    rulesVersion: 'lbank-futures-quote-1',
    method: 'OBSERVED_QUOTE',
    status: 'ACTIVE',
    provisional: true,
    mapping: 'OK',
    contract: 'SYNUSDT',
    reasons: ['WINDOW_OPEN'],
    flags: [],
    quote: {
      price: '2.0',
      observedAt: '2026-12-01T10:07:05.820Z',
      requestQueuedAt: null,
      requestStartedAt: '2026-12-01T10:07:05.500Z',
      storedAt: '2026-12-01T10:07:05.830Z',
      delayMs: 340,
      publicationToRequestMs: 20,
      requestToResponseMs: 320,
      source: 'PUBLICATION',
      failedAttemptsBefore: 0,
      lbankSnapshotAt: null,
      endpoint: 'marketData',
      pollId: '1',
    },
    reference: null,
    highest: { price: '2.5', pct: '25', observedAt: '2026-12-02T00:00:00.000Z' },
    timeToHigh: {
      ms: null,
      status: 'UNAVAILABLE',
      reason: null,
    } as unknown as FuturesView['timeToHigh'],
    lowest: { price: '1.9', pct: '-5', observedAt: '2026-12-01T11:00:00.000Z' },
    postFixQuote: null,
    book: null,
    samplesInWindow: 10,
    bracketedInWindow: 0,
    maxGapMs: 60_000,
    throughBasis: 'OUR_RESPONSE_RECEIVED' as FuturesView['throughBasis'],
    observedThrough: '2026-12-03T07:59:00.418Z',
    lbankSnapshotThrough: null,
    evidenceClass: 'IMMEDIATE_QUOTE' as FuturesView['evidenceClass'],
    immediateEntry: true,
    lastUpdateAt: null,
    valuesChangedAt: null,
    finalizedAt: null,
    ...over,
  };
}

function row(over: Partial<ObservationRow> = {}): ObservationRow {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    eventId: '00000000-0000-4000-8000-0000000000e1',
    cmcId: 990001,
    symbol: 'SYN',
    name: 'Synthetic Coin',
    slug: null,
    stars: 3,
    points: 100,
    scoreComplete: true,
    crawlAt: '2026-12-01T10:00:00.000Z',
    cmcQuoteAt: '2026-12-01T09:59:00.000Z',
    cmcPriceUsd: '1',
    window: {
      start: START,
      end: END,
      source: 'SCAN_COMMIT',
      uncertain: false,
      afterCrawlMs: 425_480,
    },
    pair: { symbol: 'syn_usdt', quote: 'USDT', mapping: 'OK' },
    eligibility: 'SPOT_AND_FUTURES',
    eligibilityLabel: '',
    spot: 'YES',
    spotTrading: null,
    futures: 'YES',
    reference: {
      status: 'VERIFIED',
      tradeId: 't1',
      at: '2026-12-01T10:07:34.580Z',
      price: '0.000000012345678901',
      qty: '1',
      delayMs: 29_100,
      delayed: false,
    },
    highest: {
      price: '0.000000013580246791',
      at: '2026-12-02T00:00:00.000Z',
      tradeId: 't2',
      pct: '10.000000000000000081',
    },
    timeToHigh: {} as ObservationRow['timeToHigh'],
    lowest: {
      price: '0.000000011111111011',
      at: '2026-12-01T12:00:00.000Z',
      tradeId: 't3',
      pct: '-9.9999999',
    },
    lowBeforeHighest: null,
    order: null,
    extremesProven: true,
    coverage: {
      minutesExpected: 10_080,
      minutesPresent: 2_000,
      minutesTraded: 900,
      minutesMissing: 0,
      complete: true,
      gaps: [],
    },
    freshness: {
      dataThrough: '2026-12-03T07:59:00.000Z',
      lastSourceFetchAt: null,
      lastFetchAttemptAt: null,
      lastFetchError: null,
      retryUntil: null,
      lastRecomputedAt: null,
    },
    flags: ['SINGLE_TRADE_HIGH'],
    status: 'ACTIVE',
    provisional: true,
    reasons: ['WINDOW_OPEN'],
    finalizedAt: null,
    rulesVersion: 'lbank-spot-obs-2',
    resultVersion: 1,
    coinEvents: 4,
    overlapping: 3,
    isLive: false,
    futuresSampled: futures(),
    spotIndicative: null,
    publicationQuotes: null,
    coverageTimes: {} as ObservationRow['coverageTimes'],
    ...over,
  };
}

/** 1-minute bars over the window's first minutes (each a traded minute). */
function bars(n: number, high: (i: number) => string, low: (i: number) => string): FuturesBar[] {
  const first = Math.ceil(Date.parse(START) / 60_000) * 60_000;
  return Array.from({ length: n }, (_, i) => ({
    openMs: first + i * 60_000,
    open: new D('2'),
    high: new D(high(i)),
    low: new D(low(i)),
    close: new D('2'),
    qty: new D('1'),
    amount: new D('2'),
  }));
}
const candles = (r: ObservationRow, b: FuturesBar[], throughMs: number) =>
  minuteRange({
    window: { startMs: Date.parse(r.window!.start), endMs: Date.parse(r.window!.end) },
    referencePrice: r.futuresSampled!.quote!.price,
    bars: b,
    throughMs,
  });

describe('Excel export rows (docs § 8e)', () => {
  it('maps every status to a group; Completed is only Spot FINAL and Futures CLOSED', () => {
    for (const s of OBSERVATION_STATUSES) expect(SPOT_STATUS_GROUP[s]).toBeDefined();
    for (const s of FUTURES_STATUSES) expect(FUTURES_STATUS_GROUP[s]).toBeDefined();
    const completed = [
      ...OBSERVATION_STATUSES.filter((s) => SPOT_STATUS_GROUP[s] === 'completed'),
      ...FUTURES_STATUSES.filter((s) => FUTURES_STATUS_GROUP[s] === 'completed'),
    ];
    expect(completed).toEqual(['FINAL', 'CLOSED']);
    expect(statusGroup('Spot', 'ACTIVE')).toBe('in_progress');
    expect(statusGroup('Futures', 'ACTIVE')).toBe('in_progress');
    for (const s of ['DATA_UNAVAILABLE', 'MAPPING_AMBIGUOUS'])
      expect(statusGroup('Spot', s)).toBe('unavailable');
    for (const s of ['NO_REFERENCE', 'NO_CONTRACT', 'MAPPING_AMBIGUOUS'])
      expect(statusGroup('Futures', s)).toBe('unavailable');
    // A status of the other market is not borrowed: CLOSED is no Spot status, FINAL no Futures one.
    expect(statusGroup('Spot', 'CLOSED')).toBeNull();
    expect(statusGroup('Futures', 'FINAL')).toBeNull();
    expect(statusGroup('Spot', null)).toBeNull();
  });

  it('gives one Spot row, one observed-quote row and one candle row, never mixing methods', () => {
    const r = row();
    const b = bars(
      3,
      (i) => ['2.1', '2.7', '2.3'][i]!,
      (i) => ['1.95', '1.8', '1.99'][i]!,
    );
    const mr = candles(r, b, Date.parse('2026-12-03T07:59:00Z'));
    const [spot, quotes, cand, ...rest] = exportRowsOf(r, mr, NOW);
    expect(rest).toEqual([]);
    expect([spot!.method, quotes!.method, cand!.method]).toEqual([
      'SPOT_TRADES',
      'FUTURES_QUOTES',
      'FUTURES_CANDLES',
    ]);
    // Spot: its stored verified-trade values, against its own reference.
    expect(spot).toMatchObject({
      market: 'Spot',
      instrument: 'syn_usdt',
      reference: 0.000000012345678901,
      referenceDelayS: 29.1,
      highest: 0.000000013580246791,
      lowest: 0.000000011111111011,
      status: 'ACTIVE',
      rulesVersion: 'lbank-spot-obs-2',
    });
    // Observed quotes: the stored observed values only.
    expect(quotes).toMatchObject({
      market: 'Futures',
      instrument: 'SYNUSDT',
      reference: 2,
      referenceDelayS: 0.34,
      highest: 2.5,
      highestPct: 0.25,
      lowest: 1.9,
      lowestPct: -0.05,
      rulesVersion: 'lbank-futures-quote-1',
    });
    // Candles: the minute range, never the observed-quote values (and vice versa).
    expect(cand).toMatchObject({
      reference: 2,
      highest: 2.7,
      highestPct: 0.35,
      lowest: 1.8,
      lowestPct: -0.1,
      rulesVersion: 'lbank-futures-candle-1',
      dataThroughMs: mr.throughMs,
    });
    expect(cand!.highest).not.toBe(quotes!.highest);
  });

  it('keeps prices and fractions as numbers converted from the exact decimal text', () => {
    const [spot] = exportRowsOf(row(), null, NOW);
    for (const v of [
      spot!.reference,
      spot!.highest,
      spot!.highestPct,
      spot!.lowest,
      spot!.lowestPct,
    ])
      expect(typeof v).toBe('number');
    // 10.000000000000000081 % → the fraction's nearest double (no rounding to the page's display).
    expect(spot!.highestPct).toBe(Number('0.10000000000000000081'));
    expect(spot!.lowestPct).toBe(Number('-0.099999999'));
    expect(spot!.reference).toBe(Number('0.000000012345678901'));
  });

  it('shows missing values as blanks (null), never 0, with the real status', () => {
    const r = row({
      status: 'DATA_UNAVAILABLE',
      reasons: ['PAIR_UNSUPPORTED_BY_API'],
      reference: {
        status: 'UNVERIFIED',
        tradeId: null,
        at: null,
        price: null,
        qty: null,
        delayMs: null,
        delayed: null,
      },
      highest: null,
      lowest: null,
      flags: [],
      overlapping: 0,
      futuresSampled: futures({
        status: 'NO_CONTRACT',
        mapping: 'NONE',
        contract: null,
        reasons: [],
        quote: null,
        highest: null,
        lowest: null,
        observedThrough: null,
      }),
    });
    const rows = exportRowsOf(r, null, NOW);
    expect(rows).toHaveLength(2);
    const [spot, fut] = rows;
    for (const x of [spot!, fut!]) {
      expect(x.reference).toBeNull();
      expect(x.referenceDelayS).toBeNull();
      expect(x.highest).toBeNull();
      expect(x.highestPct).toBeNull();
      expect(x.lowest).toBeNull();
      expect(x.lowestPct).toBeNull();
      expect(x.group).toBe('unavailable');
      expect(x.coverage).toBe(COVERAGE_TEXT.none);
    }
    expect(spot!.status).toBe('DATA_UNAVAILABLE');
    expect(spot!.reason).toBe('PAIR_UNSUPPORTED_BY_API');
    expect(fut!.status).toBe('NO_CONTRACT');
    const cells = exportCells(spot!);
    expect(cells[6]).toBeNull();
    expect(cells[8]).toBeNull();
  });

  it('adds a candle row only when the candles hold a value; old-method rows keep their own label', () => {
    expect(exportRowsOf(row(), null, NOW).map((x) => x.method)).toEqual([
      'SPOT_TRADES',
      'FUTURES_QUOTES',
    ]);
    const r = row();
    const flat = candles(
      r,
      bars(
        3,
        () => '2',
        () => '2',
      ).map((b) => ({ ...b, qty: new D(0) })),
      Date.parse('2026-12-03T07:59:00Z'),
    );
    expect(flat.status).toBe('NO_DATA');
    expect(exportRowsOf(r, flat, NOW)).toHaveLength(2);
    const legacy = row({
      futuresSampled: futures({
        rulesVersion: 'lbank-futures-sampled-1',
        method: 'LEGACY_TURNOVER_BRACKET',
        quote: null,
        reference: { price: '2.01', after: START, before: END },
        highest: { price: '2.4', pct: '19.4', after: START, before: END },
      }),
    });
    const lr = exportRowsOf(
      legacy,
      candles(
        r,
        bars(
          2,
          () => '9',
          () => '1',
        ),
        NOW,
      ),
      NOW,
    );
    expect(lr.map((x) => x.method)).toEqual(['SPOT_TRADES', 'FUTURES_LEGACY']);
    expect(lr[1]).toMatchObject({ reference: 2.01, referenceDelayS: null, highest: 2.4 });
    expect(exportCells(lr[1]!)[16]).toBe(
      'Futures — old sampled method (bounds) (lbank-futures-sampled-1)',
    );
  });

  it('labels coverage from the stored status and window, never a Futures CLOSED as Spot FINAL', () => {
    expect(exportRowsOf(row(), null, NOW)[0]!.coverage).toBe(COVERAGE_TEXT.windowOpen);
    const ended = Date.parse(END) + 60_000;
    expect(exportRowsOf(row(), null, ended)[0]!.coverage).toBe(COVERAGE_TEXT.closing);
    const done = row({
      status: 'FINAL',
      reasons: [],
      futuresSampled: futures({ status: 'CLOSED', reasons: [] }),
    });
    const [spot, fut] = exportRowsOf(done, null, ended);
    expect(spot).toMatchObject({
      status: 'FINAL',
      group: 'completed',
      coverage: COVERAGE_TEXT.complete,
    });
    expect(fut).toMatchObject({
      status: 'CLOSED',
      group: 'completed',
      coverage: COVERAGE_TEXT.closed,
    });
    expect(exportRowsOf(row({ status: 'PARTIAL' }), null, ended)[0]!.coverage).toBe(
      COVERAGE_TEXT.incomplete,
    );
    // Candles with a missing minute: their values are "at least".
    const r = row();
    const b = bars(
      5,
      () => '2.2',
      () => '1.9',
    ).filter((_, i) => i !== 2);
    const end5 = Math.ceil(Date.parse(START) / 60_000) * 60_000 + 5 * 60_000;
    const gappy = minuteRange({
      window: { startMs: Date.parse(START), endMs: end5 + 30_000 },
      referencePrice: '2.0',
      bars: b,
      throughMs: end5,
    });
    expect(gappy.status).toBe('INCOMPLETE');
    expect(exportRowsOf(r, gappy, NOW)[2]!.coverage).toBe(COVERAGE_TEXT.incomplete);
  });

  it('writes the page flags as short text per market, overlaps included', () => {
    const r = row({ futuresSampled: futures({ flags: ['FUTURES_PRICE_DEVIATION_FROM_CMC'] }) });
    const [spot, fut] = exportRowsOf(r, null, NOW);
    expect(spot!.flags).toBe('Thin high, 3 overlapping');
    expect(fut!.flags).toBe('Futures vs CMC, 3 overlapping');
    const none = exportRowsOf(row({ flags: [], overlapping: 0 }), null, NOW)[0]!;
    expect(none.flags).toBe('');
  });

  it('filters by market and status group per sheet row (AND), and can match nothing', () => {
    const a = exportRowsOf(row(), null, NOW);
    const b = exportRowsOf(
      row({
        id: '00000000-0000-4000-8000-000000000002',
        status: 'FINAL',
        futuresSampled: futures({
          status: 'NO_CONTRACT',
          quote: null,
          highest: null,
          lowest: null,
        }),
      }),
      null,
      NOW,
    );
    const all = [...a, ...b];
    expect(filterExportRows(all, { market: 'all', group: 'all' })).toHaveLength(4);
    expect(
      filterExportRows(all, { market: 'spot', group: 'all' }).every((x) => x.market === 'Spot'),
    ).toBe(true);
    const completed = filterExportRows(all, { market: 'all', group: 'completed' });
    expect(completed.map((x) => [x.market, x.status])).toEqual([['Spot', 'FINAL']]);
    expect(filterExportRows(all, { market: 'futures', group: 'completed' })).toEqual([]);
    expect(
      filterExportRows(all, { market: 'futures', group: 'unavailable' }).map((x) => x.status),
    ).toEqual(['NO_CONTRACT']);
    expect(filterExportRows(all, { market: 'futures', group: 'in_progress' })).toHaveLength(1);
  });

  it('keeps every overlapping event of one coin as its own rows, newest first', () => {
    const rows = [0, 1, 2].flatMap((i) =>
      exportRowsOf(
        row({
          id: `00000000-0000-4000-8000-00000000000${i}`,
          eventId: `00000000-0000-4000-8000-0000000000e${i}`,
          window: {
            start: new Date(Date.parse(START) + i * 3_600_000).toISOString(),
            end: END,
            source: 'SCAN_COMMIT',
            uncertain: false,
            afterCrawlMs: 0,
          },
        }),
        null,
        NOW,
      ),
    );
    const sorted = sortExportRows([...rows].reverse());
    expect(sorted).toHaveLength(6);
    expect(sorted.map((x) => `${x.eventId.slice(-2)}:${x.market}`)).toEqual([
      'e2:Spot',
      'e2:Futures',
      'e1:Spot',
      'e1:Futures',
      'e0:Spot',
      'e0:Futures',
    ]);
  });

  it('turns Asia/Tehran calendar dates into UTC bounds and times into Tehran date-times', () => {
    const { fromAt, toAt } = tehranDateRange('2026-12-01', '2026-12-02');
    expect(fromAt!.toISOString()).toBe('2026-11-30T20:30:00.000Z');
    expect(toAt!.toISOString()).toBe('2026-12-02T20:30:00.000Z');
    expect(tehranDateRange()).toEqual({ fromAt: undefined, toAt: undefined });
    // 10:07:05.480 UTC = 13:37:05.480 in Tehran.
    expect(tehranText(Date.parse(START))).toBe('2026-12-01 13:37:05');
    const serial = tehranSerial(Date.parse(START));
    expect(serial).toBeCloseTo(46357 + (13 * 3600 + 37 * 60 + 5.48) / 86400, 9);
  });

  it('builds the workbook: scope note, filters, the 19 columns in order, numeric cells', () => {
    const rows = exportRowsOf(row(), null, NOW);
    expect(EXPORT_COLUMNS.map((c) => c.header)).toEqual([
      'Coin symbol',
      'Coin name',
      'Stars',
      'Signal start (Asia/Tehran)',
      'Market',
      'LBank pair or contract',
      'Reference price',
      'Reference delay (s after start)',
      'Highest observed price',
      'Max rise vs own reference (%)',
      'Lowest observed price',
      'Max drop vs own reference (%)',
      'Status',
      'Coverage',
      'Flags',
      'Data through (Asia/Tehran)',
      'Method',
      'Reason',
      'Event ID',
    ]);
    const filters = exportFilterText(
      { market: 'spot', group: 'completed', stars: 3, cmcId: 990001, from: '2026-12-01' },
      { symbol: 'SYN', name: 'Synthetic Coin' },
    );
    expect(filters).toEqual({
      coin: 'SYN (Synthetic Coin, CMC id 990001)',
      dates: 'from 2026-12-01 (Asia/Tehran, inclusive)',
      market: 'Spot only',
      stars: '3',
      group: 'Completed',
    });
    const files = unzip(observationWorkbook(rows, { exportedAtMs: NOW, filters }));
    const sst = files['xl/sharedStrings.xml']!;
    expect(sst).toContain(EXPORT_SCOPE);
    expect(sst).toContain('Exported 2026-12-03 11:30:00 Asia/Tehran (UTC+03:30) · 2 rows');
    expect(sst).toContain('Status Completed');
    const ws = files['xl/worksheets/sheet1.xml']!;
    expect(ws).toContain('<pane ySplit="5" topLeftCell="A6"');
    // Row 6 = the Spot row: stars (C), reference price (G), max rise fraction (J).
    expect(ws).toContain('<c r="C6" s="3"><v>3</v></c>');
    expect(ws).toContain('<c r="G6" s="4"><v>1.2345678901E-8</v></c>');
    expect(ws).toMatch(/<c r="J6" s="5"><v>0\.1<\/v><\/c>/);
    expect(files['xl/tables/table1.xml']).toContain('ref="A5:S7"');
  });
});

function unzip(buf: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let o = 0;
  while (buf.readUInt32LE(o) === 0x04034b50) {
    const csize = buf.readUInt32LE(o + 18),
      nameLen = buf.readUInt16LE(o + 26),
      extra = buf.readUInt16LE(o + 28);
    const name = buf.subarray(o + 30, o + 30 + nameLen).toString('utf8');
    out[name] = inflateRawSync(
      buf.subarray(o + 30 + nameLen + extra, o + 30 + nameLen + extra + csize),
    ).toString('utf8');
    o += 30 + nameLen + extra + csize;
  }
  return out;
}
