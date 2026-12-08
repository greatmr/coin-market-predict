/**
 * Signal push channel (docs/adr/0021-signal-stream.md): the pure parts. A client (trade-bot) holds one
 * Server-Sent Events stream and is told the moment the set of open star signals changes, then reads
 * the rows from `GET /api/observations` as before. Nothing here decides a signal; it only reports
 * that the stored observations moved.
 */

/** How often the shared watcher compares the token while at least one stream is open. */
export const SIGNAL_FEED_CHECK_MS = 3_000;
/** Comment lines on an idle stream: below every proxy's idle timeout (Cloudflare 100 s, nginx 300 s). */
export const SIGNAL_STREAM_HEARTBEAT_MS = 20_000;
/**
 * The server ends a stream after this long; the client reconnects at once. The token is checked
 * only when a stream opens, so this bounds how long a revoked token keeps a stream.
 */
export const SIGNAL_STREAM_MAX_MS = 5 * 60_000;
/** The reconnect delay a client should use (SSE `retry:`). */
export const SIGNAL_STREAM_RETRY_MS = 3_000;

/**
 * The open star signals as one comparable value: every ACTIVE observation's id, status, Spot listing,
 * pair mapping, reference status and start. A new event, a Spot listing or reference decided, or an
 * observation that closes changes it; minute-by-minute price updates do not.
 */
export interface SignalFeedState {
  token: string;
  /** ACTIVE observations of the provider. */
  open: number;
  /** The newest observation start (publication) among them. */
  lastPublishedAt: string | null;
  checkedAt: string;
}

export type SignalFeedReason = 'published' | 'changed';

export interface SignalFeedChange extends SignalFeedState {
  reason: SignalFeedReason;
  /** `published`: the events the pipeline just opened (lbank_obs_event ids). */
  eventIds: string[];
}

/**
 * What the watcher broadcasts after one check: `published` when the pipeline reported new events
 * (even if the token was read before their commit), `changed` when the token moved, else nothing.
 * The first check after the watcher starts only sets the baseline.
 */
export function nextChange(
  prev: SignalFeedState | null,
  cur: SignalFeedState,
  published: readonly string[] | null,
): SignalFeedChange | null {
  if (published?.length) return { ...cur, reason: 'published', eventIds: [...new Set(published)] };
  if (!prev || prev.token === cur.token) return null;
  return { ...cur, reason: 'changed', eventIds: [] };
}

/** One SSE message. JSON has no raw line breaks, so `data:` is always a single line. */
export function sseFrame(event: string, data: unknown): string {
  if (!/^[a-z][a-z0-9_-]*$/i.test(event)) throw new Error(`invalid SSE event name: ${event}`);
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}
