import { D, type DValue, forStorage } from '../../common/utils/decimal.js';

import type { Bar } from './observation-rules.js';
import { pctChange } from './observation-rules.js';
import { MINUTE_MS } from './observation.constants.js';

/**
 * Record high / low milestones of one venue's observed path (docs/lbank-spot-observation.md § 8c).
 * Pure and read-time only: an annotation derived from stored evidence; it never decides or changes a
 * reference, the highest / lowest of the window, a %, a status or a coverage figure, and nothing here
 * is stored.
 *
 * Rule: the running maximum and minimum both start at the venue's reference price. Evidence after
 * the reference is taken in its chronological order; a price strictly above the running maximum is a
 * HIGH record, strictly below the running minimum a LOW record (equal prices never are; the extremes
 * are never reset). Displayed milestones compress same-type runs: a record of the same type as the
 * last retained milestone replaces it (its own price, time and evidence); an opposite record is
 * appended, so the retained milestones alternate HIGH / LOW.
 *
 * Evidence comes in instants: the points of one instant have no proven order between them (Spot: one
 * millisecond, as the stored extremes order treats it, `SAME_MS`; Futures: one receipt millisecond).
 * When one instant holds both a new HIGH and a new LOW, their order is unknown and the sequence is
 * AMBIGUOUS from there: nothing after it is derived.
 */

export type MilestoneType = 'HIGH' | 'LOW';

/** One priced piece of evidence: a verified Spot trade, or a Futures observed quote. */
export interface EvidencePoint {
  /** Spot: the LBank trade id; Futures: the poll id. */
  id: string;
  /** Spot: trade time; Futures: our response receipt (UTC ms). */
  atMs: number;
  /** Order inside one instant (Spot: LBank's same-millisecond order; Futures: send time). */
  ord: number;
  /** Exact price as stored. */
  price: string;
  /**
   * How many points share its instant in the whole evidence, when only part of it is passed (the
   * Spot record candidates); absent: the points passed are the whole instant.
   */
  instantSize?: number;
}

export interface Milestone {
  type: MilestoneType;
  price: string;
  /** 100 × (price / reference − 1), rounded for storage as the stored returns are. */
  pct: string;
  at: string;
  fromStartMs: number;
  evidenceId: string;
  /** Another point shared its instant (its order inside the instant is not proven). */
  sameInstant: boolean;
  /** Records of the same run this one superseded (each was a record when it happened). */
  superseded: number;
  /** The run's first record, when superseded (it was the displayed milestone first). */
  firstOfRun: { price: string; at: string; evidenceId: string } | null;
}

export interface RecordState {
  max: DValue;
  min: DValue;
  milestones: Milestone[];
  /** Every record found, in order (reproducibility and audit). */
  records: number;
}

export function newRecordState(reference: string): RecordState {
  return { max: new D(reference), min: new D(reference), milestones: [], records: 0 };
}

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * Feeds one instant's points. Returns false (and changes nothing) when the instant holds both a new
 * HIGH and a new LOW: their order is not proven.
 */
export function feedInstant(
  s: RecordState,
  points: readonly EvidencePoint[],
  reference: string,
  startMs: number,
): boolean {
  let hi: EvidencePoint | null = null;
  let lo: EvidencePoint | null = null;
  const better = (a: EvidencePoint, b: EvidencePoint | null, up: boolean) => {
    if (!b) return true;
    const c = new D(a.price).cmp(new D(b.price));
    return up ? c > 0 || (c === 0 && a.ord < b.ord) : c < 0 || (c === 0 && a.ord < b.ord);
  };
  for (const p of points) {
    const v = new D(p.price);
    if (v.gt(s.max) && better(p, hi, true)) hi = p;
    if (v.lt(s.min) && better(p, lo, false)) lo = p;
  }
  if (hi && lo) return false;
  const rec = hi ?? lo;
  if (!rec) return true;
  const type: MilestoneType = hi ? 'HIGH' : 'LOW';
  if (hi) s.max = new D(hi.price);
  else s.min = new D(lo!.price);
  s.records += 1;
  const m: Milestone = {
    type,
    price: new D(rec.price).toFixed(),
    pct: forStorage(pctChange(new D(rec.price), new D(reference)))!,
    at: iso(rec.atMs),
    fromStartMs: rec.atMs - startMs,
    evidenceId: rec.id,
    sameInstant: points.length > 1 || (rec.instantSize ?? 1) > 1,
    superseded: 0,
    firstOfRun: null,
  };
  const last = s.milestones.at(-1);
  if (last && last.type === type) {
    m.superseded = last.superseded + 1;
    m.firstOfRun = last.firstOfRun ?? {
      price: last.price,
      at: last.at,
      evidenceId: last.evidenceId,
    };
    s.milestones[s.milestones.length - 1] = m;
  } else s.milestones.push(m);
  return true;
}

