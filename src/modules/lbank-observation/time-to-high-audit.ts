import type { DataSource } from 'typeorm';

import { D } from '../../common/utils/decimal.js';

import { FUTURES_QUOTE_RULES_VERSION } from './futures-quote-rules.js';
import type { ObservationReadService, ObservationRow } from './observation-read.service.js';
import type { TimeToHigh } from './time-to-high.js';

/**
 * Read-only check of the time to observed high (docs § 5a) against the stored evidence, per
 * observation and venue. Writes nothing.
 *
 *  1. Every surface serves the same value: the list (Spot, Futures and Compare tabs), the detail, the
 *     overlap lists and the CSV export.
 *  2. It is the stored evidence time minus this window's own stored start.
 *  3. The evidence exists and holds the highest price. Spot: the verified trade (its minute VERIFIED).
 *     Futures: an eligible observed quote (the ENTRY reference, or a stored sample of a request sent
 *     at or after the start and received before the end).
 *  4. It is the earliest stored evidence at that price, and nothing stored in the window is higher
 *     (open rows: evidence stored before their last recomputation; frozen rows: all of it).
 *  5. A FINAL Spot row is frozen and its latest terminal result holds the same start and highest.
 *
 * Each coin is read in one short pass and read again once before a disagreement is reported, since
 * an open window's highest can move between two reads. Unavailable values are listed with reasons.
 */
export interface TimeToHighFinding {
  observationId: string;
  symbol: string;
  stars: number;
  crawlAt: string;
  venue: 'spot' | 'futures';
  status: string;
  timeToHigh: TimeToHigh;
  problems: string[];
}

interface VenueCounts {
  available: number;
  /** Spot FINAL / Futures CLOSED: no longer changes. */
  settled: number;
  provisional: number;
  unavailable: Record<string, number>;
}

export interface TimeToHighAudit {
  checkedAt: string;
  observations: number;
  spot: VenueCounts;
  futures: VenueCounts;
  /** Values whose surfaces or evidence disagree: not reliable. */
  problems: TimeToHighFinding[];
  /** Values that cannot be established (with the reason), e.g. old-method Futures rows. */
  unavailable: TimeToHighFinding[];
  ok: boolean;
}

/** RFC 4180 records (quoted cells may hold commas, quotes and line breaks). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n') {
      rows.push([...row, cell]);
      row = [];
      cell = '';
    } else if (ch !== '\r') cell += ch;
  }
  if (cell || row.length) rows.push([...row, cell]);
  return rows;
}

type Venue = 'spot' | 'futures';
const VENUES: readonly Venue[] = ['spot', 'futures'];
const valueOf = (r: ObservationRow | undefined, v: Venue) =>
  v === 'spot' ? r?.timeToHigh : r?.futuresSampled?.timeToHigh;
/** The fields every surface must agree on. */
const same = (a: TimeToHigh | undefined, b: TimeToHigh | undefined) =>
  JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const csvText = (t: TimeToHigh | undefined) =>
  t ? [t.status, t.ms ?? '', t.reason ?? ''].join('|') : '||';
const ms = (d: Date | string | null | undefined) =>
  d === null || d === undefined ? null : new Date(d).getTime();
const isoOrNone = (n: number | null) =>
  n === null || !Number.isFinite(n) ? 'none' : new Date(n).toISOString();

interface CoinCheck {
  rows: ObservationRow[];
  problems: Map<string, string[]>;
}

