import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';

import { dec } from '../../common/utils/decimal.js';

import { FUTURES_TERMINAL } from '../lbank-observation/futures-rules.js';
import { coverageTimes } from '../lbank-observation/observation-freshness.js';
import type { ObservationRow } from '../lbank-observation/observation-read.service.js';
import {
  ELIGIBILITY_LABEL,
  type EligibilityClass,
  type ObsSortKey,
  type ObservationStatus,
} from '../lbank-observation/observation.constants.js';
import { timeToHigh } from '../lbank-observation/time-to-high.js';

import { backfillPathSig } from './backfill-rules.js';
import {
  BACKFILL_FUTURES_METHOD,
  BACKFILL_FUTURES_RULES_VERSION,
  BACKFILL_LABEL,
  BACKFILL_SPOT_RULES_VERSION,
  NOT_AVAILABLE,
} from './backfill.constants.js';

/**
 * The fields of the live row shape that only a live observation can have (publication requests,
 * observed quotes, fetch bookkeeping): null in a backfilled row, named here so a reader knows why.
 */
export const LIVE_ONLY_FIELDS = [
  'spotIndicative',
  'publicationQuotes',
  'freshness.lastSourceFetchAt',
  'freshness.lastFetchAttemptAt',
  'freshness.lastFetchError',
  'freshness.retryUntil',
  'futuresSampled.quote',
  'futuresSampled.reference',
  'futuresSampled.postFixQuote',
  'futuresSampled.book',
  'futuresSampled.observedThrough',
  'futuresSampled.lbankSnapshotThrough',
  'futuresSampled.maxGapMs',
  'futuresSampled.valuesChangedAt',
] as const;

/** A minute-level time from the window start to the highest Futures 1-minute candle (never a second). */
export interface BackfillFuturesTimeToHigh {
  status: 'AVAILABLE' | 'UNAVAILABLE';
  ms: number | null;
  from: string | null;
  /** Start of the minute whose candle holds the highest high. */
  evidenceAt: string | null;
  basis: 'FUTURES_CANDLE_MINUTE';
  provisional: boolean;
  reason: string | null;
}

/** The Futures side of a backfilled row: the live `FuturesView` keys, rebuilt from 1-minute candles. */
export interface BackfillFuturesView {
  rulesVersion: string;
  method: typeof BACKFILL_FUTURES_METHOD;
  status: string;
  provisional: boolean;
  mapping: string;
  contract: string | null;
  reasons: string[];
  flags: string[];
  quote: null;
  reference: null;
  /** OPEN of the 1-minute candle containing the window start (a rebuilt reference, never a quote). */
  reconstructedReference: { price: string; at: string; method: string } | null;
  highest: { price: string; pct: string | null; minuteAt: string } | null;
  timeToHigh: BackfillFuturesTimeToHigh;
  lowest: { price: string; pct: string | null; minuteAt: string } | null;
  postFixQuote: null;
  book: null;
  samplesInWindow: 0;
  bracketedInWindow: 0;
  maxGapMs: null;
  throughBasis: null;
  observedThrough: null;
  lbankSnapshotThrough: null;
  evidenceClass: typeof BACKFILL_FUTURES_METHOD;
  immediateEntry: false;
  /** The window's whole minutes as read from the stored candles. */
  candles: {
    through: string | null;
    order: string | null;
    rangeStatus: string | null;
    minutesExpected: number;
    minutesPresent: number;
    minutesTraded: number;
    gaps: Array<{ from: string; to: string }>;
  };
  mappingReasons: string[];
  mappingEvidence: Record<string, unknown>;
  lastUpdateAt: string | null;
  valuesChangedAt: null;
  finalizedAt: string | null;
}

export type BackfillRow = Omit<ObservationRow, 'futuresSampled'> & {
  futuresSampled: BackfillFuturesView | null;
  backfill: true;
  cohort: string;
  label: string;
  forwardEventId: string;
  /** The `sig` its `/path` has now (as on the live list). */
  pathSig: string;
  rulesVersions: { spot: string; futures: string };
  startMethod: string | null;
  notAvailableForBackfill: { text: string; fields: readonly string[] };
};

export interface BackfillQuery {
  status?: ObservationStatus;
  futures?: string;
  stars?: number;
  cmcId?: number;
  search?: string;
  from?: string;
  to?: string;
  sort?: ObsSortKey;
  dir?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
}

