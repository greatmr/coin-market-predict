// Display helpers of the Backtest Lab tab (pure; display only, nothing is sent back). PROMPT § 5.9:
// times in Iran time (UTC+3:30, no daylight saving), the API keeps UTC.

/** Iran time offset (minutes); the API states it as `displayUtcOffsetMinutes`. */
export const IRAN_OFFSET_MIN = 210;

const msOf = (t: string | number | null | undefined): number | null => {
  if (t === null || t === undefined) return null;
  const ms = typeof t === 'number' ? t : Date.parse(t);
  return Number.isFinite(ms) ? ms : null;
};

/** "2026-12-10 13:45" (Iran time), with seconds on request. */
export function iranTime(
  t: string | number | null | undefined,
  o: { seconds?: boolean; offsetMin?: number } = {},
): string {
  const ms = msOf(t);
  if (ms === null) return '—';
  const s = new Date(ms + (o.offsetMin ?? IRAN_OFFSET_MIN) * 60_000).toISOString();
  return `${s.slice(0, 10)} ${s.slice(11, o.seconds ? 19 : 16)}`;
}

/** Signed USDT with cents: "+12.34 USDT", "−5.00 USDT". */
export function usdt(
  n: number | null | undefined,
  o: { signed?: boolean; unit?: boolean } = {},
): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  const signed = o.signed ?? true;
  const r = Math.round(n * 100) / 100;
  const sign = signed && r > 0 ? '+' : r < 0 ? '−' : '';
  const body = Math.abs(r).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${sign}${body}${o.unit === false ? '' : ' USDT'}`;
}

/** Signed percent from a value in percent units: "+3.25%", "−0.80%". */
export function pct(
  n: number | null | undefined,
  o: { digits?: number; signed?: boolean } = {},
): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  const d = o.digits ?? 2;
  const f = 10 ** d;
  const r = Math.round(n * f) / f;
  const sign = (o.signed ?? true) && r > 0 ? '+' : r < 0 ? '−' : '';
  return `${sign}${Math.abs(r).toFixed(d)}%`;
}

/** A price with 6 significant digits, no exponent and no trailing zeros. */
export function price(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  if (n === 0) return '0';
  const digits = Math.max(0, 5 - Math.floor(Math.log10(Math.abs(n))));
  return n
    .toFixed(Math.min(12, digits))
    .replace(/(\.\d*?)0+$/, '$1')
    .replace(/\.$/, '');
}

/** CSS tone of a result: gain, loss or flat. */
export const tone = (n: number | null | undefined): '' | 'lab-pos' | 'lab-neg' =>
  n === null || n === undefined || !Number.isFinite(n) || Math.abs(n) < 0.005
    ? ''
    : n > 0
      ? 'lab-pos'
      : 'lab-neg';

/** "3 h 05 min", "12 min 07 s", or "due" once the time has passed. */
export function timeLeft(ms: number): string {
  if (!(ms > 0)) return 'due';
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h) return `${h} h ${String(m).padStart(2, '0')} min`;
  return `${m} min ${String(s % 60).padStart(2, '0')} s`;
}

/** A whole number of minutes: "45 min", "3 h 05 min", "7 d 08 h". */
export function minutesText(min: number): string {
  const m = Math.max(0, Math.floor(min));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h ${String(m % 60).padStart(2, '0')} min`;
  return `${Math.floor(h / 24)} d ${String(h % 24).padStart(2, '0')} h`;
}

/** Iran calendar day starts (ms) from t0 to t1, for chart labels. */
export function iranDayStarts(
  t0: number,
  t1: number,
  offsetMin: number = IRAN_OFFSET_MIN,
): number[] {
  const day = 86_400_000;
  const off = offsetMin * 60_000;
  const out: number[] = [];
  for (let t = Math.ceil((t0 + off) / day) * day - off; t <= t1; t += day) out.push(t);
  return out;
}

export type SortDir = 'asc' | 'desc';

/** Rows by a numeric or text value; nulls last in either direction; stable. */
export function sortBy<T>(
  rows: readonly T[],
  value: (r: T) => number | string | null,
  dir: SortDir,
): T[] {
  const k = dir === 'asc' ? 1 : -1;
  return rows
    .map((r, i) => ({ r, i, v: value(r) }))
    .sort((a, b) => {
      if (a.v === null || b.v === null) return a.v === b.v ? a.i - b.i : a.v === null ? 1 : -1;
      if (a.v < b.v) return -k;
      if (a.v > b.v) return k;
      return a.i - b.i;
    })
    .map((x) => x.r);
}

/** The skip reasons of a metrics block as "label count" pairs (account, engine, events), largest first. */
export function skipList(s: {
  events: Record<string, number>;
  engine: Record<string, number>;
  filtered: number;
  unknown: number;
  account: Record<string, number>;
}): Array<[string, number]> {
  const out: Array<[string, number]> = [];
  for (const [k, n] of Object.entries(s.account)) if (n) out.push([k, n]);
  for (const [k, n] of Object.entries(s.engine)) if (n) out.push([k, n]);
  if (s.filtered) out.push(['NOT_SELECTED', s.filtered]);
  if (s.unknown) out.push(['VALUE_UNKNOWN', s.unknown]);
  for (const [k, n] of Object.entries(s.events)) if (n) out.push([k, n]);
  return out.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
}

/** Plain words for the skip and exit reasons. */
export const REASON_TEXT: Record<string, string> = {
  MAX_OPEN: 'Max open positions reached',
  SAME_COIN: 'Coin already has an open position',
  NO_MARGIN: 'Not enough free margin',
  NOT_SELECTED: 'Rule did not select the signal',
  VALUE_UNKNOWN: 'A value the rule needs was unknown',
  NO_FUTURES: 'No Futures data',
  NO_FUTURES_PATH: 'No Futures candles yet',
  NO_REFERENCE: 'No Futures reference price',
  NO_DATA_AT_ENTRY: 'No candle at the entry time yet',
  LOOKAHEAD_GUARD: 'Entry before the start (refused)',
  ENTRY_AFTER_WINDOW: 'Entry after the window',
  NO_WINDOW: 'No observation window',
  NO_FUTURES_ROW: 'No Futures row',
  FUTURES_OLD_METHOD: 'Futures measured with the older method',
  NO_FUTURES_CONTRACT: 'No Futures contract',
  FUTURES_MAPPING_AMBIGUOUS: 'Futures contract ambiguous',
  FUTURES_MAPPING_UNKNOWN: 'Futures listing unknown',
  FUTURES_MAPPING_PENDING: 'Futures contract not mapped yet',
  CANDLES_NOT_READ: 'Futures candles not read yet',
  NO_CANDLES: 'No Futures candle in the window yet',
  TP: 'Target',
  SL: 'Stop',
  TRAIL: 'Trailing stop',
  BE: 'Break-even stop',
  MOVE: 'Moved stop',
  LIQ: 'Liquidation',
  TIME: 'Time exit',
  WINDOW_END: 'Window end',
  OPEN: 'Open',
};
export const reasonText = (k: string): string => REASON_TEXT[k] ?? k;
