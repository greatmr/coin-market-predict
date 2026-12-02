import { describe, expect, it } from 'vitest';

import {
  type SignalBase,
  type SignalCandidate,
  isSubsequentSignal,
  microsIso,
  signalTimes,
  subsequentSignals,
} from './subsequent-signals.js';

// Synthetic: the BARD-shaped window of the task (start 2026-12-02T08:07:05.173Z, + 168 h), with a
// microsecond part so the comparisons are exercised below the millisecond.
const us = (iso: string, extra = 0n) => BigInt(Date.parse(iso)) * 1000n + extra;
const START = us('2026-12-02T08:07:05.173Z', 412n);
const END = START + 168n * 3_600_000_000n;
const base: SignalBase = { observationId: 'base', cmcId: 990001, startUs: START, endUs: END };
const cand = (id: string, publishedUs: bigint | null, cmcId = 990001): SignalCandidate => ({
  observationId: id,
  cmcId,
  publishedUs,
});

describe('subsequent signal eligibility (strict window, CMC id, not the base event)', () => {
  it('includes a later signal inside the window', () => {
    expect(isSubsequentSignal(base, cand('a', START + 3_600_000_000n))).toBe(true);
  });

  it('excludes the base event itself, even at an inside time', () => {
    expect(isSubsequentSignal(base, cand('base', START + 1n))).toBe(false);
  });

  it('excludes an earlier signal', () => {
    expect(isSubsequentSignal(base, cand('a', START - 3_600_000_000n))).toBe(false);
  });

  it('excludes a signal exactly at the start; includes one 1 µs after it', () => {
    expect(isSubsequentSignal(base, cand('a', START))).toBe(false);
    expect(isSubsequentSignal(base, cand('a', START + 1n))).toBe(true);
  });

  it('includes a signal 1 µs before the end; excludes one exactly at or after the end', () => {
    expect(isSubsequentSignal(base, cand('a', END - 1n))).toBe(true);
    expect(isSubsequentSignal(base, cand('a', END))).toBe(false);
    expect(isSubsequentSignal(base, cand('a', END + 1n))).toBe(false);
  });

  it('does not round to the millisecond: same ms as the start but 1 µs later is inside', () => {
    // START has .173412; .173413 shares the millisecond and is still strictly after.
    expect(isSubsequentSignal(base, cand('a', us('2026-12-02T08:07:05.173Z', 413n)))).toBe(true);
    expect(isSubsequentSignal(base, cand('a', us('2026-12-02T08:07:05.173Z', 411n)))).toBe(false);
  });

  it('excludes another CMC id (a same-ticker coin is a different coin)', () => {
    expect(isSubsequentSignal(base, cand('a', START + 1_000_000n, 990002))).toBe(false);
  });

  it('excludes an event whose publication time is not proven yet', () => {
    expect(isSubsequentSignal(base, cand('a', null))).toBe(false);
  });

  it('spans UTC day boundaries (the 7-day window crosses midnight 7 times)', () => {
    const midnight = us('2026-12-05T00:00:00.000Z');
    expect(isSubsequentSignal(base, cand('a', midnight))).toBe(true);
    expect(isSubsequentSignal(base, cand('b', us('2026-12-09T08:07:05.174Z')))).toBe(false);
  });
});

describe('subsequentSignals list', () => {
  it('keeps distinct events, drops duplicates and the ineligible, orders by time then id', () => {
    const t = START + 7_200_000_000n;
    const out = subsequentSignals(base, [
      cand('c', t + 5n),
      cand('b', t),
      cand('a', t), // identical instant: both kept, id breaks the tie
      cand('b', t), // the same event read twice: one marker
      cand('base', t),
      cand('x', START),
      cand('y', END),
      cand('z', t, 990002),
    ]);
    expect(out.map((c) => c.observationId)).toEqual(['a', 'b', 'c']);
  });

  it('is empty without eligible candidates', () => {
    expect(subsequentSignals(base, [])).toEqual([]);
  });
});

describe('microsIso', () => {
  it('keeps the microseconds', () => {
    expect(microsIso(START)).toBe('2026-12-02T08:07:05.173412Z');
    expect(microsIso(us('2026-12-02T08:07:05.000Z', 7n))).toBe('2026-12-02T08:07:05.000007Z');
  });
});

describe('signalTimes (stored instants only)', () => {
  const published = us('2026-12-02T09:07:12.500Z', 250n);

  it('Spot: reference trade − publication; Futures: request, response and storage − publication', () => {
    expect(
      signalTimes({
        publishedUs: published,
        spot: { referenceAt: '2026-12-02T09:07:15.000Z' },
        futures: {
          requestStartedAt: '2026-12-02T09:07:12.600Z',
          responseReceivedAt: '2026-12-02T09:07:12.900Z',
          storedAt: '2026-12-02T09:07:12.950Z',
        },
      }),
    ).toEqual({
      spotReferenceTradeDelayMs: 2499,
      futuresRequestDelayMs: 99,
      futuresResponseDelayMs: 399,
      futuresStorageDelayMs: 449,
    });
  });

  it('null where an instant is not stored (pending reference, no observed quote)', () => {
    expect(
      signalTimes({ publishedUs: published, spot: { referenceAt: null }, futures: null }),
    ).toEqual({
      spotReferenceTradeDelayMs: null,
      futuresRequestDelayMs: null,
      futuresResponseDelayMs: null,
      futuresStorageDelayMs: null,
    });
  });
});