interface RawRow {
  id: string;
  forward_event_id: string;
  cohort: string;
  cmc_id: number;
  symbol: string;
  name: string;
  slug: string | null;
  star_count: number;
  weighted_pass_points: number | null;
  score_complete: boolean | null;
  is_live: boolean;
  t0: Date;
  source_updated_at: Date;
  cmc_price_usd: string;
  start_method: string | null;
  start_uncertain: boolean | null;
  observation_start: Date | null;
  observation_end: Date | null;
  pair_symbol: string | null;
  quote_asset: string | null;
  mapping_status: string;
  eligibility: EligibilityClass;
  spot_status: string;
  spot_trading: string | null;
  futures_status: string;
  reference_status: string;
  reference_trade_id: string | null;
  reference_at: Date | null;
  reference_price: string | null;
  reference_qty: string | null;
  reference_delay_ms: string | null;
  reference_delayed: boolean | null;
  highest_price: string | null;
  highest_at: Date | null;
  highest_trade_id: string | null;
  highest_return_pct: string | null;
  lowest_price: string | null;
  lowest_at: Date | null;
  lowest_trade_id: string | null;
  lowest_return_pct: string | null;
  low_before_highest_price: string | null;
  low_before_highest_at: Date | null;
  low_before_highest_trade_id: string | null;
  extremes_order: string | null;
  extremes_proven: boolean;
  minutes_expected: number | null;
  minutes_present: number;
  minutes_traded: number;
  minutes_missing: number;
  gaps: Array<{ from: string; to: string; state: string; detail?: string }> | null;
  data_through: Date | null;
  status: ObservationStatus;
  reasons: string[];
  flags: string[];
  rules_version: string;
  built_at: Date;
  coin_events: string;
  overlapping: string;
  f_id: string | null;
  f_mapping_status: string | null;
  f_contract: string | null;
  f_mapping_reasons: string[] | null;
  f_mapping_evidence: Record<string, unknown> | null;
  f_status: string | null;
  f_reasons: string[] | null;
  f_flags: string[] | null;
  f_ref_price: string | null;
  f_ref_at: Date | null;
  f_ref_method: string | null;
  f_highest_price: string | null;
  f_highest_minute_at: Date | null;
  f_highest_return_pct: string | null;
  f_lowest_price: string | null;
  f_lowest_minute_at: Date | null;
  f_lowest_return_pct: string | null;
  f_minute_order: string | null;
  f_range_status: string | null;
  f_minutes_expected: number | null;
  f_minutes_present: number | null;
  f_minutes_traded: number | null;
  f_gaps: Array<{ from: string; to: string }> | null;
  f_candles_through: Date | null;
  f_rules_version: string | null;
  f_built_at: Date | null;
}

const isoOf = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const plain = (v: string | null): string | null => (v === null ? null : dec(v)!.toFixed());
const ms = (d: Date | null) => (d ? d.getTime() : null);

const SORT_SQL: Record<ObsSortKey, string> = {
  detected: 'o.t0',
  start: 'o.observation_start',
  stars: 'e.star_count',
  points: 'e.weighted_pass_points',
  highest: 'o.highest_return_pct',
  lowest: 'o.lowest_return_pct',
  referenceDelay: 'o.reference_delay_ms',
  coverage: '(o.minutes_present::numeric / NULLIF(o.minutes_expected, 0))',
  symbol: 'e.symbol',
  futuresHighest: 'f.highest_return_pct',
  futuresLowest: 'f.lowest_return_pct',
};

/**
 * Read-only queries of the backfilled LBank observations of the legacy forward-test events (cohort
 * `legacy-2026-11`), in the live `/api/observations` row shape. Never reads or writes a live table's
 * rows except the forward event they belong to; nothing here writes.
 */
@Injectable()
export class BackfillReadService {
  constructor(@InjectDataSource() private readonly db: DataSource) {}

  async list(q: BackfillQuery): Promise<{ rows: BackfillRow[]; total: number }> {
    const w = this.where(q);
    const sort = SORT_SQL[q.sort ?? 'detected'];
    const dir = q.dir === 'asc' ? 'ASC' : 'DESC';
    const limit = Math.min(500, Math.max(1, q.limit ?? 100));
    const offset = Math.max(0, q.offset ?? 0);
    const [{ n }] = (await this.db.query(
      `SELECT count(*)::int AS n FROM lbank_bf_observation o
         JOIN forward_event e ON e.id = o.forward_event_id
         LEFT JOIN lbank_bf_futures_observation f ON f.observation_id = o.id WHERE ${w.sql}`,
      w.params,
    )) as [{ n: number }];
    const rows = (await this.db.query(
      this.select(
        w.sql,
        `ORDER BY ${sort} ${dir} NULLS LAST, o.t0 DESC, o.id LIMIT ${limit} OFFSET ${offset}`,
      ),
      w.params,
    )) as RawRow[];
    return { rows: rows.map((r) => this.toRow(r)), total: n };
  }

