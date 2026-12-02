import { describe, expect, it } from 'vitest';

import { FUTURES_QUOTE_RULES_VERSION } from './futures-quote-rules.js';
import { type TopRiseCandidate, classifyTopRise, rankTopRises } from './top-rises.js';
// "Unique coins" (Task 5.1): synthetic candidates of several CMC ids.
import { type TopRiseCoinCandidate, rankTopRiseCoins, topRiseHistory } from './top-rises.js';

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

const coin = (
  cmcId: number,
  id: string,
  pct: string | null,
  over: Partial<TopRiseCoinCandidate> = {},
): TopRiseCoinCandidate => ({ ...spot(id, pct), cmcId, ...over });

describe('top observed rises: unique coins', () => {
  it('groups the WHOLE set before the limit: one coin holding the top 15 events still leaves 15 distinct coins', () => {
    const c: TopRiseCoinCandidate[] = [];
    for (let i = 0; i < 20; i++)
      c.push(coin(1, `a${String(i).padStart(2, '0')}`, String(1000 - i)));
    for (let k = 2; k <= 20; k++)
      c.push(coin(k, `k${String(k).padStart(2, '0')}`, String(100 - k)));
    const ev = rankTopRises('spot', c, 'all', 15);
    expect(ev.ids.every((id) => id.startsWith('a'))).toBe(true); // the event view: one coin only
    const r = rankTopRiseCoins('spot', c, 'all', 15);
    expect(r.coins).toHaveLength(15);
    expect(new Set(r.coins.map((x) => x.cmcId)).size).toBe(15);
    expect(r.coins.map((x) => x.cmcId)).toEqual([
      1,
      ...Array.from({ length: 14 }, (_, i) => i + 2),
    ]);
    expect(r.coins[0]).toEqual({
      cmcId: 1,
      representativeId: 'a00',
      matching: 20,
      rankEligible: 20,
    });
    expect(r.counts).toEqual({
      matchingEvents: 39,
      rankEligibleEvents: 39,
      eligibleAssets: 20,
      assetsWithoutEligible: 0,
      noVenueRow: 0,
    });
    expect(r.counts.rankEligibleEvents).toBe(ev.ranked);
  });

  it('fewer eligible coins than the limit: the actual count, no duplicates; empty set: empty', () => {
    const r = rankTopRiseCoins(
      'spot',
      [coin(1, 'a', '5'), coin(1, 'b', '9'), coin(2, 'c', '1')],
      'all',
      15,
    );
    expect(r.coins.map((x) => [x.cmcId, x.representativeId, x.matching])).toEqual([
      [1, 'b', 2],
      [2, 'c', 1],
    ]);
    const e = rankTopRiseCoins('spot', [], 'all', 15);
    expect(e.coins).toEqual([]);
    expect(e.counts.matchingEvents).toBe(0);
  });

  it('the representative is the maximum (not a mean), exact decimals; ties: earlier start, then id', () => {
    const r = rankTopRiseCoins(
      'spot',
      [
        coin(1, 'x', '10'),
        coin(1, 'y', '10.000000000000000000000000001'),
        coin(1, 'z', '-50'),
        coin(2, 'p', '7', { startMs: S + 1000 }),
        coin(2, 'q', '7', { startMs: S }),
        coin(3, 'm', '7', { startMs: S }),
      ],
      'all',
      15,
    );
    expect(r.coins.map((x) => x.representativeId)).toEqual(['y', 'm', 'q']);
    // coin 2: equal 7s, so its earlier start q represents; coins 2 and 3 tie on value and start, so
    // observation id m < q puts coin 3 first
    // equal representative values between coins: earlier start (same), then the observation id
    const t = rankTopRiseCoins('spot', [coin(9, 'b', '3'), coin(8, 'a', '3')], 'all', 15);
    expect(t.coins.map((x) => x.cmcId)).toEqual([8, 9]);
  });

  it('filters apply before the representative: a higher event outside the status filter never represents', () => {
    const c = [
      coin(1, 'final-high', '500', { status: 'FINAL' }),
      coin(1, 'active-low', '20'),
      coin(2, 'only-final', '90', { status: 'FINAL' }),
    ];
    const act = rankTopRiseCoins('spot', c, 'active', 15);
    expect(act.coins).toEqual([
      { cmcId: 1, representativeId: 'active-low', matching: 1, rankEligible: 1 },
    ]);
    const fin = rankTopRiseCoins('spot', c, 'final', 15);
    expect(fin.coins.map((x) => x.representativeId)).toEqual(['final-high', 'only-final']);
  });

  it('same symbol, different CMC ids stay apart; a repeated row never counts twice', () => {
    const r = rankTopRiseCoins(
      'spot',
      [coin(1, 'a', '5'), coin(2, 'b', '4'), coin(1, 'a', '5')],
      'all',
      15,
    );
    expect(r.coins.map((x) => [x.cmcId, x.matching])).toEqual([
      [1, 1],
      [2, 1],
    ]);
    expect(r.counts.matchingEvents).toBe(2);
  });

  it('unrankable events count toward N and the history but never represent; a coin with none eligible is not listed', () => {
    const c = [
      coin(1, 'ok', '3'),
      coin(1, 'noref', '900', { referenceOk: false }),
      coin(1, 'partial', '800', { status: 'PARTIAL' }),
      coin(2, 'nohigh', null),
    ];
    const r = rankTopRiseCoins('spot', c, 'all', 15);
    expect(r.coins).toEqual([{ cmcId: 1, representativeId: 'ok', matching: 3, rankEligible: 1 }]);
    expect(r.counts).toMatchObject({
      matchingEvents: 4,
      rankEligibleEvents: 1,
      eligibleAssets: 1,
      assetsWithoutEligible: 1,
    });
    expect(r.notRanked).toEqual({ NO_REFERENCE: 1, PARTIAL: 1, NO_HIGHEST: 1 });
    const h = topRiseHistory(
      'spot',
      c.filter((x) => x.cmcId === 1),
      'all',
    );
    expect(h.representativeId).toBe('ok');
    expect(h.items).toEqual([
      { id: 'ok', rankable: true, reason: null },
      { id: 'noref', rankable: false, reason: 'NO_REFERENCE' },
      { id: 'partial', rankable: false, reason: 'PARTIAL' },
    ]);
  });

  it('Futures: own status and rules; events without a Futures row are outside the population, counted apart', () => {
    const fc = (
      cmcId: number,
      id: string,
      pct: string | null,
      over: Partial<TopRiseCoinCandidate> = {},
    ) => coin(cmcId, id, pct, { rulesVersion: FUTURES_QUOTE_RULES_VERSION, ...over });
    const c = [
      fc(1, 'closed', '40', { status: 'CLOSED' }),
      fc(1, 'old', '99', { rulesVersion: 'lbank-futures-sampled-1' }),
      fc(1, 'norow', null, { status: null, rulesVersion: null }),
      fc(2, 'nocontract', null, { status: 'NO_CONTRACT' }),
    ];
    const r = rankTopRiseCoins('futures', c, 'all', 15);
    expect(r.coins).toEqual([
      { cmcId: 1, representativeId: 'closed', matching: 2, rankEligible: 1 },
    ]);
    expect(r.counts).toMatchObject({ matchingEvents: 3, noVenueRow: 1, assetsWithoutEligible: 1 });
    expect(
      rankTopRiseCoins('futures', c, 'final', 15).coins.map((x) => x.representativeId),
    ).toEqual(['closed']);
    expect(topRiseHistory('futures', c, 'all').items.map((i) => i.id)).toEqual([
      'closed',
      'nocontract',
      'old',
    ]);
  });

  it('history order: eligible by the ranking comparator, then unrankable by start (unproven last), then id', () => {
    const h = topRiseHistory(
      'spot',
      [
        spot('u2', null, { startMs: null }),
        spot('u1', null, { startMs: S + 5 }),
        spot('u0', null, { startMs: S }),
        spot('e1', '2'),
        spot('e0', '8'),
      ],
      'all',
    );
    expect(h.items.map((i) => i.id)).toEqual(['e0', 'e1', 'u0', 'u1', 'u2']);
  });
});
