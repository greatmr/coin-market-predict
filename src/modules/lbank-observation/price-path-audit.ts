import type { DataSource } from 'typeorm';

import { D } from '../../common/utils/decimal.js';

import { CANDLE_PRICE_TYPE, type FuturesBar, minuteRange } from './futures-candle.js';
import type { ObservationReadService } from './observation-read.service.js';
import { OBS_REASON } from './observation.constants.js';
import { MINUTE_KIND } from './price-path.js';
import {
  type PricePathService,
  type PricePathView,
  futuresPointsOf,
} from './price-path.service.js';

/**
 * Read-only check of the Chart views' price paths (docs/lbank-spot-observation.md § 8a) against the
 * stored values, per observation and venue. Writes nothing.
 *
 *  1. Coverage: which events have a Spot path, a Futures path, both or neither, and why a venue has
 *     none (no pair, pair unsupported, no contract, ...).
 *  2. Spot: no line point before the minute of the first trade at or after t = 0, past the window end
 *     or past the stored data-through; every verified-trade point inside its own minute; every point
 *     inside the stored verified highest and lowest (unless a candidate minute is still being verified,
 *     or a gap leaves a minute unseen); the reference, highest and lowest inside their own window.
 *  3. Futures: every point requested at or after the start and received before the end and by the
 *     stored data-through; the series' highest and lowest observed prices (earliest receipt on ties)
 *     and its latest receipt are the stored ones.
 *  4. Both: the chart's time to observed high is the value the table and Details serve, and each
 *     venue's time to high / low (the summary) is its highest / lowest marker's time after t = 0
 *     (the readout of a selected marker); a Spot extreme's minute is drawn from verified trades.
 *  5. Context: partial start minutes whose candle reaches beyond the verified extremes (it holds
 *     trades from before t = 0); points by kind (verified trade, candle close, no trade).
 *  6. Futures 1-minute candles (docs § 13d): the minute-level range equals a recomputation from the
 *     candles the chart is sent, and — the price-type guard — every stored observed quote lies inside
 *     its LBank minute's stored traded-price candle (a mark or index bar would not hold them all).
 *
 * Open windows move while this runs: an event whose check disagrees is read once more before it is
 * reported.
 */
export interface PathFinding {
  observationId: string;
  symbol: string;
  stars: number;
  venue: 'spot' | 'futures';
  problems: string[];
}

export interface PricePathAudit {
  checkedAt: string;
  observations: number;
  coverage: { both: number; spotOnly: number; futuresOnly: number; neither: number };
  /** Why a venue has no path, over the events without one. */
  spotUnavailable: Record<string, number>;
  futuresUnavailable: Record<string, number>;
  spot: {
    withPath: number;
    final: number;
    provisional: number;
    /** Line points by kind: price of the minute's last verified trade, candle close, no trade. */
    points: { verifiedTrade: number; candleClose: number; noTrade: number };
    minutesWithoutCandle: number;
    /** Points beyond a verified extreme while a candidate minute or a gap leaves it open. */
    pendingBeyond: number;
  };
  futures: { withPath: number; closed: number; open: number; observations: number };
  /** Futures 1-minute candles of the traded price (docs § 13d). */
  candles: {
    withRange: number;
    notReadYet: number;
    unsupported: number;
    /** Whole window minutes read, and those without a stored bar. */
    minutesRead: number;
    minutesMissing: number;
    complete: number;
    incomplete: number;
    /** Stored observed quotes compared with their LBank minute's candle, and those outside it. */
    quotesChecked: number;
    quotesOutside: number;
  };
  /** Partial start minutes whose candle reaches beyond the verified extremes (never drawn). */
  startMinuteCandlesBeyond: Array<{ observationId: string; symbol: string; stars: number }>;
  /** Events sharing a coin with another event whose window overlaps theirs. */
  overlappingEvents: number;
  problems: PathFinding[];
  ok: boolean;
}

interface Obs {
  id: string;
  symbol: string;
  star_count: number;
  reasons: string[];
  gap_count: number;
}

const ms = (iso: string | null | undefined) => (iso ? Date.parse(iso) : null);
const MIN = 60_000;

