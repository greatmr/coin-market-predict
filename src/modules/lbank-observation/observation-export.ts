import {
  type XlsxColumn,
  type XlsxValue,
  buildXlsxTable,
  excelSerial,
} from '../../common/files/xlsx.js';
import { D } from '../../common/utils/decimal.js';

import type { MinuteRange } from './futures-candle.js';
import { FUTURES_STATUSES, type FuturesStatus } from './futures-rules.js';
import type { ObservationRow } from './observation-read.service.js';
import { OBSERVATION_STATUSES, type ObservationStatus } from './observation.constants.js';

/**
 * Excel export of the LBank Price Observation (docs/lbank-spot-observation.md § 8e), pure: one
 * sheet row per event per market per method, built only from values the system already stores or
 * derives on read for the page, Details and Chart (Spot: the stored verified-trade values; Futures
 * observed quotes: the stored values; Futures 1-minute candles: `minuteRange`, the Chart view's rule).
 * Nothing is recomputed with a new rule; numbers are converted once from their exact decimal text.
 */

/** Asia/Tehran is fixed UTC+03:30 (no daylight saving since 2022). */
export const TEHRAN_OFFSET_MS = 3.5 * 3_600_000;
export const TEHRAN_LABEL = 'Asia/Tehran (UTC+03:30)';

export const EXPORT_MARKETS = ['all', 'spot', 'futures'] as const;
export type ExportMarket = (typeof EXPORT_MARKETS)[number];
export const STATUS_GROUP_FILTERS = ['all', 'in_progress', 'completed', 'unavailable'] as const;
export type StatusGroupFilter = (typeof STATUS_GROUP_FILTERS)[number];
export type StatusGroup = Exclude<StatusGroupFilter, 'all'>;

export const STATUS_GROUP_LABEL: Record<StatusGroupFilter, string> = {
  all: 'All',
  in_progress: 'In progress',
  completed: 'Completed',
  unavailable: 'Unavailable',
};

/**
 * Status groups, per market (a Spot row is grouped by its Spot status, a Futures row by its Futures
 * status). The owner's mapping: In progress = ACTIVE; Completed = Spot FINAL, Futures CLOSED;
 * Unavailable = DATA_UNAVAILABLE, NO_REFERENCE, NO_CONTRACT, MAPPING_AMBIGUOUS. The other statuses
 * are placed by closest meaning and listed in `STATUS_GROUP_UNDECIDED` for the owner's decision.
 */
export const SPOT_STATUS_GROUP: Record<ObservationStatus, StatusGroup> = {
  ACTIVE: 'in_progress',
  FINAL: 'completed',
  DATA_UNAVAILABLE: 'unavailable',
  MAPPING_AMBIGUOUS: 'unavailable',
  // Window over, values over the covered part only and never in final statistics.
  PARTIAL: 'unavailable',
  ELIGIBILITY_UNKNOWN: 'unavailable',
  NO_TRADES: 'unavailable',
  UNVERIFIABLE: 'unavailable',
};
export const FUTURES_STATUS_GROUP: Record<FuturesStatus, StatusGroup> = {
  ACTIVE: 'in_progress',
  // Window not started or contract mapping not decided yet.
  PENDING: 'in_progress',
  CLOSED: 'completed',
  NO_REFERENCE: 'unavailable',
  NO_CONTRACT: 'unavailable',
  MAPPING_AMBIGUOUS: 'unavailable',
  HISTORY_UNAVAILABLE: 'unavailable',
  MAPPING_UNKNOWN: 'unavailable',
};
/** Statuses the owner's mapping does not name: placed by closest meaning, pending a decision. */
export const STATUS_GROUP_UNDECIDED = {
  spot: ['PARTIAL', 'ELIGIBILITY_UNKNOWN', 'NO_TRADES', 'UNVERIFIABLE'],
  futures: ['PENDING', 'HISTORY_UNAVAILABLE', 'MAPPING_UNKNOWN'],
} as const;

