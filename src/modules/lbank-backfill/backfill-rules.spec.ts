import { describe, expect, it } from 'vitest';

import { D } from '../../common/utils/decimal.js';

import { gate } from './backfill-gate.js';
import {
  type CmcFuturesList,
  type FBar,
  backfillPathSig,
  futuresBackfill,
  legacyFuturesMapping,
  legacyStart,
  ohlcvColumns,
  preRange,
} from './backfill-rules.js';
import { BF_FLAG, BF_REASON, MINUTE_MS, PRE_WINDOW_MS } from './backfill.constants.js';

const T = (s: string) => Date.parse(s);
const DAY = 86_400_000;

const list = (id: string, at: string, map: Record<number, string[]>): CmcFuturesList => ({
  id,
  finishedAtMs: T(at),
  contractsByCmcId: new Map(Object.entries(map).map(([k, v]) => [Number(k), v])),
});

const bar = (openMs: number, o: string, h: string, l: string, c: string, q = '1'): FBar => ({
  openMs,
  open: new D(o),
  high: new D(h),
  low: new D(l),
  close: new D(c),
  qty: new D(q),
  amount: new D(q),
});

describe('legacyStart', () => {
  it('uses the scan commit, never the crawl time', () => {
    const crawlAt = new Date('2026-11-12T10:00:00Z');
    const scanDone = new Date('2026-11-12T10:00:13.131Z');
    const s = legacyStart({
      crawlAt,
      cmcQuoteAt: crawlAt,
      pipelineRunId: 'run',
      scanStage: { status: 'succeeded', startedAt: crawlAt, finishedAt: scanDone, attempts: 1 },
      scanRun: {
        finishedAt: new Date(scanDone.getTime() - 5),
        attempts: 1,
        queueStatus: 'PUBLISHED',
      },
      intakeAt: new Date(scanDone.getTime() + 1000),
      eventCommittedAt: new Date(scanDone.getTime() + 2000),
      jobSeenAt: null,
    });
    expect(s?.method).toBe('SCAN_COMMIT');
    expect(s!.at.getTime()).toBeGreaterThan(crawlAt.getTime());
  });
});

describe('legacyFuturesMapping', () => {
  const lists = [
    list('a', '2026-11-17T14:06:36Z', { 5: ['ABCUSDT'], 6: ['X1USDT', 'X2USDT'] }),
    list('b', '2026-11-20T00:00:00Z', { 5: ['ABCUSDT'] }),
  ];
  const maxAgeMs = 30 * DAY;

  it('takes the first list after the signal when none is before it, flagged', () => {
    const m = legacyFuturesMapping({ cmcId: 5, t0Ms: T('2026-11-11T00:00:00Z'), lists, maxAgeMs });
    expect(m.status).toBe('OK');
    expect(m.contract).toBe('ABCUSDT');
    expect(m.flags).toEqual([BF_FLAG.futuresListAfterSignal]);
    expect(m.evidence.listId).toBe('a');
  });

  it('takes the newest list at or before the signal, unflagged', () => {
    const m = legacyFuturesMapping({ cmcId: 5, t0Ms: T('2026-11-21T00:00:00Z'), lists, maxAgeMs });
    expect(m).toMatchObject({ status: 'OK', contract: 'ABCUSDT', flags: [] });
    expect(m.evidence.listId).toBe('b');
  });

  it('is AMBIGUOUS with two contracts, NONE without one, UNKNOWN without a list', () => {
    const t0Ms = T('2026-11-18T00:00:00Z');
    expect(legacyFuturesMapping({ cmcId: 6, t0Ms, lists, maxAgeMs }).status).toBe('AMBIGUOUS');
    expect(legacyFuturesMapping({ cmcId: 7, t0Ms, lists, maxAgeMs }).status).toBe('NONE');
    const u = legacyFuturesMapping({ cmcId: 5, t0Ms, lists: [], maxAgeMs });
    expect(u.status).toBe('UNKNOWN');
    expect(u.reasons).toContain(BF_REASON.noCmcList);
  });
});

