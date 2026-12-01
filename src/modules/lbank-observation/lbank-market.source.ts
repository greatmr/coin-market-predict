import { createHash } from 'node:crypto';

import { D } from '../../common/utils/decimal.js';
import { type Clock, systemClock } from '../../common/utils/time.js';

import type { FixtureCmcMarket } from '../sources/fixture/fixture-cmc.js';
import type { PoliteHttpClient, RequestOptions } from '../sources/http/polite-client.js';
import type { ProviderInfo } from '../sources/source.types.js';
import { LBANK } from '../strategy/index.js';

import {
  type FuturesKlineResponse,
  V3_KLINE_MAX,
  V3_KLINE_TYPE,
  parseFuturesKlineResponse,
} from './futures-candle.js';
import {
  type BookLevel,
  type FuturesContract,
  type FuturesMarketRow,
  type KlineResponse,
  type SpotPriceRow,
  type TradesResponse,
  parseFuturesMarketData,
  parseFuturesOrderBook,
  parseFuturesResponses,
  parseKlineResponse,
  parsePairsResponse,
  parseSpotPrices,
  parseTradesResponse,
} from './kline.js';
import { lbankContractFromUrl, lbankSpotSymbolFromUrl } from './observation-rules.js';
import {
  KLINE_MAX_SIZE,
  LBANK_SPOT_PROVIDER,
  MINUTE_MS,
  PRICE_INTERVAL,
  TRADES_PAGE_SIZE,
} from './observation.constants.js';

/**
 * Where LBank Spot candles and LBank's own markets lists come from (docs/lbank-spot-observation.md
 * § 3): the official public REST API, or a synthetic fixture (offline default, labelled SYNTHETIC).
 * Read-only market data; no key, no account, no order endpoint.
 */
export interface LbankMarketSource {
  readonly id: string;
  readonly isLive: boolean;
  /** `GET /v2/kline.do?symbol&size&type=minute1&time` from `fromMs` (a whole UTC minute). */
  klines(symbol: string, fromMs: number, size: number): Promise<KlineFetch>;
  /**
   * `GET /v2/supplement/trades.do?symbol&size&time`: up to `size` (≤ 600) trades with time STRICTLY
   * AFTER `afterMs`, ascending. `afterMs` must not be in the future (LBank answers 10003).
   */
  trades(symbol: string, afterMs: number, size: number): Promise<TradesFetch>;
  /** `GET /v2/currencyPairs.do`. */
  spotPairs(): Promise<ListFetch<string>>;
  /**
   * Timing of the Spot candle and trade requests since the last call (then reset): how long they
   * waited in the shared client's queue before being sent, and when the first was sent and the last
   * answered. One Spot run at a time (lease), so the counts belong to the run that takes them.
   */
  takeSpotStats?(): SpotRequestStats;
  /** Futures contract list joined with 24 h volume (`/cfd/openApi/v1/pub/instrument` + `marketData`). */
  futuresContracts(): Promise<ListFetch<FuturesContract>>;
  /**
   * `GET /cfd/openApi/v1/pub/marketData?productGroup=SwapU`: one snapshot of every contract (the only
   * official Futures price source; no history). Used by the Futures sampled observation. `opts.lane`
   * is the request queue (publication requests are `immediate`, minute samples `prompt`).
   */
  futuresMarketData(opts?: RequestOptions): Promise<FuturesMarketFetch>;
  /** `GET /cfd/openApi/v1/pub/marketOrder?symbol&depth`: one contract's current book (context only). */
  futuresOrderBook(symbol: string, depth: number, opts?: RequestOptions): Promise<FuturesBookFetch>;
  /**
   * V3 `POST /api/v3/market/kline` (`category: linear`, `interval: 1m`, `type: market`, docs § 13d):
   * up to `limit` (≤ 1000) 1-minute bars of one contract's TRADED price, ENDING at the minute
   * `startTimeMs` (V3's own parameter name). Never mark or index bars. Null when no V3 client is set.
   */
  futuresCandles(contract: string, startTimeMs: number, limit: number): Promise<FuturesCandleFetch>;
  /**
   * `GET /v2/supplement/ticker/price.do`: every Spot pair's latest price in one request (no trade
   * time). Indicative context at publication only: never the Spot reference or a Spot return input.
   */
  spotPrices(opts?: RequestOptions): Promise<SpotPriceFetch>;
}