export function statusGroup(market: 'Spot' | 'Futures', status: string | null): StatusGroup | null {
  if (status === null) return null;
  if (market === 'Spot')
    return (OBSERVATION_STATUSES as readonly string[]).includes(status)
      ? SPOT_STATUS_GROUP[status as ObservationStatus]
      : null;
  return (FUTURES_STATUSES as readonly string[]).includes(status)
    ? FUTURES_STATUS_GROUP[status as FuturesStatus]
    : null;
}

export type ExportMethod = 'SPOT_TRADES' | 'FUTURES_QUOTES' | 'FUTURES_CANDLES' | 'FUTURES_LEGACY';
/** The deployed method names (Details and Chart). */
export const METHOD_LABEL: Record<ExportMethod, string> = {
  SPOT_TRADES: 'Spot — verified trades',
  FUTURES_QUOTES: 'Futures — observed quotes',
  FUTURES_CANDLES: 'Futures — 1-minute candles',
  FUTURES_LEGACY: 'Futures — old sampled method (bounds)',
};
const METHOD_ORDER: Record<ExportMethod, number> = {
  SPOT_TRADES: 0,
  FUTURES_QUOTES: 1,
  FUTURES_LEGACY: 1,
  FUTURES_CANDLES: 2,
};

/** The page's short flag labels (front/src/features/observation/labels.ts FLAG). */
export const FLAG_LABEL: Record<string, string> = {
  REFERENCE_DELAYED: 'Delayed',
  REFERENCE_SAME_MS_TIE: 'Same-ms tie',
  SINGLE_TRADE_HIGH: 'Thin high',
  SINGLE_TRADE_LOW: 'Thin low',
  FUTURES_PRICE_DEVIATION_FROM_CMC: 'Futures vs CMC',
  PRICE_DEVIATION_FROM_CMC: 'CMC deviation',
  MAPPING_SNAPSHOT_OLD: 'Old mapping',
};

export const COVERAGE_TEXT = {
  complete: 'Complete',
  /** Futures observed quotes: sampled about once a minute, so a closed window is not "complete". */
  closed: 'Closed (window ended)',
  windowOpen: 'Provisional (window open)',
  closing: 'Provisional (window ended, not closed yet)',
  candlesBehind: 'Provisional (candles not read to the end yet)',
  incomplete: 'Incomplete: values are at least',
  startPending: 'Pending (window start not proven yet)',
  none: 'No values',
  notCreated: 'Futures row not created yet',
} as const;

/** One sheet row. Prices and fractions are JS numbers converted once from exact decimal text. */
export interface ExportRow {
  observationId: string;
  eventId: string;
  cmcId: number;
  symbol: string;
  name: string;
  stars: number;
  /** Window start (`observation_start`), ms UTC. */
  signalStartMs: number | null;
  market: 'Spot' | 'Futures';
  method: ExportMethod;
  rulesVersion: string | null;
  instrument: string | null;
  reference: number | null;
  referenceDelayS: number | null;
  highest: number | null;
  /** Fraction (0.1234 = 12.34 %), each market against its own reference. */
  highestPct: number | null;
  lowest: number | null;
  lowestPct: number | null;
  /** The exact stored status (Futures candle rows: their Futures observation's status). */
  status: string | null;
  group: StatusGroup | null;
  coverage: string;
  flags: string;
  /** How far this row's values reach, ms UTC. */
  dataThroughMs: number | null;
  reason: string;
}

/** Exact decimal text → number (the double nearest to it). */
const num = (v: string | null | undefined): number | null =>
  v === null || v === undefined ? null : Number(new D(v).toString());
/** A stored percentage (12.34) → the fraction Excel shows as 12.34 %, exact before one conversion. */
const fraction = (pct: string | null | undefined): number | null =>
  pct === null || pct === undefined ? null : Number(new D(pct).div(100).toString());
const ms = (iso: string | null | undefined) => (iso ? Date.parse(iso) : null);