/** One coin's observations: every surface and the stored evidence, read together. */
async function checkCoin(
  db: DataSource,
  read: ObservationReadService,
  providerId: string,
  cmcId: number,
): Promise<CoinCheck> {
  const problems = new Map<string, string[]>();
  const flag = (id: string, v: Venue, p: string) =>
    problems.set(`${id}|${v}`, [...(problems.get(`${id}|${v}`) ?? []), p]);
  const search = String(cmcId); // digits: an exact CMC id match
  const rows = (await read.list({ search, limit: 500 })).rows;
  const byId = new Map(rows.map((r) => [r.id, r]));

  // 1. Surfaces.
  const [head = [], ...lines] = parseCsv(await read.csv({ search }));
  const col = (name: string) => head.indexOf(name);
  const csv = new Map(lines.map((c) => [c[col('observation_id')], c]));
  const cells = (c: string[] | undefined, prefix: string) =>
    ['status', 'ms', 'reason']
      .map((k) => c?.[col(`${prefix}time_to_observed_high_${k}`)])
      .join('|');
  for (const r of rows) {
    const d = await read.detail(r.id);
    const c = csv.get(r.id);
    for (const v of VENUES) {
      if (!same(valueOf(d ?? undefined, v), valueOf(r, v)))
        flag(r.id, v, 'Details differs from the table');
      if (valueOf(r, v) && cells(c, v === 'spot' ? '' : 'futures_') !== csvText(valueOf(r, v)))
        flag(r.id, v, 'the CSV export differs from the table');
    }
    if (!r.overlapping) continue;
    for (const x of (await read.overlaps(r.id))?.overlaps ?? [])
      for (const v of VENUES)
        if (byId.has(x.id) && !same(valueOf(x, v), valueOf(byId.get(x.id), v)))
          flag(x.id, v, `the overlap list of ${r.id} differs from the table`);
  }

  // 2–5. Spot: the verified trade behind each available value. An open row only answers for the
  // trades stored before it was last recomputed: `last_update_at` is the job's clock when the run
  // started (trades fetched during the run come later) and `updated_at` the moment the row was
  // written, so the later of the two bounds them.
  const spot = (await db.query(
    `WITH v AS (
       SELECT t.pair_id, t.trade_id, t.traded_at, t.price, t.fetched_at
         FROM lbank_spot_trade t
         JOIN lbank_spot_trade_minute m ON m.pair_id = t.pair_id
          AND m.minute_at = date_trunc('minute', t.traded_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
          AND m.status = 'VERIFIED'),
     ob AS (
       SELECT o.*, greatest(o.last_update_at, o.updated_at) AS seen_through
         FROM lbank_observation o JOIN lbank_obs_event e ON e.id = o.event_id
        WHERE o.provider_id = $1 AND e.cmc_id = $2 AND o.highest_trade_id IS NOT NULL)
     SELECT o.id, o.observation_start, o.highest_at, o.highest_price::text AS highest_price,
            o.finalized_at IS NOT NULL AS frozen,
            (SELECT row_to_json(x) FROM (SELECT t.traded_at, t.price::text AS price FROM v t
               WHERE t.pair_id = o.pair_id AND t.trade_id = o.highest_trade_id) x) AS trade,
            (SELECT min(t.traded_at) FROM v t WHERE t.pair_id = o.pair_id AND t.price = o.highest_price
               AND t.traded_at >= o.reference_at AND t.traded_at < o.observation_end
               AND (o.finalized_at IS NOT NULL OR t.fetched_at <= o.seen_through)) AS earliest,
            (SELECT count(*) FROM v t WHERE t.pair_id = o.pair_id AND t.price > o.highest_price
               AND t.traded_at >= o.reference_at AND t.traded_at < o.observation_end
               AND (o.finalized_at IS NOT NULL OR t.fetched_at <= o.seen_through))::int AS higher,
            (SELECT row_to_json(x) FROM (SELECT r.observation_start, r.highest_at, r.highest_price::text AS price
               FROM lbank_observation_result r WHERE r.observation_id = o.id
              ORDER BY r.result_version DESC LIMIT 1) x) AS result
       FROM ob o`,
    [providerId, cmcId],
  )) as Array<{
    id: string;
    observation_start: Date | null;
    highest_at: Date | null;
    highest_price: string;
    frozen: boolean;
    trade: { traded_at: string; price: string } | null;
    earliest: Date | null;
    higher: number;
    result: { observation_start: string | null; highest_at: string | null; price: string } | null;
  }>;
  const spotById = new Map(spot.map((s) => [s.id, s]));
  for (const r of rows) {
    const t = r.timeToHigh;
    if (t.status !== 'AVAILABLE') continue;
    const s = spotById.get(r.id);
    if (!s) {
      flag(r.id, 'spot', 'no stored highest trade behind an available time');
      continue;
    }
    const high = ms(s.highest_at);
    if (ms(t.evidenceAt) !== high || ms(t.from) !== ms(s.observation_start))
      flag(r.id, 'spot', 'the served instants are not the stored highest trade and window start');
    if (t.ms !== high! - ms(s.observation_start)!)
      flag(r.id, 'spot', 'the time is not the stored evidence minus the stored start');
    if (!s.trade) flag(r.id, 'spot', 'the highest is not a stored trade of a verified minute');
    else if (ms(s.trade.traded_at) !== high || !new D(s.trade.price).eq(s.highest_price))
      flag(r.id, 'spot', 'the stored trade’s time or price differs from the highest');
    if (ms(s.earliest) !== high)
      flag(
        r.id,
        'spot',
        `not the earliest verified trade at that price (earliest ${isoOrNone(ms(s.earliest))})`,
      );
    if (s.higher > 0) flag(r.id, 'spot', `${s.higher} verified trade(s) in the window are higher`);
    if (r.status === 'FINAL') {
      const res = s.result;
      if (!s.frozen) flag(r.id, 'spot', 'FINAL but not frozen');
      if (
        !res ||
        ms(res.highest_at) !== high ||
        ms(res.observation_start) !== ms(s.observation_start) ||
        !new D(res.price).eq(s.highest_price)
      )
        flag(r.id, 'spot', 'the terminal result does not hold the same start and highest');
    }
  }

  // 2–4. Futures (observed quotes): the eligible observation behind each available value.
  const fut = (await db.query(
    `WITH fo AS (
       SELECT f.id, f.observation_id, f.contract, f.highest_price, f.highest_observed_at, f.finalized_at,
              greatest(f.last_update_at, f.updated_at) AS seen_through, o.observation_start, o.observation_end
         FROM lbank_futures_observation f
         JOIN lbank_observation o ON o.id = f.observation_id JOIN lbank_obs_event e ON e.id = o.event_id
        WHERE f.provider_id = $1 AND e.cmc_id = $2 AND f.rules_version = $3
          AND f.highest_observed_at IS NOT NULL),
     -- Eligible stored quotes: requests sent at or after the start, answered before the end.
     seen AS (
       SELECT fo.id AS fid, s.last_price AS p, p.fetched_at AS t
         FROM fo JOIN lbank_futures_sample s ON s.contract = fo.contract
         JOIN lbank_futures_poll p ON p.id = s.poll_id
        WHERE p.ok AND p.request_started_at >= fo.observation_start AND p.fetched_at < fo.observation_end
          AND s.last_price > 0 AND (fo.finalized_at IS NOT NULL OR p.fetched_at <= fo.seen_through))
     SELECT fo.observation_id AS id, fo.observation_start, fo.highest_observed_at,
            fo.highest_price::text AS highest_price,
            r.response_received_at AS ref_at, r.last_price::text AS ref_price,
            (SELECT min(x.t) FROM seen x WHERE x.fid = fo.id AND x.p = fo.highest_price) AS earliest_sample,
            (SELECT count(*) FROM seen x WHERE x.fid = fo.id AND x.p > fo.highest_price)::int AS higher,
            EXISTS (SELECT 1 FROM seen x WHERE x.fid = fo.id AND x.p = fo.highest_price
                      AND x.t = fo.highest_observed_at) AS evidence_sample
       FROM fo LEFT JOIN lbank_futures_reference r ON r.futures_observation_id = fo.id AND r.kind = 'ENTRY'`,
    [providerId, cmcId, FUTURES_QUOTE_RULES_VERSION],
  )) as Array<{
    id: string;
    observation_start: Date | null;
    highest_observed_at: Date;
    highest_price: string;
    ref_at: Date | null;
    ref_price: string | null;
    earliest_sample: Date | null;
    higher: number;
    evidence_sample: boolean;
  }>;
  const futById = new Map(fut.map((f) => [f.id, f]));
  for (const r of rows) {
    const t = r.futuresSampled?.timeToHigh;
    if (!t || t.status !== 'AVAILABLE') continue;
    const f = futById.get(r.id);
    if (!f) {
      flag(r.id, 'futures', 'no stored highest observation behind an available time');
      continue;
    }
    const high = f.highest_observed_at.getTime();
    if (ms(t.evidenceAt) !== high || ms(t.from) !== ms(f.observation_start))
      flag(
        r.id,
        'futures',
        'the served instants are not the stored highest quote and window start',
      );
    if (t.ms !== high - ms(f.observation_start)!)
      flag(r.id, 'futures', 'the time is not the stored evidence minus the stored start');
    const refEqual = f.ref_price !== null && new D(f.ref_price).eq(f.highest_price);
    if (!(refEqual && ms(f.ref_at) === high) && !f.evidence_sample)
      flag(r.id, 'futures', 'no eligible stored quote at that time holds the highest price');
    const earliest = Math.min(
      refEqual ? ms(f.ref_at)! : Infinity,
      ms(f.earliest_sample) ?? Infinity,
    );
    if (earliest !== high)
      flag(
        r.id,
        'futures',
        `not the earliest eligible quote at that price (earliest ${isoOrNone(earliest)})`,
      );
    if (f.higher > 0 || (f.ref_price !== null && new D(f.ref_price).gt(f.highest_price)))
      flag(r.id, 'futures', 'a stored eligible quote in the window is higher');
  }
  return { rows, problems };
}