function spotProblems(v: PricePathView, o: Obs): { problems: string[]; pending: boolean } {
  const s = v.spot;
  const out: string[] = [];
  let pending = false;
  if (!s.available || !v.window || !s.line) return { problems: out, pending };
  const start = Date.parse(v.window.start);
  const end = Date.parse(v.window.end);
  const through = ms(s.dataThrough) ?? start;
  const L = s.line;
  const drawn = [...L.kinds].filter((k) => 'VCQ'.includes(k)).length;
  const verified = [...L.kinds].filter((k) => k === MINUTE_KIND.verified).length;
  if (L.prices.length !== drawn) out.push(`${drawn} drawn minutes but ${L.prices.length} prices`);
  if (L.tradeTimes.length !== verified)
    out.push(`${verified} verified-trade minutes but ${L.tradeTimes.length} trade times`);
  if (L.m0 !== Math.floor(start / MIN) * MIN)
    out.push('the line does not begin at the start minute');
  const lastEnd = L.m0 + L.kinds.length * MIN;
  if (lastEnd > end || lastEnd > through)
    out.push('a minute past the window end or the data-through');
  const drawFrom = ms(s.drawFrom);
  const ref = ms(s.reference?.at);
  if (ref !== null && drawFrom !== Math.floor(ref / MIN) * MIN)
    out.push('points are not drawn from the reference trade’s minute');
  let vi = 0;
  const vals: Array<{ m: number; p: string }> = [];
  for (let k = 0, i = 0; k < L.kinds.length; k++) {
    const kind = L.kinds[k]!;
    const m = L.m0 + k * MIN;
    if (!'VCQ'.includes(kind)) continue;
    if (drawFrom === null || m < drawFrom)
      out.push(`a point before the first trade after t = 0 (${new Date(m).toISOString()})`);
    vals.push({ m, p: L.prices[i++]! });
    if (kind === MINUTE_KIND.verified) {
      const t = L.tradeTimes[vi++]!;
      if (t < m || t >= m + MIN)
        out.push(`verified trade ${new Date(t).toISOString()} outside its minute`);
      if (t < start || (ref !== null && t < ref))
        out.push('a verified-trade point before t = 0 or the reference');
    }
  }
  for (const [name, x] of [
    ['reference', s.reference],
    ['highest', s.highest],
    ['lowest', s.lowest],
  ] as const) {
    const at = ms(x?.at);
    if (at !== null && (at < start || at >= end)) out.push(`${name} trade outside its window`);
    if (x && at !== null && x.fromStartMs !== at - start)
      out.push(`${name} time from start is not at − start`);
  }
  for (const [name, x, tt] of [
    ['high', s.highest, s.timeToHigh],
    ['low', s.lowest, s.timeToLow],
  ] as const)
    if (x && tt.status === 'AVAILABLE' && tt.ms !== x.fromStartMs)
      out.push(`time to ${name} ${tt.ms} ms ≠ the ${name} marker's ${x.fromStartMs} ms`);
  // An extreme is a verified trade inside a drawn minute, so that minute's point is the price of
  // its last verified trade: a candle close or a no-trade point there contradicts the extreme.
  for (const [name, x] of [
    ['highest', s.highest],
    ['lowest', s.lowest],
  ] as const) {
    const at = ms(x?.at);
    const k = at === null ? undefined : L.kinds[Math.floor((at - L.m0) / MIN)];
    if (k !== MINUTE_KIND.close && k !== MINUTE_KIND.quiet) continue;
    if (o.reasons.includes(OBS_REASON.verificationPending)) pending = true;
    else
      out.push(
        `${name} trade's minute is drawn as ${k === MINUTE_KIND.close ? 'a candle close' : 'a minute without trades'}`,
      );
  }
  if (s.highest && s.lowest) {
    const beyond = vals.filter(
      (x) => new D(x.p).gt(s.highest!.price) || new D(x.p).lt(s.lowest!.price),
    );
    if (beyond.length) {
      if (o.reasons.includes(OBS_REASON.verificationPending) || o.gap_count > 0) pending = true;
      else
        out.push(
          `line points beyond the verified extremes at ${beyond
            .slice(0, 3)
            .map((x) => `${new Date(x.m).toISOString()} ${x.p}`)
            .join(', ')} with nothing pending`,
        );
    }
  }
  return { problems: out, pending };
}

