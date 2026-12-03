import { D, type DValue, forStorage, parseExactJson, sha256 } from '../../common/utils/decimal.js';

import { pctChange } from './observation-rules.js';
import { CLOSED_BAR_MARGIN_MS, MINUTE_MS } from './observation.constants.js';

/**
 * LBank Futures 1-minute candles (docs/lbank-spot-observation.md § 13d, ADR-0017), pure: the V3
 * kline response, the minute-level range of one event's window, and which contracts to fetch.
 *
 * Verified 2026-12-01 on real contracts (BTC, KSM, CASHCAT, NIL, BLESS USDT perpetuals):
 *  - `POST https://openapi.lbank.com/api/v3/market/kline` with `category: linear`, `interval: 1m`
 *    answers public requests that carry an `ex-timestamp` header (ns); no key, no signature.
 *  - `type` takes `market`, `mark` or `index` (the API's own error text). The docs list only
 *    mark / index with "Defaults to mark", but the default bars are identical to `market` and differ
 *    from `mark`: the type is therefore always sent explicitly.
 *  - `market` bars are the contract's traded price: their high, low and close equal the minute's
 *    executions (V3 recent trades, 28 minutes on 5 contracts; every difference was the open or a
 *    same-millisecond order), and every stored `marketData` lastPrice (1 822 snapshots, 16 h, 4
 *    contracts) lies inside the `market` bar of its LBank minute; 1 in 12 lies outside the `mark` bar.
 *  - OPEN is the previous bar's CLOSE (120 / 120), so HIGH and LOW can be that open; a minute without
 *    trades is a flat bar (O = H = L = C, qty 0); every minute has a bar; closed bars never changed
 *    on re-reads; `startTime` alone returns `limit` (≤ 1000) bars ENDING at it; months of history.
 */

export const FUTURES_CANDLE_RULES_VERSION = 'lbank-futures-candle-1';
/** The V3 kline `type` of every request: the contract's traded price. */
export const V3_KLINE_TYPE = 'market';
/** The price the stored candles are built from (the table refuses any other). */
export const CANDLE_PRICE_TYPE = 'MARKET';
/** Bars per V3 kline request (documented maximum). */
export const V3_KLINE_MAX = 1000;
/** Where the candles come from, as the API and dashboard name it. */
export const CANDLE_SOURCE = 'LBANK_V3_KLINE_1M_MARKET';

export interface FuturesBar {
  openMs: number;
  open: DValue;
  high: DValue;
  low: DValue;
  close: DValue;
  /** Traded quantity in the minute (0: no trade, a flat bar). */
  qty: DValue;
  amount: DValue;
}

export type FuturesKlineResponse =
  | {
      kind: 'ok';
      /** Every well-formed bar returned, ascending, one per minute. */
      bars: FuturesBar[];
      /** Bars closed at our receipt (less CLOSED_BAR_MARGIN_MS): the only ones stored. */
      closed: FuturesBar[];
      rows: number;
      invalid: Array<{ index: number; reason: string }>;
      duplicates: number;
      unordered: boolean;
      responseSha256: string;
    }
  | { kind: 'unsupported'; code: number; message: string; responseSha256: string }
  | { kind: 'error'; code: number | null; message: string; responseSha256: string };

interface V3Envelope {
  code?: unknown;
  message?: unknown;
  data?: unknown;
}

const intOf = (v: unknown): number | null => {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isSafeInteger(n) ? n : null;
};

const exactNumber = (v: unknown): DValue | null => {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const s = String(v).trim();
  if (!/^-?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(s)) return null;
  const d = new D(s);
  return d.isFinite() ? d : null;
};

function envelope(body: string): { env: V3Envelope | null; code: number | null; message: string } {
  let env: V3Envelope | null;
  try {
    const v = parseExactJson(body);
    env = v && typeof v === 'object' && !Array.isArray(v) ? (v as V3Envelope) : null;
  } catch {
    env = null;
  }
  return {
    env,
    code: env ? intOf(env.code) : null,
    message: env && typeof env.message === 'string' ? env.message : 'not a JSON object',
  };
}

/**
 * The application status of a V3 response for the HTTP client: V3 answers HTTP 200 with its own
 * `code` (200 success; 404 unknown symbol; 1710xxx gateway errors such as a missing or expired
 * timestamp). Success and an unknown symbol pass (the parser tells them apart); a rate limit becomes
 * 429, a gateway error 400 (never retried), other codes 502.
 */
export function lbankV3ResponseStatus(httpStatus: number, body: string): number {
  if (httpStatus !== 200) return httpStatus;
  const { code, message } = envelope(body);
  // 200: bars; 404: "symbol not found" (a definitive answer, reported as unsupported, not a failure).
  if (code === 200 || code === 404) return 200;
  if (code === 429 || /too (many|frequent)|rate limit/i.test(message)) return 429;
  if (code !== null && code >= 400 && code < 600) return code;
  if (code !== null && code >= 1_710_000 && code < 1_720_000) return 400;
  return 502;
}