function flagText(codes: readonly string[], overlapping: number): string {
  const out = codes.map((c) => FLAG_LABEL[c] ?? c);
  if (overlapping) out.push(`${overlapping} overlapping`);
  return out.join(', ');
}

function provisionalText(nowMs: number, endIso: string | undefined): string {
  return endIso && nowMs >= Date.parse(endIso) ? COVERAGE_TEXT.closing : COVERAGE_TEXT.windowOpen;
}

function spotCoverage(r: ObservationRow, nowMs: number): string {
  if (!r.window) return COVERAGE_TEXT.startPending;
  if (r.status === 'FINAL') return COVERAGE_TEXT.complete;
  if (r.status === 'ACTIVE') return provisionalText(nowMs, r.window.end);
  if (r.status === 'PARTIAL') return COVERAGE_TEXT.incomplete;
  return r.highest || r.lowest || r.reference.price !== null
    ? COVERAGE_TEXT.incomplete
    : COVERAGE_TEXT.none;
}

function spotRow(r: ObservationRow, nowMs: number): ExportRow {
  return {
    ...base(r),
    market: 'Spot',
    method: 'SPOT_TRADES',
    rulesVersion: r.rulesVersion,
    instrument: r.pair.symbol,
    reference: num(r.reference.price),
    referenceDelayS:
      r.reference.price !== null && r.reference.delayMs !== null
        ? r.reference.delayMs / 1000
        : null,
    highest: num(r.highest?.price),
    highestPct: fraction(r.highest?.pct),
    lowest: num(r.lowest?.price),
    lowestPct: fraction(r.lowest?.pct),
    status: r.status,
    group: statusGroup('Spot', r.status),
    coverage: spotCoverage(r, nowMs),
    flags: flagText(r.flags, r.overlapping),
    dataThroughMs: ms(r.freshness.dataThrough),
    reason: r.reasons.join(', '),
  };
}

function base(r: ObservationRow) {
  return {
    observationId: r.id,
    eventId: r.eventId,
    cmcId: r.cmcId,
    symbol: r.symbol,
    name: r.name,
    stars: r.stars,
    signalStartMs: ms(r.window?.start),
  };
}

function futuresRows(r: ObservationRow, candles: MinuteRange | null, nowMs: number): ExportRow[] {
  const f = r.futuresSampled;
  if (!f)
    return [
      {
        ...base(r),
        market: 'Futures',
        method: 'FUTURES_QUOTES',
        rulesVersion: null,
        instrument: null,
        reference: null,
        referenceDelayS: null,
        highest: null,
        highestPct: null,
        lowest: null,
        lowestPct: null,
        status: null,
        group: null,
        coverage: COVERAGE_TEXT.notCreated,
        flags: flagText([], r.overlapping),
        dataThroughMs: null,
        reason: '',
      },
    ];
  const legacy = f.method === 'LEGACY_TURNOVER_BRACKET';
  const group = statusGroup('Futures', f.status);
  const flags = flagText(f.flags, r.overlapping);
  const reason = f.reasons.join(', ');
  const hasValues = !!(f.highest || f.lowest || (legacy ? f.reference : f.quote));
  const coverage = !r.window
    ? COVERAGE_TEXT.startPending
    : f.status === 'CLOSED'
      ? COVERAGE_TEXT.closed
      : f.status === 'ACTIVE' || f.status === 'PENDING'
        ? provisionalText(nowMs, r.window.end)
        : hasValues
          ? COVERAGE_TEXT.incomplete
          : COVERAGE_TEXT.none;
  const q = legacy ? null : f.quote;
  const quotes: ExportRow = {
    ...base(r),
    market: 'Futures',
    method: legacy ? 'FUTURES_LEGACY' : 'FUTURES_QUOTES',
    rulesVersion: f.rulesVersion,
    instrument: f.contract,
    reference: num(legacy ? f.reference?.price : q?.price),
    referenceDelayS: q ? q.delayMs / 1000 : null,
    highest: num(f.highest?.price),
    highestPct: fraction(f.highest?.pct),
    lowest: num(f.lowest?.price),
    lowestPct: fraction(f.lowest?.pct),
    status: f.status,
    group,
    coverage,
    flags,
    dataThroughMs: ms(f.observedThrough ?? f.lbankSnapshotThrough),
    reason,
  };
  const out = [quotes];
  // The 1-minute candles: a row of their own only when they hold a value (rules lbank-futures-candle-1;
  // the reference is the observed-quote method's first observed quote, as in the Chart view).
  if (!legacy && candles && (candles.highest || candles.lowest))
    out.push({
      ...quotes,
      method: 'FUTURES_CANDLES',
      rulesVersion: candles.rulesVersion,
      highest: num(candles.highest?.price),
      highestPct: fraction(candles.highest?.pct),
      lowest: num(candles.lowest?.price),
      lowestPct: fraction(candles.lowest?.pct),
      coverage:
        candles.status === 'COMPLETE'
          ? COVERAGE_TEXT.complete
          : candles.status === 'INCOMPLETE'
            ? COVERAGE_TEXT.incomplete
            : r.window && nowMs < Date.parse(r.window.end)
              ? COVERAGE_TEXT.windowOpen
              : COVERAGE_TEXT.candlesBehind,
      dataThroughMs: candles.throughMs,
    });
  return out;
}

