import type { DataSource } from 'typeorm';

import { D } from '../../common/utils/decimal.js';

import { OBS_REASON } from './observation.constants.js';
import type { PricePathService, PricePathView } from './price-path.service.js';

/**
 * Read-only check of the Details price paths (docs/lbank-spot-observation.md § 8a) against the
 * stored values, per observation and venue. Writes nothing.
 *
 *  1. Coverage: which events have a Spot path, a Futures path, both or neither, and why a venue has
 *     none (no pair, pair unsupported, no contract, ...).
 *  2. Spot: nothing drawn before the window start or after its end; the reference, highest and lowest
 *     trades lie in their own window; no drawn candle reaches beyond the stored verified highest or
 *     lowest unless a candidate minute is still being verified (VERIFICATION_PENDING).
 *  3. Futures: every point was requested at or after the start and received before the end; the
 *     series' highest and lowest observed prices (earliest receipt on ties) and its latest receipt are
 *     the stored ones.
 *  4. Context: partial start minutes whose candle reaches beyond the verified extremes (it holds
 *     trades from before t = 0), which the chart therefore shows by their verified trades only.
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
    /** Drawn candles reaching beyond a verified extreme while a candidate minute awaits its check. */
    pendingBeyond: number;
  };
  futures: { withPath: number; closed: number; open: number; observations: number };
  /** Partial start minutes whose candle reaches beyond the verified extremes (drawn as trades only). */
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
}

const ms = (iso: string | null | undefined) => (iso ? Date.parse(iso) : null);

function spotProblems(
  v: PricePathView,
  reasons: string[],
): { problems: string[]; pending: boolean } {
  const s = v.spot;
  const out: string[] = [];
  let pending = false;
  if (!s.available || !v.window) return { problems: out, pending };
  const start = Date.parse(v.window.start);
  const end = Date.parse(v.window.end);
  for (const b of s.buckets)
    if (b.t < start || b.u > end) out.push(`candles ${b.t}–${b.u} outside [start, end)`);
  if (
    s.drawFrom &&
    s.buckets.some(
      (b) => b.n > 0 && b.t < Date.parse(s.drawFrom!) && b.u <= Date.parse(s.drawFrom!),
    )
  )
    out.push('a candle is drawn before the minute after the first trade after t = 0');
  const ref = ms(s.reference?.at);
  if (ref !== null && (ref < start || ref >= end)) out.push('reference trade outside its window');
  const through = ms(s.dataThrough) ?? end;
  for (const [name, x] of [
    ['highest', s.highest],
    ['lowest', s.lowest],
  ] as const) {
    const at = ms(x?.at);
    if (at !== null && (ref === null || at < ref || at >= Math.min(end, through)))
      out.push(`${name} trade outside [reference, data-through)`);
  }
  if (s.beyond.length) {
    if (reasons.includes(OBS_REASON.verificationPending)) pending = true;
    else
      out.push(
        `drawn candles beyond the verified ${[...new Set(s.beyond.map((b) => (b.side === 'HIGH' ? 'highest' : 'lowest')))].join(' and ')} at ${s.beyond
          .slice(0, 3)
          .map((b) => new Date(b.t).toISOString())
          .join(', ')} with no candidate minute pending`,
      );
  }
  return { problems: out, pending };
}