/** A failed attempt inside one request (it may have been retried by the HTTP client). */
export interface FailedAttempt {
  sentAt: Date | null;
  failedAt: Date;
  message: string;
}

/**
 * One request's timing: `requestStartedAt` = when the successful (or last) attempt was actually
 * sent; `fetchedAt` = when its response was received (or the request finally failed).
 */
interface RequestTiming {
  url: string;
  requestStartedAt: Date | null;
  fetchedAt: Date;
  failedAttempts: FailedAttempt[];
}

export type FuturesMarketFetch = RequestTiming &
  (
    | {
        ok: true;
        rows: FuturesMarketRow[];
        invalid: number;
        /** Every contract symbol in the response, also those whose row was invalid. */
        symbols?: string[];
        sha256: string;
        body: string;
      }
    | { ok: false; error: string }
  );

export type FuturesBookFetch = RequestTiming &
  (
    | { ok: true; bids: BookLevel[]; asks: BookLevel[]; sha256: string }
    | { ok: false; error: string }
  );

/** One V3 kline request: its request body, timing, and the parsed response (null on failure). */
export type FuturesCandleFetch = RequestTiming & {
  body: string;
  response: FuturesKlineResponse | null;
  error: string | null;
};

export type SpotPriceFetch = RequestTiming &
  (
    | {
        ok: true;
        rows: SpotPriceRow[];
        invalid: number;
        /** LBank's response time (`ts`): not a trade time. */
        serverAt: Date | null;
        sha256: string;
        body: string;
      }
    | { ok: false; error: string }
  );

export interface SpotRequestStats {
  requests: number;
  failed: number;
  /** Queue wait (asked → first attempt sent), the longest and the sum (ms). */
  queueWaitMsMax: number;
  queueWaitMsSum: number;
  firstSentAt: string | null;
  lastReceivedAt: string | null;
}

const emptySpotStats = (): SpotRequestStats => ({
  requests: 0,
  failed: 0,
  queueWaitMsMax: 0,
  queueWaitMsSum: 0,
  firstSentAt: null,
  lastReceivedAt: null,
});

export interface KlineFetch {
  url: string;
  requestedAt: Date;
  durationMs: number;
  response: KlineResponse;
}

export interface TradesFetch {
  url: string;
  requestedAt: Date;
  durationMs: number;
  response: TradesResponse;
}

export type ListFetch<T> =
  | { ok: true; url: string; fetchedAt: Date; items: T[]; sha256: string }
  | { ok: false; url: string; fetchedAt: Date; error: string };

export const LBANK_MARKET_SOURCE = Symbol('LBANK_MARKET_SOURCE');

export const LBANK_SPOT_PROVIDER_INFO: ProviderInfo = {
  id: LBANK_SPOT_PROVIDER,
  name: 'LBank public market data (Spot klines, trades, pairs; Futures contracts)',
  accessMethod: 'official_api',
  isLive: true,
  baseUrl: 'https://api.lbkex.com',
  termsUrl: 'https://www.lbank.com/docs/index.html',
  attribution: 'Data: LBank',
};

/**
 * LBank's V3 API (Futures 1-minute candles, docs § 13d): its own client, pacing, budget and circuit
 * (a beta gateway never trips the Spot and V2 Futures collection).
 */
export const LBANK_V3_PROVIDER_INFO: ProviderInfo = {
  id: 'lbank_v3',
  name: 'LBank V3 public market data (Futures 1-minute traded-price candles)',
  accessMethod: 'official_api',
  isLive: true,
  baseUrl: 'https://openapi.lbank.com',
  termsUrl: 'https://www.lbank.com/apidocs',
  attribution: 'Data: LBank',
};

const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');

/** The V3 kline request body (always `type: market`: the documented default is not what V3 sends). */
export function futuresKlineBody(contract: string, startTimeMs: number, limit: number): string {
  return JSON.stringify({
    category: 'linear',
    symbol: contract,
    interval: '1m',
    type: V3_KLINE_TYPE,
    startTime: startTimeMs,
    limit: Math.min(V3_KLINE_MAX, Math.max(1, Math.floor(limit))),
  });
}

/** The official LBank public REST API through the polite client (budget, rate limit, circuit). */
export class LbankApiSource implements LbankMarketSource {
  readonly id = LBANK_SPOT_PROVIDER;
  readonly isLive = true;