describe('futuresBackfill', () => {
  const startMs = T('2026-11-12T10:00:13.131Z');
  const window = { startMs, endMs: startMs + 168 * 3_600_000 };
  const m0 = Math.floor(startMs / MINUTE_MS) * MINUTE_MS;
  const ok = { status: 'OK' as const, reasons: [] };
  const fullBars = () => {
    const out: FBar[] = [];
    for (let m = m0; m < window.endMs; m += MINUTE_MS) out.push(bar(m, '10', '10', '10', '10'));
    out[0] = bar(m0, '9.5', '11', '9', '10');
    out[10] = bar(m0 + 10 * MINUTE_MS, '10', '13', '10', '10');
    out[20] = bar(m0 + 20 * MINUTE_MS, '10', '10', '8', '10');
    return out;
  };

  it('reconstructs the reference from the OPEN of the start minute, extremes from whole minutes', () => {
    const f = futuresBackfill({
      mapping: ok,
      window,
      bars: fullBars(),
      throughMs: window.endMs + MINUTE_MS,
      unsupported: false,
    });
    expect(f.status).toBe('CLOSED');
    expect(f.reconstructedReference).toEqual({
      price: '9.5',
      at: new Date(m0).toISOString(),
      method: 'open_of_start_minute',
    });
    // The start minute's bar holds trades from before t = 0: its high 11 is never the highest.
    expect(f.range?.highest?.price.toString()).toBe('13');
    expect(f.range?.lowest?.price.toString()).toBe('8');
    expect(f.reasons).toEqual([]);
  });

  it('gives NO_REFERENCE without a start-minute candle, HISTORY_UNAVAILABLE without candles', () => {
    const bars = fullBars().slice(1);
    const f = futuresBackfill({
      mapping: ok,
      window,
      bars,
      throughMs: window.endMs,
      unsupported: false,
    });
    expect(f.status).toBe('NO_REFERENCE');
    expect(f.reasons).toContain(BF_REASON.noStartCandle);
    const none = futuresBackfill({
      mapping: ok,
      window,
      bars: [],
      throughMs: window.endMs,
      unsupported: true,
    });
    expect(none).toMatchObject({
      status: 'HISTORY_UNAVAILABLE',
      reasons: [BF_REASON.contractUnsupported],
    });
  });

  it('maps a missing contract to its own status, never to another market', () => {
    const f = futuresBackfill({
      mapping: { status: 'NONE', reasons: ['NO_FUTURES_CONTRACT'] },
      window,
      bars: fullBars(),
      throughMs: window.endMs,
      unsupported: false,
    });
    expect(f).toMatchObject({ status: 'NO_CONTRACT', reconstructedReference: null, range: null });
  });

  it('marks missing minutes as incomplete', () => {
    const bars = fullBars().filter((_, k) => k !== 50);
    const f = futuresBackfill({
      mapping: ok,
      window,
      bars,
      throughMs: window.endMs,
      unsupported: false,
    });
    expect(f.status).toBe('CLOSED');
    expect(f.reasons).toContain(BF_REASON.candlesIncomplete);
  });
});

describe('preRange / ohlcvColumns', () => {
  it('covers exactly the 7 days before the start minute', () => {
    const startMs = T('2026-11-12T10:00:13Z');
    const p = preRange(startMs);
    expect(p.startMinuteMs).toBe(T('2026-11-12T10:00:00Z'));
    expect(p.toMs).toBe(p.startMinuteMs);
    expect(p.toMs - p.fromMs).toBe(PRE_WINDOW_MS);
  });

  it('marks traded, quiet and missing minutes', () => {
    const m0 = T('2026-11-12T10:00:00Z');
    const v = (ms: number, vol: string) => ({
      ...bar(ms, '1', '2', '1', '1.5'),
      volume: new D(vol),
    });
    const c = ohlcvColumns([v(m0, '3'), v(m0 + 2 * MINUTE_MS, '0')], m0, m0 + 3 * MINUTE_MS);
    expect(c.kinds).toBe('TMZ');
    expect(c.opens).toEqual(['1', '1']);
    expect(c.volumes).toEqual(['3', '0']);
  });
});

describe('backfillPathSig', () => {
  it('changes when either venue row is rebuilt', () => {
    expect(backfillPathSig('x', 1, null)).not.toBe(backfillPathSig('x', 1, 2));
    expect(backfillPathSig('x', 1, 2)).not.toBe(backfillPathSig('x', 3, 2));
  });
});

describe('gate', () => {
  const now = T('2026-12-12T12:00:00Z');
  const healthy = {
    providerId: 'lbank_spot',
    state: 'closed',
    retryAfterUntil: null,
    suspendedReason: null,
    consecutiveFailures: 0,
    lastFailureAt: null,
    lastStatusCode: null,
  };

  it('runs while the live clients are healthy', () => {
    expect(gate([healthy, { ...healthy, providerId: 'lbank_v3' }], now)).toEqual({ run: true });
  });

  it('pauses on Retry-After, an open circuit, a recent 429 or recent failures', () => {
    expect(gate([{ ...healthy, retryAfterUntil: new Date(now + 1000) }], now).run).toBe(false);
    expect(gate([{ ...healthy, state: 'open' }], now).run).toBe(false);
    expect(
      gate([{ ...healthy, lastFailureAt: new Date(now - 1000), lastStatusCode: 429 }], now).run,
    ).toBe(false);
    expect(
      gate([{ ...healthy, lastFailureAt: new Date(now - 1000), consecutiveFailures: 2 }], now).run,
    ).toBe(false);
  });

  it('runs again once a failure is old or recovered', () => {
    expect(
      gate([{ ...healthy, lastFailureAt: new Date(now - 10 * 60_000), lastStatusCode: 429 }], now),
    ).toEqual({ run: true });
    expect(
      gate([{ ...healthy, lastFailureAt: new Date(now - 1000), consecutiveFailures: 0 }], now),
    ).toEqual({ run: true });
  });
});