/** Every sheet row of one observation: Spot first, then each Futures method that applies. */
export function exportRowsOf(
  r: ObservationRow,
  candles: MinuteRange | null,
  nowMs: number,
): ExportRow[] {
  return [spotRow(r, nowMs), ...futuresRows(r, candles, nowMs)];
}

/** Market and status group are per sheet row (a Spot and a Futures row of one event differ). */
export function filterExportRows(
  rows: readonly ExportRow[],
  f: { market: ExportMarket; group: StatusGroupFilter },
): ExportRow[] {
  return rows.filter(
    (x) =>
      (f.market === 'all' || x.market.toLowerCase() === f.market) &&
      (f.group === 'all' || x.group === f.group),
  );
}

/** Newest signal first (as the page), then the event, then Spot, Futures quotes, Futures candles. */
export function sortExportRows(rows: ExportRow[]): ExportRow[] {
  return rows.sort(
    (a, b) =>
      (b.signalStartMs ?? -Infinity) - (a.signalStartMs ?? -Infinity) ||
      a.observationId.localeCompare(b.observationId) ||
      METHOD_ORDER[a.method] - METHOD_ORDER[b.method],
  );
}

/**
 * A Tehran calendar date range (inclusive) as UTC instants [from, to): from 00:00 of `from` to 00:00
 * of the day after `to`, both Asia/Tehran.
 */
export function tehranDateRange(from?: string, to?: string): { fromAt?: Date; toAt?: Date } {
  const midnight = (d: string) => Date.parse(`${d}T00:00:00Z`) - TEHRAN_OFFSET_MS;
  return {
    fromAt: from ? new Date(midnight(from)) : undefined,
    toAt: to ? new Date(midnight(to) + 86_400_000) : undefined,
  };
}

/** A UTC instant as an Excel date-time of its Asia/Tehran wall clock. */
export const tehranSerial = (utcMs: number) => excelSerial(utcMs + TEHRAN_OFFSET_MS);

/** `YYYY-MM-DD HH:mm:ss` of an instant in Asia/Tehran. */
export function tehranText(utcMs: number): string {
  return new Date(utcMs + TEHRAN_OFFSET_MS).toISOString().slice(0, 19).replace('T', ' ');
}

