// What the Chart view's readout line describes (pure: no DOM, no formatting). Each panel's readout
// is either a stored marker (reference, highest, lowest: the values the summary shows) or one
// plotted point (a Spot minute close or a Futures observed quote), never a mix of the two: a Spot
// extreme is one trade inside a minute, while the line plots the minute's close.

/**
 * ref / high / low: a stored reference, highest, lowest (Spot: verified trades; Futures: observed
 * quotes). mhigh / mlow: Futures minute-level highest high / lowest low of the 1-minute traded-price
 * candles: only the minute is known, never the second, and they are never a plotted point.
 */
export type MarkKind = 'ref' | 'high' | 'low' | 'mhigh' | 'mlow';

export const isMinuteMark = (k: MarkKind) => k === 'mhigh' || k === 'mlow';
export type Venue = 'spot' | 'futures';

/** A stored marker: its exact time (trade time / receipt time) and price. */
export interface MarkPoint {
  kind: MarkKind;
  t: number;
  price: string;
}

/** The plotted points of one venue (see PriceChart's Series). */
export interface PointColumns {
  t: ArrayLike<number>;
  /** Exact price text. */
  s: ArrayLike<string>;
  /** Spot: R (reference trade), V, C, Q. Futures: P, R, T (what sent the request). */
  kind: string;
  /** Spot V: the minute's last verified trade time; Futures: the request's send time. */
  extra: ArrayLike<number>;
}

export type Readout =
  | { type: 'none' }
  | { type: 'mark'; kind: MarkKind; index: number | null }
  | {
      type: 'spot-minute';
      index: number;
      latest: boolean;
      /** The minute [from, to): the point is drawn at its end. */
      from: number;
      to: number;
      source: 'LAST_VERIFIED_TRADE' | 'CANDLE_CLOSE' | 'NO_TRADE';
      tradeAt: number | null;
      /** The minute's last verified trade is this stored extreme itself. */
      isMark: MarkKind | null;
    }
  | { type: 'futures-quote'; index: number; latest: boolean; receivedAt: number; sentAt: number };

const MIN = 60_000;

/**
 * The readout of one panel. `active`: a marker the user points at, focuses or selected (it wins);
 * `idx`: the plotted point nearest the crosshair, or null for the latest point. A plotted point that
 * is a stored marker itself (the Spot reference trade, a Futures observation that is the reference,
 * highest or lowest) reads as that marker, so the two can never disagree.
 */
export function readoutOf(
  venue: Venue,
  sr: PointColumns | null,
  marks: readonly MarkPoint[],
  active: MarkKind | null,
  idx: number | null,
): Readout {
  const n = sr ? sr.t.length : 0;
  if (active && marks.some((m) => m.kind === active)) {
    const m = marks.find((x) => x.kind === active)!;
    return { type: 'mark', kind: active, index: sr ? pointOf(venue, sr, m) : null };
  }
  if (!sr || !n) return { type: 'none' };
  const i = idx ?? n - 1;
  const latest = idx === null;
  const t = sr.t[i]!;
  const k = sr.kind[i];
  if (venue === 'spot') {
    if (k === 'R') {
      const ref = marks.find((m) => m.kind === 'ref');
      return ref ? { type: 'mark', kind: 'ref', index: i } : { type: 'none' };
    }
    const tradeAt = k === 'V' ? sr.extra[i]! : null;
    const same =
      tradeAt === null
        ? undefined
        : marks.find(
            (m) =>
              (m.kind === 'high' || m.kind === 'low') &&
              m.t === tradeAt &&
              decEq(m.price, sr.s[i]!),
          );
    return {
      type: 'spot-minute',
      index: i,
      latest,
      from: t - MIN,
      to: t,
      source: k === 'V' ? 'LAST_VERIFIED_TRADE' : k === 'C' ? 'CANDLE_CLOSE' : 'NO_TRADE',
      tradeAt,
      isMark: same ? same.kind : null,
    };
  }
  // The highest and lowest win over the reference when one observation is several of them; a
  // minute-level mark is never an observation.
  const own = marks
    .filter((m) => !isMinuteMark(m.kind))
    .sort((a, b) => (a.kind === 'ref' ? 1 : 0) - (b.kind === 'ref' ? 1 : 0))
    .find((m) => m.t === t && decEq(m.price, sr.s[i]!));
  if (own) return { type: 'mark', kind: own.kind, index: i };
  return { type: 'futures-quote', index: i, latest, receivedAt: t, sentAt: sr.extra[i]! };
}

/** The plotted point that is this marker (Futures: the same observation), else null. */
export function pointOf(venue: Venue, sr: PointColumns, m: MarkPoint): number | null {
  if (isMinuteMark(m.kind)) return null;
  for (let i = 0; i < sr.t.length; i++) {
    if (!decEq(sr.s[i]!, m.price)) continue;
    if (venue === 'spot' ? sr.kind[i] === 'R' && sr.t[i] === m.t : sr.t[i] === m.t) return i;
  }
  return null;
}

// ── Exact percentage against a reference (the stored percentages' arithmetic) ────────────────

const DEC = /^(-?)(\d+)(?:\.(\d+))?$/;

function parse(x: string): { m: bigint; s: number } | null {
  const g = DEC.exec(x.trim());
  if (!g) return null;
  const frac = g[3] ?? '';
  const m = BigInt(`${g[2]}${frac}`);
  return { m: g[1] ? -m : m, s: frac.length };
}

/** Exact decimal equality of two price texts ("0.0612" = "0.06120"). */
export function decEq(a: string, b: string): boolean {
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return a === b;
  const s = Math.max(x.s, y.s);
  return x.m * 10n ** BigInt(s - x.s) === y.m * 10n ** BigInt(s - y.s);
}

/** Decimal places of the stored percentages (numeric(65,30)). */
const SCALE = 30;

/**
 * 100 × (price / reference − 1) as exact decimal text, rounded half-even to the stored percentages'
 * 30 decimal places (as the server's `forStorage`), so a plotted point at the same price as a stored
 * extreme shows the very same percentage. Null when either price is not plain decimal text or the reference is
 * not positive.
 */
export function pctVsRef(price: string, reference: string): string | null {
  const p = parse(price);
  const r = parse(reference);
  if (!p || !r || r.m <= 0n) return null;
  const s = Math.max(p.s, r.s);
  const pm = p.m * 10n ** BigInt(s - p.s);
  const rm = r.m * 10n ** BigInt(s - r.s);
  const num = (pm - rm) * 100n * 10n ** BigInt(SCALE);
  let q = num / rm;
  const rem = num % rm;
  // Half-even, as the server rounds stored returns (`forStorage`).
  const twice = 2n * (rem < 0n ? -rem : rem);
  if (twice > rm || (twice === rm && (q < 0n ? -q : q) % 2n === 1n)) q += num < 0n ? -1n : 1n;
  const neg = q < 0n;
  const digits = (neg ? -q : q).toString().padStart(SCALE + 1, '0');
  const text = `${digits.slice(0, -SCALE)}.${digits.slice(-SCALE)}`;
  return `${neg ? '-' : ''}${text}`;
}