  /** One row by its backfill id or by the legacy forward event id (both stay valid). */
  async detail(id: string): Promise<BackfillRow | null> {
    const rows = (await this.db.query(
      this.select('(o.id = $1 OR o.forward_event_id = $1)', 'LIMIT 1'),
      [id],
    )) as RawRow[];
    return rows[0] ? this.toRow(rows[0]) : null;
  }

  /** Counts per Spot and Futures status (the report and the page's summary). */
  async counts(): Promise<{
    total: number;
    spot: Record<string, number>;
    futures: Record<string, number>;
  }> {
    const spot = (await this.db.query(
      `SELECT status::text AS k, count(*)::int AS n FROM lbank_bf_observation GROUP BY 1 ORDER BY 1`,
    )) as Array<{ k: string; n: number }>;
    const fut = (await this.db.query(
      `SELECT coalesce(f.status::text, 'NO_ROW') AS k, count(*)::int AS n
         FROM lbank_bf_observation o LEFT JOIN lbank_bf_futures_observation f ON f.observation_id = o.id
        GROUP BY 1 ORDER BY 1`,
    )) as Array<{ k: string; n: number }>;
    const obj = (r: Array<{ k: string; n: number }>) =>
      Object.fromEntries(r.map((x) => [x.k, x.n]));
    return { total: spot.reduce((s, x) => s + x.n, 0), spot: obj(spot), futures: obj(fut) };
  }

