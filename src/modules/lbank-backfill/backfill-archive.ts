import { gunzipSync, gzipSync } from 'node:zlib';

import { D, sha256 } from '../../common/utils/decimal.js';

import {
  ARCHIVE_ENCODING,
  csvLine,
  decodeArchive,
} from '../lbank-observation/candle-store.service.js';
import type { FuturesBar } from '../lbank-observation/futures-candle.js';
import type { Bar } from '../lbank-observation/observation-rules.js';

/**
 * Day archives of the backfill's candles (M033, docs/lbank-backfill.md § 2): one gzip of a canonical
 * CSV per pair / contract and UTC day, with the SHA-256 of the uncompressed text. Spot uses the live
 * archive's exact format (`csv-gzip-v1`); Futures adds quantity and amount. Pure: no I/O.
 */

export const DAY_MS = 86_400_000;
export const SPOT_ENCODING = ARCHIVE_ENCODING;
export const FUTURES_ENCODING = 'futures-csv-gzip-v1';

export interface EncodedDay {
  utcDate: string;
  firstMinute: Date;
  lastMinute: Date;
  bars: number;
  tradedBars: number;
  encoding: string;
  content: Buffer;
  contentSha256: string;
  rawBytes: number;
}

/** `open_ms,open,high,low,close,qty,amount` with the exact stored digits. */
export const futuresCsvLine = (b: FuturesBar) =>
  `${b.openMs},${b.open.toFixed()},${b.high.toFixed()},${b.low.toFixed()},${b.close.toFixed()},${b.qty.toFixed()},${b.amount.toFixed()}`;

/** The UTC date (YYYY-MM-DD) of a minute. */
export const utcDateOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function encode(
  lines: string[],
  sorted: ReadonlyArray<{ openMs: number }>,
  traded: number,
  encoding: string,
): EncodedDay {
  const first = sorted[0]!.openMs;
  const last = sorted.at(-1)!.openMs;
  if (utcDateOf(first) !== utcDateOf(last)) throw new Error('an archive holds one UTC day only');
  const csv = lines.join('\n');
  return {
    utcDate: utcDateOf(first),
    firstMinute: new Date(first),
    lastMinute: new Date(last),
    bars: sorted.length,
    tradedBars: traded,
    encoding,
    content: gzipSync(Buffer.from(csv, 'utf8'), { level: 9 }),
    contentSha256: sha256(csv),
    rawBytes: Buffer.byteLength(csv, 'utf8'),
  };
}

/** One UTC day of Spot bars (ascending, non-empty) as an archive. */
export function encodeSpotDay(bars: readonly Bar[]): EncodedDay {
  const sorted = [...bars].sort((a, b) => a.openMs - b.openMs);
  return encode(
    sorted.map(csvLine),
    sorted,
    sorted.filter((b) => b.volume.gt(0)).length,
    SPOT_ENCODING,
  );
}

/** One UTC day of Futures bars (ascending, non-empty) as an archive. */
export function encodeFuturesDay(bars: readonly FuturesBar[]): EncodedDay {
  const sorted = [...bars].sort((a, b) => a.openMs - b.openMs);
  return encode(
    sorted.map(futuresCsvLine),
    sorted,
    sorted.filter((b) => b.qty.gt(0)).length,
    FUTURES_ENCODING,
  );
}

type Stored = { content: Buffer; contentSha256: string; encoding: string };

/** The bars of a Spot archive (the live decoder: checked against its SHA-256). */
export const decodeSpotDay = (a: Stored): Bar[] => decodeArchive(a);

/** The bars of a Futures archive, checked against its SHA-256. */
export function decodeFuturesDay(a: Stored): FuturesBar[] {
  if (a.encoding !== FUTURES_ENCODING)
    throw new Error(`unknown Futures candle archive encoding ${a.encoding}`);
  const csv = gunzipSync(a.content).toString('utf8');
  if (sha256(csv) !== a.contentSha256)
    throw new Error('Futures candle archive content does not match its SHA-256');
  return csv
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [ms, o, h, l, c, q, amt] = line.split(',');
      return {
        openMs: Number(ms),
        open: new D(o!),
        high: new D(h!),
        low: new D(l!),
        close: new D(c!),
        qty: new D(q!),
        amount: new D(amt!),
      };
    });
}

/**
 * Whether every raw row of a day is in its archive with the same digits (only then may the raw rows
 * be deleted).
 */
export function archiveHolds<B extends { openMs: number }>(
  archived: readonly B[],
  raw: readonly B[],
  line: (b: B) => string,
): boolean {
  const byMinute = new Map(archived.map((b) => [b.openMs, line(b)]));
  return raw.every((b) => byMinute.get(b.openMs) === line(b));
}

/** Bars of [fromMs, toMs) from archives and raw rows, one per minute (raw wins), ascending. */
export function mergeBars<B extends { openMs: number }>(
  archived: readonly B[],
  raw: readonly B[],
  fromMs: number,
  toMs: number,
): B[] {
  const byMinute = new Map<number, B>();
  for (const b of archived) if (b.openMs >= fromMs && b.openMs < toMs) byMinute.set(b.openMs, b);
  for (const b of raw) byMinute.set(b.openMs, b);
  return [...byMinute.values()].sort((a, b) => a.openMs - b.openMs);
}
