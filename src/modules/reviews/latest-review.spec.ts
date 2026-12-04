import { describe, expect, it } from 'vitest';

import { type LatestReviewRow, latestReviewView } from './latest-review.js';

const row = (over: Partial<LatestReviewRow> = {}): LatestReviewRow => ({
  id: '00000000-0000-4000-8000-000000000001',
  revision: 2,
  supersedesId: '00000000-0000-4000-8000-000000000000',
  providerId: 'coinmarketcap_web',
  cmcId: 1234,
  batchId: '00000000-0000-4000-8000-0000000000aa',
  reviewer: 'owner',
  reviewedAt: new Date('2026-12-04T10:00:00.000Z'),
  venueDecision: 'ACCEPT',
  venueNote: null,
  eventDay: 'FIRST',
  lbankPair: 'ABC/USDT',
  chartExchange: 'LBANK',
  chartSymbol: 'ABCUSDT',
  chartUrl: null,
  chartTimezone: null,
  chartProxyReason: null,
  rangeLow: 'PASS',
  chartHistory: 'PASS',
  priorPumpResponse: 'UNCERTAIN',
  candleState: 'PRE_MOVE',
  marketRegime: 'FAVORABLE',
  finalDecision: 'PLAN_READY',
  rationale: 'first day, range low',
  planStatus: 'COMPLETE',
  plan: null,
  validation: { errors: [], warnings: ['prior pump response marked UNCERTAIN'] },
  tier1Snapshot: {
    record: {
      symbol: 'ABC',
      name: 'Abc',
      slug: 'abc',
      rank: 412,
      priceUsd: '0.5',
      capUsd: 20000000,
      volume24hUsd: '9000000',
      currentVmc: '0.45',
      multiple3d: '1.5',
      multiple7d: '2.1',
      multiple30d: null,
      pass3d: 'YES',
      pass7d: 'YES',
      pass30d: 'NA',
      stars: 2,
      weightedPassPoints: 85,
      queueOrder: 3,
      eligibilityStatus: 'ELIGIBLE',
      lbankStatus: 'VERIFIED',
      lbankPairs: [{ marketPair: 'ABC/USDT' }, { nope: true }],
      observedAt: '2026-12-04T08:58:00.000Z',
      crawledAt: '2026-12-04T09:00:00.000Z',
      rulesetVersion: 'vmc-tier1-2',
      rankingRulesetVersion: 'weighted_star_v1',
    },
    batch: { status: 'COMPLETE', isLive: true, crawledAt: '2026-12-04T09:00:00.000Z' },
  },
  ...over,
});

describe('latestReviewView', () => {
  it('passes the stored review on and reads the Tier 1 fields from its snapshot', () => {
    const v = latestReviewView(row());
    expect(v.reviewedAt).toBe('2026-12-04T10:00:00.000Z');
    expect(v.finalDecision).toBe('PLAN_READY');
    expect(v.tier1).toMatchObject({
      symbol: 'ABC',
      rank: 412,
      capUsd: '20000000',
      multiple30d: null,
      stars: 2,
      lbankPairs: ['ABC/USDT'],
      batch: { status: 'COMPLETE', isLive: true },
    });
    expect(v).not.toHaveProperty('tier1Snapshot');
  });

  it('a missing or malformed snapshot gives nulls, never invented values', () => {
    const v = latestReviewView(row({ tier1Snapshot: null, validation: null }));
    expect(v.tier1.stars).toBeNull();
    expect(v.tier1.batch.isLive).toBeNull();
    expect(v.tier1.lbankPairs).toEqual([]);
    expect(v.validation).toEqual({ errors: [], warnings: [] });
  });
});
