/**
 * Subsequent published signals of one coin inside an event's observation window (docs § 8b,
 * ADR-0016 addendum): an annotation layer for the Chart view. Pure and read-only: it never feeds a
 * reference, an extreme, a status or a stored value.
 *
 * A subsequent signal is another genuine published star event (its own `lbank_obs_event` row and
 * observation, created only from a published Review Queue) of the same CMC id whose actionable
 * publication time (`lbank_observation.actionable_at`, the proven scan commit) lies strictly inside
 * the base window: base.start < published < base.end. Timestamps are compared as integer
 * microseconds (PostgreSQL `timestamptz` precision), never rounded to the millisecond or minute.
 */

/** Microseconds since the epoch, exact (from SQL: `(extract(epoch FROM t) * 1000000)::bigint`). */
export type Micros = bigint;

export interface SignalBase {
  observationId: string;
  cmcId: number;
  startUs: Micros;
  endUs: Micros;
}

export interface SignalCandidate {
  observationId: string;
  cmcId: number;
  /** Null while the publication time is not proven yet: such an event cannot be placed. */
  publishedUs: Micros | null;
}

/** The strict rule: same CMC id, not the base event, start < published < end. */
export function isSubsequentSignal(base: SignalBase, c: SignalCandidate): boolean {
  return (
    c.observationId !== base.observationId &&
    c.cmcId === base.cmcId &&
    c.publishedUs !== null &&
    c.publishedUs > base.startUs &&
    c.publishedUs < base.endUs
  );
}

/**
 * The eligible candidates, one per observation (a repeated row never makes a second marker), by
 * publication time, then observation id (deterministic for identical instants).
 */
export function subsequentSignals<T extends SignalCandidate>(base: SignalBase, cands: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const c of cands) {
    if (!isSubsequentSignal(base, c) || seen.has(c.observationId)) continue;
    seen.add(c.observationId);
    out.push(c);
  }
  return out.sort((a, b) =>
    a.publishedUs! < b.publishedUs!
      ? -1
      : a.publishedUs! > b.publishedUs!
        ? 1
        : a.observationId < b.observationId
          ? -1
          : a.observationId > b.observationId
            ? 1
            : 0,
  );
}

/** Exact ISO-8601 UTC text with microseconds (`2026-12-02T08:07:05.173412Z`). */
export function microsIso(us: Micros): string {
  const base = new Date(Number(us / 1000n)).toISOString(); // …SS.mmmZ
  return `${base.slice(0, -1)}${String(us % 1000n).padStart(3, '0')}Z`;
}

export interface SignalTimesInput {
  /** The event's actionable publication time (µs). */
  publishedUs: Micros;
  spot: {
    /** The reference trade's time (LBank trade time, ms precision), when VERIFIED. */
    referenceAt: string | null;
  };
  futures: {
    /** Observed-quote method only: our request's send, our response receipt, our storage. */
    requestStartedAt: string | null;
    responseReceivedAt: string | null;
    storedAt: string | null;
  } | null;
}

/** A stored instant minus the publication, in whole milliseconds (µs part truncated toward zero). */
const after = (at: string | null, publishedUs: Micros): number | null => {
  if (!at) return null;
  const ms = Date.parse(at);
  return Number.isFinite(ms) ? Number((BigInt(ms) * 1000n - publishedUs) / 1000n) : null;
};

/**
 * Timing differences that rest on stored, defined instants only (milliseconds; null when an
 * instant is not stored). Spot: reference trade − publication (a market trade's time, not how
 * long the system took to read it). Futures: request sent / response received / stored −
 * publication (our clock). The Spot reference has no stored "first available" time while the
 * observation runs, so no Spot storage delay is derived.
 */
export function signalTimes(x: SignalTimesInput) {
  return {
    spotReferenceTradeDelayMs: after(x.spot.referenceAt, x.publishedUs),
    futuresRequestDelayMs: after(x.futures?.requestStartedAt ?? null, x.publishedUs),
    futuresResponseDelayMs: after(x.futures?.responseReceivedAt ?? null, x.publishedUs),
    futuresStorageDelayMs: after(x.futures?.storedAt ?? null, x.publishedUs),
  };
}
