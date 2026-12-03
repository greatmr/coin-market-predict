import { Inject, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';

import { D } from '../../common/utils/decimal.js';

import { APP_CONFIG, type AppConfig } from '../../config/index.js';

import { CandleStoreService } from './candle-store.service.js';
import {
  CANDLE_PRICE_TYPE,
  CANDLE_SOURCE,
  type MinuteRange,
  candleReadThrough,
  minuteRange,
} from './futures-candle.js';
import { FuturesCandleService } from './futures-candle.service.js';
import { FUTURES_QUOTE_RULES_VERSION, type QuoteSource } from './futures-quote-rules.js';
import { FUTURES_TERMINAL, type FuturesStatus } from './futures-rules.js';
import {
  type MilestoneView,
  futuresMilestones,
  spotMilestones,
  unavailable,
} from './milestones.js';
import type { Bar } from './observation-rules.js';
import { MINUTE_MS, type ObservationStatus } from './observation.constants.js';
import {
  type CandleColumns,
  type PathWindow,
  type QuoteGap,
  type QuotePoint,
  type SpotGap,
  type SpotLine,
  candleColumns,
  candleTail,
  lineAnchor,
  lineTail,
  mergeQuotes,
  parseHave,
  pathSignature,
  prefixHash,
  quoteColumns,
  quoteGaps,
  spotGaps,
  spotLine,
} from './price-path.js';
import { type TimeToHigh, timeToHigh } from './time-to-high.js';

/** Why a venue has no price path (docs § 8a). */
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

/** A stored marker: price, exact instant, and the time from this window's own start. */
interface Marker {
  price: string;
  at: string;
  fromStartMs: number;
}

export interface SpotPathView {
  /** A stored price after t = 0 exists (the reference trade, or minutes after the first trade). */
  available: boolean;
  reason: string | null;
  pair: string | null;
  status: ObservationStatus;
  final: boolean;
  rulesVersion: string;
  /** Exclusive end of the fetched 1-minute candles (the stored data-through). */
  dataThrough: string | null;
  referenceStatus: string;
  reference: (Marker & { tradeId: string; delayed: boolean | null }) | null;
  highest: (Marker & { tradeId: string; pct: string | null }) | null;
  lowest: (Marker & { tradeId: string; pct: string | null }) | null;
  /** HIGH_FIRST / LOW_FIRST by the trades' times; SAME_MS: unresolved; null: one trade or none. */
  order: string | null;
  extremesProven: boolean;
  timeToHigh: TimeToHigh;
  timeToLow: TimeToHigh;
  /** Points are drawn from this minute on (its end-of-minute price is after t = 0). */
  drawFrom: string | null;
  drawBasis: 'REFERENCE_MINUTE' | 'FIRST_TRADED_MINUTE' | null;
  /** The minute line (see price-path.ts): null until a window start and a pair exist. */
  line: SpotLine | null;
  gaps: SpotGap[];
  coverage: { minutesPresent: number; minutesTraded: number; minutesMissing: number };
  /** Record high / low milestones from verified trades (docs § 8c): read-time annotation only. */
  milestones: MilestoneView;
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
  reference: (Marker & { sentAt: string; source: string; pollId: string }) | null;
  highest: (Marker & { pct: string | null }) | null;
  lowest: (Marker & { pct: string | null }) | null;
  timeToHigh: TimeToHigh;
  timeToLow: TimeToHigh;
  /**
   * Every eligible observation by receipt, as columns: `t` = receipt − window start (ms),
   * `lag` = receipt − request sent (ms), `p` = observed lastPrice, `src` = P / R / T per observation
   * (publication request, its retry, minute sampler).
   */
  points: { t: number[]; lag: number[]; p: string[]; src: string } | null;
  gaps: QuoteGap[];
  /**
   * The contract's 1-minute candles of its TRADED price (V3 `market`, docs § 13d) over the window's
   * whole minutes, as read so far; null without a mapped contract and window.
   */
  candles: CandleColumns | null;
  /**
   * The highest high and lowest low of those candles (rules `lbank-futures-candle-1`): minute-level
   * observations, % against the Futures reference above; null without candles to read.
   */
  minuteRange: (MinuteRange & { source: string; priceType: string }) | null;
  /** Why there are no candles: NOT_READ_YET, UNSUPPORTED (V3 does not know the contract), null. */
  candleReason: string | null;
  /** Observed sampled record high / low milestones from the observed quotes (docs § 8c). */
  milestones: MilestoneView;
}

export interface PricePathView {
  observationId: string;
  /** Changes whenever a stored value or data-through behind this chart changes. */
  sig: string;
  /**
   * Set when only the tail is sent: the chart's first `spotFrom` minutes and `futuresFrom`
   * observations are unchanged (their hash matched) and the arrays here follow them.
   */
  delta: { spotFrom: number; futuresFrom: number; candlesFrom: number } | null;
  /** When this was read (UTC). */
  now: string;
  window: { start: string; end: string } | null;
  windowOpen: boolean;
  /**
   * The whole available timeline: from t = 0 to the latest data-through of either venue while the
   * window runs (never past it), the whole window once it has ended.
   */
  available: { from: string; to: string } | null;
  spot: SpotPathView;
  futures: FuturesPathView;
}

export interface UnchangedPath {
  observationId: string;
  sig: string;
  unchanged: true;
}

interface PathRow {
  id: string;
  status: ObservationStatus;
  rules_version: string;
  pair_id: number | null;
  pair_symbol: string | null;
  observation_start: Date | null;
  observation_end: Date | null;
  data_through: Date | null;
  gaps: Array<{ from: string; to: string; state: string }> | null;
  minutes_present: number;
  minutes_traded: number;
  minutes_missing: number;
  reference_status: string;
  reference_trade_id: string | null;
  reference_at: Date | null;
  reference_price: string | null;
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
  c_from: Date | null;
  c_through: Date | null;
  c_stored: Date | null;
  c_error: string | null;
  tm_checked: Date | null;
}

const ROW_SQL = `
  SELECT o.id, o.status, o.rules_version, o.pair_id, o.pair_symbol,
         o.observation_start, o.observation_end, o.data_through, o.gaps,
         o.minutes_present, o.minutes_traded, o.minutes_missing,
         o.reference_status, o.reference_trade_id, o.reference_at, o.reference_price::text AS reference_price,
         o.reference_delayed,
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
         r.response_received_at AS r_received, r.last_price::text AS r_price,
         cs.from_minute AS c_from, cs.synced_until AS c_through, cs.last_stored_at AS c_stored,
         cs.last_error AS c_error,
         -- Trade checks of the window's minutes (the Spot line and record milestones read them).
         (SELECT max(tm.checked_at) FROM lbank_spot_trade_minute tm
           WHERE tm.pair_id = o.pair_id AND tm.minute_at >= date_trunc('minute', o.observation_start)
             AND tm.minute_at < o.observation_end) AS tm_checked
    FROM lbank_observation o
    LEFT JOIN lbank_spot_pair p ON p.id = o.pair_id
    LEFT JOIN lbank_futures_observation f ON f.observation_id = o.id
    LEFT JOIN lbank_futures_reference r ON r.futures_observation_id = f.id AND r.kind = 'ENTRY'
    LEFT JOIN lbank_futures_candle_sync cs ON cs.contract = f.contract
   WHERE o.id = $1 AND o.provider_id = $2`;

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const plain = (v: string | null) => (v === null ? null : new D(v).toFixed());
const floorMin = (ms: number) => Math.floor(ms / MINUTE_MS) * MINUTE_MS;
const ceilMin = (ms: number) => Math.ceil(ms / MINUTE_MS) * MINUTE_MS;

/**
 * Read-only price path of one observation for its Chart view (docs § 8a, ADR-0016): the stored Spot
 * minute line (candles and verified trades) and the stored Futures observed quotes of the event's own
 * [start, end), each up to its venue's stored data-through, so the drawn series and the stored
 * reference, highest and lowest come from the same records. Writes nothing.
 */
@Injectable()
export class PricePathService {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    private readonly candles: CandleStoreService,
    private readonly futuresCandles: FuturesCandleService,
  ) {}

  /**
   * The whole-window path; with `unless`, only `{ unchanged: true }` while the stored values behind it
   * keep that signature (one row read, so an open chart can check on every page change notice).
   */
  async path(
    id: string,
    now: Date = new Date(),
    unless?: string,
    have?: string,
  ): Promise<PricePathView | UnchangedPath | null> {
    const [r] = (await this.db.query(ROW_SQL, [id, this.cfg.DATA_SOURCE])) as PathRow[];
    if (!r) return null;
    const sig = pathSignature(r);
    if (unless && unless === sig) return { observationId: r.id, sig, unchanged: true };
    const nowMs = now.getTime();
    const w: PathWindow | null =
      r.observation_start && r.observation_end
        ? { startMs: r.observation_start.getTime(), endMs: r.observation_end.getTime() }
        : null;
    const windowOpen = !!w && nowMs < w.endMs;
    const spot = await this.spot(r, w, nowMs);
    const futures = await this.futures(r, w, nowMs);
    let available: PricePathView['available'] = null;
    if (w) {
      const through = Math.max(
        w.startMs,
        r.data_through?.getTime() ?? w.startMs,
        futures.observedThrough ? Date.parse(futures.observedThrough) : w.startMs,
      );
      const to = windowOpen ? Math.min(w.endMs, through) : w.endMs;
      available = { from: new Date(w.startMs).toISOString(), to: new Date(to).toISOString() };
    }
    // An open chart that holds an unchanged prefix gets only what follows it.
    let delta: PricePathView['delta'] = null;
    const h = parseHave(have);
    const line = spot.line;
    const pts = futures.points;
    const cdl = futures.candles;
    if (
      h &&
      h.spotMinutes <= (line?.kinds.length ?? 0) &&
      h.futuresPoints <= (pts?.t.length ?? 0) &&
      h.candleMinutes <= (cdl?.kinds.length ?? 0) &&
      prefixHash(line, pts, cdl, h.spotMinutes, h.futuresPoints, h.candleMinutes) === h.hash
    ) {
      delta = {
        spotFrom: h.spotMinutes,
        futuresFrom: h.futuresPoints,
        candlesFrom: h.candleMinutes,
      };
      if (line) spot.line = lineTail(line, h.spotMinutes);
      if (cdl) futures.candles = candleTail(cdl, h.candleMinutes);
      if (pts)
        futures.points = {
          t: pts.t.slice(h.futuresPoints),
          lag: pts.lag.slice(h.futuresPoints),
          p: pts.p.slice(h.futuresPoints),
          src: pts.src.slice(h.futuresPoints),
        };
    }
    return {
      observationId: r.id,
      sig,
      delta,
      now: now.toISOString(),
      window: w
        ? { start: new Date(w.startMs).toISOString(), end: new Date(w.endMs).toISOString() }
        : null,
      windowOpen,
      available,
      spot,
      futures,
    };
  }

  private async spot(r: PathRow, w: PathWindow | null, nowMs: number): Promise<SpotPathView> {
    const startMs = w?.startMs ?? null;
    const marker = (price: string | null, at: Date | null) =>
      price !== null && at && startMs !== null
        ? { price: plain(price)!, at: at.toISOString(), fromStartMs: at.getTime() - startMs }
        : null;
    const ref =
      r.reference_status === 'VERIFIED' && r.reference_trade_id
        ? marker(r.reference_price, r.reference_at)
        : null;
    const hi = r.highest_trade_id ? marker(r.highest_price, r.highest_at) : null;
    const lo = r.lowest_trade_id ? marker(r.lowest_price, r.lowest_at) : null;
    // The same inputs as the table and Details (ObservationReadService), so the times agree.
    const tth = (atMs: number | null, has: boolean) =>
      timeToHigh({
        basis: 'SPOT_TRADE_TIME',
        startMs,
        endMs: w?.endMs ?? null,
        referenceMs:
          r.reference_status === 'VERIFIED' && r.reference_price !== null && r.reference_at
            ? r.reference_at.getTime()
            : null,
        hasHighest: has,
        highestMs: atMs,
        provisional: r.status !== 'FINAL',
      });
    const view: SpotPathView = {
      available: false,
      reason: null,
      pair: r.pair_symbol,
      status: r.status,
      final: r.status === 'FINAL',
      rulesVersion: r.rules_version,
      dataThrough: iso(r.data_through),
      referenceStatus: r.reference_status,
      reference: ref
        ? { ...ref, tradeId: r.reference_trade_id!, delayed: r.reference_delayed }
        : null,
      highest: hi ? { ...hi, tradeId: r.highest_trade_id!, pct: plain(r.highest_pct) } : null,
      lowest: lo ? { ...lo, tradeId: r.lowest_trade_id!, pct: plain(r.lowest_pct) } : null,
      order: r.extremes_order,
      extremesProven: r.extremes_proven,
      // The evidence is the identified trade: a time without its trade id is not evidence.
      timeToHigh: tth(hi ? Date.parse(hi.at) : null, r.highest_price !== null),
      timeToLow: tth(lo ? Date.parse(lo.at) : null, r.lowest_price !== null),
      drawFrom: null,
      drawBasis: null,
      line: null,
      gaps: [],
      coverage: {
        minutesPresent: r.minutes_present,
        minutesTraded: r.minutes_traded,
        minutesMissing: r.minutes_missing,
      },
      milestones: unavailable('SPOT_VERIFIED_TRADES', `REFERENCE_${r.reference_status}`),
    };
    const noSpot = (reason: string) => ({
      ...view,
      reason,
      milestones: unavailable('SPOT_VERIFIED_TRADES', reason),
    });
    if (!w) return noSpot(SPOT_PATH_REASON.startPending);
    if (r.pair_id === null) return noSpot(SPOT_PATH_REASON.noPair);
    const throughMs = r.data_through?.getTime() ?? null;
    const startMinute = floorMin(w.startMs);
    const loadTo = throughMs === null ? startMinute : Math.min(throughMs, ceilMin(w.endMs));
    const bars =
      loadTo > startMinute ? await this.candles.loadBars(r.pair_id, startMinute, loadTo) : [];
    const anchor = lineAnchor(w, ref ? Date.parse(ref.at) : null, bars);
    const lastVerified =
      anchor && throughMs !== null
        ? await this.lastVerified(
            r.pair_id,
            anchor.fromMinuteMs,
            Math.min(throughMs, floorMin(w.endMs)),
          )
        : new Map<number, { timeMs: number; price: string }>();
    const line = spotLine({ window: w, dataThroughMs: throughMs, anchor, bars, lastVerified });
    const available = !!ref || !!anchor;
    const open = nowMs < w.endMs;
    const storedGaps = (r.gaps ?? []).map((g) => ({
      from: Date.parse(g.from),
      to: Date.parse(g.to),
      state: g.state,
    }));
    const milestones =
      ref && throughMs !== null
        ? await this.spotMilestones(
            r.pair_id,
            r.reference_trade_id!,
            ref,
            w,
            throughMs,
            bars,
            storedGaps,
          )
        : view.milestones;
    return {
      ...view,
      available,
      reason: available
        ? null
        : r.unsupported_since && !bars.length
          ? SPOT_PATH_REASON.pairUnsupported
          : !bars.length
            ? open
              ? SPOT_PATH_REASON.noDataYet
              : SPOT_PATH_REASON.noData
            : open && r.status === 'ACTIVE'
              ? SPOT_PATH_REASON.noTradeYet
              : SPOT_PATH_REASON.noTrade,
      drawFrom: anchor ? new Date(anchor.fromMinuteMs).toISOString() : null,
      drawBasis: anchor?.basis ?? null,
      line,
      gaps: spotGaps(line, storedGaps),
      milestones,
    };
  }

  /**
   * Spot record milestones (docs § 8c): only the verified trades that could be a record are read
   * (strictly beyond the reference and every earlier verified trade of the window), with the
   * window's trade-check statuses; candles only rule a minute out, never give a price.
   */
  private async spotMilestones(
    pairId: number,
    refTradeId: string,
    ref: Marker,
    w: PathWindow,
    throughMs: number,
    bars: Bar[],
    storedGaps: Array<{ from: number; to: number; state: string }>,
  ): Promise<MilestoneView> {
    const refAt = new Date(ref.at);
    const until = new Date(Math.min(w.endMs, throughMs));
    const [o] = (await this.db.query(
      `SELECT ms_ord FROM lbank_spot_trade WHERE pair_id = $1 AND trade_id = $2`,
      [pairId, refTradeId],
    )) as Array<{ ms_ord: number }>;
    if (!o) return unavailable('SPOT_VERIFIED_TRADES', 'REFERENCE_TRADE_NOT_STORED');
    const trades = (await this.db.query(
      `WITH v AS (
         SELECT t.trade_id, t.traded_at, t.ms_ord, t.price
           FROM lbank_spot_trade t
           JOIN lbank_spot_trade_minute c
             ON c.pair_id = t.pair_id AND c.minute_at = date_trunc('minute', t.traded_at)
            AND c.status = 'VERIFIED'
          WHERE t.pair_id = $1 AND (t.traded_at, t.ms_ord) > ($2::timestamptz, $3::int)
            AND t.traded_at < $4
       ), r AS (
         SELECT v.*,
                max(price) OVER (ORDER BY traded_at RANGE BETWEEN UNBOUNDED PRECEDING
                                 AND interval '1 millisecond' PRECEDING) AS hi,
                min(price) OVER (ORDER BY traded_at RANGE BETWEEN UNBOUNDED PRECEDING
                                 AND interval '1 millisecond' PRECEDING) AS lo,
                count(*) OVER (PARTITION BY traded_at) AS n
           FROM v
       )
       SELECT trade_id AS id, (extract(epoch FROM traded_at) * 1000)::bigint::text AS ms,
              ms_ord, price::text AS price, n::int AS n
         FROM r
        WHERE price > greatest($5::numeric, coalesce(hi, $5::numeric))
           OR price < least($5::numeric, coalesce(lo, $5::numeric))
        ORDER BY traded_at, ms_ord`,
      [pairId, refAt, o.ms_ord, until, ref.price],
    )) as Array<{ id: string; ms: string; ms_ord: number; price: string; n: number }>;
    const checks = (await this.db.query(
      `SELECT (extract(epoch FROM minute_at) * 1000)::bigint::text AS m, status
         FROM lbank_spot_trade_minute
        WHERE pair_id = $1 AND minute_at >= $2 AND minute_at < $3`,
      [pairId, new Date(floorMin(refAt.getTime())), until],
    )) as Array<{ m: string; status: string }>;
    return spotMilestones({
      startMs: w.startMs,
      endMs: w.endMs,
      throughMs,
      reference: { price: ref.price, atMs: refAt.getTime(), ord: o.ms_ord, id: refTradeId },
      bars: new Map(bars.map((b) => [b.openMs, b])),
      checks: new Map(checks.map((c) => [Number(c.m), c.status])),
      trades: trades.map((t) => ({
        id: t.id,
        atMs: Number(t.ms),
        ord: t.ms_ord,
        price: new D(t.price).toFixed(),
        instantSize: t.n,
      })),
      gapState: (m) => storedGaps.find((g) => g.from <= m && m < g.to)?.state ?? null,
    });
  }

  /**
   * The last trade of every verified minute in [fromMs, toMs) (by time, then LBank's same-ms order):
   * the price at that minute's end when its trades were read completely.
   */
  private async lastVerified(pairId: number, fromMs: number, toMs: number) {
    const out = new Map<number, { timeMs: number; price: string }>();
    if (toMs <= fromMs) return out;
    const rows = (await this.db.query(
      `SELECT DISTINCT ON (c.minute_at) (extract(epoch FROM c.minute_at) * 1000)::bigint::text AS minute,
              (extract(epoch FROM t.traded_at) * 1000)::bigint::text AS ms, t.price::text AS price
         FROM lbank_spot_trade_minute c
         JOIN lbank_spot_trade t
           ON t.pair_id = c.pair_id AND t.traded_at >= c.minute_at
          AND t.traded_at < c.minute_at + interval '1 minute'
        WHERE c.pair_id = $1 AND c.status = 'VERIFIED' AND c.minute_at >= $2 AND c.minute_at < $3
        ORDER BY c.minute_at, t.traded_at DESC, t.ms_ord DESC`,
      [pairId, new Date(fromMs), new Date(toMs)],
    )) as Array<{ minute: string; ms: string; price: string }>;
    for (const x of rows)
      out.set(Number(x.minute), { timeMs: Number(x.ms), price: new D(x.price).toFixed() });
    return out;
  }

  private async futures(r: PathRow, w: PathWindow | null, nowMs: number): Promise<FuturesPathView> {
    const quote = r.f_rules_version === FUTURES_QUOTE_RULES_VERSION;
    const startMs = w?.startMs ?? null;
    const marker = (price: string | null, at: Date | null) =>
      quote && price !== null && at && startMs !== null
        ? { price: plain(price)!, at: at.toISOString(), fromStartMs: at.getTime() - startMs }
        : null;
    const refMarker = r.r_poll && r.r_sent ? marker(r.r_price, r.r_received) : null;
    const ref =
      refMarker && r.r_sent && r.r_poll
        ? {
            ...refMarker,
            sentAt: r.r_sent.toISOString(),
            source: r.r_source ?? 'TICK',
            pollId: r.r_poll,
          }
        : null;
    const hi = marker(r.f_highest_price, r.f_highest_at);
    const lo = marker(r.f_lowest_price, r.f_lowest_at);
    const closed = !!r.f_status && FUTURES_TERMINAL.includes(r.f_status);
    const tth = (atMs: number | null, has: boolean) =>
      timeToHigh({
        basis: 'FUTURES_RESPONSE_RECEIVED',
        startMs,
        endMs: w?.endMs ?? null,
        referenceMs: ref ? Date.parse(ref.at) : null,
        hasHighest: has,
        highestMs: atMs,
        provisional: r.f_status !== 'CLOSED',
        unavailable: r.f_rules_version && !quote ? 'FUTURES_OLD_METHOD' : null,
      });
    const through = quote ? (r.f_through ?? r.r_received) : null;
    const view: FuturesPathView = {
      available: false,
      reason: null,
      method: r.f_rules_version ? (quote ? 'OBSERVED_QUOTE' : 'LEGACY_TURNOVER_BRACKET') : null,
      rulesVersion: r.f_rules_version,
      status: r.f_status,
      closed,
      contract: r.f_contract,
      observedThrough: iso(through),
      reference: ref,
      highest: hi ? { ...hi, pct: plain(r.f_highest_pct) } : null,
      lowest: lo ? { ...lo, pct: plain(r.f_lowest_pct) } : null,
      timeToHigh: tth(r.f_highest_at?.getTime() ?? null, r.f_highest_price !== null),
      timeToLow: tth(r.f_lowest_at?.getTime() ?? null, r.f_lowest_price !== null),
      points: null,
      gaps: [],
      candles: null,
      minuteRange: null,
      candleReason: null,
      milestones: unavailable('FUTURES_OBSERVED_QUOTES', 'NO_REFERENCE'),
    };
    const R = FUTURES_PATH_REASON;
    const no = (reason: string) => ({
      ...view,
      reason,
      milestones: unavailable('FUTURES_OBSERVED_QUOTES', reason),
    });
    if (!r.f_status) return no(R.noRow);
    if (!w) return no(R.startPending);
    if (!quote) return no(R.oldMethod);
    if (r.f_status === 'NO_CONTRACT' || r.f_mapping_status === 'NONE') return no(R.noContract);
    if (r.f_status === 'MAPPING_AMBIGUOUS') return no(R.mappingAmbiguous);
    if (r.f_status === 'MAPPING_UNKNOWN') return no(R.mappingUnknown);
    if (r.f_mapping_status !== 'OK' || !r.f_contract) return no(R.mappingPending);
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
                AND q.fetched_at <= $4
              ORDER BY q.fetched_at, q.request_started_at, q.id`,
            [r.f_contract, new Date(w.startMs), new Date(w.endMs), through],
          )) as Array<{
            poll: string;
            trigger: QuoteSource;
            sent: Date;
            received: Date;
            price: string;
          }>);
    const points = mergeQuotes(
      samples.map((x) => ({
        t: x.received.getTime(),
        s: x.sent.getTime(),
        p: new D(x.price).toFixed(),
        src: x.trigger,
        poll: x.poll,
      })),
      ref
        ? {
            t: Date.parse(ref.at),
            s: Date.parse(ref.sentAt),
            p: ref.price,
            src: ref.source as QuoteSource,
            poll: ref.pollId,
          }
        : null,
    );
    const available = points.length > 0;
    const until = closed ? w.endMs : Math.min(nowMs, w.endMs);
    return {
      ...view,
      available,
      reason: available ? null : closed ? R.noObservation : R.noObservationYet,
      points: quoteColumns(points, w.startMs),
      gaps: quoteGaps(points, w.startMs, until),
      ...(await this.candleView(r.f_contract, w, ref?.price ?? null, r)),
      milestones:
        ref && through
          ? futuresMilestones({
              startMs: w.startMs,
              reference: { price: ref.price, atMs: Date.parse(ref.at), pollId: ref.pollId },
              points: points.map((q) => ({ id: q.poll, atMs: q.t, ord: q.s, price: q.p })),
              throughMs: through.getTime(),
            })
          : view.milestones,
    };
  }

  /**
   * The window's whole minutes of the contract's traded-price candles, as read so far (the sync
   * record), and their minute-level range against the Futures reference (docs § 13d).
   */
  private async candleView(
    contract: string,
    w: PathWindow,
    referencePrice: string | null,
    r: PathRow,
  ): Promise<Pick<FuturesPathView, 'candles' | 'minuteRange' | 'candleReason'>> {
    const through = candleReadThrough(
      r.c_through && r.c_from
        ? { fromMs: r.c_from.getTime(), untilMs: r.c_through.getTime() }
        : null,
      w.startMs,
    );
    if (through === null)
      return {
        candles: null,
        minuteRange: null,
        candleReason: r.c_error === 'UNSUPPORTED' ? 'UNSUPPORTED' : 'NOT_READ_YET',
      };
    const first = ceilMin(w.startMs);
    const until = Math.max(first, Math.min(floorMin(w.endMs), floorMin(through)));
    const bars = await this.futuresCandles.load(contract, first, until);
    const range = minuteRange({ window: w, referencePrice, bars, throughMs: through });
    return {
      candles: candleColumns(bars, range.firstMinuteMs, range.throughMs),
      minuteRange: { ...range, source: CANDLE_SOURCE, priceType: CANDLE_PRICE_TYPE },
      candleReason: r.c_error === 'UNSUPPORTED' ? 'UNSUPPORTED' : null,
    };
  }
}

/** Every eligible Futures observation of a view as points (absolute receipt and send times). */
export function futuresPointsOf(v: PricePathView): Array<Omit<QuotePoint, 'poll'>> {
  const c = v.futures.points;
  if (!c || !v.window) return [];
  const start = Date.parse(v.window.start);
  const src = { P: 'PUBLICATION', R: 'RETRY', T: 'TICK' } as const;
  return c.t.map((t, i) => ({
    t: start + t,
    s: start + t - c.lag[i]!,
    p: c.p[i]!,
    src: src[c.src[i] as keyof typeof src] ?? 'TICK',
  }));
}