export const EXPORT_COLUMNS: readonly XlsxColumn[] = [
  { header: 'Coin symbol', width: 11 },
  { header: 'Coin name', width: 20 },
  { header: 'Stars', width: 7, format: 'integer' },
  { header: 'Signal start (Asia/Tehran)', width: 20, format: 'datetime' },
  { header: 'Market', width: 9 },
  { header: 'LBank pair or contract', width: 16 },
  { header: 'Reference price', width: 15, format: 'price' },
  { header: 'Reference delay (s after start)', width: 14, format: 'seconds' },
  { header: 'Highest observed price', width: 15, format: 'price' },
  { header: 'Max rise vs own reference (%)', width: 13, format: 'percent' },
  { header: 'Lowest observed price', width: 15, format: 'price' },
  { header: 'Max drop vs own reference (%)', width: 13, format: 'percent' },
  { header: 'Status', width: 18 },
  { header: 'Coverage', width: 30 },
  { header: 'Flags', width: 22 },
  { header: 'Data through (Asia/Tehran)', width: 20, format: 'datetime' },
  { header: 'Method', width: 28 },
  { header: 'Reason', width: 28 },
  { header: 'Event ID', width: 38 },
];

export function exportCells(x: ExportRow): XlsxValue[] {
  return [
    x.symbol,
    x.name,
    x.stars,
    x.signalStartMs === null ? null : tehranSerial(x.signalStartMs),
    x.market,
    x.instrument,
    x.reference,
    x.referenceDelayS,
    x.highest,
    x.highestPct,
    x.lowest,
    x.lowestPct,
    x.status,
    x.coverage,
    x.flags,
    x.dataThroughMs === null ? null : tehranSerial(x.dataThroughMs),
    x.rulesVersion ? `${METHOD_LABEL[x.method]} (${x.rulesVersion})` : METHOD_LABEL[x.method],
    x.reason,
    x.eventId,
  ];
}

export interface ExportFilterText {
  coin: string;
  dates: string;
  market: string;
  stars: string;
  group: string;
}

/** The applied filters in words, for the sheet note. */
export function exportFilterText(
  q: {
    cmcId?: number;
    from?: string;
    to?: string;
    market: ExportMarket;
    stars?: number;
    group: StatusGroupFilter;
  },
  coin: { symbol: string; name: string } | null,
): ExportFilterText {
  const dates =
    q.from && q.to
      ? `${q.from} to ${q.to}`
      : q.from
        ? `from ${q.from}`
        : q.to
          ? `to ${q.to}`
          : 'all dates';
  return {
    coin: q.cmcId
      ? coin
        ? `${coin.symbol} (${coin.name}, CMC id ${q.cmcId})`
        : `CMC id ${q.cmcId}`
      : 'All',
    dates: `${dates} (Asia/Tehran, inclusive)`,
    market: { all: 'All', spot: 'Spot only', futures: 'Futures only' }[q.market],
    stars: q.stars ? `${q.stars}` : 'All',
    group: STATUS_GROUP_LABEL[q.group],
  };
}

export const EXPORT_SCOPE = 'LBank observation events since the cutover only.';
export const EXPORT_NOTES = [
  'Spot extremes are from verified trades only (existing rule); Futures quotes are once-a-minute observations; Futures candles are traded 1-minute bars.',
  'No fills, fees, funding or costs are modelled. In-progress rows are provisional. Each % is against that row’s own reference (Spot and Futures differ).',
];

/** The workbook: three compact note lines, then the table (header frozen with them). */
export function observationWorkbook(
  rows: readonly ExportRow[],
  meta: { exportedAtMs: number; filters: ExportFilterText },
): Buffer {
  const f = meta.filters;
  return buildXlsxTable({
    name: 'Observations',
    tableName: 'LBankObservations',
    notes: [
      `${EXPORT_SCOPE} Exported ${tehranText(meta.exportedAtMs)} ${TEHRAN_LABEL} · ${rows.length} rows`,
      `Filters: Coin ${f.coin} · Signal start ${f.dates} · Market ${f.market} · Stars ${f.stars} · Status ${f.group}`,
      ...EXPORT_NOTES,
    ],
    columns: EXPORT_COLUMNS,
    rows: rows.map(exportCells),
  });
}