  constructor(
    private readonly http: PoliteHttpClient,
    private readonly spotBase: string,
    private readonly futuresBase: string,
    private readonly clock: Clock = systemClock,
    private readonly v3: { http: PoliteHttpClient; base: string } | null = null,
  ) {}

  async futuresCandles(
    contract: string,
    startTimeMs: number,
    limit: number,
  ): Promise<FuturesCandleFetch> {
    const url = `${this.v3?.base ?? ''}/api/v3/market/kline`;
    const body = futuresKlineBody(contract, startTimeMs, limit);
    let requestStartedAt: Date | null = null;
    const failedAttempts: FailedAttempt[] = [];
    if (!this.v3)
      return {
        url,
        body,
        requestStartedAt,
        fetchedAt: this.clock.now(),
        failedAttempts,
        response: null,
        error: 'no LBank V3 client configured',
      };
    try {
      const text = await this.v3.http.postText(url, body, {
        // V3's gateway wants the send time in nanoseconds, also on public routes.
        headers: () => ({
          'ex-timestamp': (BigInt(this.clock.now().getTime()) * 1_000_000n).toString(),
        }),
        hooks: {
          onSend: (_attempt, at) => {
            requestStartedAt = at;
          },
          onAttemptError: (_attempt, sentAt, at, message) => {
            failedAttempts.push({ sentAt, failedAt: at, message });
          },
        },
      });
      const fetchedAt = this.clock.now();
      return {
        url,
        body,
        requestStartedAt,
        fetchedAt,
        failedAttempts,
        response: parseFuturesKlineResponse(text, fetchedAt.getTime()),
        error: null,
      };
    } catch (err) {
      return {
        url,
        body,
        requestStartedAt,
        fetchedAt: this.clock.now(),
        failedAttempts,
        response: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async klines(symbol: string, fromMs: number, size: number): Promise<KlineFetch> {
    const params = new URLSearchParams({
      symbol,
      size: String(Math.min(KLINE_MAX_SIZE, Math.max(1, size))),
      type: PRICE_INTERVAL,
      time: String(Math.floor(fromMs / 1000)),
    });
    const url = `${this.spotBase}/v2/kline.do?${params.toString()}`;
    const requestedAt = this.clock.now();
    const started = Date.now();
    const body = await this.spotGet(url, requestedAt);
    return {
      url,
      requestedAt,
      durationMs: Date.now() - started,
      response: parseKlineResponse(body),
    };
  }

  async trades(symbol: string, afterMs: number, size: number): Promise<TradesFetch> {
    const params = new URLSearchParams({
      symbol,
      size: String(Math.min(TRADES_PAGE_SIZE, Math.max(1, size))),
      time: String(Math.floor(afterMs)),
    });
    const url = `${this.spotBase}/v2/supplement/trades.do?${params.toString()}`;
    const requestedAt = this.clock.now();
    const started = Date.now();
    const body = await this.spotGet(url, requestedAt);
    return {
      url,
      requestedAt,
      durationMs: Date.now() - started,
      response: parseTradesResponse(body),
    };
  }

  private spotStats = emptySpotStats();

  takeSpotStats(): SpotRequestStats {
    const s = this.spotStats;
    this.spotStats = emptySpotStats();
    return s;
  }

  /** A routine-lane Spot GET, its queue wait and receipt counted for the running Spot job. */
  private async spotGet(url: string, requestedAt: Date): Promise<string> {
    const s = this.spotStats;
    let sent = false;
    s.requests++;
    try {
      return await this.http.getText(url, undefined, {
        onSend: (_attempt, at) => {
          if (sent) return;
          sent = true;
          const wait = Math.max(0, at.getTime() - requestedAt.getTime());
          s.queueWaitMsMax = Math.max(s.queueWaitMsMax, wait);
          s.queueWaitMsSum += wait;
          s.firstSentAt ??= at.toISOString();
        },
      });
    } catch (err) {
      s.failed++;
      throw err;
    } finally {
      s.lastReceivedAt = this.clock.now().toISOString();
    }
  }

  async spotPairs(): Promise<ListFetch<string>> {
    const url = `${this.spotBase}/v2/currencyPairs.do`;
    const fetchedAt = this.clock.now();
    try {
      const r = parsePairsResponse(await this.http.getText(url));
      if (r.kind === 'error') return { ok: false, url, fetchedAt, error: r.message };
      return { ok: true, url, fetchedAt, items: r.symbols, sha256: digest(r.symbols) };
    } catch (err) {
      return { ok: false, url, fetchedAt, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async futuresContracts(): Promise<ListFetch<FuturesContract>> {
    const q = '?productGroup=SwapU';
    const url = `${this.futuresBase}/cfd/openApi/v1/pub/instrument${q}`;
    const fetchedAt = this.clock.now();
    try {
      const instruments = await this.http.getText(url);
      const market = await this.http
        .getText(`${this.futuresBase}/cfd/openApi/v1/pub/marketData${q}`)
        .catch(() => null);
      const r = parseFuturesResponses(instruments, market);
      if (r.kind === 'error') return { ok: false, url, fetchedAt, error: r.message };
      return { ok: true, url, fetchedAt, items: r.contracts, sha256: digest(r.contracts) };
    } catch (err) {
      return { ok: false, url, fetchedAt, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** A GET with real send / receive times and every failed attempt (for the observed quotes). */
  private async timedGet(
    url: string,
    opts: RequestOptions = {},
  ): Promise<{
    body: string | null;
    error: string | null;
    requestStartedAt: Date | null;
    fetchedAt: Date;
    failedAttempts: FailedAttempt[];
  }> {
    let requestStartedAt: Date | null = null;
    const failedAttempts: FailedAttempt[] = [];
    try {
      const body = await this.http.getText(
        url,
        undefined,
        {
          onSend: (_attempt, at) => {
            requestStartedAt = at;
          },
          onAttemptError: (_attempt, sentAt, at, message) => {
            failedAttempts.push({ sentAt, failedAt: at, message });
          },
        },
        opts,
      );
      return { body, error: null, requestStartedAt, fetchedAt: this.clock.now(), failedAttempts };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return { body: null, error, requestStartedAt, fetchedAt: this.clock.now(), failedAttempts };
    }
  }

  async spotPrices(opts: RequestOptions = {}): Promise<SpotPriceFetch> {
    const url = `${this.spotBase}/v2/supplement/ticker/price.do`;
    const r = await this.timedGet(url, opts);
    const timing = {
      url,
      requestStartedAt: r.requestStartedAt,
      fetchedAt: r.fetchedAt,
      failedAttempts: r.failedAttempts,
    };
    if (r.body === null) return { ...timing, ok: false, error: r.error ?? 'request failed' };
    const p = parseSpotPrices(r.body);
    if (p.kind === 'error') return { ...timing, ok: false, error: p.message };
    return {
      ...timing,
      ok: true,
      rows: p.rows,
      invalid: p.invalid,
      serverAt: p.serverMs === null ? null : new Date(p.serverMs),
      sha256: p.responseSha256,
      body: r.body,
    };
  }

  async futuresMarketData(opts: RequestOptions = {}): Promise<FuturesMarketFetch> {
    const url = `${this.futuresBase}/cfd/openApi/v1/pub/marketData?productGroup=SwapU`;
    const r = await this.timedGet(url, opts);
    const timing = {
      url,
      requestStartedAt: r.requestStartedAt,
      fetchedAt: r.fetchedAt,
      failedAttempts: r.failedAttempts,
    };
    if (r.body === null) return { ...timing, ok: false, error: r.error ?? 'request failed' };
    const p = parseFuturesMarketData(r.body);
    if (p.kind === 'error') return { ...timing, ok: false, error: p.message };
    return {
      ...timing,
      ok: true,
      rows: p.rows,
      invalid: p.invalid,
      symbols: p.symbols,
      sha256: p.responseSha256,
      body: r.body,
    };
  }

  async futuresOrderBook(
    symbol: string,
    depth: number,
    opts: RequestOptions = {},
  ): Promise<FuturesBookFetch> {
    const q = new URLSearchParams({ symbol, depth: String(depth) });
    const url = `${this.futuresBase}/cfd/openApi/v1/pub/marketOrder?${q.toString()}`;
    const r = await this.timedGet(url, opts);
    const timing = {
      url,
      requestStartedAt: r.requestStartedAt,
      fetchedAt: r.fetchedAt,
      failedAttempts: r.failedAttempts,
    };
    if (r.body === null) return { ...timing, ok: false, error: r.error ?? 'request failed' };
    const p = parseFuturesOrderBook(r.body);
    if (p.kind === 'error') return { ...timing, ok: false, error: p.message };
    return { ...timing, ok: true, bids: p.bids, asks: p.asks, sha256: p.responseSha256 };
  }
}

// ── Synthetic fixture ───────────────────────────────────────────────────────────────────────

const unit = (key: string): number =>
  createHash('sha256').update(key).digest().readUInt32BE(0) / 0x1_0000_0000;

/** Fixture pairs listed from this time (earlier requests return the first bars, as LBank does). */
const FIXTURE_LISTED_FROM = Date.UTC(2026, 0, 1);

/**
 * A deterministic synthetic LBank market for the fixture data source (every value SYNTHETIC): the
 * fixture's LBank Spot pairs and perpetuals, with 1-minute candles that follow LBank's documented
 * conventions (OPEN = previous CLOSE, filled minutes without trades, the current minute in progress,
 * first bars returned for a time before listing) and trades consistent with them (exclusive `time`,
 * ascending), around each coin's synthetic CMC price. Symbols containing `illiquid` trade rarely.
 */
export class FixtureLbankSource implements LbankMarketSource {
  readonly id = 'fixture';
  readonly isLive = false;

  constructor(
    private readonly market: () => Promise<FixtureCmcMarket>,
    private readonly clock: Clock = systemClock,
  ) {}

  private spotRequests = 0;

  takeSpotStats(): SpotRequestStats {
    const s = { ...emptySpotStats(), requests: this.spotRequests };
    this.spotRequests = 0;
    return s;
  }

  /** LBank symbol → the fixture coin's synthetic CMC price, which the synthetic LBank pair follows. */
  private refs = new Map<string, number>();

  private async loadRefs(): Promise<void> {
    if (this.refs.size) return;
    const m = await this.market();
    for (const p of m.lbankPairs(this.clock.now())) {
      const sym = lbankSpotSymbolFromUrl(p.marketUrl);
      if (sym && p.baseCurrencyId !== null) this.refs.set(sym, m.referencePrice(p.baseCurrencyId));
    }
  }

  private price(symbol: string, minute: number): number {
    const base = this.refs.get(symbol) ?? 0.05 + 20 * unit(`p:${symbol}`);
    const day = (2 * Math.PI * minute) / 1440;
    return (
      base *
      (1 +
        0.04 * Math.sin(day + 6 * unit(`ph:${symbol}`)) +
        0.015 * Math.sin((2 * Math.PI * minute) / 97))
    );
  }

  private traded(symbol: string, minute: number): boolean {
    return !symbol.includes('illiquid') || unit(`t:${symbol}:${minute}`) < 0.05;
  }

  private lastTradePrice(symbol: string, minute: number): number {
    for (let m = minute, i = 0; i < 4000; m--, i++)
      if (this.traded(symbol, m)) return this.price(symbol, m);
    return this.price(symbol, minute);
  }

  /** O, H, L, C, V as LBank would send them (8 significant digits); the minute in progress is partial. */
  private ohlcv(
    symbol: string,
    minute: number,
    nowMs: number,
  ): [string, string, string, string, string] {
    const fmt = (n: number) => Number(n.toPrecision(8)).toString();
    const open = this.lastTradePrice(symbol, minute - 1);
    if (!this.traded(symbol, minute)) return [fmt(open), fmt(open), fmt(open), fmt(open), '0'];
    // The minute in progress has seen only part of its trades.
    const progress = Math.min(1, Math.max(0.05, (nowMs - minute * MINUTE_MS) / MINUTE_MS));
    const close = open + (this.price(symbol, minute) - open) * progress;
    const high = Math.max(open, close) * (1 + 0.002 * unit(`h:${symbol}:${minute}`) * progress);
    const low = Math.min(open, close) * (1 - 0.002 * unit(`l:${symbol}:${minute}`) * progress);
    const volume = (1 + 999 * unit(`v:${symbol}:${minute}`)) * progress;
    return [fmt(open), fmt(high), fmt(low), fmt(close), fmt(volume)];
  }

  private bar(symbol: string, minute: number, nowMs: number): Array<number | string> {
    return [minute * 60, ...this.ohlcv(symbol, minute, nowMs)];
  }

  /**
   * The trades of a closed traded minute, consistent with its candle: one at the Low (+7.123 s), one
   * at the High (+23.456 s) and one at the Close (+51.789 s); quantities sum exactly to the volume.
   * The OPEN (the previous close) is not traded, as on LBank.
   */
  private minuteTrades(symbol: string, minute: number) {
    const [, high, low, close, volume] = this.ohlcv(symbol, minute, (minute + 2) * MINUTE_MS);
    if (volume === '0') return [];
    const v = new D(volume);
    const q1 = v.times('0.25');
    const q2 = v.times('0.35');
    const q3 = v.minus(q1).minus(q2);
    const at = minute * MINUTE_MS;
    return [
      { id: `fx-${symbol}-${minute}-1`, time: at + 7_123, price: low, qty: q1.toFixed(), m: true },
      {
        id: `fx-${symbol}-${minute}-2`,
        time: at + 23_456,
        price: high,
        qty: q2.toFixed(),
        m: false,
      },
      {
        id: `fx-${symbol}-${minute}-3`,
        time: at + 51_789,
        price: close,
        qty: q3.toFixed(),
        m: true,
      },
    ];
  }

  async klines(symbol: string, fromMs: number, size: number): Promise<KlineFetch> {
    await this.loadRefs();
    this.spotRequests++;
    const now = this.clock.now();
    const url = `fixture://lbank/v2/kline.do?symbol=${symbol}&size=${size}&type=minute1&time=${Math.floor(fromMs / 1000)}`;
    const pairs = await this.spotPairs();
    const listed = new Set(pairs.ok ? pairs.items : []);
    let body: string;
    if (!listed.has(symbol)) {
      body = JSON.stringify({
        result: 'false',
        msg: 'currency pair nonsupport',
        error_code: 10008,
        ts: now.getTime(),
      });
    } else {
      const nowMinute = Math.floor(now.getTime() / MINUTE_MS);
      const first = Math.max(Math.floor(fromMs / MINUTE_MS), FIXTURE_LISTED_FROM / MINUTE_MS);
      const data: Array<Array<number | string>> = [];
      for (let m = first; m <= nowMinute && data.length < Math.min(size, KLINE_MAX_SIZE); m++)
        data.push(this.bar(symbol, m, now.getTime()));
      body = `{"msg":"Success","result":"true","data":${JSON.stringify(data).replace(/"(-?\d[\d.e+-]*)"/g, '$1')},"error_code":0,"ts":${now.getTime()}}`;
    }
    return { url, requestedAt: now, durationMs: 0, response: parseKlineResponse(body) };
  }

  async trades(symbol: string, afterMs: number, size: number): Promise<TradesFetch> {
    await this.loadRefs();
    this.spotRequests++;
    const now = this.clock.now();
    const url = `fixture://lbank/v2/supplement/trades.do?symbol=${symbol}&size=${size}&time=${Math.floor(afterMs)}`;
    const pairs = await this.spotPairs();
    let body: string;
    if (!new Set(pairs.ok ? pairs.items : []).has(symbol)) {
      body = JSON.stringify({
        result: 'false',
        msg: 'currency pair nonsupport',
        error_code: 10008,
        ts: now.getTime(),
      });
    } else if (afterMs > now.getTime()) {
      body = JSON.stringify({
        result: 'false',
        msg: 'Illegal parameter',
        error_code: 10003,
        ts: now.getTime(),
      });
    } else {
      const rows: string[] = [];
      const lastClosed = Math.floor(now.getTime() / MINUTE_MS) - 1;
      const limit = Math.min(size, TRADES_PAGE_SIZE);
      for (
        let m = Math.max(Math.floor(afterMs / MINUTE_MS), FIXTURE_LISTED_FROM / MINUTE_MS);
        m <= lastClosed && rows.length < limit;
        m++
      )
        for (const t of this.minuteTrades(symbol, m))
          if (t.time > afterMs && rows.length < limit)
            rows.push(
              `{"quoteQty":0,"price":${t.price},"qty":${t.qty},"id":"${t.id}","time":${t.time},"isBuyerMaker":${t.m}}`,
            );
      body = `{"msg":"Success","result":"true","data":[${rows.join(',')}],"error_code":0,"ts":${now.getTime()}}`;
    }
    return { url, requestedAt: now, durationMs: 0, response: parseTradesResponse(body) };
  }

  async spotPairs(): Promise<ListFetch<string>> {
    const fetchedAt = this.clock.now();
    const m = await this.market();
    const items = [
      ...new Set(
        m
          .lbankPairs(fetchedAt)
          .map((p) => lbankSpotSymbolFromUrl(p.marketUrl))
          .filter((s): s is string => !!s),
      ),
    ].sort();
    return {
      ok: true,
      url: 'fixture://lbank/v2/currencyPairs.do',
      fetchedAt,
      items,
      sha256: digest(items),
    };
  }

  async futuresContracts(): Promise<ListFetch<FuturesContract>> {
    const fetchedAt = this.clock.now();
    const m = await this.market();
    const items: FuturesContract[] = m
      .exchangePairs(LBANK, ['perpetual'], fetchedAt)
      .map((p) => ({
        symbol:
          lbankContractFromUrl(p.marketUrl) ?? `${p.baseSymbol}${p.quoteSymbol}`.toUpperCase(),
        base: p.baseSymbol.toUpperCase(),
        quote: p.quoteSymbol.toUpperCase(),
        volume24h: '125000.5',
      }))
      .sort((a, b) => a.symbol.localeCompare(b.symbol));
    return {
      ok: true,
      url: 'fixture://lbank/cfd/openApi/v1/pub/instrument?productGroup=SwapU',
      fetchedAt,
      items,
      sha256: digest(items),
    };
  }
  /**
   * Synthetic snapshot (labelled fixture): every fixture perpetual contract, stamped with the current
   * second; the last price follows a deterministic path and the turnover rises on odd minutes only,
   * so even minutes exercise "price without a proven trade".
   */
  async futuresMarketData(): Promise<FuturesMarketFetch> {
    const fetchedAt = this.clock.now();
    const timing = { requestStartedAt: fetchedAt, fetchedAt, failedAttempts: [] };
    const list = await this.futuresContracts();
    if (!list.ok) return { ...timing, ok: false, url: list.url, error: list.error };
    const nowMs = fetchedAt.getTime();
    const minute = Math.floor(nowMs / MINUTE_MS);
    const rows: FuturesMarketRow[] = list.items.map((c) => {
      const h = contractHash(c.symbol);
      const price = futuresFixturePrice(c.symbol, minute);
      const turnover = new D(Math.ceil(minute / 2)).times(1000).plus(h % 97);
      return {
        symbol: c.symbol,
        serverMs: Math.floor(nowMs / 1000) * 1000,
        lastPrice: price.toFixed(),
        turnover24h: turnover.toFixed(),
        volume24h: turnover.toFixed(),
        high24h: null,
        low24h: null,
        markPrice: null,
        instrumentStatus: '2',
      };
    });
    return {
      ...timing,
      ok: true,
      url: 'fixture://lbank/cfd/openApi/v1/pub/marketData?productGroup=SwapU',
      rows,
      invalid: 0,
      sha256: digest(rows),
      body: JSON.stringify({ data: rows, error_code: 0, msg: 'Success (fixture)' }),
    };
  }

  /** Synthetic latest prices (labelled fixture): each listed pair's last synthetic trade price. */
  async spotPrices(): Promise<SpotPriceFetch> {
    await this.loadRefs();
    const fetchedAt = this.clock.now();
    const pairs = await this.spotPairs();
    const minute = Math.floor(fetchedAt.getTime() / MINUTE_MS);
    const rows: SpotPriceRow[] = (pairs.ok ? pairs.items : []).map((symbol) => ({
      symbol,
      price: new D(this.lastTradePrice(symbol, minute).toPrecision(8)).toFixed(),
    }));
    return {
      url: 'fixture://lbank/v2/supplement/ticker/price.do',
      requestStartedAt: fetchedAt,
      fetchedAt,
      failedAttempts: [],
      ok: true,
      rows,
      invalid: 0,
      serverAt: fetchedAt,
      sha256: digest(rows),
      body: JSON.stringify({ result: true, data: rows, error_code: 0, ts: fetchedAt.getTime() }),
    };
  }

  /**
   * Synthetic V3 `market` 1-minute bars (labelled fixture) following LBank's conventions: OPEN is the
   * previous close, every fifth minute has no trade (a flat bar, qty 0), the high and low reach a
   * little beyond open and close inside the minute, the minute in progress is partial; `limit` bars
   * end at `startTimeMs`. An unknown contract answers code 404, as V3 does.
   */
  async futuresCandles(
    contract: string,
    startTimeMs: number,
    limit: number,
  ): Promise<FuturesCandleFetch> {
    const fetchedAt = this.clock.now();
    const body = futuresKlineBody(contract, startTimeMs, limit);
    const url = 'fixture://lbank/api/v3/market/kline';
    const timing = { url, body, requestStartedAt: fetchedAt, fetchedAt, failedAttempts: [] };
    const list = await this.futuresContracts();
    const known = list.ok && list.items.some((c) => c.symbol === contract);
    const nowMinute = Math.floor(fetchedAt.getTime() / MINUTE_MS);
    const last = Math.min(nowMinute, Math.floor(startTimeMs / MINUTE_MS));
    const n = Math.min(V3_KLINE_MAX, Math.max(1, Math.floor(limit)));
    const rows = known
      ? Array.from({ length: n }, (_, k) => last - n + 1 + k).map((m) =>
          futuresFixtureBar(contract, m, fetchedAt.getTime()),
        )
      : [];
    const text = JSON.stringify({
      code: known ? 200 : 404,
      message: known ? 'Success (fixture)' : `symbol not found: ${contract}`,
      data: { list: rows },
      extras: null,
    });
    return {
      ...timing,
      response: parseFuturesKlineResponse(text, fetchedAt.getTime()),
      error: null,
    };
  }

  async futuresOrderBook(symbol: string, depth: number): Promise<FuturesBookFetch> {
    const fetchedAt = this.clock.now();
    const level = (price: string): BookLevel => ({ price, volume: '1000', orders: '1' });
    return {
      url: `fixture://lbank/cfd/openApi/v1/pub/marketOrder?symbol=${symbol}&depth=${depth}`,
      requestStartedAt: fetchedAt,
      fetchedAt,
      failedAttempts: [],
      ok: true,
      bids: [level('0.999')],
      asks: [level('1.001')],
      sha256: digest(symbol),
    };
  }
}

// ── Synthetic Futures prices (fixture) ──────────────────────────────────────────────────────

function contractHash(symbol: string): number {
  let h = 0;
  for (const ch of symbol) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h;
}

/** The fixture contract's synthetic traded price in a minute (the marketData snapshot follows it). */
function futuresFixturePrice(symbol: string, minute: number) {
  const h = contractHash(symbol);
  const base = 1 + (h % 1000) / 100;
  return new D(base).times(1 + Math.sin(minute / 7 + (h % 13)) / 20).toDecimalPlaces(6);
}

const fixtureTraded = (minute: number) => minute % 5 !== 0;

/** The last synthetic traded price at or before `minute`. */
function fixtureLastTraded(symbol: string, minute: number) {
  let m = minute;
  while (!fixtureTraded(m)) m--;
  return futuresFixturePrice(symbol, m);
}

/** One synthetic V3 `market` bar of `minute` as V3 sends it (the minute in progress is partial). */
function futuresFixtureBar(symbol: string, minute: number, nowMs: number) {
  const open = fixtureLastTraded(symbol, minute - 1);
  const ts = String(minute * MINUTE_MS);
  if (!fixtureTraded(minute)) {
    const o = open.toFixed();
    return { timestamp: ts, open: o, high: o, low: o, close: o, qty: '0', amount: '0' };
  }
  const progress = Math.min(1, Math.max(0.05, (nowMs - minute * MINUTE_MS) / MINUTE_MS));
  const close = open
    .plus(futuresFixturePrice(symbol, minute).minus(open).times(progress))
    .toDecimalPlaces(6);
  const u = unit(`fh:${symbol}:${minute}`);
  const high = D.max(open, close)
    .times(1 + 0.004 * u * progress)
    .toDecimalPlaces(6, D.ROUND_UP);
  const low = D.min(open, close)
    .times(1 - 0.004 * unit(`fl:${symbol}:${minute}`) * progress)
    .toDecimalPlaces(6, D.ROUND_DOWN);
  const qty = new D(1 + Math.floor(999 * unit(`fq:${symbol}:${minute}`) * progress));
  return {
    timestamp: ts,
    open: open.toFixed(),
    high: high.toFixed(),
    low: low.toFixed(),
    close: close.toFixed(),
    qty: qty.toFixed(),
    amount: qty.times(close).toFixed(),
  };
}