  private where(q: BackfillQuery): { sql: string; params: unknown[] } {
    const parts: string[] = ['TRUE'];
    const params: unknown[] = [];
    const p = (v: unknown) => {
      params.push(v);
      return `$${params.length}`;
    };
    if (q.status) parts.push(`o.status = ${p(q.status)}`);
    if (q.futures) parts.push(`f.status::text = ${p(q.futures)}`);
    if (q.stars) parts.push(`e.star_count = ${p(q.stars)}`);
    if (q.cmcId) parts.push(`o.cmc_id = ${p(q.cmcId)}`);
    if (q.from) parts.push(`o.t0 >= ${p(q.from)}`);
    if (q.to) parts.push(`o.t0 < ${p(q.to)}`);
    if (q.search) {
      const s = p(`%${q.search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
      parts.push(`(e.symbol ILIKE ${s} OR e.name ILIKE ${s} OR o.cmc_id::text = ${p(q.search)})`);
    }
    return { sql: parts.join(' AND '), params };
  }

  private select(where: string, tail: string): string {
    return `SELECT o.*, e.symbol, e.name, e.slug, e.star_count, e.weighted_pass_points, e.score_complete,
              e.is_live, e.source_updated_at, e.snapshot_price_usd::text AS cmc_price_usd,
              o.reference_price::text AS reference_price, o.reference_qty::text AS reference_qty,
              o.highest_price::text AS highest_price, o.highest_return_pct::text AS highest_return_pct,
              o.lowest_price::text AS lowest_price, o.lowest_return_pct::text AS lowest_return_pct,
              o.low_before_highest_price::text AS low_before_highest_price,
              o.status::text AS status, o.mapping_status::text AS mapping_status,
              o.eligibility::text AS eligibility, o.spot_status::text AS spot_status,
              o.futures_status::text AS futures_status, o.reference_status::text AS reference_status,
              o.extremes_order::text AS extremes_order,
              (SELECT count(*) FROM lbank_bf_observation c WHERE c.cmc_id = o.cmc_id) AS coin_events,
              (SELECT count(*) FROM lbank_bf_observation c
                WHERE c.cmc_id = o.cmc_id AND c.id <> o.id AND o.observation_start IS NOT NULL
                  AND c.observation_start < o.observation_end AND c.observation_end > o.observation_start
              ) AS overlapping,
              f.id AS f_id, f.mapping_status::text AS f_mapping_status, f.contract AS f_contract,
              f.mapping_reasons AS f_mapping_reasons, f.mapping_evidence AS f_mapping_evidence,
              f.status::text AS f_status, f.reasons AS f_reasons, f.flags AS f_flags,
              f.reconstructed_reference_price::text AS f_ref_price,
              f.reconstructed_reference_at AS f_ref_at, f.reconstructed_reference_method AS f_ref_method,
              f.highest_price::text AS f_highest_price, f.highest_minute_at AS f_highest_minute_at,
              f.highest_return_pct::text AS f_highest_return_pct,
              f.lowest_price::text AS f_lowest_price, f.lowest_minute_at AS f_lowest_minute_at,
              f.lowest_return_pct::text AS f_lowest_return_pct,
              f.minute_order AS f_minute_order, f.range_status AS f_range_status,
              f.minutes_expected AS f_minutes_expected, f.minutes_present AS f_minutes_present,
              f.minutes_traded AS f_minutes_traded, f.gaps AS f_gaps,
              f.candles_through AS f_candles_through, f.rules_version AS f_rules_version,
              f.built_at AS f_built_at
         FROM lbank_bf_observation o
         JOIN forward_event e ON e.id = o.forward_event_id
         LEFT JOIN lbank_bf_futures_observation f ON f.observation_id = o.id
        WHERE ${where} ${tail}`;
  }

  toRow(r: RawRow): BackfillRow {
    const start = ms(r.observation_start);
    const end = ms(r.observation_end);
    const final = r.status === 'FINAL';
    const ref =
      r.reference_status === 'VERIFIED' && r.reference_price !== null ? ms(r.reference_at) : null;
    const highest =
      r.highest_price && r.highest_at && r.highest_trade_id
        ? {
            price: plain(r.highest_price)!,
            at: r.highest_at.toISOString(),
            tradeId: r.highest_trade_id,
            pct: plain(r.highest_return_pct),
          }
        : null;
    const lowest =
      r.lowest_price && r.lowest_at && r.lowest_trade_id
        ? {
            price: plain(r.lowest_price)!,
            at: r.lowest_at.toISOString(),
            tradeId: r.lowest_trade_id,
            pct: plain(r.lowest_return_pct),
          }
        : null;
    const gaps = r.gaps ?? [];
    return {
      id: r.id,
      eventId: r.forward_event_id,
      cmcId: r.cmc_id,
      symbol: r.symbol,
      name: r.name,
      slug: r.slug,
      stars: r.star_count,
      points: r.weighted_pass_points,
      scoreComplete: r.score_complete,
      crawlAt: r.t0.toISOString(),
      cmcQuoteAt: r.source_updated_at.toISOString(),
      cmcPriceUsd: plain(r.cmc_price_usd)!,
      window:
        r.observation_start && r.observation_end
          ? {
              start: r.observation_start.toISOString(),
              end: r.observation_end.toISOString(),
              source: r.start_method ?? 'UNKNOWN',
              uncertain: r.start_uncertain ?? true,
              afterCrawlMs: r.observation_start.getTime() - r.t0.getTime(),
            }
          : null,
      pair: { symbol: r.pair_symbol, quote: r.quote_asset, mapping: r.mapping_status },
      eligibility: r.eligibility,
      eligibilityLabel: ELIGIBILITY_LABEL[r.eligibility] ?? r.eligibility,
      spot: r.spot_status,
      spotTrading: r.spot_trading,
      futures: r.futures_status,
      reference: {
        status: r.reference_status,
        tradeId: r.reference_trade_id,
        at: isoOf(r.reference_at),
        price: plain(r.reference_price),
        qty: plain(r.reference_qty),
        delayMs: r.reference_delay_ms === null ? null : Number(r.reference_delay_ms),
        delayed: r.reference_delayed,
      },
      highest,
      timeToHigh: timeToHigh({
        basis: 'SPOT_TRADE_TIME',
        startMs: start,
        endMs: end,
        referenceMs: ref,
        hasHighest: highest !== null,
        highestMs: ms(r.highest_at),
        provisional: !final,
      }),
      lowest,
      lowBeforeHighest: r.low_before_highest_price
        ? {
            price: plain(r.low_before_highest_price)!,
            at: r.low_before_highest_at!.toISOString(),
            tradeId: r.low_before_highest_trade_id,
          }
        : null,
      order: r.extremes_order,
      extremesProven: r.extremes_proven,
      coverage: {
        minutesExpected: r.minutes_expected,
        minutesPresent: r.minutes_present,
        minutesTraded: r.minutes_traded,
        minutesMissing: r.minutes_missing,
        complete: gaps.length === 0,
        gaps,
      },
      freshness: {
        dataThrough: isoOf(r.data_through),
        lastSourceFetchAt: null,
        lastFetchAttemptAt: null,
        lastFetchError: null,
        retryUntil: null,
        lastRecomputedAt: r.built_at.toISOString(),
      },
      flags: r.flags,
      status: r.status,
      provisional: !final,
      reasons: r.reasons,
      finalizedAt: final ? r.built_at.toISOString() : null,
      rulesVersion: r.rules_version,
      resultVersion: 1,
      coinEvents: Number(r.coin_events),
      overlapping: Number(r.overlapping),
      isLive: r.is_live,
      futuresSampled: this.futuresView(r, start, end),
      spotIndicative: null,
      publicationQuotes: null,
      coverageTimes: coverageTimes({
        spotDataThrough: isoOf(r.data_through),
        spotLastFetchAt: null,
        futuresThrough: isoOf(r.f_candles_through),
        futuresBasis: null,
      }),
      backfill: true,
      cohort: r.cohort,
      label: BACKFILL_LABEL,
      forwardEventId: r.forward_event_id,
      pathSig: backfillPathSig(r.id, r.built_at.getTime(), r.f_built_at?.getTime() ?? null),
      rulesVersions: { spot: BACKFILL_SPOT_RULES_VERSION, futures: BACKFILL_FUTURES_RULES_VERSION },
      startMethod: r.start_method,
      notAvailableForBackfill: { text: NOT_AVAILABLE, fields: LIVE_ONLY_FIELDS },
    };
  }

  private futuresView(
    r: RawRow,
    start: number | null,
    end: number | null,
  ): BackfillFuturesView | null {
    if (!r.f_id || !r.f_status) return null;
    const closed = r.f_status === 'CLOSED';
    const settled = (FUTURES_TERMINAL as readonly string[]).includes(r.f_status);
    const hi = ms(r.f_highest_minute_at);
    const reason =
      start === null || end === null
        ? 'NO_WINDOW_START'
        : !r.f_ref_price
          ? 'NO_REFERENCE'
          : !r.f_highest_price
            ? 'NO_HIGHEST'
            : hi === null
              ? 'NO_EVIDENCE_TIME'
              : hi < start || hi >= end
                ? 'EVIDENCE_OUTSIDE_WINDOW'
                : null;
    return {
      rulesVersion: r.f_rules_version ?? BACKFILL_FUTURES_RULES_VERSION,
      method: BACKFILL_FUTURES_METHOD,
      status: r.f_status,
      provisional: !closed,
      mapping: r.f_mapping_status ?? 'UNKNOWN',
      contract: r.f_contract,
      reasons: r.f_reasons ?? [],
      flags: r.f_flags ?? [],
      quote: null,
      reference: null,
      reconstructedReference:
        r.f_ref_price && r.f_ref_at
          ? {
              price: plain(r.f_ref_price)!,
              at: r.f_ref_at.toISOString(),
              method: r.f_ref_method ?? '',
            }
          : null,
      highest:
        r.f_highest_price && r.f_highest_minute_at
          ? {
              price: plain(r.f_highest_price)!,
              pct: plain(r.f_highest_return_pct),
              minuteAt: r.f_highest_minute_at.toISOString(),
            }
          : null,
      timeToHigh: {
        status: reason ? 'UNAVAILABLE' : 'AVAILABLE',
        ms: reason ? null : hi! - start!,
        from: start === null ? null : new Date(start).toISOString(),
        evidenceAt: reason ? null : new Date(hi!).toISOString(),
        basis: 'FUTURES_CANDLE_MINUTE',
        provisional: !closed,
        reason,
      },
      lowest:
        r.f_lowest_price && r.f_lowest_minute_at
          ? {
              price: plain(r.f_lowest_price)!,
              pct: plain(r.f_lowest_return_pct),
              minuteAt: r.f_lowest_minute_at.toISOString(),
            }
          : null,
      postFixQuote: null,
      book: null,
      samplesInWindow: 0,
      bracketedInWindow: 0,
      maxGapMs: null,
      throughBasis: null,
      observedThrough: null,
      lbankSnapshotThrough: null,
      evidenceClass: BACKFILL_FUTURES_METHOD,
      immediateEntry: false,
      candles: {
        through: isoOf(r.f_candles_through),
        order: r.f_minute_order,
        rangeStatus: r.f_range_status,
        minutesExpected: r.f_minutes_expected ?? 0,
        minutesPresent: r.f_minutes_present ?? 0,
        minutesTraded: r.f_minutes_traded ?? 0,
        gaps: r.f_gaps ?? [],
      },
      mappingReasons: r.f_mapping_reasons ?? [],
      mappingEvidence: r.f_mapping_evidence ?? {},
      lastUpdateAt: isoOf(r.f_built_at),
      valuesChangedAt: null,
      finalizedAt: settled ? isoOf(r.f_built_at) : null,
    };
  }
}