/** The minute-level range again, from the candle columns the chart is sent (docs § 13d). */
function candleProblems(v: PricePathView): string[] {
  const f = v.futures;
  const mr = f.minuteRange;
  const c = f.candles;
  if (!mr || !c || !v.window) return [];
  const out: string[] = [];
  if (mr.priceType !== CANDLE_PRICE_TYPE) out.push(`candles of price type ${mr.priceType}`);
  if (c.m0 !== mr.firstMinuteMs || c.kinds.length !== (mr.throughMs - mr.firstMinuteMs) / MIN)
    out.push('candle columns do not span the minute range');
  const bars: FuturesBar[] = [];
  for (let k = 0, i = 0; k < c.kinds.length; k++) {
    const kind = c.kinds[k]!;
    if (kind === 'M') continue;
    const close = new D(c.closes[i]!);
    // The open is not sent; a bar's open is the previous close (LBank), only the carry rule reads it.
    const prevClose = i > 0 && c.kinds[k - 1] !== 'M' ? new D(c.closes[i - 1]!) : null;
    bars.push({
      openMs: c.m0 + k * MIN,
      open: prevClose ?? new D(c.highs[i]!).plus(1),
      high: new D(c.highs[i]!),
      low: new D(c.lows[i]!),
      close,
      qty: new D(kind === 'T' ? 1 : 0),
      amount: new D(0),
    });
    i++;
  }
  const again = minuteRange({
    window: { startMs: Date.parse(v.window.start), endMs: Date.parse(v.window.end) },
    referencePrice: f.reference?.price ?? null,
    bars,
    throughMs: mr.throughMs,
  });
  // Without the opens only the bars after the first traded one can be recomputed exactly.
  const after = (m: number | undefined) =>
    m !== undefined && mr.firstTradedMinuteMs !== null && m > mr.firstTradedMinuteMs;
  if (
    after(again.highest?.minuteMs) &&
    after(mr.highest?.minuteMs) &&
    again.highest?.price !== mr.highest?.price
  )
    out.push(`minute-level highest ${mr.highest?.price} ≠ recomputed ${again.highest?.price}`);
  if (
    after(again.lowest?.minuteMs) &&
    after(mr.lowest?.minuteMs) &&
    again.lowest?.price !== mr.lowest?.price
  )
    out.push(`minute-level lowest ${mr.lowest?.price} ≠ recomputed ${again.lowest?.price}`);
  if (again.missing !== mr.missing)
    out.push(`${mr.missing} missing minutes ≠ recomputed ${again.missing}`);
  return out;
}

