import type { NormalizedPlan } from '../strategy/index.js';

/**
 * `GET /api/reviews/latest` (docs/api-tokens.md): the current revision of each human review, for a
 * read-only external client. A stored record read as it is: no rule is evaluated here, and a
 * PLAN_READY plan stays a human Tier 2 record (PDF p.26: no sizing, order type or execution is
 * specified). The Tier 1 fields come from the snapshot the reviewer saw (`tier1_snapshot`).
 */
export interface LatestReviewView {
  id: string;
  revision: number;
  supersedesId: string | null;
  providerId: string;
  cmcId: number;
  batchId: string;
  reviewer: string;
  reviewedAt: string;
  venueDecision: string;
  venueNote: string | null;
  eventDay: string;
  lbankPair: string | null;
  chart: {
    exchange: string | null;
    symbol: string | null;
    url: string | null;
    timezone: string | null;
    proxyReason: string | null;
  };
  rangeLow: string | null;
  chartHistory: string | null;
  priorPumpResponse: string | null;
  candleState: string | null;
  marketRegime: string | null;
  finalDecision: string;
  rationale: string | null;
  planStatus: string | null;
  plan: NormalizedPlan | null;
  validation: { errors: string[]; warnings: string[] };
  tier1: {
    symbol: string | null;
    name: string | null;
    slug: string | null;
    rank: number | null;
    priceUsd: string | null;
    capUsd: string | null;
    volume24hUsd: string | null;
    currentVmc: string | null;
    multiple3d: string | null;
    multiple7d: string | null;
    multiple30d: string | null;
    pass3d: string | null;
    pass7d: string | null;
    pass30d: string | null;
    stars: number | null;
    weightedPassPoints: number | null;
    queueOrder: number | null;
    eligibilityStatus: string | null;
    lbankStatus: string | null;
    lbankPairs: string[];
    observedAt: string | null;
    crawledAt: string | null;
    rulesetVersion: string | null;
    rankingRulesetVersion: string | null;
    batch: { status: string | null; isLive: boolean | null; crawledAt: string | null };
  };
}

export interface LatestReviewRow {
  id: string;
  revision: number;
  supersedesId: string | null;
  providerId: string;
  cmcId: number;
  batchId: string;
  reviewer: string;
  reviewedAt: Date;
  venueDecision: string;
  venueNote: string | null;
  eventDay: string;
  lbankPair: string | null;
  chartExchange: string | null;
  chartSymbol: string | null;
  chartUrl: string | null;
  chartTimezone: string | null;
  chartProxyReason: string | null;
  rangeLow: string | null;
  chartHistory: string | null;
  priorPumpResponse: string | null;
  candleState: string | null;
  marketRegime: string | null;
  finalDecision: string;
  rationale: string | null;
  planStatus: string | null;
  plan: NormalizedPlan | null;
  validation: { errors: string[]; warnings: string[] } | null;
  tier1Snapshot: Record<string, unknown> | null;
}

const obj = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
/** Decimals are stored in the snapshot as strings or numbers; both are passed on as a string. */
const dec = (v: unknown): string | null =>
  typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : null;
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const int = (v: unknown): number | null =>
  typeof v === 'number' && Number.isInteger(v) ? v : null;

export function latestReviewView(r: LatestReviewRow): LatestReviewView {
  const snap = obj(r.tier1Snapshot);
  const rec = obj(snap.record);
  const batch = obj(snap.batch);
  const pairs = Array.isArray(rec.lbankPairs) ? rec.lbankPairs : [];
  return {
    id: r.id,
    revision: r.revision,
    supersedesId: r.supersedesId,
    providerId: r.providerId,
    cmcId: r.cmcId,
    batchId: r.batchId,
    reviewer: r.reviewer,
    reviewedAt: r.reviewedAt.toISOString(),
    venueDecision: r.venueDecision,
    venueNote: r.venueNote,
    eventDay: r.eventDay,
    lbankPair: r.lbankPair,
    chart: {
      exchange: r.chartExchange,
      symbol: r.chartSymbol,
      url: r.chartUrl,
      timezone: r.chartTimezone,
      proxyReason: r.chartProxyReason,
    },
    rangeLow: r.rangeLow,
    chartHistory: r.chartHistory,
    priorPumpResponse: r.priorPumpResponse,
    candleState: r.candleState,
    marketRegime: r.marketRegime,
    finalDecision: r.finalDecision,
    rationale: r.rationale,
    planStatus: r.planStatus,
    plan: r.plan,
    validation: r.validation ?? { errors: [], warnings: [] },
    tier1: {
      symbol: str(rec.symbol),
      name: str(rec.name),
      slug: str(rec.slug),
      rank: int(rec.rank),
      priceUsd: dec(rec.priceUsd),
      capUsd: dec(rec.capUsd),
      volume24hUsd: dec(rec.volume24hUsd),
      currentVmc: dec(rec.currentVmc),
      multiple3d: dec(rec.multiple3d),
      multiple7d: dec(rec.multiple7d),
      multiple30d: dec(rec.multiple30d),
      pass3d: str(rec.pass3d),
      pass7d: str(rec.pass7d),
      pass30d: str(rec.pass30d),
      stars: int(rec.stars),
      weightedPassPoints: int(rec.weightedPassPoints),
      queueOrder: int(rec.queueOrder),
      eligibilityStatus: str(rec.eligibilityStatus),
      lbankStatus: str(rec.lbankStatus),
      lbankPairs: pairs.map((p) => str(obj(p).marketPair)).filter((p): p is string => p !== null),
      observedAt: str(rec.observedAt),
      crawledAt: str(rec.crawledAt),
      rulesetVersion: str(rec.rulesetVersion),
      rankingRulesetVersion: str(rec.rankingRulesetVersion),
      batch: {
        status: str(batch.status),
        isLive: typeof batch.isLive === 'boolean' ? batch.isLive : null,
        crawledAt: str(batch.crawledAt),
      },
    },
  };
}
