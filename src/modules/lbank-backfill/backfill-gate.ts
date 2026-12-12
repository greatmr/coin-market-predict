/**
 * When the backfill pauses (operator decision 2026-12-12): the live LBank jobs come first. The backfill
 * has its own clients, pace and budget, so it never spends the live budget or waits in the live
 * request lanes; what it can still take from them is LBank's per-IP rate limit. It therefore pauses
 * while a live client shows contention in its persisted health (`source_health`):
 *  - a Retry-After from LBank still running;
 *  - an open or suspended circuit;
 *  - a rate-limit answer (429) within the last `recentMs`;
 *  - any failure within the last `recentMs` while failures are counting up (not yet recovered).
 * Pure: the job reads the rows and passes them in.
 */

export interface LiveHealth {
  providerId: string;
  state: string | null;
  retryAfterUntil: Date | null;
  suspendedReason: string | null;
  consecutiveFailures: number;
  lastFailureAt: Date | null;
  lastStatusCode: number | null;
}

export const GATE_RECENT_MS = 5 * 60_000;

export type GateDecision = { run: true } | { run: false; reason: string };

export function gate(
  rows: readonly LiveHealth[],
  nowMs: number,
  recentMs = GATE_RECENT_MS,
): GateDecision {
  for (const h of rows) {
    const p = h.providerId;
    if (h.retryAfterUntil && h.retryAfterUntil.getTime() > nowMs)
      return {
        run: false,
        reason: `${p}: LBank Retry-After until ${h.retryAfterUntil.toISOString()}`,
      };
    if (h.suspendedReason) return { run: false, reason: `${p}: suspended (${h.suspendedReason})` };
    if (h.state && h.state !== 'closed') return { run: false, reason: `${p}: circuit ${h.state}` };
    const recent = !!h.lastFailureAt && nowMs - h.lastFailureAt.getTime() < recentMs;
    if (recent && h.lastStatusCode === 429)
      return { run: false, reason: `${p}: rate-limited at ${h.lastFailureAt!.toISOString()}` };
    if (recent && h.consecutiveFailures > 0)
      return {
        run: false,
        reason: `${p}: ${h.consecutiveFailures} failure(s) in a row, last at ${h.lastFailureAt!.toISOString()}`,
      };
  }
  return { run: true };
}
