import { Inject, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource, EntityManager } from 'typeorm';

import { redact } from '../../common/security/redact.js';
import { D, type DValue } from '../../common/utils/decimal.js';

import { csvLine } from '../lbank-observation/candle-store.service.js';
import type { FuturesBar } from '../lbank-observation/futures-candle.js';
import type { TradeRow } from '../lbank-observation/kline.js';
import type { LbankMarketSource } from '../lbank-observation/lbank-market.source.js';
import type { Bar, MinuteCheck, Trade } from '../lbank-observation/observation-rules.js';
import {
  TRADES_MAX_PAGES_PER_MINUTE,
  TRADES_PAGE_SIZE,
  type TradeCheckStatus,
} from '../lbank-observation/observation.constants.js';

import {
  DAY_MS,
  archiveHolds,
  decodeFuturesDay,
  decodeSpotDay,
  encodeFuturesDay,
  encodeSpotDay,
  futuresCsvLine,
  mergeBars,
} from './backfill-archive.js';
import { BACKFILL_SOURCE } from './backfill-source.js';
import { MINUTE_MS } from './backfill.constants.js';

const iso = (ms: number) => new Date(ms).toISOString();
const msOf = (col: string) => `(extract(epoch FROM ${col}) * 1000)::bigint::text`;

export interface BfMinuteCheckReport {
  check: MinuteCheck;
  requests: number;
  outsideCandle: number;
}

/**
 * Storage of the backfill's own LBank data (`lbank_bf_*`, M032): candles and verified trades, written
 * once (immutable) and never mixed with the live tables. The trade check of one minute is the live
 * method (TradeStoreService.checkMinute: `trades.do` returns trades strictly after `time`, so a minute
 * m is read from m − 1 and each next page from the last trade's time − 1, de-duplicated by id; a
 * complete list whose quantity reaches the candle's volume is VERIFIED), here on the backfill tables.
 */
