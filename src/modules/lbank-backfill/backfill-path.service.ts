import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';

import { D } from '../../common/utils/decimal.js';

import {
  CANDLE_PRICE_TYPE,
  CANDLE_SOURCE,
  minuteRange,
} from '../lbank-observation/futures-candle.js';
import { FUTURES_TERMINAL } from '../lbank-observation/futures-rules.js';
import {
  type MilestoneView,
  spotMilestones,
  unavailable,
} from '../lbank-observation/milestones.js';
import type { Bar } from '../lbank-observation/observation-rules.js';
import type { ObservationStatus } from '../lbank-observation/observation.constants.js';
import {
  type PathWindow,
  candleColumns,
  lineAnchor,
  spotGaps,
  spotLine,
} from '../lbank-observation/price-path.js';
import {
  type FuturesPathView,
  type PricePathView,
  SPOT_PATH_REASON,
  type SpotPathView,
} from '../lbank-observation/price-path.service.js';
import { type TimeToHigh, timeToHigh } from '../lbank-observation/time-to-high.js';

import { type OhlcvColumns, backfillPathSig, ohlcvColumns, preRange } from './backfill-rules.js';
import { BackfillStoreService } from './backfill-store.service.js';
import {
  BACKFILL_COHORT,
  BACKFILL_FUTURES_METHOD,
  BACKFILL_FUTURES_RULES_VERSION,
  BACKFILL_LABEL,
  MINUTE_MS,
} from './backfill.constants.js';

/** The 7 days of 1-minute candles before a window start, per venue, from the backfill's own tables. */
export interface PreBlock {
  /** [startMinute − 7 d, startMinute): the minute containing the start is `startMinute` below. */
  from: string;
  to: string;
  spot: PreVenue;
  futures: PreVenue;
}

export interface PreVenue {
  /** Pair (Spot) or contract (Futures); null without one. */
  key: string | null;
  /** Null without a key, or when its candles were never downloaded. */
  candles: OhlcvColumns | null;
  /** The candle of the minute containing the window start (its open is the price before t = 0). */
  startMinute: {
    at: string;
    open: string;
    high: string;
    low: string;
    close: string;
    volume: string;
  } | null;
  /** How far the downloaded candles of this key reach: [from, through). */
  coverage: { from: string; through: string | null } | null;
  /** Set when the 7 days are not all covered by downloaded data. */
  note: string | null;
}

/** A minute-level time to the candle holding the extreme (never a second or a response receipt). */
export type CandleMinuteTime = Omit<TimeToHigh, 'basis'> & { basis: 'FUTURES_CANDLE_MINUTE' };

export type BackfillFuturesPathView = Omit<
  FuturesPathView,
  'method' | 'timeToHigh' | 'timeToLow'
> & {
  method: typeof BACKFILL_FUTURES_METHOD;
  timeToHigh: CandleMinuteTime;
  timeToLow: CandleMinuteTime;
  reconstructedReference: { price: string; at: string; method: string } | null;
};

export type BackfillPathView = Omit<PricePathView, 'futures'> & {
  futures: BackfillFuturesPathView;
  reconstructedReference: { price: string; at: string; method: string } | null;
  pre: PreBlock | null;
  backfill: true;
  cohort: string;
  label: string;
  forwardEventId: string;
};

interface Row {
  id: string;
  forward_event_id: string;
  status: ObservationStatus;
  rules_version: string;
  built_at: Date;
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
  spot_unsupported: Date | null;
  f_id: string | null;
  f_status: string | null;
  f_mapping_status: string | null;
  f_contract: string | null;
  f_ref_price: string | null;
  f_ref_at: Date | null;
  f_ref_method: string | null;
  f_highest_price: string | null;
  f_highest_at: Date | null;
  f_highest_pct: string | null;
  f_lowest_price: string | null;
  f_lowest_at: Date | null;
  f_lowest_pct: string | null;
  f_through: Date | null;
  f_built_at: Date | null;
  f_unsupported: Date | null;
}