function futuresProblems(v: PricePathView): string[] {
  const f = v.futures;
  const out: string[] = [];
  if (!f.available || !v.window || !f.points) return out;
  const start = Date.parse(v.window.start);
  const end = Date.parse(v.window.end);
  const through = ms(f.observedThrough);
  if (f.points.some((p) => p.s < start)) out.push('a point requested before the window start');
  if (f.points.some((p) => p.t < start || p.t >= end))
    out.push('a point received outside [start, end)');
  if (through !== null && f.points.some((p) => p.t > through))
    out.push('a point received after the stored data-through');
  if (!f.points.length) {
    out.push('a path is reported available without any observation');
    return out;
  }
  let hi = f.points[0]!;
  let lo = f.points[0]!;
  for (const p of f.points) {
    if (new D(p.p).gt(hi.p)) hi = p;
    if (new D(p.p).lt(lo.p)) lo = p;
  }
  const same = (x: { p: string; t: number }, s: { price: string; observedAt: string } | null) =>
    !!s && new D(x.p).eq(s.price) && x.t === Date.parse(s.observedAt);
  if (!same(hi, f.highest))
    out.push(
      `series highest ${hi.p} at ${new Date(hi.t).toISOString()} ≠ stored ${f.highest?.price ?? '—'} at ${f.highest?.observedAt ?? '—'}`,
    );
  if (!same(lo, f.lowest))
    out.push(
      `series lowest ${lo.p} at ${new Date(lo.t).toISOString()} ≠ stored ${f.lowest?.price ?? '—'} at ${f.lowest?.observedAt ?? '—'}`,
    );
  const last = f.points.at(-1)!;
  if (through !== null && last.t !== through)
    out.push(
      `latest observation ${new Date(last.t).toISOString()} ≠ stored data-through ${f.observedThrough}`,
    );
  return out;
}