/** `{ code, message, data: { list: [{ timestamp, open, high, low, close, qty, amount }] } }`. */
export function parseFuturesKlineResponse(
  body: string,
  receivedAtMs: number,
): FuturesKlineResponse {
  const responseSha256 = sha256(body);
  const { env, code, message } = envelope(body);
  if (!env || code === null)
    return { kind: 'error', code: null, message: `malformed response: ${message}`, responseSha256 };
  if (code === 404) return { kind: 'unsupported', code, message, responseSha256 };
  const data = env.data as { list?: unknown } | null | undefined;
  if (code !== 200 || !data || !Array.isArray(data.list))
    return {
      kind: 'error',
      code,
      message: code !== 200 ? message : 'no data.list array',
      responseSha256,
    };
  const invalid: Array<{ index: number; reason: string }> = [];
  const parsed: FuturesBar[] = [];
  data.list.forEach((row: unknown, index) => {
    if (!row || typeof row !== 'object') return invalid.push({ index, reason: 'not an object' });
    const r = row as Record<string, unknown>;
    const ts = intOf(r.timestamp);
    if (ts === null || ts % MINUTE_MS !== 0)
      return invalid.push({ index, reason: 'time not a whole UTC minute' });
    const [open, high, low, close, qty, amount] = [
      r.open,
      r.high,
      r.low,
      r.close,
      r.qty,
      r.amount,
    ].map(exactNumber);
    if (!open || !high || !low || !close || !qty || !amount)
      return invalid.push({ index, reason: 'non-numeric value' });
    if (open.lte(0) || high.lte(0) || low.lte(0) || close.lte(0))
      return invalid.push({ index, reason: 'non-positive price' });
    if (qty.lt(0) || amount.lt(0)) return invalid.push({ index, reason: 'negative volume' });
    // LBank's high and low include the open (the previous close) and the close.
    if (high.lt(low) || open.gt(high) || open.lt(low) || close.gt(high) || close.lt(low))
      return invalid.push({ index, reason: 'open or close outside high / low' });
    parsed.push({ openMs: ts, open, high, low, close, qty, amount });
  });
  let unordered = false;
  for (let i = 1; i < parsed.length; i++)
    if (parsed[i]!.openMs < parsed[i - 1]!.openMs) unordered = true;
  const bars: FuturesBar[] = [];
  let duplicates = 0;
  for (const b of [...parsed].sort((a, b) => a.openMs - b.openMs)) {
    if (bars.at(-1)?.openMs === b.openMs) {
      duplicates++;
      continue;
    }
    bars.push(b);
  }
  // V3 sends no server time: a bar is closed once its minute ended before our receipt (margin).
  const closed = bars.filter((b) => b.openMs + MINUTE_MS + CLOSED_BAR_MARGIN_MS <= receivedAtMs);
  return {
    kind: 'ok',
    bars,
    closed,
    rows: data.list.length,
    invalid,
    duplicates,
    unordered,
    responseSha256,
  };
}

// ── The minute-level range of one event (rules lbank-futures-candle-1) ───────────────────────

const floorMin = (ms: number) => Math.floor(ms / MINUTE_MS) * MINUTE_MS;
const ceilMin = (ms: number) => Math.ceil(ms / MINUTE_MS) * MINUTE_MS;

export interface MinuteExtreme {
  /** The bar's high (or low), a traded price; only the minute is known, never the second. */
  price: string;
  minuteMs: number;
  /** 100 × (price / the Futures reference − 1), stored-return rounding; null without a reference. */
  pct: string | null;
}

export type MinuteRangeStatus = 'NO_DATA' | 'RUNNING' | 'COMPLETE' | 'INCOMPLETE';
export type MinuteOrder = 'HIGH_MINUTE_FIRST' | 'LOW_MINUTE_FIRST' | 'SAME_MINUTE';

export interface MinuteRange {
  rulesVersion: string;
  /** The first whole minute after t = 0: the start minute's bar holds trades from before t = 0. */
  firstMinuteMs: number;
  /** Exclusive end of the window's whole minutes (the minute holding the end is partial). */
  endMinuteMs: number;
  /** Exclusive end of the minutes read from LBank so far (within the window's whole minutes). */
  throughMs: number;
  expected: number;
  present: number;
  missing: number;
  /** Minutes without a stored bar, [from, to). */
  gaps: Array<{ from: number; to: number }>;
  /** Bars with trades (qty > 0). */
  traded: number;
  /** The first bar with trades: its open is the last price before it (possibly before t = 0). */
  firstTradedMinuteMs: number | null;
  highest: MinuteExtreme | null;
  lowest: MinuteExtreme | null;
  /** By minutes; SAME_MINUTE: both in one minute, their order unknown. */
  order: MinuteOrder | null;
  status: MinuteRangeStatus;
}

