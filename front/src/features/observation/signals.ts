// Later published signals of the same coin in the Chart view (docs/lbank-spot-observation.md § 8b):
// vertical markers at each signal's actionable publication, the same instant in every panel. Pure
// (no DOM): grouping markers that meet at the current zoom, exact-time text, and what each venue's
// reference of that signal is. An annotation only: nothing here feeds a reference, an extreme or a
// readout, and a missing value stays missing (never 0, never the other venue's value).
import type { ObservationRow, SubsequentSignal } from './types';

/** Markers closer than a flag's width (px) share one flag; each keeps its own line, time and identity. */
export const SIGNAL_MERGE_PX = 26;

export interface SignalGroup {
  /** Stable while the same events are in it: the observation ids joined. */
  key: string;
  /** The flag's x: the first signal's own x. */
  x: number;
  items: SubsequentSignal[];
}

/** The signal's instant in ms (the x position; the µs text is kept for display). */
export const signalMs = (s: Pick<SubsequentSignal, 'publishedAt'>) => Date.parse(s.publishedAt);

/**
 * Groups the visible signals (in [from, to]) whose x lies within `mergePx` of the group's previous
 * one. Visual only: every item keeps its own time and id. Input order does not matter; duplicates
 * by observation id are dropped (a repeated response never draws a second marker).
 */
export function groupSignals(
  signals: SubsequentSignal[],
  from: number,
  to: number,
  xOf: (t: number) => number,
  mergePx = SIGNAL_MERGE_PX,
): SignalGroup[] {
  const seen = new Set<string>();
  const vis = signals
    .filter((s) => {
      const t = signalMs(s);
      if (seen.has(s.observationId) || t < from || t > to) return false;
      seen.add(s.observationId);
      return true;
    })
    .sort((a, b) => signalMs(a) - signalMs(b) || (a.observationId < b.observationId ? -1 : 1));
  const out: Array<{ x: number; last: number; items: SubsequentSignal[] }> = [];
  for (const s of vis) {
    const x = xOf(signalMs(s));
    const g = out[out.length - 1];
    if (g && x - g.last <= mergePx) {
      g.items.push(s);
      g.last = x;
    } else out.push({ x, last: x, items: [s] });
  }
  return out.map((g) => ({
    key: g.items.map((s) => s.observationId).join(','),
    x: g.x,
    items: g.items,
  }));
}

/**
 * The API's exact UTC instant (microseconds allowed) in the display zone, keeping every digit:
 * `2026-12-02T08:07:05.173412Z` → `2026-12-02T11:37:05.173412+03:30` with `fmt` = fmtExact.
 */
export function exactMicros(isoUs: string, fmt: (iso: string) => string): string {
  const m = /\.(\d{3})(\d*)Z$/.exec(isoUs);
  const shown = fmt(isoUs);
  if (!m || !m[2]) return shown;
  return shown.replace(/(\.\d{3})/, `$1${m[2]}`);
}

/** "+2.499 s", "+4 min 23.118 s", "+1 h 02 min 00.000 s"; "−" for a negative span. */
export function signedSpan(ms: number): string {
  const sign = ms < 0 ? '−' : '+';
  const v = Math.abs(ms);
  if (v < 60_000) return `${sign}${(v / 1000).toFixed(3)} s`;
  const pad = (n: number) => String(n).padStart(2, '0');
  const d = Math.floor(v / 86_400_000);
  const h = Math.floor(v / 3_600_000) % 24;
  const m = Math.floor(v / 60_000) % 60;
  const s = ((v % 60_000) / 1000).toFixed(3).padStart(6, '0');
  return `${sign}${d ? `${d} d ${pad(h)} h ` : h ? `${h} h ` : ''}${d || h ? pad(m) : m} min ${s} s`;
}

/** One labelled line of a venue section; `value` null shows as "not recorded". */
export interface InfoLine {
  label: string;
  value: string | null;
}

export interface VenueInfo {
  /** The state in words: "Verified", "Pending", "No Futures contract", … */
  state: string;
  /** The observation reference price, exact as stored; null when there is none (never "0"). */
  price: string | null;
  lines: InfoLine[];
}