/** Groups points by instant (ascending time; inside one, by `ord`). Duplicates by id are dropped. */
export function instants(points: readonly EvidencePoint[]): EvidencePoint[][] {
  const seen = new Set<string>();
  const sorted = points
    .filter((p) => (seen.has(p.id) ? false : (seen.add(p.id), true)))
    .sort((a, b) => a.atMs - b.atMs || a.ord - b.ord || (a.id < b.id ? -1 : 1));
  const out: EvidencePoint[][] = [];
  for (const p of sorted) {
    const g = out.at(-1);
    if (g && g[0]!.atMs === p.atMs) g.push(p);
    else out.push([p]);
  }
  return out;
}

export type MilestoneStatus =
  /** Derived over all evidence through `knownThrough` (provisional while the observation is). */
  | 'DERIVED'
  /** Stopped at `stop`: evidence that could hold a record is missing there. */
  | 'INCOMPLETE'
  /** Stopped at `stop`: a new high and a new low share one instant (order not proven). */
  | 'AMBIGUOUS'
  /** No valid reference or no price path: no baseline, no milestones. */
  | 'UNAVAILABLE';

export interface MilestoneView {
  status: MilestoneStatus;
  /** UNAVAILABLE: why (the venue's path reason or REFERENCE_<status>). */
  reason: string | null;
  /** Basis of the evidence: verified Spot trades, or Futures observed (sampled) quotes. */
  basis: 'SPOT_VERIFIED_TRADES' | 'FUTURES_OBSERVED_QUOTES';
  reference: { price: string; at: string } | null;
  /** The sequence is derived over evidence up to this instant (exclusive). */
  knownThrough: string | null;
  /** Where derivation stopped and why (INCOMPLETE / AMBIGUOUS). */
  stop: {
    at: string;
    reason: 'NO_CANDLE' | 'TRADES_NOT_VERIFIED' | 'SAME_INSTANT_HIGH_AND_LOW';
    /** The stored gap state or the minute's trade-check status, when known. */
    detail: string | null;
  } | null;
  milestones: Milestone[];
  /** The latest retained HIGH and LOW (null: none of that type). */
  latestHigh: Milestone | null;
  latestLow: Milestone | null;
  /** Records found before compression (each is reproducible from the evidence). */
  records: number;
}

function view(
  basis: MilestoneView['basis'],
  s: RecordState | null,
  extra: Partial<MilestoneView>,
): MilestoneView {
  const ms = s?.milestones ?? [];
  const last = (t: MilestoneType) => [...ms].reverse().find((m) => m.type === t) ?? null;
  return {
    status: 'DERIVED',
    reason: null,
    basis,
    reference: null,
    knownThrough: null,
    stop: null,
    milestones: ms,
    latestHigh: last('HIGH'),
    latestLow: last('LOW'),
    records: s?.records ?? 0,
    ...extra,
  };
}

export function unavailable(basis: MilestoneView['basis'], reason: string): MilestoneView {
  return view(basis, null, { status: 'UNAVAILABLE', reason });
}

const floorMin = (ms: number) => Math.floor(ms / MINUTE_MS) * MINUTE_MS;

export interface SpotMilestoneInput {
  startMs: number;
  endMs: number;
  /** The stored data-through (exclusive end of fetched candles). */
  throughMs: number;
  reference: { price: string; atMs: number; ord: number; id: string };
  /** Candles by minute open (the window's, from the reference minute). */
  bars: ReadonlyMap<number, Bar>;
  /** Trade-check status by minute (VERIFIED: its complete trade list is stored and checked). */
  checks: ReadonlyMap<number, string>;
  /** Verified trades after the reference (any superset is fine: only records are used). */
  trades: readonly EvidencePoint[];
  /** The stored gap state of a minute without a candle, when known. */
  gapState?: (minuteMs: number) => string | null;
}

