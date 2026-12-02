import { describe, expect, it } from 'vitest';

import { FUTURES_QUOTE_RULES_VERSION } from './futures-quote-rules.js';
import { type TopRiseCandidate, classifyTopRise, rankTopRises } from './top-rises.js';

// Synthetic candidates (controlled test data, not production records).
const S = Date.parse('2030-01-02T00:07:05.000Z');
const spot = (
  id: string,
  pct: string | null,
  over: Partial<TopRiseCandidate> = {},
): TopRiseCandidate => ({
  id,
  startMs: S,
  status: 'ACTIVE',
  referenceOk: true,
  highestPct: pct,
  ...over,
});
const fut = (
  id: string,
  pct: string | null,
  over: Partial<TopRiseCandidate> = {},
): TopRiseCandidate => spot(id, pct, { rulesVersion: FUTURES_QUOTE_RULES_VERSION, ...over });

describe('top observed rises after signal', () => {
  it('ranks by the stored highest return, descending, with exact decimals (not floats)', () => {
    const r = rankTopRises(
      'spot',
      [
        spot('a', '9.5'),
        spot('b', '120'),
        spot('c', '0.10000000000000000000000000000001'),
        spot('d', '0.1'),
        spot('e', '-0'),
      ],
      'all',
      10,
    );
    expect(r.ids).toEqual(['b', 'a', 'c', 'd', 'e']);
    expect(r.ranked).toBe(5);
  });

  it('equal returns: the earlier window start first, then the observation id', () => {
    const r = rankTopRises(
      'spot',
      [
        spot('z', '35.5', { startMs: S + 3_600_000 }),
        spot('y', '35.5', { startMs: S }),
        spot('x', '35.5', { startMs: S }),
      ],
      'all',
      10,
    );
    expect(r.ids).toEqual(['x', 'y', 'z']);
    // Input order never changes the result.
    const again = rankTopRises(
      'spot',
      [spot('x', '35.5'), spot('z', '35.5', { startMs: S + 1 }), spot('y', '35.5')],
      'all',
      10,
    );
    expect(again.ids).toEqual(['x', 'y', 'z']);
  });

  it('filters before ranking and limiting: the limit cuts the complete filtered order', () => {
    const many = Array.from({ length: 60 }, (_, i) =>
      spot(`s${String(i).padStart(2, '0')}`, String(i)),
    );
    const r = rankTopRises('spot', [...many, spot('fin', '30', { status: 'FINAL' })], 'final', 5);
    expect(r.ids).toEqual(['fin']);
    expect(r.ranked).toBe(1);
    expect(r.byPhase).toEqual({ active: 0, final: 1 });
    const top = rankTopRises('spot', many, 'active', 3);
    expect(top.ids).toEqual(['s59', 's58', 's57']);
    expect(top.ranked).toBe(60);
    expect(rankTopRises('spot', many, 'all', 999).ids).toHaveLength(50);
  });

  it('Spot: only ACTIVE (provisional) and FINAL with a verified reference and a highest rank', () => {
    const r = rankTopRises(
      'spot',
      [
        spot('ok', '1'),
        spot('fin', '2', { status: 'FINAL' }),
        spot('partial', '50', { status: 'PARTIAL' }),
        spot('gone', null, { status: 'DATA_UNAVAILABLE', referenceOk: false }),
        spot('noref', '80', { referenceOk: false }),
        spot('nohigh', null),
        spot('nostart', '90', { startMs: null }),
      ],
      'all',
      10,
    );
    expect(r.ids).toEqual(['fin', 'ok']);
    expect(r.byPhase).toEqual({ active: 1, final: 1 });
    expect(r.notRanked).toEqual({
      PARTIAL: 1,
      DATA_UNAVAILABLE: 1,
      NO_REFERENCE: 1,
      NO_HIGHEST: 1,
      NO_WINDOW_START: 1,
    });
  });

  it('Futures: current method only; ACTIVE and CLOSED rank; no contract, no row and old method never do', () => {
    const r = rankTopRises(
      'futures',
      [
        fut('a', '3'),
        fut('closed', '4', { status: 'CLOSED' }),
        fut('final?', '99', { status: 'FINAL' }),
        fut('nc', null, { status: 'NO_CONTRACT', referenceOk: false }),
        fut('pending', null, { status: 'PENDING', referenceOk: false }),
        fut('old', '500', { rulesVersion: 'lbank-futures-sampled-1' }),
        fut('none', null, { status: null, rulesVersion: null, referenceOk: false }),
        fut('noref', '7', { referenceOk: false }),
      ],
      'all',
      10,
    );
    expect(r.ids).toEqual(['closed', 'a']);
    expect(r.byPhase).toEqual({ active: 1, final: 1 });
    expect(r.notRanked).toEqual({
      FINAL: 1,
      NO_CONTRACT: 1,
      PENDING: 1,
      FUTURES_OLD_METHOD: 1,
      NO_FUTURES_ROW: 1,
      NO_REFERENCE: 1,
    });
  });

  it('a Spot status never qualifies a Futures row and vice versa', () => {
    expect(classifyTopRise('futures', fut('x', '1', { status: 'FINAL' }))).toEqual({
      rankable: false,
      reason: 'FINAL',
    });
    expect(classifyTopRise('spot', spot('x', '1', { status: 'CLOSED' }))).toEqual({
      rankable: false,
      reason: 'CLOSED',
    });
  });
});