export async function timeToHighAudit(
  db: DataSource,
  read: ObservationReadService,
  providerId: string,
  now = new Date(),
): Promise<TimeToHighAudit> {
  const coins = (await db.query(
    `SELECT DISTINCT e.cmc_id FROM lbank_observation o JOIN lbank_obs_event e ON e.id = o.event_id
      WHERE o.provider_id = $1 ORDER BY e.cmc_id`,
    [providerId],
  )) as Array<{ cmc_id: number }>;
  const counts = (): VenueCounts => ({ available: 0, settled: 0, provisional: 0, unavailable: {} });
  const out = { spot: counts(), futures: counts() };
  const problems: TimeToHighFinding[] = [];
  const unavailable: TimeToHighFinding[] = [];
  let observations = 0;
  for (const { cmc_id } of coins) {
    let c = await checkCoin(db, read, providerId, cmc_id);
    if (c.problems.size) c = await checkCoin(db, read, providerId, cmc_id);
    observations += c.rows.length;
    for (const r of c.rows)
      for (const v of VENUES) {
        const t = valueOf(r, v);
        if (!t) continue;
        const finding: TimeToHighFinding = {
          observationId: r.id,
          symbol: r.symbol,
          stars: r.stars,
          crawlAt: r.crawlAt,
          venue: v,
          status: v === 'spot' ? r.status : r.futuresSampled!.status,
          timeToHigh: t,
          problems: c.problems.get(`${r.id}|${v}`) ?? [],
        };
        const n = out[v];
        if (t.status === 'AVAILABLE') {
          n.available++;
          if (t.provisional) n.provisional++;
          else n.settled++;
        } else {
          const why = t.reason ?? 'UNKNOWN';
          n.unavailable[why] = (n.unavailable[why] ?? 0) + 1;
          unavailable.push(finding);
        }
        if (finding.problems.length) problems.push(finding);
      }
  }
  return {
    checkedAt: now.toISOString(),
    observations,
    ...out,
    problems,
    unavailable,
    ok: problems.length === 0,
  };
}