@Injectable()
export class BackfillStoreService {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    @Inject(BACKFILL_SOURCE) private readonly source: LbankMarketSource,
  ) {}

  async insertSpotBars(symbol: string, bars: readonly Bar[], at: Date): Promise<number> {
    let n = 0;
    for (let i = 0; i < bars.length; i += 1000) {
      const chunk = bars.slice(i, i + 1000);
      const params: unknown[] = [];
      const rows = chunk.map((b) => {
        params.push(
          symbol,
          new Date(b.openMs),
          b.open.toFixed(),
          b.high.toFixed(),
          b.low.toFixed(),
        );
        params.push(b.close.toFixed(), b.volume.toFixed(), at);
        const k = params.length - 8;
        return `($${k + 1}, $${k + 2}, $${k + 3}, $${k + 4}, $${k + 5}, $${k + 6}, $${k + 7}, $${k + 8})`;
      });
      const r = (await this.db.query(
        `INSERT INTO lbank_bf_spot_candle (pair_symbol, open_time, open, high, low, close, volume, fetched_at)
         VALUES ${rows.join(', ')} ON CONFLICT DO NOTHING RETURNING 1`,
        params,
      )) as unknown[];
      n += r.length;
    }
    return n;
  }

  async insertFuturesBars(
    contract: string,
    bars: readonly FuturesBar[],
    at: Date,
  ): Promise<number> {
    let n = 0;
    for (let i = 0; i < bars.length; i += 1000) {
      const chunk = bars.slice(i, i + 1000);
      const params: unknown[] = [];
      const rows = chunk.map((b) => {
        params.push(
          contract,
          new Date(b.openMs),
          b.open.toFixed(),
          b.high.toFixed(),
          b.low.toFixed(),
        );
        params.push(b.close.toFixed(), b.qty.toFixed(), b.amount.toFixed(), at);
        const k = params.length - 9;
        return `($${k + 1}, $${k + 2}, 'MARKET', $${k + 3}, $${k + 4}, $${k + 5}, $${k + 6}, $${k + 7}, $${k + 8}, $${k + 9})`;
      });
      const r = (await this.db.query(
        `INSERT INTO lbank_bf_futures_candle (contract, open_time, price_type, open, high, low, close, qty, amount, fetched_at)
         VALUES ${rows.join(', ')} ON CONFLICT DO NOTHING RETURNING 1`,
        params,
      )) as unknown[];
      n += r.length;
    }
    return n;
  }

  /** Stored Spot bars of a pair in [fromMs, toMs), ascending: day archives and raw rows. */
  async spotBars(symbol: string, fromMs: number, toMs: number): Promise<Bar[]> {
    if (toMs <= fromMs) return [];
    const [raw, archives] = await Promise.all([
      this.rawSpotBars(symbol, fromMs, toMs),
      this.archives('lbank_bf_spot_candle_archive', 'pair_symbol', symbol, fromMs, toMs),
    ]);
    if (!archives.length) return raw;
    return mergeBars(archives.flatMap(decodeSpotDay), raw, fromMs, toMs);
  }

  /** Stored Futures bars of a contract in [fromMs, toMs), ascending: day archives and raw rows. */
  async futuresBars(contract: string, fromMs: number, toMs: number): Promise<FuturesBar[]> {
    if (toMs <= fromMs) return [];
    const [raw, archives] = await Promise.all([
      this.rawFuturesBars(contract, fromMs, toMs),
      this.archives('lbank_bf_futures_candle_archive', 'contract', contract, fromMs, toMs),
    ]);
    if (!archives.length) return raw;
    return mergeBars(archives.flatMap(decodeFuturesDay), raw, fromMs, toMs);
  }

  private async archives(
    table: string,
    col: string,
    key: string,
    fromMs: number,
    toMs: number,
  ): Promise<Array<{ content: Buffer; contentSha256: string; encoding: string }>> {
    return (await this.db.query(
      `SELECT content, content_sha256 AS "contentSha256", encoding FROM ${table}
        WHERE ${col} = $1 AND last_minute >= $2 AND first_minute < $3 ORDER BY utc_date`,
      [key, new Date(fromMs), new Date(toMs)],
    )) as Array<{ content: Buffer; contentSha256: string; encoding: string }>;
  }

  /**
   * Moves a finished series' raw candles into day archives, one UTC day per transaction: the archive
   * is written (or the existing one kept), read back and checked to hold every raw row with the same
   * digits, and only then are that day's raw rows deleted. A day that does not check out stays raw.
   * Stops at the deadline; returns the days archived and raw rows deleted.
   */
  async archiveSeries(
    venue: 'spot' | 'futures',
    key: string,
    deadline: number,
    at: Date,
    throughMs: number = Number.POSITIVE_INFINITY,
  ): Promise<{ days: number; deleted: number; mismatched: string[]; finished: boolean }> {
    const spot = venue === 'spot';
    const raw = spot ? 'lbank_bf_spot_candle' : 'lbank_bf_futures_candle';
    const archive = spot ? 'lbank_bf_spot_candle_archive' : 'lbank_bf_futures_candle_archive';
    const col = spot ? 'pair_symbol' : 'contract';
    // Only whole UTC days the series is synced past (`throughMs`, exclusive), and never a day that
    // already has its archive: a series that keeps following the present must not seal today early.
    // Rows of a day archived before this rule (a partial day) stay raw; readers merge both.
    const dayEnd = Number.isFinite(throughMs)
      ? new Date(Math.floor(throughMs / DAY_MS) * DAY_MS)
      : null;
    const days = (await this.db.query(
      `SELECT DISTINCT to_char(c.open_time AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS d FROM ${raw} c
        WHERE c.${col} = $1 ${dayEnd ? 'AND c.open_time < $2' : ''}
          AND NOT EXISTS (SELECT 1 FROM ${archive} a WHERE a.${col} = c.${col}
                             AND a.utc_date = (c.open_time AT TIME ZONE 'UTC')::date)
        ORDER BY 1`,
      dayEnd ? [key, dayEnd] : [key],
    )) as Array<{ d: string }>;
    let archived = 0;
    let deleted = 0;
    const mismatched: string[] = [];
    for (const { d } of days) {
      if (Date.now() >= deadline) return { days: archived, deleted, mismatched, finished: false };
      const from = Date.parse(`${d}T00:00:00Z`);
      await this.db.transaction(async (m) => {
        const bars = spot
          ? await this.rawSpotBars(key, from, from + DAY_MS, m)
          : await this.rawFuturesBars(key, from, from + DAY_MS, m);
        if (!bars.length) return;
        const enc = spot ? encodeSpotDay(bars as Bar[]) : encodeFuturesDay(bars as FuturesBar[]);
        await m.query(
          `INSERT INTO ${archive} (${col}, utc_date, first_minute, last_minute, bars, traded_bars, encoding,
                                   content, content_sha256, raw_bytes, archived_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) ON CONFLICT DO NOTHING`,
          [
            key,
            enc.utcDate,
            enc.firstMinute,
            enc.lastMinute,
            enc.bars,
            enc.tradedBars,
            enc.encoding,
            enc.content,
            enc.contentSha256,
            enc.rawBytes,
            at,
          ],
        );
        const [stored] = (await m.query(
          `SELECT content, content_sha256 AS "contentSha256", encoding FROM ${archive}
            WHERE ${col} = $1 AND utc_date = $2`,
          [key, d],
        )) as Array<{ content: Buffer; contentSha256: string; encoding: string }>;
        const holds = spot
          ? archiveHolds(decodeSpotDay(stored!), bars as Bar[], csvLine)
          : archiveHolds(decodeFuturesDay(stored!), bars as FuturesBar[], futuresCsvLine);
        if (!holds) {
          mismatched.push(`${key} ${d}`);
          return;
        }
        const [, n] = (await m.query(
          `DELETE FROM ${raw} WHERE ${col} = $1 AND open_time >= $2 AND open_time < $3`,
          [key, new Date(from), new Date(from + DAY_MS)],
        )) as [unknown, number];
        archived++;
        deleted += n;
      });
    }
    return { days: archived, deleted, mismatched, finished: true };
  }

  /** Raw Spot rows of a pair in [fromMs, toMs), ascending. */
  private async rawSpotBars(
    symbol: string,
    fromMs: number,
    toMs: number,
    q: Pick<EntityManager, 'query'> = this.db,
  ): Promise<Bar[]> {
    if (toMs <= fromMs) return [];
    const rows = (await q.query(
      `SELECT ${msOf('open_time')} AS ms, open::text AS o, high::text AS h, low::text AS l,
              close::text AS c, volume::text AS v
         FROM lbank_bf_spot_candle WHERE pair_symbol = $1 AND open_time >= $2 AND open_time < $3
        ORDER BY open_time`,
      [symbol, new Date(fromMs), new Date(toMs)],
    )) as Array<{ ms: string; o: string; h: string; l: string; c: string; v: string }>;
    return rows.map((r) => ({
      openMs: Number(r.ms),
      open: new D(r.o),
      high: new D(r.h),
      low: new D(r.l),
      close: new D(r.c),
      volume: new D(r.v),
    }));
  }

  private async rawFuturesBars(
    contract: string,
    fromMs: number,
    toMs: number,
    q: Pick<EntityManager, 'query'> = this.db,
  ): Promise<FuturesBar[]> {
    if (toMs <= fromMs) return [];
    const rows = (await q.query(
      `SELECT ${msOf('open_time')} AS ms, open::text AS o, high::text AS h, low::text AS l,
              close::text AS c, qty::text AS q, amount::text AS a
         FROM lbank_bf_futures_candle WHERE contract = $1 AND open_time >= $2 AND open_time < $3
        ORDER BY open_time`,
      [contract, new Date(fromMs), new Date(toMs)],
    )) as Array<{ ms: string; o: string; h: string; l: string; c: string; q: string; a: string }>;
    return rows.map((r) => ({
      openMs: Number(r.ms),
      open: new D(r.o),
      high: new D(r.h),
      low: new D(r.l),
      close: new D(r.c),
      qty: new D(r.q),
      amount: new D(r.a),
    }));
  }

  /** Stored trade checks of a pair's minutes in [fromMs, toMs), with the trades of verified ones. */
  async loadChecks(
    symbol: string,
    fromMs: number,
    toMs: number,
  ): Promise<Map<number, MinuteCheck>> {
    const out = new Map<number, MinuteCheck>();
    if (toMs <= fromMs) return out;
    const rows = (await this.db.query(
      `SELECT ${msOf('minute_at')} AS ms, status, trade_count, qty_sum::text AS qty_sum,
              candle_volume::text AS candle_volume, attempts, error, checked_at
         FROM lbank_bf_trade_minute WHERE pair_symbol = $1 AND minute_at >= $2 AND minute_at < $3`,
      [symbol, new Date(fromMs), new Date(toMs)],
    )) as Array<{
      ms: string;
      status: TradeCheckStatus;
      trade_count: number | null;
      qty_sum: string | null;
      candle_volume: string | null;
      attempts: number;
      error: string | null;
      checked_at: Date | null;
    }>;
    for (const r of rows)
      out.set(Number(r.ms), {
        minuteMs: Number(r.ms),
        status: r.status,
        trades: [],
        tradeCount: r.trade_count,
        qtySum: r.qty_sum === null ? null : new D(r.qty_sum),
        candleVolume: r.candle_volume === null ? null : new D(r.candle_volume),
        attempts: r.attempts,
        error: r.error,
        checkedAtMs: r.checked_at ? new Date(r.checked_at).getTime() : null,
      });
    const verified = [...out.values()].filter((c) => c.status === 'VERIFIED');
    if (!verified.length) return out;
    const trades = (await this.db.query(
      `SELECT trade_id, ${msOf('traded_at')} AS ms, ms_ord, price::text AS price, qty::text AS qty,
              is_buyer_maker
         FROM lbank_bf_spot_trade t
        WHERE t.pair_symbol = $1 AND t.traded_at >= $2 AND t.traded_at < $3
          AND EXISTS (SELECT 1 FROM lbank_bf_trade_minute c
                       WHERE c.pair_symbol = t.pair_symbol AND c.status = 'VERIFIED'
                         AND c.minute_at = date_trunc('minute', t.traded_at))
        ORDER BY t.traded_at, t.ms_ord`,
      [symbol, new Date(fromMs), new Date(toMs)],
    )) as Array<{
      trade_id: string;
      ms: string;
      ms_ord: number;
      price: string;
      qty: string;
      is_buyer_maker: boolean | null;
    }>;
    const byMinute = new Map<number, Trade[]>();
    for (const t of trades) {
      const ms = Number(t.ms);
      const minute = Math.floor(ms / MINUTE_MS) * MINUTE_MS;
      const list = byMinute.get(minute) ?? [];
      list.push({
        id: t.trade_id,
        timeMs: ms,
        ord: t.ms_ord,
        price: new D(t.price),
        qty: new D(t.qty),
        buyerMaker: t.is_buyer_maker,
      });
      byMinute.set(minute, list);
    }
    for (const c of verified) out.set(c.minuteMs, { ...c, trades: byMinute.get(c.minuteMs) ?? [] });
    return out;
  }

  /** The last trade of every verified minute in [fromMs, toMs) (the Spot line's price there). */
  async lastVerified(symbol: string, fromMs: number, toMs: number) {
    const out = new Map<number, { timeMs: number; price: string }>();
    if (toMs <= fromMs) return out;
    const rows = (await this.db.query(
      `SELECT DISTINCT ON (c.minute_at) ${msOf('c.minute_at')} AS minute, ${msOf('t.traded_at')} AS ms,
              t.price::text AS price
         FROM lbank_bf_trade_minute c
         JOIN lbank_bf_spot_trade t
           ON t.pair_symbol = c.pair_symbol AND t.traded_at >= c.minute_at
          AND t.traded_at < c.minute_at + interval '1 minute'
        WHERE c.pair_symbol = $1 AND c.status = 'VERIFIED' AND c.minute_at >= $2 AND c.minute_at < $3
        ORDER BY c.minute_at, t.traded_at DESC, t.ms_ord DESC`,
      [symbol, new Date(fromMs), new Date(toMs)],
    )) as Array<{ minute: string; ms: string; price: string }>;
    for (const x of rows)
      out.set(Number(x.minute), { timeMs: Number(x.ms), price: new D(x.price).toFixed() });
    return out;
  }

  /** Read and check the trades of the closed, traded minute `bar` (the live method, own tables). */
  async checkMinute(symbol: string, bar: Bar): Promise<BfMinuteCheckReport> {
    const m = bar.openMs;
    const end = m + MINUTE_MS;
    const seen = new Set<string>();
    const inMinute: TradeRow[] = [];
    const hashes: string[] = [];
    const notes: string[] = [];
    let after = m - 1;
    let pages = 0;
    let requests = 0;
    let failed: { status: TradeCheckStatus; error: string } | null = null;
    for (;;) {
      if (pages >= TRADES_MAX_PAGES_PER_MINUTE) {
        failed = { status: 'PAGING_INCOMPLETE', error: `page cap ${TRADES_MAX_PAGES_PER_MINUTE}` };
        break;
      }
      let r;
      try {
        requests++;
        r = (await this.source.trades(symbol, after, TRADES_PAGE_SIZE)).response;
      } catch (err) {
        failed = { status: 'FETCH_FAILED', error: redact(err).slice(0, 300) };
        break;
      }
      pages++;
      hashes.push(r.responseSha256);
      if (r.kind === 'unsupported') {
        failed = { status: 'PAIR_UNSUPPORTED', error: `${r.code} ${r.message}` };
        break;
      }
      if (r.kind === 'error') {
        failed = { status: 'FETCH_FAILED', error: `${r.code ?? 'no code'} ${r.message}` };
        break;
      }
      if (r.invalid.length) notes.push(`${r.invalid.length} invalid rows dropped`);
      if (r.unordered) notes.push('rows out of time order (sorted)');
      const rows = r.unordered ? [...r.rows].sort((a, b) => a.timeMs - b.timeMs) : r.rows;
      let fresh = 0;
      for (const t of rows) {
        if (t.timeMs <= after) notes.push(`row at ${iso(t.timeMs)} not after the requested time`);
        if (seen.has(t.id)) continue;
        seen.add(t.id);
        fresh++;
        if (t.timeMs >= m && t.timeMs < end) inMinute.push(t);
      }
      if (r.rowCount < TRADES_PAGE_SIZE) break;
      const last = rows.at(-1);
      if (!last) {
        failed = { status: 'PAGING_INCOMPLETE', error: 'a full page without a readable row' };
        break;
      }
      if (last.timeMs >= end) break;
      if (!fresh) {
        failed = {
          status: 'PAGING_INCOMPLETE',
          error: `more than ${TRADES_PAGE_SIZE} trades at ${iso(last.timeMs)}: one millisecond cannot be paged past`,
        };
        break;
      }
      after = last.timeMs - 1;
    }

    const trades: Trade[] = [];
    const perMs = new Map<number, number>();
    for (const t of [...inMinute].sort((a, b) => a.timeMs - b.timeMs)) {
      const ord = perMs.get(t.timeMs) ?? 0;
      perMs.set(t.timeMs, ord + 1);
      trades.push({ ...t, ord });
    }
    const qtySum = trades.reduce<DValue>((s, t) => s.plus(t.qty), new D(0));
    const outsideCandle = trades.filter((t) => t.price.gt(bar.high) || t.price.lt(bar.low)).length;
    if (outsideCandle) notes.push(`${outsideCandle} trades outside the candle's [Low, High]`);
    let status: TradeCheckStatus;
    let error: string | null;
    if (failed) ({ status, error } = failed);
    else if (qtySum.gte(bar.volume)) {
      status = 'VERIFIED';
      error = null;
    } else {
      status = 'TRADES_BELOW_CANDLE';
      error = `trade quantity ${qtySum.toFixed()} < candle volume ${bar.volume.toFixed()}`;
    }
    if (notes.length) error = [error, ...new Set(notes)].filter(Boolean).join('; ').slice(0, 500);
    const verified = status === 'VERIFIED';
    const checkedAt = new Date();
    await this.db.transaction(async (q) => {
      if (verified)
        for (let i = 0; i < trades.length; i += 500) {
          const chunk = trades.slice(i, i + 500);
          const params: unknown[] = [];
          const rows = chunk.map((t) => {
            params.push(
              symbol,
              t.id,
              new Date(t.timeMs),
              t.ord,
              t.price.toFixed(),
              t.qty.toFixed(),
            );
            params.push(t.buyerMaker, checkedAt);
            const k = params.length - 8;
            return `($${k + 1}, $${k + 2}, $${k + 3}, $${k + 4}, $${k + 5}, $${k + 6}, $${k + 7}, $${k + 8})`;
          });
          await q.query(
            `INSERT INTO lbank_bf_spot_trade (pair_symbol, trade_id, traded_at, ms_ord, price, qty, is_buyer_maker, fetched_at)
             VALUES ${rows.join(', ')} ON CONFLICT DO NOTHING`,
            params,
          );
        }
      await q.query(
        `INSERT INTO lbank_bf_trade_minute
           (pair_symbol, minute_at, status, trade_count, qty_sum, candle_volume, candle_surplus, pages,
            attempts, responses_sha256, error, first_checked_at, checked_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, $9, $10, $11, $11)
         ON CONFLICT (pair_symbol, minute_at) DO UPDATE SET
           status = EXCLUDED.status, trade_count = EXCLUDED.trade_count, qty_sum = EXCLUDED.qty_sum,
           candle_volume = EXCLUDED.candle_volume, candle_surplus = EXCLUDED.candle_surplus,
           pages = EXCLUDED.pages, attempts = lbank_bf_trade_minute.attempts + 1,
           responses_sha256 = EXCLUDED.responses_sha256, error = EXCLUDED.error,
           checked_at = EXCLUDED.checked_at
         WHERE lbank_bf_trade_minute.status <> 'VERIFIED'`,
        [
          symbol,
          new Date(m),
          status,
          failed ? null : trades.length,
          failed ? null : qtySum.toFixed(),
          bar.volume.toFixed(),
          verified ? qtySum.minus(bar.volume).toFixed() : null,
          pages,
          hashes,
          error,
          checkedAt,
        ],
      );
    });
    const [{ attempts } = { attempts: 1 }] = (await this.db.query(
      `SELECT attempts FROM lbank_bf_trade_minute WHERE pair_symbol = $1 AND minute_at = $2`,
      [symbol, new Date(m)],
    )) as Array<{ attempts: number }>;
    return {
      check: {
        minuteMs: m,
        status,
        trades: verified ? trades : [],
        tradeCount: failed ? null : trades.length,
        qtySum: failed ? null : qtySum,
        candleVolume: bar.volume,
        attempts,
        error,
        checkedAtMs: checkedAt.getTime(),
      },
      requests,
      outsideCandle,
    };
  }
}
