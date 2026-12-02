// The Chart view's later-signal markers (docs/lbank-spot-observation.md § 8b). Synthetic rows
// (controlled cases, not production data). Run by the root `npm test` (unit project).
import { describe, expect, it } from 'vitest';

import { exactMicros, futuresInfo, groupSignals, signalMs, signedSpan, spotInfo } from './signals';
import type { FuturesSampled, ObservationRow, SubsequentSignal } from './types';

const START = Date.parse('2026-12-02T08:07:05.173Z');
const H = 3_600_000;

function sig(
  id: string,
  publishedAt: string,
  over: Partial<ObservationRow> = {},
  times: Partial<SubsequentSignal['times']> = {},
): SubsequentSignal {
  const row = {
    id,
    eventId: `e-${id}`,
    cmcId: 990001,
    symbol: 'SYN',
    name: 'Synthetic',
    stars: 2,
    status: 'ACTIVE',
    rulesVersion: 'lbank-spot-obs-2',
    pair: { symbol: 'syn_usdt', quote: 'usdt', mapping: 'OK' },
    reference: {
      status: 'PENDING',
      tradeId: null,
      at: null,
      price: null,
      qty: null,
      delayMs: null,
      delayed: null,
    },
    futuresSampled: null,
    ...over,
  } as ObservationRow;
  return {
    observationId: id,
    eventId: row.eventId,
    cmcId: row.cmcId,
    stars: row.stars,
    publishedAt,
    sinceBaseStartMs: Date.parse(publishedAt) - START,
    times: {
      spotReferenceTradeDelayMs: null,
      futuresRequestDelayMs: null,
      futuresResponseDelayMs: null,
      futuresStorageDelayMs: null,
      ...times,
    },
    row,
  };
}

const iso = (ms: number) => new Date(ms).toISOString();
// A 1000 px plot over the whole 168 h window.
const from = START;
const to = START + 168 * H;
const xOf = (t: number) => ((t - from) / (to - from)) * 1000;

describe('groupSignals', () => {
  it('keeps far-apart signals as their own flags, each at its own publication', () => {
    const a = sig('a', iso(START + 10 * H));
    const b = sig('b', iso(START + 50 * H));
    const g = groupSignals([b, a], from, to, xOf);
    expect(g.map((x) => x.key)).toEqual(['a', 'b']);
    expect(g[0]!.x).toBeCloseTo(xOf(signalMs(a)), 9);
  });

  it('shares one flag for signals that meet at this zoom, without losing any of them', () => {
    const a = sig('a', iso(START + 10 * H));
    const b = sig('b', iso(START + 10 * H + 60_000)); // one minute later: < 1 px apart
    const c = sig('c', iso(START + 10 * H)); // identical instant, another event
    const g = groupSignals([a, b, c], from, to, xOf);
    expect(g).toHaveLength(1);
    expect(g[0]!.items.map((s) => s.observationId)).toEqual(['a', 'c', 'b']);
    // Zoomed in to ten minutes, the minute-apart signals separate again; the same-instant pair stays.
    const z = groupSignals(
      [a, b, c],
      START + 10 * H - 300_000,
      START + 10 * H + 300_000,
      (t) => ((t - (START + 10 * H - 300_000)) / 600_000) * 1000,
    );
    expect(z.map((x) => x.items.length)).toEqual([2, 1]);
  });

  it('draws one marker per event even when a response repeats it', () => {
    const a = sig('a', iso(START + 10 * H));
    expect(groupSignals([a, a, { ...a }], from, to, xOf)).toHaveLength(1);
  });

  it('leaves out signals outside the view without moving them into it', () => {
    const a = sig('a', iso(START + 100 * H));
    expect(groupSignals([a], START, START + 50 * H, xOf)).toEqual([]);
  });

  it('keeps the x of a signal fixed in time across pans and zooms', () => {
    const a = sig('a', iso(START + 30 * H));
    for (const [f, t] of [
      [START, START + 168 * H],
      [START + 20 * H, START + 40 * H],
      [START + 29 * H, START + 31 * H],
    ] as const) {
      const x = (ms: number) => ((ms - f) / (t - f)) * 800;
      const g = groupSignals([a], f, t, x);
      expect(g[0]!.x).toBeCloseTo(x(START + 30 * H), 9);
    }
  });
});

describe('exact time text', () => {
  it('keeps the microseconds of the publication in the display zone', () => {
    const fmt = () => '2026-12-02T11:37:05.173+03:30';
    expect(exactMicros('2026-12-02T08:07:05.173412Z', fmt)).toBe(
      '2026-12-02T11:37:05.173412+03:30',
    );
    expect(exactMicros('2026-12-02T08:07:05.173Z', fmt)).toBe('2026-12-02T11:37:05.173+03:30');
  });

  it('signed spans', () => {
    expect(signedSpan(2499)).toBe('+2.499 s');
    expect(signedSpan(263_118)).toBe('+4 min 23.118 s');
    expect(signedSpan(-1500)).toBe('−1.500 s');
  });
});

