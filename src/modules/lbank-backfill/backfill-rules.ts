import { D, type DValue } from '../../common/utils/decimal.js';

import { type MinuteRange, minuteRange } from '../lbank-observation/futures-candle.js';
import { QUOTE_REASON } from '../lbank-observation/futures-quote-rules.js';
import type { FuturesMappingStatus, FuturesStatus } from '../lbank-observation/futures-rules.js';
import {
  type ActionableTiming,
  type TimingRecords,
  actionableTiming,
} from '../lbank-observation/observation-timing.js';

import {
  BF_FLAG,
  BF_REASON,
  MINUTE_MS,
  PRE_WINDOW_MS,
  RECONSTRUCTED_REFERENCE_METHOD,
  type StartMethod,
} from './backfill.constants.js';

/**
 * Pure rules of the LBank backfill (docs/lbank-backfill.md): the window start of a legacy event, its
 * Futures contract, the Futures values from candles, and the `pre` blocks. No I/O. The Spot values are
 * the live `assess()` (lbank-spot-obs-2), unchanged, and are not repeated here.
 */

export const floorMin = (ms: number) => Math.floor(ms / MINUTE_MS) * MINUTE_MS;
export const ceilMin = (ms: number) => Math.ceil(ms / MINUTE_MS) * MINUTE_MS;

// ── Window start ──────────────────────────────────────────────────────────────────────────────

export interface LegacyStart {
  at: Date;
  method: StartMethod;
  uncertain: boolean;
  evidence: Record<string, unknown>;
}

/**
 * window.start of a legacy event: the live rule (`actionableTiming`) on the event's own records. The
 * forward trigger plays the intake's part (it read the published queue in the same pipeline run), and
 * the event row's insert time is the "event committed" fallback. Never the crawl time.
 */
export function legacyStart(r: TimingRecords): LegacyStart | null {
  const t: ActionableTiming | null = actionableTiming({ ...r, jobSeenAt: null });
  if (!t) return null;
  return {
    at: t.at,
    method: t.source === 'SCAN_COMMIT' ? 'SCAN_COMMIT' : 'EVENT_COMMIT',
    uncertain: t.uncertain,
    evidence: t.evidence,
  };
}

// ── Futures contract ──────────────────────────────────────────────────────────────────────────

/** One stored CMC LBank Futures list (venue_crawl `lbank_futures_pairs`, COMPLETE). */
export interface CmcFuturesList {
  id: string;
  finishedAtMs: number;
  /** Contracts by CMC id, from each market's URL (`lbankContractFromUrl`), never by ticker. */
  contractsByCmcId: ReadonlyMap<number, readonly string[]>;
}

export interface LegacyFuturesMapping {
  status: Exclude<FuturesMappingStatus, 'PENDING'>;
  contract: string | null;
  reasons: string[];
  flags: string[];
  evidence: Record<string, unknown>;
}

/**
 * The event's contract by the live evidence (ADR-0011 addendum): exactly one LBank perpetual that CMC's
 * LBank Futures list attributes to the CMC id by market URL. The list is the newest one fetched at or
 * before t0 within `maxAgeMs` (as live); when there is none — CMC's list is stored only from
 * 2026-11-17 14:06 UTC — the first list fetched after t0, flagged FUTURES_LIST_AFTER_SIGNAL (operator
 * decision 2026-12-12). That LBank served the contract at the time is checked later, from its candles.
 */