/** Plain-text report for the CLI. */
export function renderTimeToHighAudit(a: TimeToHighAudit): string {
  const venue = (name: string, c: VenueCounts, settled: string) =>
    `${name}: ${c.available} available (${c.settled} ${settled}, ${c.provisional} provisional); unavailable: ${
      Object.entries(c.unavailable)
        .map(([k, n]) => `${k} ${n}`)
        .join(', ') || 'none'
    }`;
  const line = (f: TimeToHighFinding) =>
    `  ${f.symbol.padEnd(10)} ${f.stars}★ crawl ${f.crawlAt}  ${f.venue.padEnd(7)} ${f.status.padEnd(19)} ${
      f.timeToHigh.status === 'AVAILABLE' ? `${f.timeToHigh.ms} ms` : (f.timeToHigh.reason ?? '')
    }  ${f.observationId}`;
  return [
    `Time to observed high, checked ${a.checkedAt}: ${a.observations} observations`,
    venue('Spot', a.spot, 'final'),
    venue('Futures', a.futures, 'closed'),
    a.problems.length
      ? `NOT RELIABLE (${a.problems.length}):\n${a.problems
          .map((f) => `${line(f)}\n      ${f.problems.join('\n      ')}`)
          .join('\n')}`
      : 'Reliable: every surface serves the same value, and each rests on the earliest stored evidence of its highest inside its own window.',
    a.unavailable.length
      ? `Cannot be established (${a.unavailable.length}):\n${a.unavailable.map(line).join('\n')}`
      : 'Every observation has a time to observed high.',
  ].join('\n');
}