const fmt = (x: string) => `T(${x})`;

describe('spotInfo: the signal’s own Spot observation reference', () => {
  it('verified: its own price, trade time and trade − publication delay', () => {
    const s = sig(
      'a',
      iso(START + H),
      {
        reference: {
          status: 'VERIFIED',
          tradeId: 't-9',
          at: '2026-12-02T09:07:07.000Z',
          price: '0.01234',
          qty: '5',
          delayMs: 1900,
          delayed: false,
        },
      },
      { spotReferenceTradeDelayMs: 1900 },
    );
    const v = spotInfo(s, fmt);
    expect(v.state).toBe('Verified');
    expect(v.price).toBe('0.01234');
    expect(v.lines).toContainEqual({
      label: 'Trade time',
      value: 'T(2026-12-02T09:07:07.000Z)',
    });
    expect(v.lines).toContainEqual({ label: 'Trade − publication', value: '+1.900 s' });
  });

  it('pending: Pending and no price (never 0), no delay', () => {
    const v = spotInfo(sig('a', iso(START + H)), fmt);
    expect(v.state).toBe('Pending');
    expect(v.price).toBeNull();
    expect(v.lines.some((l) => l.label.startsWith('Trade'))).toBe(false);
  });
});

const fut = (over: Partial<FuturesSampled>): FuturesSampled =>
  ({
    rulesVersion: 'lbank-futures-quote-1',
    method: 'OBSERVED_QUOTE',
    status: 'ACTIVE',
    contract: 'SYNUSDT',
    quote: null,
    reference: null,
    ...over,
  }) as FuturesSampled;

describe('futuresInfo: the signal’s own Futures sampled observation', () => {
  it('observed quote: its price, response receipt and the three delays from stored instants', () => {
    const s = sig(
      'a',
      iso(START + H),
      {
        futuresSampled: fut({
          quote: {
            price: '0.0125',
            observedAt: '2026-12-02T09:07:05.900Z',
            requestQueuedAt: null,
            requestStartedAt: '2026-12-02T09:07:05.400Z',
            storedAt: '2026-12-02T09:07:05.950Z',
            delayMs: 727,
            publicationToRequestMs: 227,
            requestToResponseMs: 500,
            source: 'PUBLICATION',
            failedAttemptsBefore: 0,
            lbankSnapshotAt: null,
            endpoint: 'x',
            pollId: '1',
          },
        }),
      },
      { futuresRequestDelayMs: 227, futuresResponseDelayMs: 727, futuresStorageDelayMs: 777 },
    );
    const v = futuresInfo(s, fmt);
    expect(v.price).toBe('0.0125');
    expect(v.lines).toContainEqual({
      label: 'Received − publication',
      value: '+0.727 s',
    });
    expect(v.lines).toContainEqual({ label: 'Request sent − publication', value: '+0.227 s' });
    expect(v.lines).toContainEqual({ label: 'Stored − publication', value: '+0.777 s' });
  });

  it('pending and no-contract states stay explicit, with no price', () => {
    const p = futuresInfo(
      sig('a', iso(START + H), { futuresSampled: fut({ status: 'PENDING' }) }),
      fmt,
    );
    expect([p.state, p.price]).toEqual(['Pending', null]);
    const n = futuresInfo(
      sig('a', iso(START + H), { futuresSampled: fut({ status: 'NO_CONTRACT' }) }),
      fmt,
    );
    expect([n.state, n.price]).toEqual(['No Futures contract', null]);
    expect(futuresInfo(sig('a', iso(START + H)), fmt)).toEqual({
      state: 'Unavailable (no Futures row)',
      price: null,
      lines: [],
    });
  });

  it('an older-method row is labelled as such and gets no made-up response time', () => {
    const v = futuresInfo(
      sig('a', iso(START + H), {
        futuresSampled: fut({
          rulesVersion: 'lbank-futures-sampled-1',
          method: 'LEGACY_TURNOVER_BRACKET',
          status: 'CLOSED',
          reference: {
            price: '0.5',
            after: '2026-11-26T10:00:00.000Z',
            before: '2026-11-26T10:01:00.000Z',
          },
        }),
      }),
      fmt,
    );
    expect(v.state).toBe('Closed (sampled) · older method');
    expect(v.lines).toContainEqual({
      label: 'Response received',
      value: 'not recorded by this method',
    });
  });

  it('never substitutes the other venue’s price', () => {
    const s = sig('a', iso(START + H), {
      reference: {
        status: 'VERIFIED',
        tradeId: 't',
        at: '2026-12-02T09:07:07.000Z',
        price: '0.01234',
        qty: '1',
        delayMs: 1,
        delayed: false,
      },
      futuresSampled: fut({ status: 'PENDING' }),
    });
    expect(futuresInfo(s, fmt).price).toBeNull();
    expect(
      spotInfo({ ...s, row: { ...s.row, futuresSampled: fut({ quote: null }) } }, fmt).price,
    ).toBe('0.01234');
  });
});