export function legacyFuturesMapping(i: {
  cmcId: number;
  t0Ms: number;
  lists: readonly CmcFuturesList[];
  maxAgeMs: number;
}): LegacyFuturesMapping {
  const sorted = [...i.lists].sort((a, b) => a.finishedAtMs - b.finishedAtMs);
  const before = sorted.filter((l) => l.finishedAtMs <= i.t0Ms).at(-1);
  const usable = before && i.t0Ms - before.finishedAtMs <= i.maxAgeMs ? before : null;
  const after = usable ? null : (sorted.find((l) => l.finishedAtMs > i.t0Ms) ?? null);
  const list = usable ?? after;
  const flags = after ? [BF_FLAG.futuresListAfterSignal] : [];
  const evidence = {
    rule: 'one CMC LBank Futures market attributed to this CMC id (URL-pinned); the newest list at or before t0 within the max age, else the first list after t0 (flagged)',
    listId: list?.id ?? null,
    listFetchedAt: list ? new Date(list.finishedAtMs).toISOString() : null,
    listAfterSignal: !!after,
    listAgeAtSignalMs: list ? i.t0Ms - list.finishedAtMs : null,
  };
  if (!list)
    return {
      status: 'UNKNOWN',
      contract: null,
      reasons: [QUOTE_REASON.listUnknown, BF_REASON.noCmcList],
      flags,
      evidence,
    };
  const contracts = [
    ...new Set((list.contractsByCmcId.get(i.cmcId) ?? []).map((c) => c.toUpperCase())),
  ];
  const ev = { ...evidence, cmcContracts: contracts };
  if (contracts.length > 1)
    return {
      status: 'AMBIGUOUS',
      contract: null,
      reasons: [QUOTE_REASON.multipleContracts],
      flags,
      evidence: ev,
    };
  if (!contracts.length)
    return {
      status: 'NONE',
      contract: null,
      reasons: [QUOTE_REASON.noContract],
      flags,
      evidence: ev,
    };
  return { status: 'OK', contract: contracts[0]!, reasons: [], flags, evidence: ev };
}

// ── Futures values from candles ───────────────────────────────────────────────────────────────

/** One MARKET 1-minute bar (as `futures-candle.ts`). */
export interface FBar {
  openMs: number;
  open: DValue;
  high: DValue;
  low: DValue;
  close: DValue;
  qty: DValue;
  amount: DValue;
}

export interface ReconstructedReference {
  price: string;
  /** The start minute's open time (UTC). */
  at: string;
  method: typeof RECONSTRUCTED_REFERENCE_METHOD;
}

export interface FuturesBackfillEval {
  status: FuturesStatus;
  reasons: string[];
  reconstructedReference: ReconstructedReference | null;
  /** The live minute-level range (lbank-futures-candle-1) against the reconstructed reference. */
  range: MinuteRange | null;
}

/**
 * The Futures side of one backfilled event: no observed quote can be rebuilt, so there is no normal
 * reference; the reconstructed one is the OPEN of the MARKET candle of the minute containing the start
 * (the last traded price before that minute). Highest / lowest are the live minute-level range of the
 * window's whole minutes (`minuteRange`, unchanged), their % against the reconstructed reference.
 *  - mapping NONE / AMBIGUOUS / UNKNOWN: NO_CONTRACT / MAPPING_AMBIGUOUS / MAPPING_UNKNOWN;
 *  - LBank does not serve the contract, or no candle in the window: HISTORY_UNAVAILABLE;
 *  - no candle at the start minute: NO_REFERENCE (values still shown, without %);
 *  - otherwise CLOSED (every window here has ended), with FUTURES_CANDLES_INCOMPLETE when minutes
 *    are missing (the extremes are then "at least").
 */
