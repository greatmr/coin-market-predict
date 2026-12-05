import { z } from 'zod';

/**
 * Opaque cursors of the Research API (docs/adr/0019-research-api-delta.md). Pure: no database.
 *
 * Changes cursor: `s` = a snapshot xmin (a transaction id, never a clock time). Every transaction
 * below it had finished when it was issued, so the change-log rows with `xid >= s` hold every change
 * the holder has not seen. While a page sequence runs, `u` keeps the xmin taken on its first page
 * (the next sequence starts there) and `a` the last observation id sent.
 *
 * Page cursor of the bulk read: the last observation sent, by (crawl time t0, id); `t` is PostgreSQL's
 * own text of t0, so the microseconds survive the round trip.
 */
const Xid = z.string().regex(/^\d{1,20}$/);
const Uuid = z.string().uuid();

const ChangesCursorSchema = z
  .object({ k: z.literal('c'), s: Xid, u: Xid.optional(), a: Uuid.optional() })
  .strict();
const PageCursorSchema = z
  .object({ k: z.literal('p'), t: z.string().min(1).max(64), i: Uuid })
  .strict();

export type ChangesCursor = z.infer<typeof ChangesCursorSchema>;
export type PageCursor = z.infer<typeof PageCursorSchema>;

export function encodeCursor(c: ChangesCursor | PageCursor): string {
  return Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');
}

function decode<T>(schema: z.ZodType<T>, raw: string): T | null {
  if (!/^[A-Za-z0-9_-]{1,512}$/.test(raw)) return null;
  try {
    const r = schema.safeParse(JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}

/** A changes cursor, or null when the text is not one this server issued. */
export const decodeChangesCursor = (raw: string) => decode(ChangesCursorSchema, raw);
/** A bulk page cursor, or null when the text is not one this server issued. */
export const decodePageCursor = (raw: string) => decode(PageCursorSchema, raw);

/**
 * A change-log `from` as the reader gets it (see ResearchService): 'FULL' (the whole series),
 * 'NONE' (only the stored values changed) or UTC ms. → -Infinity, null, or the instant.
 */
export function sinceOf(v: string | null): number | null {
  if (v === null || v === 'NONE') return null;
  if (v === 'FULL') return Number.NEGATIVE_INFINITY;
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new RangeError(`not a change-log instant: ${v}`);
  return n;
}

/** Whether transaction id `a` is below `b` (both decimal text, up to 64 bits). */
export const xidBelow = (a: string, b: string) => BigInt(a) < BigInt(b);