/** Exact % against a reference, rounded as the stored returns are (`forStorage`), or null. */
function pctOf(price: DValue, reference: DValue | null): string | null {
  if (!reference || reference.lte(0)) return null;
  return forStorage(pctChange(price, reference));
}

/**
 * The highest high and lowest low of the closed 1-minute `market` bars wholly inside one window:
 * minutes m with ceilMin(start) ≤ m and m + 1 min ≤ end, read up to `throughMs`.
 *
 *  - The start minute and the end minute are never used: their bars hold trades from outside.
 *  - OPEN is the previous close, and HIGH / LOW include it. Until the window's first bar with trades
 *    that open can be a price from before t = 0: flat bars before it are skipped, and in that bar a
 *    HIGH (LOW) equal to its open is replaced by its close (a trade of that minute), so no price from
 *    before t = 0 enters. After it, an open is a price of this window.
 *  - The earliest minute reaching the extreme is reported; no second, no order inside a minute.
 *  - A minute without a stored bar is a gap (LBank serves a bar for every minute): the extremes are
 *    then at least as far out as stated (INCOMPLETE), never filled.
 */
export function minuteRange(i: {
  window: { startMs: number; endMs: number };
  referencePrice: DValue | string | null;
  bars: readonly FuturesBar[];
  /** Exclusive end of the minutes requested from LBank (null: none yet). */
  throughMs: number | null;
}): MinuteRange {
  const first = ceilMin(i.window.startMs);
  const endMin = Math.max(first, floorMin(i.window.endMs));
  const until = Math.max(first, Math.min(endMin, floorMin(i.throughMs ?? first)));
  const ref = i.referencePrice === null ? null : new D(i.referencePrice);
  const byMinute = new Map(i.bars.map((b) => [b.openMs, b]));
  const gaps: MinuteRange['gaps'] = [];
  let present = 0;
  let traded = 0;
  let carried = true;
  let firstTraded: number | null = null;
  let hi: { price: DValue; m: number } | null = null;
  let lo: { price: DValue; m: number } | null = null;
  for (let m = first; m < until; m += MINUTE_MS) {
    const b = byMinute.get(m);
    if (!b) {
      const g = gaps.at(-1);
      if (g && g.to === m) g.to = m + MINUTE_MS;
      else gaps.push({ from: m, to: m + MINUTE_MS });
      continue;
    }
    present++;
    if (b.qty.lte(0)) continue;
    traded++;
    let h = b.high;
    let l = b.low;
    if (carried) {
      if (h.eq(b.open)) h = b.close;
      if (l.eq(b.open)) l = b.close;
      carried = false;
      firstTraded = m;
    }
    if (!hi || h.gt(hi.price)) hi = { price: h, m };
    if (!lo || l.lt(lo.price)) lo = { price: l, m };
  }
  const expected = (until - first) / MINUTE_MS;
  const ext = (x: { price: DValue; m: number } | null): MinuteExtreme | null =>
    x ? { price: x.price.toFixed(), minuteMs: x.m, pct: pctOf(x.price, ref) } : null;
  return {
    rulesVersion: FUTURES_CANDLE_RULES_VERSION,
    firstMinuteMs: first,
    endMinuteMs: endMin,
    throughMs: until,
    expected,
    present,
    missing: expected - present,
    gaps,
    traded,
    firstTradedMinuteMs: firstTraded,
    highest: ext(hi),
    lowest: ext(lo),
    order:
      hi && lo
        ? hi.m < lo.m
          ? 'HIGH_MINUTE_FIRST'
          : hi.m > lo.m
            ? 'LOW_MINUTE_FIRST'
            : 'SAME_MINUTE'
        : null,
    status: !traded
      ? 'NO_DATA'
      : until < endMin
        ? 'RUNNING'
        : expected === present
          ? 'COMPLETE'
          : 'INCOMPLETE',
  };
}

/**
 * How far a contract's candles count for one window: the sync record's exclusive end, but only when
 * the record starts at or before the window's first whole minute (else the window's first minutes were
 * never requested and its range is not read yet). Null: not read for this window.
 */
export function candleReadThrough(
  sync: { fromMs: number; untilMs: number } | null,
  windowStartMs: number,
): number | null {
  return sync && sync.fromMs <= ceilMin(windowStartMs) ? sync.untilMs : null;
}

// ── Which contracts to fetch, and the requests ──────────────────────────────────────────────