const ROW_SQL = `
  SELECT o.id, o.forward_event_id, o.status::text AS status, o.rules_version, o.built_at, o.pair_symbol,
         o.observation_start, o.observation_end, o.data_through, o.gaps,
         o.minutes_present, o.minutes_traded, o.minutes_missing,
         o.reference_status::text AS reference_status, o.reference_trade_id, o.reference_at,
         o.reference_price::text AS reference_price, o.reference_delayed,
         o.highest_trade_id, o.highest_at, o.highest_price::text AS highest_price,
         o.highest_return_pct::text AS highest_pct,
         o.lowest_trade_id, o.lowest_at, o.lowest_price::text AS lowest_price,
         o.lowest_return_pct::text AS lowest_pct,
         o.extremes_order::text AS extremes_order, o.extremes_proven,
         ss.unsupported_at AS spot_unsupported,
         f.id AS f_id, f.status::text AS f_status, f.mapping_status::text AS f_mapping_status,
         f.contract AS f_contract, f.reconstructed_reference_price::text AS f_ref_price,
         f.reconstructed_reference_at AS f_ref_at, f.reconstructed_reference_method AS f_ref_method,
         f.highest_price::text AS f_highest_price, f.highest_minute_at AS f_highest_at,
         f.highest_return_pct::text AS f_highest_pct, f.lowest_price::text AS f_lowest_price,
         f.lowest_minute_at AS f_lowest_at, f.lowest_return_pct::text AS f_lowest_pct,
         f.candles_through AS f_through, f.built_at AS f_built_at, fs.unsupported_at AS f_unsupported
    FROM lbank_bf_observation o
    LEFT JOIN lbank_bf_spot_series ss ON ss.pair_symbol = o.pair_symbol
    LEFT JOIN lbank_bf_futures_observation f ON f.observation_id = o.id
    LEFT JOIN lbank_bf_futures_series fs ON fs.contract = f.contract
   WHERE o.id::text = $1 OR o.forward_event_id::text = $1
   LIMIT 1`;

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const plain = (v: string | null) => (v === null ? null : new D(v).toFixed());
const floorMin = (ms: number) => Math.floor(ms / MINUTE_MS) * MINUTE_MS;
const ceilMin = (ms: number) => Math.ceil(ms / MINUTE_MS) * MINUTE_MS;
const msOf = (col: string) => `(extract(epoch FROM ${col}) * 1000)::bigint::text`;

/**
 * Read-only price paths of the backfilled observations (cohort `legacy-2026-11`) in the live `/path`
 * shape, drawn from the backfill's own tables only: the Spot minute line (verified trades, else candle
 * close) and the Futures 1-minute MARKET candles of the window, plus the 7 days of candles before the
 * start (`pre`) and the reconstructed Futures reference. Futures observed quotes do not exist for
 * these events (`points` is empty). Also the `pre` block of a current (live) observation, read from
 * the same backfill candles. Writes nothing.
 */