function futuresProblems(v: PricePathView): string[] {
  const f = v.futures;
  const out: string[] = candleProblems(v);
  if (!f.available || !v.window || !f.points) return out;
  const start = Date.parse(v.window.start);
  const end = Date.parse(v.window.end);
  const through = ms(f.observedThrough);
  const c = f.points;
  if (c.t.length !== c.p.length || c.t.length !== c.lag.length || c.t.length !== c.src.length)
    out.push('point columns of different lengths');
  const pts = futuresPointsOf(v);
  if (pts.some((p) => p.s < start)) out.push('a point requested before the window start');
  if (pts.some((p) => p.t < start || p.t >= end)) out.push('a point received outside [start, end)');
  if (through !== null && pts.some((p) => p.t > through))
    out.push('a point received after the stored data-through');
  if (pts.some((p, i) => i > 0 && p.t < pts[i - 1]!.t)) out.push('points not in receipt order');
  if (!pts.length) {
    out.push('a path is reported available without any observation');
    return out;
  }
  let hi = pts[0]!;
  let lo = pts[0]!;
  for (const p of pts) {
    if (new D(p.p).gt(hi.p)) hi = p;
    if (new D(p.p).lt(lo.p)) lo = p;
  }
  const same = (x: { p: string; t: number }, s: { price: string; at: string } | null) =>
    !!s && new D(x.p).eq(s.price) && x.t === Date.parse(s.at);
  if (!same(hi, f.highest))
    out.push(
      `series highest ${hi.p} at ${new Date(hi.t).toISOString()} ≠ stored ${f.highest?.price ?? '—'} at ${f.highest?.at ?? '—'}`,
    );
  if (!same(lo, f.lowest))
    out.push(
      `series lowest ${lo.p} at ${new Date(lo.t).toISOString()} ≠ stored ${f.lowest?.price ?? '—'} at ${f.lowest?.at ?? '—'}`,
    );
  for (const [name, x, tt] of [
    ['high', f.highest, f.timeToHigh],
    ['low', f.lowest, f.timeToLow],
  ] as const)
    if (x && tt.status === 'AVAILABLE' && tt.ms !== x.fromStartMs)
      out.push(`time to ${name} ${tt.ms} ms ≠ the ${name} marker's ${x.fromStartMs} ms`);
  const last = pts.at(-1)!;
  if (through !== null && last.t !== through)
    out.push(
      `latest observation ${new Date(last.t).toISOString()} ≠ stored data-through ${f.observedThrough}`,
    );
  return out;
}

