import { describe, expect, it } from 'vitest';

import { TIME_TO_HIGH_REASON as R, type TimeToHighInput, timeToHigh } from './time-to-high.js';

const H = 3_600_000;
const ms = (iso: string) => Date.parse(iso);
const START = ms('2030-01-02T03:45:00.000Z');
const END = START + 168 * H;

const spot = (over: Partial<TimeToHighInput> = {}): TimeToHighInput => ({
  basis: 'SPOT_TRADE_TIME',
  startMs: START,
  endMs: END,
  referenceMs: START + 660,
  hasHighest: true,
  highestMs: ms('2030-01-02T05:58:00.000Z'),
  provisional: true,
  ...over,
});

describe('time to observed high', () => {
  it('is the evidence time minus this window’s own start (the operator’s example: 2 h 13 m)', () => {
    expect(timeToHigh(spot())).toEqual({
      status: 'AVAILABLE',
      ms: 2 * H + 13 * 60_000,
      from: '2030-01-02T03:45:00.000Z',
      evidenceAt: '2030-01-02T05:58:00.000Z',
      basis: 'SPOT_TRADE_TIME',
      provisional: true,
      reason: null,
    });
  });

  it('keeps exact milliseconds (no rounding before display)', () => {
    expect(timeToHigh(spot({ highestMs: START + 7_992_345 })).ms).toBe(7_992_345);
  });

  it('a highest that is the reference itself (the price only fell) is the reference delay', () => {
    expect(timeToHigh(spot({ highestMs: START + 660 })).ms).toBe(660);
  });

  it('a trade exactly at the start counts (0 ms); never negative', () => {
    expect(timeToHigh(spot({ referenceMs: START, highestMs: START })).ms).toBe(0);
  });

  it('the window is [start, end): 1 ms before the end counts, the end itself does not', () => {
    expect(timeToHigh(spot({ highestMs: END - 1 })).ms).toBe(168 * H - 1);
    expect(timeToHigh(spot({ highestMs: END }))).toMatchObject({
      status: 'UNAVAILABLE',
      ms: null,
      evidenceAt: null,
      reason: R.outsideWindow,
    });
  });

  it('evidence before the window start is refused, never a negative duration', () => {
    const r = timeToHigh(spot({ referenceMs: START - 5_000, highestMs: START - 1 }));
    expect(r).toMatchObject({ status: 'UNAVAILABLE', ms: null, reason: R.outsideWindow });
  });

  it('evidence earlier than the reference is inconsistent and refused', () => {
    const r = timeToHigh(spot({ referenceMs: START + 30_000, highestMs: START + 29_999 }));
    expect(r).toMatchObject({ status: 'UNAVAILABLE', reason: R.beforeReference });
  });

  it('overlapping events of one coin: the same high trade, each measured from its own start', () => {
    const highMs = ms('2030-01-02T09:00:00.000Z');
    const a = timeToHigh(spot({ highestMs: highMs }));
    const laterStart = ms('2030-01-02T06:07:04.000Z');
    const b = timeToHigh(
      spot({
        startMs: laterStart,
        endMs: laterStart + 168 * H,
        referenceMs: laterStart + 26_000,
        highestMs: highMs,
      }),
    );
    expect(a.ms).toBe(highMs - START);
    expect(b.ms).toBe(highMs - laterStart);
    expect([a.from, b.from]).toEqual(['2030-01-02T03:45:00.000Z', '2030-01-02T06:07:04.000Z']);
  });

  it('missing inputs give UNAVAILABLE with a reason, never an estimate', () => {
    const cases: Array<[Partial<TimeToHighInput>, string]> = [
      [{ startMs: null }, R.noWindowStart],
      [{ endMs: null }, R.noWindowStart],
      [{ referenceMs: null }, R.noReference],
      [{ hasHighest: false, highestMs: null }, R.noHighest],
      [{ highestMs: null }, R.noEvidenceTime],
      [{ highestMs: Number.NaN }, R.noEvidenceTime],
      [{ startMs: Number.NaN }, R.noWindowStart],
    ];
    for (const [over, reason] of cases)
      expect(timeToHigh(spot(over))).toMatchObject({
        status: 'UNAVAILABLE',
        ms: null,
        evidenceAt: null,
        reason,
      });
  });

  it('older Futures rows (turnover-rise brackets in LBank’s clock) are unavailable whatever they hold', () => {
    const r = timeToHigh(
      spot({ basis: 'FUTURES_RESPONSE_RECEIVED', unavailable: R.oldMethod, provisional: false }),
    );
    expect(r).toMatchObject({
      status: 'UNAVAILABLE',
      ms: null,
      basis: 'FUTURES_RESPONSE_RECEIVED',
      reason: R.oldMethod,
      provisional: false,
    });
  });

  it('carries the venue’s finality; the same stored instants always give the same result', () => {
    const final = spot({ provisional: false });
    expect(timeToHigh(final)).toEqual(timeToHigh({ ...final }));
    expect(timeToHigh(final).provisional).toBe(false);
  });

  it('is never negative and never past the window for any evidence it accepts', () => {
    const refOffsets = [-60_000, -1, 0, 1, 25_000, 2 * H];
    const highOffsets = [-2 * H, -1, 0, 1, 660, 25_000, 2 * H, 168 * H - 1, 168 * H, 170 * H];
    let accepted = 0;
    for (const start of [START, START + 7 * H + 123])
      for (const ro of refOffsets)
        for (const ho of highOffsets) {
          const r = timeToHigh(
            spot({
              startMs: start,
              endMs: start + 168 * H,
              referenceMs: start + ro,
              highestMs: start + ho,
            }),
          );
          if (r.status === 'AVAILABLE') {
            accepted++;
            expect(r.ms).toBe(ho);
            expect(r.ms!).toBeGreaterThanOrEqual(0);
            expect(r.ms!).toBeLessThan(168 * H);
            expect(ho).toBeGreaterThanOrEqual(ro);
          } else expect([r.ms, r.evidenceAt]).toEqual([null, null]);
        }
    expect(accepted).toBeGreaterThan(0);
  });
});
