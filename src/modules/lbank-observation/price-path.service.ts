import { Inject, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';

import { D } from '../../common/utils/decimal.js';

import { APP_CONFIG, type AppConfig } from '../../config/index.js';

import { CandleStoreService } from './candle-store.service.js';
import { FUTURES_QUOTE_RULES_VERSION, type QuoteSource } from './futures-quote-rules.js';
import { FUTURES_TERMINAL, type FuturesStatus } from './futures-rules.js';
import { MINUTE_MS, type ObservationStatus } from './observation.constants.js';
import {
  MAX_TRADES,
  type PathDomain,
  type PathRange,
  type PathWindow,
  type QuoteBucket,
  type QuoteGap,
  type QuotePoint,
  type SpotBucket,
  type SpotGap,
  bucketMsFor,
  mergeQuotes,
  pathDomain,
  quoteBuckets,
  quoteGaps,
  spotAnchor,
  spotSeries,
} from './price-path.js';

/** Why a venue has no price path to draw (docs § 8a). */
export const SPOT_PATH_REASON = {
  startPending: 'START_PENDING',
  noPair: 'NO_PAIR',
  pairUnsupported: 'PAIR_UNSUPPORTED',
  noDataYet: 'NO_DATA_YET',
  noTradeYet: 'NO_TRADE_YET',
  noTrade: 'NO_TRADE',
  noData: 'NO_DATA',
} as const;
export const FUTURES_PATH_REASON = {
  noRow: 'NO_FUTURES_ROW',
  startPending: 'START_PENDING',
  oldMethod: 'OLD_METHOD',
  noContract: 'NO_CONTRACT',
  mappingAmbiguous: 'MAPPING_AMBIGUOUS',
  mappingUnknown: 'MAPPING_UNKNOWN',
  mappingPending: 'MAPPING_PENDING',
  noObservationYet: 'NO_OBSERVATION_YET',
  noObservation: 'NO_OBSERVATION',
} as const;

export interface SpotTradePoint {
  /** Exact trade time (UTC ms). */
  t: number;
  p: string;
  q: string;
  id: string;
}

export interface SpotPathView {
  /** A stored price after t = 0 exists (a verified trade, or candles after the first trade). */
  available: boolean;
  reason: string | null;
  pair: string | null;
  status: ObservationStatus;
  final: boolean;
  rulesVersion: string;
  /** Exclusive end of the fetched 1-minute candles (the stored data-through). */
  dataThrough: string | null;
  referenceStatus: string;
  reference: {
    price: string;
    at: string;
    tradeId: string;
    delayMs: number | null;
    delayed: boolean | null;
  } | null;
  highest: { price: string; at: string; tradeId: string; pct: string | null } | null;
  lowest: { price: string; at: string; tradeId: string; pct: string | null } | null;
  order: string | null;
  extremesProven: boolean;
  /** Candles are drawn from this minute on (UTC ISO); earlier minutes by their verified trades only. */
  drawFrom: string | null;
  drawBasis: 'REFERENCE_MINUTE' | 'FIRST_TRADED_MINUTE' | null;
  buckets: SpotBucket[];
  /** Verified trades in the range (one-minute resolution only); null when not listed. */
  trades: SpotTradePoint[] | null;
  /** Verified trades in the range when counted (listed, or more than MAX_TRADES). */
  tradesInRange: number | null;
  gaps: SpotGap[];
  beyond: Array<{ t: number; side: 'HIGH' | 'LOW' }>;
}

export interface FuturesPathView {
  available: boolean;
  reason: string | null;
  method: 'OBSERVED_QUOTE' | 'LEGACY_TURNOVER_BRACKET' | null;
  rulesVersion: string | null;
  status: string | null;
  /** A terminal status: values as sampled, no longer change. */
  closed: boolean;
  contract: string | null;
  /** Our latest eligible response's receipt (the stored data-through of the observed-quote method). */
  observedThrough: string | null;
  /** Eligible observations in the window so far (stored). */
  observations: number;
  reference: {
    price: string;
    observedAt: string;
    requestStartedAt: string;
    delayMs: number;
    source: string;
    pollId: string;
  } | null;
  highest: { price: string; observedAt: string; pct: string | null } | null;
  lowest: { price: string; observedAt: string; pct: string | null } | null;
  /** Every eligible observation in the range (one-minute resolution); null when aggregated. */
  points: QuotePoint[] | null;
  /** Per interval when the range is coarser than one minute; null otherwise. */
  buckets: QuoteBucket[] | null;
  gaps: QuoteGap[];
}

export interface PricePathView {
  observationId: string;
  range: PathRange;
  /** When this was read (UTC); the charts leave later minutes blank. */
  now: string;
  window: { start: string; end: string } | null;
  windowOpen: boolean;
  /** The shared time axis [from, to) of both charts; from = the window start (t = 0). */
  domain: { from: string; to: string } | null;
  /** Candle / interval width: 60 000 = one-minute candles and every observation. */
  bucketMs: number;
  spot: SpotPathView;
  futures: FuturesPathView;
}

interface PathRow {
  id: string;
  status: ObservationStatus;
  rules_version: string;
  mapping_status: string;
  pair_id: number | null;
  pair_symbol: string | null;
  observation_start: Date | null;
  observation_end: Date | null;
  data_through: Date | null;
  gaps: Array<{ from: string; to: string; state: string }> | null;
  reference_status: string;
  reference_trade_id: string | null;
  reference_at: Date | null;
  reference_price: string | null;
  reference_delay_ms: number | null;
  reference_delayed: boolean | null;
  highest_trade_id: string | null;
  highest_at: Date | null;
  highest_price: string | null;
  highest_pct: string | null;
  lowest_trade_id: string | null;
  lowest_at: Date | null;
  lowest_price: string | null;
  lowest_pct: string | null;
  extremes_order: string | null;
  extremes_proven: boolean;
  unsupported_since: Date | null;
  f_rules_version: string | null;
  f_status: FuturesStatus | null;
  f_mapping_status: string | null;
  f_contract: string | null;
  f_highest_price: string | null;
  f_highest_at: Date | null;
  f_highest_pct: string | null;
  f_lowest_price: string | null;
  f_lowest_at: Date | null;
  f_lowest_pct: string | null;
  f_through: Date | null;
  f_samples: number | null;
  r_poll: string | null;
  r_source: QuoteSource | null;
  r_sent: Date | null;
  r_received: Date | null;
  r_price: string | null;
}

const ROW_SQL = `
  SELECT o.id, o.status, o.rules_version, o.mapping_status, o.pair_id, o.pair_symbol,
         o.observation_start, o.observation_end, o.data_through, o.gaps,
         o.reference_status, o.reference_trade_id, o.reference_at, o.reference_price::text AS reference_price,
         o.reference_delay_ms, o.reference_delayed,
         o.highest_trade_id, o.highest_at, o.highest_price::text AS highest_price,
         o.highest_return_pct::text AS highest_pct,
         o.lowest_trade_id, o.lowest_at, o.lowest_price::text AS lowest_price,
         o.lowest_return_pct::text AS lowest_pct,
         o.extremes_order, o.extremes_proven, p.unsupported_since,
         f.rules_version AS f_rules_version, f.status AS f_status, f.mapping_status AS f_mapping_status,
         f.contract AS f_contract, f.highest_price::text AS f_highest_price, f.highest_observed_at AS f_highest_at,
         f.highest_return_pct::text AS f_highest_pct, f.lowest_price::text AS f_lowest_price,
         f.lowest_observed_at AS f_lowest_at, f.lowest_return_pct::text AS f_lowest_pct,
         f.sampled_through AS f_through, f.samples_in_window AS f_samples,
         r.poll_id::text AS r_poll, r.source AS r_source, r.request_started_at AS r_sent,
         r.response_received_at AS r_received, r.last_price::text AS r_price
    FROM lbank_observation o
    LEFT JOIN lbank_spot_pair p ON p.id = o.pair_id
    LEFT JOIN lbank_futures_observation f ON f.observation_id = o.id
    LEFT JOIN lbank_futures_reference r ON r.futures_observation_id = f.id AND r.kind = 'ENTRY'
   WHERE o.id = $1 AND o.provider_id = $2`;

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const plain = (v: string | null) => (v === null ? null : new D(v).toFixed());
const ceilMin = (ms: number) => Math.ceil(ms / MINUTE_MS) * MINUTE_MS;

/**
 * Read-only price path of one observation for the Details charts (docs § 8a, ADR-0016): the stored
 * Spot candles and verified trades and the stored Futures observed quotes of the event's own
 * [start, end), each up to its venue's stored data-through, so the drawn series and the stored
 * reference, highest and lowest come from the same records. Writes nothing.
 */
@Injectable()
export class PricePathService {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    private readonly candles: CandleStoreService,
  ) {}

  /** `allPoints`: every Futures observation even when the range is aggregated (the read-only audit). */
  async path(
    id: string,
    range: PathRange,
    now: Date = new Date(),
    opts: { allPoints?: boolean } = {},
  ): Promise<PricePathView | null> {
    const [r] = (await this.db.query(ROW_SQL, [id, this.cfg.DATA_SOURCE])) as PathRow[];
    if (!r) return null;
    const nowMs = now.getTime();
    const w: PathWindow | null =
      r.observation_start && r.observation_end
        ? { startMs: r.observation_start.getTime(), endMs: r.observation_end.getTime() }
        : null;
    const domain = w ? pathDomain(range, w, nowMs) : null;
    const bucketMs = domain ? bucketMsFor(domain) : MINUTE_MS;
    return {
      observationId: r.id,
      range,
      now: now.toISOString(),
      window: w
        ? { start: new Date(w.startMs).toISOString(), end: new Date(w.endMs).toISOString() }
        : null,
      windowOpen: !!w && nowMs < w.endMs,
      domain: domain
        ? { from: new Date(domain.fromMs).toISOString(), to: new Date(domain.toMs).toISOString() }
        : null,
      bucketMs,
      spot: await this.spot(r, w, domain, bucketMs, nowMs),
      futures: await this.futures(r, w, domain, bucketMs, nowMs, opts.allPoints === true),
    };
  }

  private async spot(
    r: PathRow,
    w: PathWindow | null,
    domain: PathDomain | null,
    bucketMs: number,
    nowMs: number,
  ): Promise<SpotPathView> {
    const reference =
      r.reference_status === 'VERIFIED' &&
      r.reference_price !== null &&
      r.reference_at &&
      r.reference_trade_id
        ? {
            price: plain(r.reference_price)!,
            at: r.reference_at.toISOString(),
            tradeId: r.reference_trade_id,
            delayMs: r.reference_delay_ms,
            delayed: r.reference_delayed,
          }
        : null;
    const extreme = (
      price: string | null,
      at: Date | null,
      tradeId: string | null,
      pct: string | null,
    ) =>
      price !== null && at && tradeId
        ? { price: plain(price)!, at: at.toISOString(), tradeId, pct: plain(pct) }
        : null;
    const view: SpotPathView = {
      available: false,
      reason: null,
      pair: r.pair_symbol,
      status: r.status,
      final: r.status === 'FINAL',
      rulesVersion: r.rules_version,
      dataThrough: iso(r.data_through),
      referenceStatus: r.reference_status,
      reference,
      highest: extreme(r.highest_price, r.highest_at, r.highest_trade_id, r.highest_pct),
      lowest: extreme(r.lowest_price, r.lowest_at, r.lowest_trade_id, r.lowest_pct),
      order: r.extremes_order,
      extremesProven: r.extremes_proven,
      drawFrom: null,
      drawBasis: null,
      buckets: [],
      trades: null,
      tradesInRange: null,
      gaps: [],
      beyond: [],
    };
    if (!w || !domain) return { ...view, reason: SPOT_PATH_REASON.startPending };
    if (r.pair_id === null) return { ...view, reason: SPOT_PATH_REASON.noPair };
    const throughMs = r.data_through?.getTime() ?? null;
    const startMinute = Math.floor(w.startMs / MINUTE_MS) * MINUTE_MS;
    // The first trade after t = 0 decides which candles can be drawn; without a reference it is
    // searched over everything fetched so far, otherwise only the charted range is read.
    const loadTo =
      throughMs === null
        ? startMinute
        : Math.min(throughMs, ceilMin(w.endMs), reference ? domain.toMs + bucketMs : throughMs);
    const bars =
      loadTo > startMinute ? await this.candles.loadBars(r.pair_id, startMinute, loadTo) : [];
    const anchor = spotAnchor(w, reference ? Date.parse(reference.at) : null, bars);
    const series = spotSeries({
      window: w,
      domain,
      bucketMs,
      dataThroughMs: throughMs,
      anchor,
      bars,
      storedGaps: (r.gaps ?? []).map((g) => ({
        from: Date.parse(g.from),
        to: Date.parse(g.to),
        state: g.state,
      })),
      highest: view.highest ? new D(view.highest.price) : null,
      lowest: view.lowest ? new D(view.lowest.price) : null,
    });
    const trades =
      bucketMs === MINUTE_MS && throughMs !== null
        ? await this.trades(r.pair_id, w.startMs, Math.min(w.endMs, domain.toMs, throughMs))
        : { list: null, count: null };
    const available = !!reference || !!anchor;
    const windowOpen = nowMs < w.endMs;
    return {
      ...view,
      available,
      reason: available
        ? null
        : r.unsupported_since && !bars.length
          ? SPOT_PATH_REASON.pairUnsupported
          : !bars.length
            ? windowOpen
              ? SPOT_PATH_REASON.noDataYet
              : SPOT_PATH_REASON.noData
            : windowOpen && r.status === 'ACTIVE'
              ? SPOT_PATH_REASON.noTradeYet
              : SPOT_PATH_REASON.noTrade,
      drawFrom: anchor ? new Date(anchor.drawFromMs).toISOString() : null,
      drawBasis: anchor?.basis ?? null,
      ...series,
      trades: trades.list,
      tradesInRange: trades.count,
    };
  }

  /** Verified trades (their minute's complete list checked) in [fromMs, toMs), by time. */
  private async trades(pairId: number, fromMs: number, toMs: number) {
    if (toMs <= fromMs) return { list: [] as SpotTradePoint[], count: 0 };
    const where = `t.pair_id = $1 AND t.traded_at >= $2 AND t.traded_at < $3
       AND EXISTS (SELECT 1 FROM lbank_spot_trade_minute c
                    WHERE c.pair_id = t.pair_id AND c.status = 'VERIFIED'
                      AND c.minute_at = date_trunc('minute', t.traded_at))`;
    const params = [pairId, new Date(fromMs), new Date(toMs)];
    const rows = (await this.db.query(
      `SELECT t.trade_id, (extract(epoch FROM t.traded_at) * 1000)::bigint::text AS ms,
              t.price::text AS price, t.qty::text AS qty
         FROM lbank_spot_trade t WHERE ${where}
        ORDER BY t.traded_at, t.ms_ord LIMIT ${MAX_TRADES + 1}`,
      params,
    )) as Array<{ trade_id: string; ms: string; price: string; qty: string }>;
    if (rows.length > MAX_TRADES) {
      const [c] = (await this.db.query(
        `SELECT count(*)::int AS n FROM lbank_spot_trade t WHERE ${where}`,
        params,
      )) as Array<{ n: number }>;
      return { list: null, count: c?.n ?? null };
    }
    return {
      list: rows.map((x) => ({
        t: Number(x.ms),
        p: new D(x.price).toFixed(),
        q: new D(x.qty).toFixed(),
        id: x.trade_id,
      })),
      count: rows.length,
    };
  }

  private async futures(
    r: PathRow,
    w: PathWindow | null,
    domain: PathDomain | null,
    bucketMs: number,
    nowMs: number,
    allPoints: boolean,
  ): Promise<FuturesPathView> {
    const quote = r.f_rules_version === FUTURES_QUOTE_RULES_VERSION;
    const reference =
      quote && r.r_poll && r.r_sent && r.r_received && r.r_price !== null && w
        ? {
            price: plain(r.r_price)!,
            observedAt: r.r_received.toISOString(),
            requestStartedAt: r.r_sent.toISOString(),
            delayMs: r.r_received.getTime() - w.startMs,
            source: r.r_source ?? 'TICK',
            pollId: r.r_poll,
          }
        : null;
    const extreme = (price: string | null, at: Date | null, pct: string | null) =>
      quote && price !== null && at
        ? { price: plain(price)!, observedAt: at.toISOString(), pct: plain(pct) }
        : null;
    const through = quote ? (r.f_through ?? r.r_received) : null;
    const view: FuturesPathView = {
      available: false,
      reason: null,
      method: r.f_rules_version ? (quote ? 'OBSERVED_QUOTE' : 'LEGACY_TURNOVER_BRACKET') : null,
      rulesVersion: r.f_rules_version,
      status: r.f_status,
      closed: !!r.f_status && FUTURES_TERMINAL.includes(r.f_status),
      contract: r.f_contract,
      observedThrough: iso(through),
      observations: r.f_samples ?? 0,
      reference,
      highest: extreme(r.f_highest_price, r.f_highest_at, r.f_highest_pct),
      lowest: extreme(r.f_lowest_price, r.f_lowest_at, r.f_lowest_pct),
      points: null,
      buckets: null,
      gaps: [],
    };
    const R = FUTURES_PATH_REASON;
    if (!r.f_status) return { ...view, reason: R.noRow };
    if (!w || !domain) return { ...view, reason: R.startPending };
    if (!quote) return { ...view, reason: R.oldMethod };
    if (r.f_status === 'NO_CONTRACT' || r.f_mapping_status === 'NONE')
      return { ...view, reason: R.noContract };
    if (r.f_status === 'MAPPING_AMBIGUOUS') return { ...view, reason: R.mappingAmbiguous };
    if (r.f_status === 'MAPPING_UNKNOWN') return { ...view, reason: R.mappingUnknown };
    if (r.f_mapping_status !== 'OK' || !r.f_contract) return { ...view, reason: R.mappingPending };
    const samples =
      through === null
        ? []
        : ((await this.db.query(
            // The rule's own eligibility (FuturesQuoteService.windowValuesSql), up to the stored
            // data-through so the series and the stored values rest on the same observations.
            `SELECT q.id::text AS poll, q.trigger, q.request_started_at AS sent, q.fetched_at AS received,
                    s.last_price::text AS price
               FROM lbank_futures_poll q
               JOIN lbank_futures_sample s ON s.poll_id = q.id AND s.contract = $1
              WHERE q.ok AND q.request_started_at >= $2 AND q.fetched_at < $3 AND s.last_price > 0
                AND q.fetched_at < $4 AND q.fetched_at <= $5
              ORDER BY q.fetched_at, q.request_started_at, q.id`,
            [r.f_contract, new Date(w.startMs), new Date(w.endMs), new Date(domain.toMs), through],
          )) as Array<{
            poll: string;
            trigger: QuoteSource;
            sent: Date;
            received: Date;
            price: string;
          }>);
    const refPoint: QuotePoint | null =
      reference && Date.parse(reference.observedAt) < domain.toMs
        ? {
            t: Date.parse(reference.observedAt),
            s: Date.parse(reference.requestStartedAt),
            p: reference.price,
            src: reference.source as QuoteSource,
            poll: reference.pollId,
          }
        : null;
    const points = mergeQuotes(
      samples.map((x) => ({
        t: x.received.getTime(),
        s: x.sent.getTime(),
        p: new D(x.price).toFixed(),
        src: x.trigger,
        poll: x.poll,
      })),
      refPoint,
    );
    const available = !!reference || view.observations > 0 || points.length > 0;
    const until = Math.min(domain.toMs, view.closed ? w.endMs : Math.min(nowMs, w.endMs));
    return {
      ...view,
      available,
      reason: available ? null : view.closed ? R.noObservation : R.noObservationYet,
      points: bucketMs === MINUTE_MS || allPoints ? points : null,
      buckets: bucketMs === MINUTE_MS ? null : quoteBuckets(points, w, bucketMs),
      gaps: quoteGaps(points, w.startMs, until),
    };
  }
}