export async function pricePathAudit(
  db: DataSource,
  paths: PricePathService,
  read: ObservationReadService,
  providerId: string,
  now: () => Date = () => new Date(),
): Promise<PricePathAudit> {
  const rows = (await db.query(
    `SELECT o.id, e.symbol, e.star_count, o.reasons, jsonb_array_length(o.gaps) AS gap_count
       FROM lbank_observation o JOIN lbank_obs_event e ON e.id = o.event_id
      WHERE o.provider_id = $1 ORDER BY o.t0, e.cmc_id, e.star_count`,
    [providerId],
  )) as Obs[];
  const a: PricePathAudit = {
    checkedAt: now().toISOString(),
    observations: rows.length,
    coverage: { both: 0, spotOnly: 0, futuresOnly: 0, neither: 0 },
    spotUnavailable: {},
    futuresUnavailable: {},
    spot: {
      withPath: 0,
      final: 0,
      provisional: 0,
      points: { verifiedTrade: 0, candleClose: 0, noTrade: 0 },
      minutesWithoutCandle: 0,
      pendingBeyond: 0,
    },
    futures: { withPath: 0, closed: 0, open: 0, observations: 0 },
    candles: {
      withRange: 0,
      notReadYet: 0,
      unsupported: 0,
      minutesRead: 0,
      minutesMissing: 0,
      complete: 0,
      incomplete: 0,
      quotesChecked: 0,
      quotesOutside: 0,
    },
    startMinuteCandlesBeyond: [],
    overlappingEvents: 0,
    problems: [],
    ok: true,
  };
  const bump = (m: Record<string, number>, k: string | null) => {
    const key = k ?? 'UNKNOWN';
    m[key] = (m[key] ?? 0) + 1;
  };
  // The values the table serves, read once (and once more for an event that is checked again).
  const listed = new Map<
    string,
    Awaited<ReturnType<ObservationReadService['list']>>['rows'][number]
  >();
  for (let offset = 0; ; offset += 500) {
    const page = await read.list({ limit: 500, offset });
    for (const r of page.rows) listed.set(r.id, r);
    if (page.rows.length < 500) break;
  }
  // The price-type guard, once per contract: stored observed quotes vs their minute's candle.
  const quoteChecks = (await db.query(
    `SELECT s.contract, count(*)::int AS n,
            count(*) FILTER (WHERE s.last_price < c.low OR s.last_price > c.high)::int AS outside
       FROM lbank_futures_sample s
       JOIN lbank_futures_candle c
         ON c.contract = s.contract AND c.open_time = date_trunc('minute', s.server_at)
      WHERE s.last_price > 0
      GROUP BY s.contract`,
  )) as Array<{ contract: string; n: number; outside: number }>;
  for (const q of quoteChecks) {
    a.candles.quotesChecked += q.n;
    a.candles.quotesOutside += q.outside;
    if (q.outside)
      a.problems.push({
        observationId: '-',
        symbol: q.contract,
        stars: 0,
        venue: 'futures',
        problems: [
          `${q.outside} of ${q.n} stored observed quotes lie outside their LBank minute's traded-price candle (price type?)`,
        ],
      });
  }
  for (const o of rows) {
    const check = async (again: boolean) => {
      const v = (await paths.path(o.id, now())) as PricePathView;
      const fresh =
        (
          (await db.query(
            `SELECT reasons, jsonb_array_length(gaps) AS gap_count FROM lbank_observation WHERE id = $1`,
            [o.id],
          )) as Array<{ reasons: string[]; gap_count: number }>
        )[0] ?? o;
      const spot = spotProblems(v, { ...o, ...fresh });
      const fut = futuresProblems(v);
      // The table and Details serve the time to observed high: the chart must show the same.
      const row = again
        ? (await read.list({ search: o.symbol, limit: 500 })).rows.find((x) => x.id === o.id)
        : listed.get(o.id);
      if (row) {
        if (JSON.stringify(row.timeToHigh) !== JSON.stringify(v.spot.timeToHigh))
          spot.problems.push('time to high differs from the table');
        if (
          row.futuresSampled &&
          JSON.stringify(row.futuresSampled.timeToHigh) !== JSON.stringify(v.futures.timeToHigh)
        )
          fut.push('time to high differs from the table');
      }
      return { v, spot, fut };
    };
    let x = await check(false);
    if (x.spot.problems.length || x.fut.length) x = await check(true);
    const { v } = x;
    const [sp, fp] = [v.spot.available, v.futures.available];
    if (sp && fp) a.coverage.both++;
    else if (sp) a.coverage.spotOnly++;
    else if (fp) a.coverage.futuresOnly++;
    else a.coverage.neither++;
    if (sp) {
      a.spot.withPath++;
      if (v.spot.final) a.spot.final++;
      else a.spot.provisional++;
      if (x.spot.pending) a.spot.pendingBeyond++;
      for (const k of v.spot.line?.kinds ?? '') {
        if (k === MINUTE_KIND.verified) a.spot.points.verifiedTrade++;
        else if (k === MINUTE_KIND.close) a.spot.points.candleClose++;
        else if (k === MINUTE_KIND.quiet) a.spot.points.noTrade++;
        else if (k === MINUTE_KIND.missing) a.spot.minutesWithoutCandle++;
      }
    } else bump(a.spotUnavailable, v.spot.reason);
    if (fp) {
      a.futures.withPath++;
      if (v.futures.closed) a.futures.closed++;
      else a.futures.open++;
      a.futures.observations += v.futures.points?.t.length ?? 0;
    } else bump(a.futuresUnavailable, v.futures.reason);
    const mr = v.futures.minuteRange;
    if (mr) {
      a.candles.withRange++;
      a.candles.minutesRead += mr.expected;
      a.candles.minutesMissing += mr.missing;
      if (mr.status === 'COMPLETE') a.candles.complete++;
      if (mr.status === 'INCOMPLETE') a.candles.incomplete++;
    } else if (v.futures.candleReason === 'UNSUPPORTED') a.candles.unsupported++;
    else if (v.futures.contract && fp) a.candles.notReadYet++;
    const add = (venue: 'spot' | 'futures', problems: string[]) => {
      if (problems.length)
        a.problems.push({
          observationId: o.id,
          symbol: o.symbol,
          stars: o.star_count,
          venue,
          problems,
        });
    };
    add('spot', x.spot.problems);
    add('futures', x.fut);
  }
  a.startMinuteCandlesBeyond = (
    (await db.query(
      `SELECT o.id, e.symbol, e.star_count
         FROM lbank_observation o JOIN lbank_obs_event e ON e.id = o.event_id
         JOIN lbank_spot_candle c ON c.pair_id = o.pair_id AND c.open_time = date_trunc('minute', o.observation_start)
        WHERE o.provider_id = $1 AND o.observation_start <> date_trunc('minute', o.observation_start)
          AND o.highest_price IS NOT NULL AND (c.high > o.highest_price OR c.low < o.lowest_price)
        ORDER BY o.t0, e.cmc_id`,
      [providerId],
    )) as Array<{ id: string; symbol: string; star_count: number }>
  ).map((r) => ({ observationId: r.id, symbol: r.symbol, stars: r.star_count }));
  const [ov] = (await db.query(
    `SELECT count(*)::int AS n FROM lbank_observation o JOIN lbank_obs_event e ON e.id = o.event_id
      WHERE o.provider_id = $1 AND o.observation_start IS NOT NULL AND EXISTS (
        SELECT 1 FROM lbank_observation o2 JOIN lbank_obs_event e2 ON e2.id = o2.event_id
         WHERE o2.provider_id = o.provider_id AND e2.cmc_id = e.cmc_id AND o2.id <> o.id
           AND o2.observation_start < o.observation_end AND o.observation_start < o2.observation_end)`,
    [providerId],
  )) as Array<{ n: number }>;
  a.overlappingEvents = ov?.n ?? 0;
  a.ok = a.problems.length === 0;
  return a;
}