/** One contract's need: the minutes its Futures windows cover and what is stored already. */
export interface CandleNeed {
  contract: string;
  /**
   * The minutes its windows cover, merged and ascending, [fromMs, toMs): from the start minute
   * (stored as evidence too) to the minute holding the end. Minutes between windows are never read.
   */
  intervals: Array<{ fromMs: number; toMs: number }>;
  /** The newest window start (its first hours are read more often). */
  newestStartMs: number;
  /** The sync record: every needed minute in [syncFromMs, syncedUntilMs) was requested. */
  syncFromMs: number | null;
  syncedUntilMs: number | null;
  lastFetchMs: number | null;
  /** V3 answered "symbol not found" at the last request. */
  unsupported: boolean;
}

export interface CandleRequest {
  contract: string;
  /** The minutes asked for, [fromMs, toMs). */
  fromMs: number;
  toMs: number;
  /** V3 `startTime`: the LAST minute wanted (bars end at it). */
  startTimeMs: number;
  limit: number;
}

export interface CandlePlanOptions {
  /** A contract with a window started within this is read every `youngEveryMs`. */
  youngMs: number;
  youngEveryMs: number;
  oldEveryMs: number;
  /** More than this behind: read every run until caught up (backfill). */
  backlogMs: number;
  /** An unsupported contract is asked again after this. */
  unsupportedEveryMs: number;
  /**
   * A contract read late in one run (its request waits behind the others) is due this much early, so
   * the run one interval later still reads it (else 5 minutes became 10).
   */
  dueSlackMs: number;
  maxRequests: number;
}

/** Merged, ascending minute intervals of a contract's windows ([floorMin(start), ceilMin(end))). */
export function needIntervals(
  windows: ReadonlyArray<{ startMs: number; endMs: number }>,
): Array<{ fromMs: number; toMs: number }> {
  const out: Array<{ fromMs: number; toMs: number }> = [];
  for (const w of [...windows].sort((a, b) => a.startMs - b.startMs)) {
    const from = floorMin(w.startMs);
    const to = ceilMin(w.endMs);
    const last = out.at(-1);
    if (last && from <= last.toMs) last.toMs = Math.max(last.toMs, to);
    else out.push({ fromMs: from, toMs: to });
  }
  return out;
}

/**
 * The requests of one collection run: each due contract from the end of what it holds up to the last
 * closed minute, inside its windows only, in chunks of ≤ 1000 minutes; stalest first, at most
 * `maxRequests`. A window that starts before the stored range restarts the range there (earlier bars
 * are added; stored ones are never rewritten).
 */
export function planCandleFetches(
  needs: readonly CandleNeed[],
  nowMs: number,
  o: CandlePlanOptions,
): CandleRequest[] {
  const closedTo = floorMin(nowMs - CLOSED_BAR_MARGIN_MS);
  const due: Array<{ need: CandleNeed; from: number }> = [];
  for (const n of needs) {
    if (!n.intervals.length) continue;
    const needFrom = n.intervals[0]!.fromMs;
    const synced = n.syncFromMs !== null && n.syncedUntilMs !== null && n.syncFromMs <= needFrom;
    const from = firstNeeded(n.intervals, synced ? n.syncedUntilMs! : needFrom, closedTo);
    if (from === null) continue;
    if (n.unsupported && n.lastFetchMs !== null && nowMs - n.lastFetchMs < o.unsupportedEveryMs)
      continue;
    const every = nowMs - n.newestStartMs < o.youngMs ? o.youngEveryMs : o.oldEveryMs;
    const isDue =
      !synced ||
      n.lastFetchMs === null ||
      nowMs - n.lastFetchMs >= every - o.dueSlackMs ||
      closedTo - from > o.backlogMs;
    if (isDue) due.push({ need: n, from });
  }
  due.sort((a, b) => a.from - b.from || a.need.contract.localeCompare(b.need.contract));
  const out: CandleRequest[] = [];
  for (const d of due) {
    let from: number | null = d.from;
    while (from !== null && out.length < o.maxRequests) {
      const iv = d.need.intervals.find((x) => from! >= x.fromMs && from! < x.toMs)!;
      const to = Math.min(iv.toMs, closedTo, from + V3_KLINE_MAX * MINUTE_MS);
      out.push({
        contract: d.need.contract,
        fromMs: from,
        toMs: to,
        startTimeMs: to - MINUTE_MS,
        limit: (to - from) / MINUTE_MS,
      });
      from = firstNeeded(d.need.intervals, to, closedTo);
    }
    if (out.length >= o.maxRequests) break;
  }
  return out;
}

/** The first needed minute at or after `fromMs` that is closed, or null. */
function firstNeeded(
  intervals: ReadonlyArray<{ fromMs: number; toMs: number }>,
  fromMs: number,
  closedTo: number,
): number | null {
  for (const x of intervals) {
    const m = Math.max(fromMs, x.fromMs);
    if (m < x.toMs && m < closedTo) return m;
  }
  return null;
}
