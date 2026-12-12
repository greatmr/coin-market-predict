import { type DValue, forStorage } from '../../common/utils/decimal.js';

import type { Assessment } from '../lbank-observation/observation-assess.js';
import type { ReferenceStatus } from '../lbank-observation/observation.constants.js';

import type { FuturesBackfillEval, LegacyFuturesMapping } from './backfill-rules.js';
import { BACKFILL_FUTURES_RULES_VERSION, MINUTE_MS } from './backfill.constants.js';

const iso = (ms: number) => new Date(ms).toISOString();
const store = (d: DValue | null | undefined) =>
  d === null || d === undefined ? null : d.toFixed();

/**
 * The stored Spot columns of one assessment, exactly as the live job stores them
 * (ObservationUpdateService.save): reference, extremes, gaps (candle gaps, unverified deciding
 * minutes, a pending reference minute), coverage, status. Pure.
 */
export function spotColumns(a: Assessment) {
  const ref = a.reference?.status === 'VERIFIED' ? a.reference : null;
  const hi = a.highest?.best ?? null;
  const lo = a.lowest?.best ?? null;
  const lbh = a.lowBeforeHigh?.best ?? null;
  const gaps: Array<{ from: string; to: string; state: string; detail?: string }> = [
    ...(a.cov?.gaps ?? []).map((g) => ({ from: iso(g.fromMs), to: iso(g.toMs), state: g.state })),
    ...[a.highest, a.lowest, a.lowBeforeHigh]
      .flatMap((e) => e?.blocking ?? [])
      .filter((b) => b.kind === 'check')
      .map((b) => ({
        from: iso(b.fromMs),
        to: iso(b.toMs),
        state: 'TRADES_UNVERIFIED',
        detail: b.state === 'CHECK_PENDING' ? 'NOT_CHECKED_YET' : b.state,
      })),
    ...(a.reference?.status === 'PENDING' && a.reference.why !== 'FUTURE'
      ? [
          {
            from: iso(a.reference.minuteMs),
            to: iso(a.reference.minuteMs + MINUTE_MS),
            state:
              a.reference.why === 'CHECK_PENDING' ||
              a.reference.why === 'TRADES_BELOW_CANDLE' ||
              a.reference.why === 'PAGING_INCOMPLETE'
                ? 'TRADES_UNVERIFIED'
                : a.reference.why,
            detail: `reference search: ${a.reference.why}`,
          },
        ]
      : []),
  ];
  const uniqueGaps = [
    ...new Map(gaps.map((g) => [`${g.from}|${g.state}|${g.detail ?? ''}`, g])).values(),
  ];
  const referenceStatus: ReferenceStatus =
    a.reference?.status === 'VERIFIED'
      ? 'VERIFIED'
      : a.reference?.status === 'NO_TRADE'
        ? 'NO_TRADE'
        : a.status.terminal && a.w
          ? 'UNVERIFIED'
          : 'PENDING';
  return {
    spotStatus: a.spot.status,
    spotTrading: a.spot.trading,
    futuresStatus: a.futures.status,
    eligibility: a.eligibility,
    referenceStatus,
    referenceTradeId: ref?.trade.id ?? null,
    referenceAt: ref ? new Date(ref.trade.timeMs) : null,
    referencePrice: store(ref?.trade.price),
    referenceQty: store(ref?.trade.qty),
    referenceDelayMs: ref ? ref.delayMs : null,
    referenceDelayed: ref ? ref.delayed : null,
    highestPrice: store(hi?.price),
    highestAt: hi ? new Date(hi.timeMs) : null,
    highestTradeId: hi?.id ?? null,
    highestReturnPct: forStorage(a.highestPct),
    lowestPrice: store(lo?.price),
    lowestAt: lo ? new Date(lo.timeMs) : null,
    lowestTradeId: lo?.id ?? null,
    lowestReturnPct: forStorage(a.lowestPct),
    lowBeforeHighestPrice: store(lbh?.price),
    lowBeforeHighestAt: lbh ? new Date(lbh.timeMs) : null,
    lowBeforeHighestTradeId: lbh?.id ?? null,
    extremesOrder: a.order,
    extremesProven: !!a.highest?.proven && !!a.lowest?.proven && !!a.lowBeforeHigh?.proven,
    flags: a.flags,
    minutesExpected: a.cov?.minutesExpected ?? (a.w ? a.w.minutes : null),
    minutesPresent: a.cov?.minutesPresent ?? 0,
    minutesTraded: a.cov?.minutesTraded ?? 0,
    minutesMissing: a.cov?.minutesMissing ?? 0,
    gaps: uniqueGaps,
    dataThrough: a.cov ? new Date(a.cov.dataThroughMs) : null,
    status: a.status.status,
    reasons: a.status.reasons,
    evidenceSha256: a.evidenceSha256,
  };
}

/** The stored Futures columns of one backfilled event. */
export function futuresColumns(m: LegacyFuturesMapping, f: FuturesBackfillEval) {
  const r = f.range;
  return {
    mappingStatus: m.status,
    contract: m.contract,
    mappingReasons: m.reasons,
    mappingEvidence: m.evidence,
    status: f.status,
    reasons: [...new Set(f.reasons)],
    flags: m.flags,
    reconstructedReferencePrice: f.reconstructedReference?.price ?? null,
    reconstructedReferenceAt: f.reconstructedReference
      ? new Date(f.reconstructedReference.at)
      : null,
    reconstructedReferenceMethod: f.reconstructedReference?.method ?? null,
    highestPrice: r?.highest?.price ?? null,
    highestMinuteAt: r?.highest ? new Date(r.highest.minuteMs) : null,
    highestReturnPct: r?.highest?.pct ?? null,
    lowestPrice: r?.lowest?.price ?? null,
    lowestMinuteAt: r?.lowest ? new Date(r.lowest.minuteMs) : null,
    lowestReturnPct: r?.lowest?.pct ?? null,
    minuteOrder: r?.order ?? null,
    rangeStatus: r?.status ?? null,
    minutesExpected: r?.expected ?? 0,
    minutesPresent: r?.present ?? 0,
    minutesTraded: r?.traded ?? 0,
    gaps: (r?.gaps ?? []).map((g) => ({ from: iso(g.from), to: iso(g.to) })),
    candlesThrough: r ? new Date(r.throughMs) : null,
    rulesVersion: BACKFILL_FUTURES_RULES_VERSION,
  };
}