export function futuresBackfill(i: {
  mapping: Pick<LegacyFuturesMapping, 'status' | 'reasons'>;
  window: { startMs: number; endMs: number } | null;
  bars: readonly FBar[];
  /** Exclusive end of the contract's downloaded minutes (null: not read). */
  throughMs: number | null;
  /** LBank answered "symbol not found" for the contract. */
  unsupported: boolean;
}): FuturesBackfillEval {
  const none = (status: FuturesStatus, reasons: string[]): FuturesBackfillEval => ({
    status,
    reasons,
    reconstructedReference: null,
    range: null,
  });
  const m = i.mapping;
  if (m.status === 'NONE') return none('NO_CONTRACT', m.reasons);
  if (m.status === 'AMBIGUOUS') return none('MAPPING_AMBIGUOUS', m.reasons);
  if (m.status === 'UNKNOWN') return none('MAPPING_UNKNOWN', m.reasons);
  if (!i.window) return none('PENDING', [QUOTE_REASON.startPending]);
  const w = i.window;
  const startMinute = floorMin(w.startMs);
  const inWindow = i.bars.filter((b) => b.openMs >= startMinute && b.openMs < ceilMin(w.endMs));
  if (i.unsupported && !inWindow.length)
    return none('HISTORY_UNAVAILABLE', [BF_REASON.contractUnsupported]);
  if (!inWindow.length) return none('HISTORY_UNAVAILABLE', [BF_REASON.noCandles]);
  const startBar = i.bars.find((b) => b.openMs === startMinute) ?? null;
  const ref: ReconstructedReference | null = startBar
    ? {
        price: startBar.open.toFixed(),
        at: new Date(startMinute).toISOString(),
        method: RECONSTRUCTED_REFERENCE_METHOD,
      }
    : null;
  const range = minuteRange({
    window: w,
    referencePrice: ref ? new D(ref.price) : null,
    bars: i.bars,
    throughMs: i.throughMs,
  });
  const reasons = [
    ...(ref ? [] : [BF_REASON.noStartCandle]),
    ...(range.status === 'INCOMPLETE' || range.status === 'RUNNING'
      ? [BF_REASON.candlesIncomplete]
      : []),
  ];
  return { status: ref ? 'CLOSED' : 'NO_REFERENCE', reasons, reconstructedReference: ref, range };
}

// ── Pre-window candles ────────────────────────────────────────────────────────────────────────

/** 1-minute OHLCV as columns: one kind per minute (T traded, Z no trade, M no stored bar). */
export interface OhlcvColumns {
  m0: number;
  kinds: string;
  opens: string[];
  highs: string[];
  lows: string[];
  closes: string[];
  /** Spot: base volume; Futures: contract quantity. */
  volumes: string[];
}

export function ohlcvColumns(
  bars: ReadonlyArray<{
    openMs: number;
    open: DValue;
    high: DValue;
    low: DValue;
    close: DValue;
    volume: DValue;
  }>,
  m0: number,
  untilMs: number,
): OhlcvColumns {
  const at = new Map(bars.map((b) => [b.openMs, b]));
  const out: OhlcvColumns = {
    m0,
    kinds: '',
    opens: [],
    highs: [],
    lows: [],
    closes: [],
    volumes: [],
  };
  for (let m = m0; m < untilMs; m += MINUTE_MS) {
    const b = at.get(m);
    if (!b) {
      out.kinds += 'M';
      continue;
    }
    out.kinds += b.volume.gt(0) ? 'T' : 'Z';
    out.opens.push(b.open.toFixed());
    out.highs.push(b.high.toFixed());
    out.lows.push(b.low.toFixed());
    out.closes.push(b.close.toFixed());
    out.volumes.push(b.volume.toFixed());
  }
  return out;
}

/** The `pre` range of a window: [start minute − 7 d, start minute), and the start minute itself. */
export function preRange(startMs: number): { fromMs: number; toMs: number; startMinuteMs: number } {
  const startMinuteMs = floorMin(startMs);
  return { fromMs: startMinuteMs - PRE_WINDOW_MS, toMs: startMinuteMs, startMinuteMs };
}

/**
 * The `sig` of a backfilled observation's path (and its list row's `pathSig`): it changes whenever
 * either venue's row is rebuilt, the only way its stored values change.
 */
export function backfillPathSig(
  id: string,
  builtMs: number,
  futuresBuiltMs: number | null,
): string {
  return `bf:${id}:${builtMs}:${futuresBuiltMs ?? ''}`;
}