const reasonsText = (m: Record<string, number>) =>
  Object.entries(m)
    .sort((x, y) => y[1] - x[1])
    .map(([k, n]) => `${k} ${n}`)
    .join(', ');

export function renderPricePathAudit(a: PricePathAudit): string {
  const c = a.coverage;
  const pts = a.spot.points;
  const lines = [
    `Price paths of the Chart views — ${a.observations} observations, read ${a.checkedAt}`,
    '',
    'Coverage (a venue has a path when a stored price after t = 0 exists):',
    `  Spot and Futures  ${c.both}`,
    `  Spot only         ${c.spotOnly}`,
    `  Futures only      ${c.futuresOnly}`,
    `  neither           ${c.neither}`,
    `  no Spot path:     ${reasonsText(a.spotUnavailable) || 'none'}`,
    `  no Futures path:  ${reasonsText(a.futuresUnavailable) || 'none'}`,
    '',
    `Spot paths ${a.spot.withPath} (${a.spot.final} final, ${a.spot.provisional} not final): ${pts.verifiedTrade + pts.candleClose + pts.noTrade} minute points — ${pts.verifiedTrade} last verified trade, ${pts.candleClose} candle close, ${pts.noTrade} no trade (unchanged); ${a.spot.minutesWithoutCandle} minutes without a candle; points beyond a verified extreme while a check or gap is open: ${a.spot.pendingBeyond}`,
    `Futures paths ${a.futures.withPath} (${a.futures.closed} closed, ${a.futures.open} open); ${a.futures.observations} eligible observed quotes`,
    `Futures 1-minute traded-price candles: ${a.candles.withRange} windows with a minute-level range (${a.candles.complete} complete, ${a.candles.incomplete} incomplete), ${a.candles.notReadYet} not read yet, ${a.candles.unsupported} contracts unknown to V3; ${a.candles.minutesRead} whole minutes read, ${a.candles.minutesMissing} without a bar; price-type guard: ${a.candles.quotesOutside} of ${a.candles.quotesChecked} stored observed quotes outside their minute's candle`,
    `Partial start minutes whose candle holds prices beyond the verified extremes (never drawn): ${a.startMinuteCandlesBeyond.length}${a.startMinuteCandlesBeyond.length ? ` — ${a.startMinuteCandlesBeyond.map((x) => `${x.symbol} ${x.stars}★`).join(', ')}` : ''}`,
    `Events sharing a coin with an overlapping window: ${a.overlappingEvents} (each read from its own start)`,
    '',
  ];
  if (a.ok)
    lines.push(
      'Reliable: every drawn series agrees with the stored reference, highest, lowest, times and data-through, inside its own window.',
    );
  else {
    lines.push(`NOT RELIABLE (${a.problems.length}):`);
    for (const p of a.problems)
      lines.push(
        `  ${p.symbol} ${p.stars}★ ${p.venue} ${p.observationId}: ${p.problems.join('; ')}`,
      );
  }
  return lines.join('\n');
}