const SPOT_REF_STATE: Record<string, string> = {
  VERIFIED: 'Verified',
  PENDING: 'Pending',
  NO_TRADE: 'No trade in window',
  UNVERIFIED: 'Unverified',
};

/**
 * The signal's own Spot observation reference: the first verified LBank Spot trade at or after its
 * own start. The trade time is a market time; it is not how long we took to read or store it.
 */
export function spotInfo(
  s: Pick<SubsequentSignal, 'times'> & { row: ObservationRow },
  fmt: (iso: string) => string,
): VenueInfo {
  const r = s.row;
  const verified = r.reference.status === 'VERIFIED' && r.reference.price !== null;
  const state =
    r.pair.symbol === null && r.reference.status === 'PENDING'
      ? 'Pending (no LBank Spot pair decided)'
      : (SPOT_REF_STATE[r.reference.status] ?? r.reference.status);
  const lines: InfoLine[] = [];
  if (verified) {
    lines.push({
      label: 'Trade time',
      value: r.reference.at ? fmt(r.reference.at) : null,
    });
    lines.push({
      label: 'Trade − publication',
      value:
        s.times.spotReferenceTradeDelayMs === null
          ? null
          : signedSpan(s.times.spotReferenceTradeDelayMs),
    });
    lines.push({ label: 'Trade id', value: r.reference.tradeId });
    lines.push({
      label: 'Stored / verified at',
      value: 'not recorded (updated in place until final)',
    });
  }
  lines.push({ label: 'Pair', value: r.pair.symbol });
  lines.push({ label: 'Status', value: r.status });
  lines.push({ label: 'Rules', value: r.rulesVersion });
  return { state, price: verified ? r.reference.price : null, lines };
}

const FUT_STATE: Record<string, string> = {
  PENDING: 'Pending',
  ACTIVE: 'Sampling',
  CLOSED: 'Closed (sampled)',
  NO_REFERENCE: 'No observed price',
  HISTORY_UNAVAILABLE: 'Not sampled at start',
  NO_CONTRACT: 'No Futures contract',
  MAPPING_AMBIGUOUS: 'Contract ambiguous',
  MAPPING_UNKNOWN: 'Contract unknown',
};

/**
 * The signal's own Futures sampled observation: the first valid observed `lastPrice` from a request
 * sent at or after its start, timed by our response receipt (rules `lbank-futures-quote-1`); older
 * rows keep their turnover-bracket method, shown as such, with no response time made up.
 */
export function futuresInfo(
  s: Pick<SubsequentSignal, 'times'> & { row: ObservationRow },
  fmt: (iso: string) => string,
): VenueInfo {
  const f = s.row.futuresSampled;
  if (!f) return { state: 'Unavailable (no Futures row)', price: null, lines: [] };
  const status = FUT_STATE[f.status] ?? f.status;
  const span = (ms: number | null) => (ms === null ? null : signedSpan(ms));
  if (f.method === 'LEGACY_TURNOVER_BRACKET') {
    const lines: InfoLine[] = [
      { label: 'Method', value: `${f.rulesVersion} (older turnover-bracket method)` },
    ];
    if (f.reference)
      lines.push({
        label: 'Bracket (LBank snapshot times)',
        value: `${fmt(f.reference.after)} – ${fmt(f.reference.before)}`,
      });
    lines.push({ label: 'Response received', value: 'not recorded by this method' });
    return {
      state: `${status} · older method`,
      price: f.reference?.price ?? null,
      lines,
    };
  }
  const q = f.quote;
  if (!q)
    return {
      state: status,
      price: null,
      lines: [
        ...(f.contract ? [{ label: 'Contract', value: f.contract }] : []),
        { label: 'Rules', value: f.rulesVersion },
      ],
    };
  return {
    state: status,
    price: q.price,
    lines: [
      { label: 'Response received', value: fmt(q.observedAt) },
      { label: 'Received − publication', value: span(s.times.futuresResponseDelayMs) },
      { label: 'Request sent − publication', value: span(s.times.futuresRequestDelayMs) },
      { label: 'Stored − publication', value: span(s.times.futuresStorageDelayMs) },
      { label: 'Request sent by', value: q.source },
      { label: 'Contract', value: f.contract },
      { label: 'Rules', value: f.rulesVersion },
    ],
  };
}