/**
 * Spot: verified LBank Spot trades in sequence, minute by minute from the reference minute. A
 * zero-volume candle is a minute without trades. A traded minute with a verified trade list adds its
 * trades. A traded minute without one is passed only when its candle (whose High / Low bound its
 * trades: the existing rule's premise, § 4) cannot hold a record, i.e. High ≤ running maximum and
 * Low ≥ running minimum; otherwise, or at a minute without a candle, derivation stops: INCOMPLETE.
 * Never a candle value as a price.
 */
export function spotMilestones(i: SpotMilestoneInput): MilestoneView {
  const basis = 'SPOT_VERIFIED_TRADES' as const;
  const ref = i.reference;
  const s = newRecordState(ref.price);
  const until = Math.min(i.endMs, i.throughMs);
  const byMinute = new Map<number, EvidencePoint[]>();
  for (const t of i.trades) {
    if (t.atMs < ref.atMs || (t.atMs === ref.atMs && t.ord <= ref.ord) || t.atMs >= until) continue;
    const m = floorMin(t.atMs);
    const l = byMinute.get(m);
    if (l) l.push(t);
    else byMinute.set(m, [t]);
  }
  const extra = { reference: { price: new D(ref.price).toFixed(), at: iso(ref.atMs) } };
  for (let m = floorMin(ref.atMs); m < until; m += MINUTE_MS) {
    const bar = i.bars.get(m);
    const stopAt = (reason: NonNullable<MilestoneView['stop']>['reason'], detail: string | null) =>
      view(basis, s, {
        ...extra,
        status: reason === 'SAME_INSTANT_HIGH_AND_LOW' ? 'AMBIGUOUS' : 'INCOMPLETE',
        knownThrough: iso(m),
        stop: { at: iso(m), reason, detail },
      });
    if (!bar) return stopAt('NO_CANDLE', i.gapState?.(m) ?? null);
    if (!bar.volume.gt(0)) continue;
    const check = i.checks.get(m) ?? null;
    if (check === 'VERIFIED') {
      for (const g of instants(byMinute.get(m) ?? [])) {
        if (!feedInstant(s, g, ref.price, i.startMs)) {
          const r = stopAt('SAME_INSTANT_HIGH_AND_LOW', null);
          r.knownThrough = iso(g[0]!.atMs);
          r.stop!.at = iso(g[0]!.atMs);
          return r;
        }
      }
      continue;
    }
    if (bar.high.gt(s.max) || bar.low.lt(s.min)) return stopAt('TRADES_NOT_VERIFIED', check);
  }
  return view(basis, s, { ...extra, knownThrough: iso(until) });
}

export interface FuturesMilestoneInput {
  startMs: number;
  reference: { price: string; atMs: number; pollId: string };
  /** Every eligible observed quote of the window up to its data-through (the reference included). */
  points: readonly EvidencePoint[];
  /** Our latest eligible receipt (the Futures data-through). */
  throughMs: number;
}

/**
 * Futures (rules `lbank-futures-quote-1`): records among the eligible observed quotes after the
 * reference, by receipt time (about one a minute). They are observed sampled records: nothing between
 * two observations is known, and a receipt time is not when the market first traded at that price.
 */
export function futuresMilestones(i: FuturesMilestoneInput): MilestoneView {
  const basis = 'FUTURES_OBSERVED_QUOTES' as const;
  const ref = i.reference;
  const s = newRecordState(ref.price);
  const extra = { reference: { price: new D(ref.price).toFixed(), at: iso(ref.atMs) } };
  const after = i.points.filter((p) => p.id !== ref.pollId && p.atMs >= ref.atMs);
  for (const g of instants(after)) {
    if (!feedInstant(s, g, ref.price, i.startMs))
      return view(basis, s, {
        ...extra,
        status: 'AMBIGUOUS',
        knownThrough: iso(g[0]!.atMs),
        stop: { at: iso(g[0]!.atMs), reason: 'SAME_INSTANT_HIGH_AND_LOW', detail: null },
      });
  }
  return view(basis, s, { ...extra, knownThrough: iso(i.throughMs) });
}