/** A short offset from t = 0: "+0.660 s", "+42 min 05 s", "+3 h 07 min", "+2 d 04 h". */
export function offsetText(msFromStart: number): string {
  const sign = msFromStart < 0 ? '−' : '+';
  const t = Math.abs(msFromStart);
  if (t < 60_000) return `${sign}${(t / 1000).toFixed(3)} s`;
  const s = Math.floor(t / 1000);
  const [d, h, m, sec] = [
    Math.floor(s / 86400),
    Math.floor(s / 3600) % 24,
    Math.floor(s / 60) % 60,
    s % 60,
  ];
  const p2 = (n: number) => String(n).padStart(2, '0');
  if (d) return `${sign}${d} d ${p2(h)} h`;
  if (h) return `${sign}${h} h ${p2(m)} min`;
  return `${sign}${m} min ${p2(sec)} s`;
}

/** One event's chart data in a few lines (CLI `observation:path`). */
export function renderPricePath(v: PricePathView, symbol: string, stars: number): string {
  if (!v.window) return `${symbol} ${stars}★: window start not proven yet (no chart).`;
  const start = Date.parse(v.window.start);
  const off = (iso: string | null | undefined) => (iso ? offsetText(Date.parse(iso) - start) : '—');
  const s = v.spot;
  const f = v.futures;
  const kinds = s.line?.kinds ?? '';
  const count = (k: string) => [...kinds].filter((x) => x === k).length;
  const pts = futuresPointsOf(v);
  return [
    `${symbol} ${stars}★ · window ${v.window.start} → ${v.window.end} (${v.windowOpen ? 'open' : 'ended'}) · read ${v.now} · timeline ${v.available?.from} → ${v.available?.to} · sig ${v.sig}`,
    `Spot ${s.pair ?? '—'} · ${s.status}${s.final ? ' (final)' : ''} · data through ${s.dataThrough ?? '—'}`,
    s.available
      ? `  reference ${s.reference?.price ?? 'pending'} at ${off(s.reference?.at)} · highest ${s.highest ? `${s.highest.price} (${s.highest.pct}%) at ${off(s.highest.at)}` : '—'} · lowest ${s.lowest ? `${s.lowest.price} (${s.lowest.pct}%) at ${off(s.lowest.at)}` : '—'} · order ${s.order ?? '—'}`
      : `  no path: ${s.reason}`,
    s.available
      ? `  minute line from ${s.drawFrom ?? '—'} (${s.drawBasis ?? '—'}): ${count('V') + count('C') + count('Q')} points (${count('V')} last verified trade, ${count('C')} candle close, ${count('Q')} no trade); ${count('B')} minutes before the first trade; ${count('M')} without a candle; gaps ${s.gaps.length ? s.gaps.map((g) => `${g.state} ${new Date(g.from).toISOString()}–${new Date(g.to).toISOString()}`).join(', ') : 'none'}`
      : '',
    `Futures ${f.contract ?? '—'} · ${f.status ?? 'no row'}${f.closed ? ' (closed)' : ''} · ${f.method ?? '—'} · observed through ${f.observedThrough ?? '—'}`,
    f.available
      ? `  first observed quote ${f.reference?.price ?? '—'} at ${off(f.reference?.at)} · highest observed ${f.highest ? `${f.highest.price} (${f.highest.pct}%) at ${off(f.highest.at)}` : '—'} · lowest observed ${f.lowest ? `${f.lowest.price} (${f.lowest.pct}%) at ${off(f.lowest.at)}` : '—'}`
      : `  no path: ${f.reason}`,
    f.available
      ? `  ${pts.length} observations${pts.length ? ` (first ${offsetText(pts[0]!.t - start)}, last ${offsetText(pts.at(-1)!.t - start)})` : ''}; gaps ${f.gaps.length ? f.gaps.map((g) => `${offsetText(g.from - start)}–${offsetText(g.to - start)}${g.trailing ? ' (since the latest)' : ''}`).join(', ') : 'none'}`
      : '',
  ]
    .filter(Boolean)
    .join('\n');
}