export async function pricePathAudit(
  db: DataSource,
  paths: PricePathService,
  providerId: string,
  now: () => Date = () => new Date(),
): Promise<PricePathAudit> {
  const rows = (await db.query(
    `SELECT o.id, e.symbol, e.star_count, o.reasons
       FROM lbank_observation o JOIN lbank_obs_event e ON e.id = o.event_id
      WHERE o.provider_id = $1 ORDER BY o.t0, e.cmc_id, e.star_count`,
    [providerId],
  )) as Obs[];
  const reasonsOf = async (id: string) =>
    (
      (await db.query(`SELECT reasons FROM lbank_observation WHERE id = $1`, [id])) as Array<{
        reasons: string[];
      }>
    )[0]?.reasons ?? [];
  const a: PricePathAudit = {
    checkedAt: now().toISOString(),
    observations: rows.length,
    coverage: { both: 0, spotOnly: 0, futuresOnly: 0, neither: 0 },
    spotUnavailable: {},
    futuresUnavailable: {},
    spot: { withPath: 0, final: 0, provisional: 0, pendingBeyond: 0 },
    futures: { withPath: 0, closed: 0, open: 0, observations: 0 },
    startMinuteCandlesBeyond: [],
    overlappingEvents: 0,
    problems: [],
    ok: true,
  };
  const bump = (m: Record<string, number>, k: string | null) => {
    const key = k ?? 'UNKNOWN';
    m[key] = (m[key] ?? 0) + 1;
  };
  for (const o of rows) {
    const read = async () => {
      const v = (await paths.path(o.id, 'all', now(), { allPoints: true }))!;
      return { v, spot: spotProblems(v, await reasonsOf(o.id)), fut: futuresProblems(v) };
    };
    let x = await read();
    if (x.spot.problems.length || x.fut.length) x = await read();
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
    } else bump(a.spotUnavailable, v.spot.reason);
    if (fp) {
      a.futures.withPath++;
      if (v.futures.closed) a.futures.closed++;
      else a.futures.open++;
      a.futures.observations += v.futures.points?.length ?? 0;
    } else bump(a.futuresUnavailable, v.futures.reason);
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
  const lines = [
    `Price paths of the Details charts — ${a.observations} observations, read ${a.checkedAt}`,
    '',
    'Coverage (a venue has a path when a stored price after t = 0 exists):',
    `  Spot and Futures  ${c.both}`,
    `  Spot only         ${c.spotOnly}`,
    `  Futures only      ${c.futuresOnly}`,
    `  neither           ${c.neither}`,
    `  no Spot path:     ${reasonsText(a.spotUnavailable) || 'none'}`,
    `  no Futures path:  ${reasonsText(a.futuresUnavailable) || 'none'}`,
    '',
    `Spot paths ${a.spot.withPath} (${a.spot.final} final, ${a.spot.provisional} not final); candles beyond a verified extreme while a candidate minute is verified: ${a.spot.pendingBeyond}`,
    `Futures paths ${a.futures.withPath} (${a.futures.closed} closed, ${a.futures.open} open); ${a.futures.observations} eligible observed quotes`,
    `Partial start minutes whose candle holds prices beyond the verified extremes (shown by verified trades only): ${a.startMinuteCandlesBeyond.length}${a.startMinuteCandlesBeyond.length ? ` — ${a.startMinuteCandlesBeyond.map((x) => `${x.symbol} ${x.stars}★`).join(', ')}` : ''}`,
    `Events sharing a coin with an overlapping window: ${a.overlappingEvents} (each read from its own start)`,
    '',
  ];
  if (a.ok)
    lines.push(
      'Reliable: every drawn series agrees with the stored reference, highest, lowest and data-through, inside its own window.',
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
  const width =
    v.bucketMs === 60_000
      ? 'one-minute candles, every observation'
      : `${v.bucketMs / 60_000}-minute intervals`;
  const drawn = s.buckets.reduce((n, b) => n + b.n, 0);
  const traded = s.buckets.reduce((n, b) => n + b.traded, 0);
  const quiet = s.buckets.reduce((n, b) => n + b.quiet, 0);
  const missing = s.buckets.reduce((n, b) => n + b.missing, 0);
  const fpts = f.points ?? [];
  const fcount = f.points ? f.points.length : (f.buckets ?? []).reduce((n, b) => n + b.n, 0);
  return [
    `${symbol} ${stars}★ · window ${v.window.start} → ${v.window.end} (${v.windowOpen ? 'open' : 'ended'}) · read ${v.now} · range ${v.range} [${v.domain?.from} → ${v.domain?.to}), ${width}`,
    `Spot ${s.pair ?? '—'} · ${s.status}${s.final ? ' (final)' : ''} · data through ${s.dataThrough ?? '—'}`,
    s.available
      ? `  reference ${s.reference?.price ?? 'pending'} at ${off(s.reference?.at)} · highest ${s.highest ? `${s.highest.price} (${s.highest.pct}%) at ${off(s.highest.at)}` : '—'} · lowest ${s.lowest ? `${s.lowest.price} (${s.lowest.pct}%) at ${off(s.lowest.at)}` : '—'} · order ${s.order ?? '—'}`
      : `  no path: ${s.reason}`,
    s.available
      ? `  candles drawn from ${s.drawFrom ?? '—'} (${s.drawBasis ?? '—'}): ${drawn} (${traded} traded, ${drawn - traded} quiet); not drawn: ${quiet} quiet before the first trade; ${missing} without a candle; verified trades ${s.trades ? s.trades.length : (s.tradesInRange ?? 'not listed at this range')}; gaps ${s.gaps.length ? s.gaps.map((g) => `${g.state} ${new Date(g.from).toISOString()}–${new Date(g.to).toISOString()}`).join(', ') : 'none'}`
      : '',
    `Futures ${f.contract ?? '—'} · ${f.status ?? 'no row'}${f.closed ? ' (closed)' : ''} · ${f.method ?? '—'} · observed through ${f.observedThrough ?? '—'}`,
    f.available
      ? `  first observed quote ${f.reference?.price ?? '—'} at ${off(f.reference?.observedAt)} · highest observed ${f.highest ? `${f.highest.price} (${f.highest.pct}%) at ${off(f.highest.observedAt)}` : '—'} · lowest observed ${f.lowest ? `${f.lowest.price} (${f.lowest.pct}%) at ${off(f.lowest.observedAt)}` : '—'}`
      : `  no path: ${f.reason}`,
    f.available
      ? `  ${fcount} observations in range${fpts.length ? ` (first ${offsetText(fpts[0]!.t - start)}, last ${offsetText(fpts.at(-1)!.t - start)})` : ''}; gaps ${f.gaps.length ? f.gaps.map((g) => `${offsetText(g.from - start)}–${offsetText(g.to - start)}${g.trailing ? ' (since the latest)' : ''}`).join(', ') : 'none'}`
      : '',
  ]
    .filter(Boolean)
    .join('\n');
}