@Injectable()
export class BackfillPathService {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly store: BackfillStoreService,
  ) {}

  async path(id: string, now: Date = new Date()): Promise<BackfillPathView | null> {
    const [r] = (await this.db.query(ROW_SQL, [id])) as Row[];
    if (!r) return null;
    const w: PathWindow | null =
      r.observation_start && r.observation_end
        ? { startMs: r.observation_start.getTime(), endMs: r.observation_end.getTime() }
        : null;
    const nowMs = now.getTime();
    const windowOpen = !!w && nowMs < w.endMs;
    const spot = await this.spot(r, w);
    const futures = await this.futures(r, w);
    let available: PricePathView['available'] = null;
    if (w) {
      const through = Math.max(
        w.startMs,
        r.data_through?.getTime() ?? w.startMs,
        r.f_through?.getTime() ?? w.startMs,
      );
      const to = windowOpen ? Math.min(w.endMs, through) : w.endMs;
      available = { from: new Date(w.startMs).toISOString(), to: new Date(to).toISOString() };
    }
    return {
      observationId: r.id,
      sig: backfillPathSig(r.id, r.built_at.getTime(), r.f_built_at?.getTime() ?? null),
      delta: null,
      now: now.toISOString(),
      window: w
        ? { start: new Date(w.startMs).toISOString(), end: new Date(w.endMs).toISOString() }
        : null,
      windowOpen,
      available,
      spot,
      futures,
      reconstructedReference: futures.reconstructedReference,
      pre: w ? await this.pre(w.startMs, r.pair_symbol, r.f_contract) : null,
      backfill: true,
      cohort: BACKFILL_COHORT,
      label: BACKFILL_LABEL,
      forwardEventId: r.forward_event_id,
    };
  }

  /**
   * The `pre` block of a current (live) observation: its own pair and contract, 7 days before its
   * window start, from the backfill's one-time download (never the live tables). Null for an unknown id;
   * a window start not proven yet gives `pre: null`.
   */
  async currentPre(
    id: string,
    providerId: string,
  ): Promise<{
    observationId: string;
    window: { start: string; end: string } | null;
    pre: PreBlock | null;
    label: string;
  } | null> {
    const [r] = (await this.db.query(
      `SELECT o.id, o.observation_start, o.observation_end, o.pair_symbol, f.contract
         FROM lbank_observation o LEFT JOIN lbank_futures_observation f ON f.observation_id = o.id
        WHERE o.id::text = $1 AND o.provider_id = $2`,
      [id, providerId],
    )) as Array<{
      id: string;
      observation_start: Date | null;
      observation_end: Date | null;
      pair_symbol: string | null;
      contract: string | null;
    }>;
    if (!r) return null;
    return {
      observationId: r.id,
      window:
        r.observation_start && r.observation_end
          ? { start: r.observation_start.toISOString(), end: r.observation_end.toISOString() }
          : null,
      pre: r.observation_start
        ? await this.pre(r.observation_start.getTime(), r.pair_symbol, r.contract)
        : null,
      label: BACKFILL_LABEL,
    };
  }

  async pre(startMs: number, pair: string | null, contract: string | null): Promise<PreBlock> {
    const p = preRange(startMs);
    const [spot, futures] = await Promise.all([
      this.preVenue('spot', pair, p),
      this.preVenue('futures', contract, p),
    ]);
    return {
      from: new Date(p.fromMs).toISOString(),
      to: new Date(p.toMs).toISOString(),
      spot,
      futures,
    };
  }

  private async preVenue(
    venue: 'spot' | 'futures',
    key: string | null,
    p: { fromMs: number; toMs: number; startMinuteMs: number },
  ): Promise<PreVenue> {
    if (!key) return { key, candles: null, startMinute: null, coverage: null, note: 'NO_KEY' };
    const [table, col] =
      venue === 'spot'
        ? ['lbank_bf_spot_series', 'pair_symbol']
        : ['lbank_bf_futures_series', 'contract'];
    const [s] = (await this.db.query(
      `SELECT ${msOf('from_minute')} AS f, ${msOf('synced_until')} AS u, unsupported_at
         FROM ${table} WHERE ${col} = $1`,
      [key],
    )) as Array<{ f: string; u: string | null; unsupported_at: Date | null }>;
    if (!s)
      return { key, candles: null, startMinute: null, coverage: null, note: 'NOT_DOWNLOADED' };
    const fromMs = Number(s.f);
    const untilMs = s.u === null ? null : Number(s.u);
    const coverage = {
      from: new Date(fromMs).toISOString(),
      through: untilMs === null ? null : new Date(untilMs).toISOString(),
    };
    const bars =
      venue === 'spot'
        ? await this.store.spotBars(key, p.fromMs, p.startMinuteMs + MINUTE_MS)
        : (await this.store.futuresBars(key, p.fromMs, p.startMinuteMs + MINUTE_MS)).map((b) => ({
            ...b,
            volume: b.qty,
          }));
    const before = bars.filter((b) => b.openMs < p.toMs);
    const sm = bars.find((b) => b.openMs === p.startMinuteMs) ?? null;
    const note = s.unsupported_at
      ? 'UNSUPPORTED'
      : fromMs > p.fromMs
        ? 'BEFORE_DOWNLOAD_START'
        : untilMs === null || untilMs < p.startMinuteMs + MINUTE_MS
          ? 'NOT_DOWNLOADED_THROUGH_START'
          : null;
    return {
      key,
      candles: ohlcvColumns(before, p.fromMs, p.toMs),
      startMinute: sm
        ? {
            at: new Date(sm.openMs).toISOString(),
            open: sm.open.toFixed(),
            high: sm.high.toFixed(),
            low: sm.low.toFixed(),
            close: sm.close.toFixed(),
            volume: sm.volume.toFixed(),
          }
        : null,
      coverage,
      note,
    };
  }

  private async spot(r: Row, w: PathWindow | null): Promise<SpotPathView> {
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
    const no = (reason: string) => ({
      ...view,
      reason,
      milestones: unavailable('SPOT_VERIFIED_TRADES', reason),
    });
    if (!w) return no(SPOT_PATH_REASON.startPending);
    if (!r.pair_symbol) return no(SPOT_PATH_REASON.noPair);
    const pair = r.pair_symbol;
    const throughMs = r.data_through?.getTime() ?? null;
    const startMinute = floorMin(w.startMs);
    const loadTo = throughMs === null ? startMinute : Math.min(throughMs, ceilMin(w.endMs));
    const bars = loadTo > startMinute ? await this.store.spotBars(pair, startMinute, loadTo) : [];
    const anchor = lineAnchor(w, ref ? Date.parse(ref.at) : null, bars);
    const lastVerified =
      anchor && throughMs !== null
        ? await this.store.lastVerified(
            pair,
            anchor.fromMinuteMs,
            Math.min(throughMs, floorMin(w.endMs)),
          )
        : new Map<number, { timeMs: number; price: string }>();
    const line = spotLine({ window: w, dataThroughMs: throughMs, anchor, bars, lastVerified });
    const available = !!ref || !!anchor;
    const storedGaps = (r.gaps ?? []).map((g) => ({
      from: Date.parse(g.from),
      to: Date.parse(g.to),
      state: g.state,
    }));
    const milestones =
      ref && throughMs !== null
        ? await this.spotMilestones(
            pair,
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
        : r.spot_unsupported && !bars.length
          ? SPOT_PATH_REASON.pairUnsupported
          : !bars.length
            ? SPOT_PATH_REASON.noData
            : SPOT_PATH_REASON.noTrade,
      drawFrom: anchor ? new Date(anchor.fromMinuteMs).toISOString() : null,
      drawBasis: anchor?.basis ?? null,
      line,
      gaps: spotGaps(line, storedGaps),
      milestones,
    };
  }

  /** The live Spot record milestones (docs § 8c), on the backfill's verified trades. */
  private async spotMilestones(
    pair: string,
    refTradeId: string,
    ref: { price: string; at: string },
    w: PathWindow,
    throughMs: number,
    bars: Bar[],
    storedGaps: Array<{ from: number; to: number; state: string }>,
  ): Promise<MilestoneView> {
    const refAt = new Date(ref.at);
    const until = new Date(Math.min(w.endMs, throughMs));
    const [o] = (await this.db.query(
      `SELECT ms_ord FROM lbank_bf_spot_trade WHERE pair_symbol = $1 AND trade_id = $2`,
      [pair, refTradeId],
    )) as Array<{ ms_ord: number }>;
    if (!o) return unavailable('SPOT_VERIFIED_TRADES', 'REFERENCE_TRADE_NOT_STORED');
    const trades = (await this.db.query(
      `WITH v AS (
         SELECT t.trade_id, t.traded_at, t.ms_ord, t.price
           FROM lbank_bf_spot_trade t
           JOIN lbank_bf_trade_minute c
             ON c.pair_symbol = t.pair_symbol AND c.minute_at = date_trunc('minute', t.traded_at)
            AND c.status = 'VERIFIED'
          WHERE t.pair_symbol = $1 AND (t.traded_at, t.ms_ord) > ($2::timestamptz, $3::int)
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
       SELECT trade_id AS id, ${msOf('traded_at')} AS ms, ms_ord, price::text AS price, n::int AS n
         FROM r
        WHERE price > greatest($5::numeric, coalesce(hi, $5::numeric))
           OR price < least($5::numeric, coalesce(lo, $5::numeric))
        ORDER BY traded_at, ms_ord`,
      [pair, refAt, o.ms_ord, until, ref.price],
    )) as Array<{ id: string; ms: string; ms_ord: number; price: string; n: number }>;
    const checks = (await this.db.query(
      `SELECT ${msOf('minute_at')} AS m, status::text AS status FROM lbank_bf_trade_minute
        WHERE pair_symbol = $1 AND minute_at >= $2 AND minute_at < $3`,
      [pair, new Date(floorMin(refAt.getTime())), until],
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

  private async futures(r: Row, w: PathWindow | null): Promise<BackfillFuturesPathView> {
    const startMs = w?.startMs ?? null;
    const reconstructed =
      r.f_ref_price && r.f_ref_at
        ? {
            price: plain(r.f_ref_price)!,
            at: r.f_ref_at.toISOString(),
            method: r.f_ref_method ?? '',
          }
        : null;
    // `highest` / `lowest` are exact-time observed quotes in this shape: none exist here. The
    // candle extremes are minute-level and are in `minuteRange` (drawn as 1-minute markers).
    const tth = (atMs: number | null, has: boolean): CandleMinuteTime => {
      const t = timeToHigh({
        basis: 'FUTURES_RESPONSE_RECEIVED',
        startMs,
        endMs: w?.endMs ?? null,
        referenceMs: reconstructed ? Date.parse(reconstructed.at) : null,
        hasHighest: has,
        highestMs: atMs,
        provisional: r.f_status !== 'CLOSED',
      });
      return { ...t, basis: 'FUTURES_CANDLE_MINUTE' };
    };
    const closed = !!r.f_status && (FUTURES_TERMINAL as readonly string[]).includes(r.f_status);
    const view: BackfillFuturesPathView = {
      available: false,
      reason: null,
      method: BACKFILL_FUTURES_METHOD,
      rulesVersion: r.f_status ? BACKFILL_FUTURES_RULES_VERSION : null,
      status: r.f_status,
      closed,
      contract: r.f_contract,
      observedThrough: null,
      reference: null,
      reconstructedReference: reconstructed,
      highest: null,
      lowest: null,
      timeToHigh: tth(r.f_highest_at?.getTime() ?? null, r.f_highest_price !== null),
      timeToLow: tth(r.f_lowest_at?.getTime() ?? null, r.f_lowest_price !== null),
      points: { t: [], lag: [], p: [], src: '' },
      gaps: [],
      candles: null,
      minuteRange: null,
      candleReason: null,
      milestones: unavailable('FUTURES_OBSERVED_QUOTES', 'CANDLE_BACKFILL'),
    };
    if (!r.f_status) return { ...view, reason: 'NO_FUTURES_ROW' };
    if (!w) return { ...view, reason: 'START_PENDING' };
    if (r.f_status === 'NO_CONTRACT' || r.f_mapping_status === 'NONE')
      return { ...view, reason: 'NO_CONTRACT' };
    if (r.f_status === 'MAPPING_AMBIGUOUS') return { ...view, reason: 'MAPPING_AMBIGUOUS' };
    if (r.f_status === 'MAPPING_UNKNOWN') return { ...view, reason: 'MAPPING_UNKNOWN' };
    if (!r.f_contract) return { ...view, reason: 'MAPPING_PENDING' };
    if (r.f_unsupported) return { ...view, reason: 'NO_OBSERVATION', candleReason: 'UNSUPPORTED' };
    if (!r.f_through)
      return { ...view, reason: 'NO_OBSERVATION_YET', candleReason: 'NOT_READ_YET' };
    const through = r.f_through.getTime();
    const first = ceilMin(w.startMs);
    const until = Math.max(first, Math.min(floorMin(w.endMs), floorMin(through)));
    const bars = await this.store.futuresBars(r.f_contract, first, until);
    const range = minuteRange({
      window: w,
      referencePrice: reconstructed?.price ?? null,
      bars,
      throughMs: through,
    });
    const candles = candleColumns(bars, range.firstMinuteMs, range.throughMs);
    const available = bars.length > 0;
    return {
      ...view,
      available,
      reason: available ? null : 'NO_OBSERVATION',
      candles,
      minuteRange: { ...range, source: CANDLE_SOURCE, priceType: CANDLE_PRICE_TYPE },
    };
  }
}
