import { Test } from '@nestjs/testing';
import { readFileSync } from 'node:fs';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { AppModule } from '../src/app.module.js';
import { D, forStorage } from '../src/common/utils/decimal.js';
import { slotOf } from '../src/common/utils/time.js';
import { APP_CONFIG, type AppConfig } from '../src/config/index.js';
import { ForwardEvent } from '../src/modules/forward-test/entities/forward-event.entity.js';
import { ForwardLegacyClosure } from '../src/modules/forward-test/entities/forward-legacy-closure.entity.js';
import { ForwardOutcome } from '../src/modules/forward-test/entities/forward-outcome.entity.js';
import { ForwardCaptureService } from '../src/modules/forward-test/forward-capture.service.js';
import { ForwardRetirementService } from '../src/modules/forward-test/forward-retirement.service.js';
import { ForwardTestService } from '../src/modules/forward-test/forward-test.service.js';
import { CrawlBatch } from '../src/modules/ingestion/entities/crawl-batch.entity.js';
import { IngestionService } from '../src/modules/ingestion/ingestion.service.js';
import { CandleStoreService } from '../src/modules/lbank-observation/candle-store.service.js';
import { CandleArchive } from '../src/modules/lbank-observation/entities/candle-archive.entity.js';
import { FuturesBook } from '../src/modules/lbank-observation/entities/futures-book.entity.js';
import { FuturesObservation } from '../src/modules/lbank-observation/entities/futures-observation.entity.js';
import { FuturesPoll } from '../src/modules/lbank-observation/entities/futures-poll.entity.js';
import { ObsEvent } from '../src/modules/lbank-observation/entities/obs-event.entity.js';
import { ObsIntakeRun } from '../src/modules/lbank-observation/entities/obs-intake-run.entity.js';
import { ObsRun } from '../src/modules/lbank-observation/entities/obs-run.entity.js';
import { ObservationResult } from '../src/modules/lbank-observation/entities/observation-result.entity.js';
import { Observation } from '../src/modules/lbank-observation/entities/observation.entity.js';
import { ObsRulesChange } from '../src/modules/lbank-observation/entities/rules-change.entity.js';
import { SpotCandle } from '../src/modules/lbank-observation/entities/spot-candle.entity.js';
import { SpotPair } from '../src/modules/lbank-observation/entities/spot-pair.entity.js';
import { SpotTrade } from '../src/modules/lbank-observation/entities/spot-trade.entity.js';
import { parseFuturesKlineResponse } from '../src/modules/lbank-observation/futures-candle.js';
import { FuturesCandleService } from '../src/modules/lbank-observation/futures-candle.service.js';
import { FUTURES_QUOTE_RULES_VERSION } from '../src/modules/lbank-observation/futures-quote-rules.js';
import { FuturesQuoteService } from '../src/modules/lbank-observation/futures-quote.service.js';
import { emptyFold } from '../src/modules/lbank-observation/futures-rules.js';
import { FuturesSamplerService } from '../src/modules/lbank-observation/futures-sampler.service.js';
import {
  type FuturesContract,
  type FuturesMarketRow,
  parseKlineResponse,
  parseTradesResponse,
} from '../src/modules/lbank-observation/kline.js';
import {
  type FuturesBookFetch,
  type FuturesCandleFetch,
  type FuturesMarketFetch,
  type KlineFetch,
  LBANK_MARKET_SOURCE,
  type LbankMarketSource,
  type ListFetch,
  type SpotPriceFetch,
  type TradesFetch,
  futuresKlineBody,
} from '../src/modules/lbank-observation/lbank-market.source.js';
import { ObservationIntakeService } from '../src/modules/lbank-observation/observation-intake.service.js';
import { ObservationReadService } from '../src/modules/lbank-observation/observation-read.service.js';
import { pctChange } from '../src/modules/lbank-observation/observation-rules.js';
import { ObservationUpdateService } from '../src/modules/lbank-observation/observation-update.service.js';
import {
  OBSERVATION_RULES_V1,
  OBSERVATION_RULES_VERSION,
} from '../src/modules/lbank-observation/observation.constants.js';
import { ObservationService } from '../src/modules/lbank-observation/observation.service.js';
import { pricePathAudit } from '../src/modules/lbank-observation/price-path-audit.js';
import { prefixHash } from '../src/modules/lbank-observation/price-path.js';
import {
  type PathChange,
  PricePathService,
  type PricePathView,
  futuresPointsOf,
} from '../src/modules/lbank-observation/price-path.service.js';
import { ResearchService } from '../src/modules/lbank-observation/research.service.js';
import { SignalFeedService } from '../src/modules/lbank-observation/signal-feed.service.js';
import {
  BUDGET_RESERVE_PER_MINUTE,
  cycleAllowance,
} from '../src/modules/lbank-observation/spot-cadence.js';
import { SpotQuoteService } from '../src/modules/lbank-observation/spot-quote.service.js';
import {
  renderTimeToHighAudit,
  timeToHighAudit,
} from '../src/modules/lbank-observation/time-to-high-audit.js';
import { timeToHigh } from '../src/modules/lbank-observation/time-to-high.js';
import { TradeStoreService } from '../src/modules/lbank-observation/trade-store.service.js';
import { PipelineRun } from '../src/modules/pipeline/entities/pipeline-run.entity.js';
import { PipelineStage } from '../src/modules/pipeline/entities/pipeline-stage.entity.js';
import { PipelineService } from '../src/modules/pipeline/pipeline.service.js';
import { CutoverService } from '../src/modules/star-events/cutover.service.js';
import type {
  TriggerBatch,
  TriggerRow,
} from '../src/modules/star-events/published-queue.service.js';
import type { ResolvedPair } from '../src/modules/strategy/index.js';
import { VenueCrawl } from '../src/modules/venues/entities/venue-crawl.entity.js';

import { resetDb, testConfig } from './utils/helpers.js';

/**
 * LBank Spot Price Observation (rules v2) against PostgreSQL (docs/lbank-spot-observation.md):
 * cutover routing enforced by the database, intake exactly once, the proven observation start,
 * candles and trade checks shared per pair, the reference trade, trade-verified extremes over
 * exactly [start, start + 168 h), gaps, outages, finality, the v1 → v2 audit, retention with
 * archives, reads and export, and the legacy wind-down. LBank is a programmable fake that follows
 * the recorded API (kline OPEN = previous CLOSE; trades strictly after `time`, ≤ 600 per page);
 * every value is SYNTHETIC.
 */
const P = 'fixture';
const MIN = 60_000;
const H = 3_600_000;
const t = (s: string) => new Date(s);
const CUTOVER = t('2030-01-02T00:00:00.000Z');

interface FakeTrade {
  id: string;
  time: number;
  price: string;
  qty: string;
}

/** A fake LBank that follows the recorded API conventions. */
class FakeLbank implements LbankMarketSource {
  readonly id = 'fake';
  readonly isLive = false;
  nowMs = 0;
  unsupported = new Set<string>();
  /** symbol → minute ranges [from, to) the kline API serves no bar for. */
  gaps = new Map<string, Array<[number, number]>>();
  /** symbol → minute ranges [from, to) without trades (zero-volume bars). */
  quiet = new Map<string, Array<[number, number]>>();
  listedFrom = new Map<string, number>();
  /** symbol → minute → [high, low]: trades at both (others are one trade at 1). */
  shape = new Map<string, Map<number, [string, string]>>();
  /** symbol → minute → the minute's exact trades (offsets from the minute start). */
  minuteTrades = new Map<string, Map<number, FakeTrade[]>>();
  /** symbol → minute → the candle as LBank would send it (e.g. a High that is the carried OPEN). */
  barOverride = new Map<string, Map<number, [string, string, string, string, string]>>();
  klinesDown = new Set<string>();
  tradesDown = new Set<string>();
  spot: string[] = [];
  futures: FuturesContract[] = [];
  requests: Array<{ symbol: string; fromMs: number; size: number }> = [];
  tradeRequests: Array<{ symbol: string; afterMs: number; size: number }> = [];

  private inRanges(map: Map<string, Array<[number, number]>>, symbol: string, m: number) {
    return (map.get(symbol) ?? []).some(([f, to]) => m >= f && m < to);
  }

  /** The trades of minute m, ascending (LBank's order inside one millisecond kept). */
  tradesOf(symbol: string, m: number): FakeTrade[] {
    if (this.inRanges(this.quiet, symbol, m)) return [];
    const own = this.minuteTrades.get(symbol)?.get(m);
    if (own) return own;
    const s = this.shape.get(symbol)?.get(m);
    if (s)
      return [
        { id: `${symbol}-${m}-h`, time: m + 10_000, price: s[0], qty: '2' },
        { id: `${symbol}-${m}-l`, time: m + 20_000, price: s[1], qty: '2' },
        { id: `${symbol}-${m}-c`, time: m + 40_000, price: '1', qty: '1' },
      ];
    return [{ id: `${symbol}-${m}`, time: m + 30_000, price: '1', qty: '5' }];
  }

  private barOf(symbol: string, m: number): [string, string, string, string, string] {
    const o = this.barOverride.get(symbol)?.get(m);
    if (o) return o;
    const tr = this.tradesOf(symbol, m);
    if (!tr.length) return ['1', '1', '1', '1', '0'];
    const ps = tr.map((x) => new D(x.price));
    const hi = ps.reduce((a, b) => (b.gt(a) ? b : a));
    const lo = ps.reduce((a, b) => (b.lt(a) ? b : a));
    const vol = tr.reduce((s, x) => s.plus(x.qty), new D(0));
    return ['1', hi.toFixed(), lo.toFixed(), tr.at(-1)!.price, vol.toFixed()];
  }

  async klines(symbol: string, fromMs: number, size: number): Promise<KlineFetch> {
    this.requests.push({ symbol, fromMs, size });
    if (this.klinesDown.has(symbol)) throw new Error('connect ECONNREFUSED (simulated outage)');
    const ts = this.nowMs;
    let body: string;
    if (this.unsupported.has(symbol)) {
      body = `{"result":"false","msg":"currency pair nonsupport","error_code":10008,"ts":${ts}}`;
    } else {
      const rows: string[] = [];
      const first = Math.max(Math.floor(fromMs / MIN) * MIN, this.listedFrom.get(symbol) ?? 0);
      for (let m = first; m <= Math.floor(ts / MIN) * MIN && rows.length < size; m += MIN) {
        if (this.inRanges(this.gaps, symbol, m)) continue;
        const [o, h, l, c, v] = this.barOf(symbol, m);
        rows.push(`[${m / 1000},${o},${h},${l},${c},${v}]`);
      }
      body = `{"msg":"Success","result":"true","data":[${rows.join(',')}],"error_code":0,"ts":${ts}}`;
    }
    return {
      url: `fake://${symbol}`,
      requestedAt: new Date(ts),
      durationMs: 0,
      response: parseKlineResponse(body),
    };
  }

  async trades(symbol: string, afterMs: number, size: number): Promise<TradesFetch> {
    this.tradeRequests.push({ symbol, afterMs, size });
    if (this.tradesDown.has(symbol)) throw new Error('connect ECONNREFUSED (simulated outage)');
    const ts = this.nowMs;
    let body: string;
    if (this.unsupported.has(symbol))
      body = `{"result":"false","msg":"currency pair nonsupport","error_code":10008,"ts":${ts}}`;
    else if (afterMs > ts)
      body = `{"result":"false","msg":"Illegal parameter","error_code":10003,"ts":${ts}}`;
    else {
      const cap = Math.min(size, 600);
      const rows: string[] = [];
      for (let m = Math.floor(afterMs / MIN) * MIN; m <= ts && rows.length < cap; m += MIN)
        for (const x of this.tradesOf(symbol, m))
          if (x.time > afterMs && x.time <= ts && rows.length < cap)
            rows.push(
              `{"quoteQty":0,"price":${x.price},"qty":${x.qty},"id":"${x.id}","time":${x.time},"isBuyerMaker":false}`,
            );
      body = `{"msg":"Success","result":"true","data":[${rows.join(',')}],"error_code":0,"ts":${ts}}`;
    }
    return {
      url: `fake://trades/${symbol}`,
      requestedAt: new Date(ts),
      durationMs: 0,
      response: parseTradesResponse(body),
    };
  }

  async spotPairs(): Promise<ListFetch<string>> {
    return {
      ok: true,
      url: 'fake://pairs',
      fetchedAt: new Date(this.nowMs),
      items: [...this.spot],
      sha256: 'x',
    };
  }

  async futuresContracts(): Promise<ListFetch<FuturesContract>> {
    return {
      ok: true,
      url: 'fake://futures',
      fetchedAt: new Date(this.nowMs),
      items: [...this.futures],
      sha256: 'y',
    };
  }

  /** contract → the snapshot path: the latest entry at or before the send time is served. */
  futuresPath = new Map<string, Array<{ atMs: number; price: string; turnover: string }>>();
  futuresDown = false;
  /** Queue / rate-limit wait before the request is sent, and send → response latency (ms). */
  futuresSendDelayMs = 0;
  futuresLatencyMs = 0;
  /** The next request: this many attempts fail (timeouts) before one is answered. */
  futuresFailAttempts = 0;
  /** Contracts left out of the response (missing or invalid price). */
  futuresOmit = new Set<string>();
  bookDown = false;
  bookRequests: string[] = [];

  async futuresMarketData(): Promise<FuturesMarketFetch> {
    const url = 'fake://lbkperp/marketData';
    const first = this.nowMs + this.futuresSendDelayMs;
    const failedAttempts = Array.from({ length: this.futuresFailAttempts }, (_, i) => ({
      sentAt: new Date(first + i * 2_000),
      failedAt: new Date(first + i * 2_000 + 1_000),
      message: 'The operation was aborted due to timeout',
    }));
    const sentMs = first + this.futuresFailAttempts * 2_000;
    this.futuresFailAttempts = 0;
    const requestStartedAt = new Date(sentMs);
    const fetchedAt = new Date(sentMs + this.futuresLatencyMs);
    if (this.futuresDown)
      return {
        url,
        requestStartedAt,
        fetchedAt,
        failedAttempts: [
          ...failedAttempts,
          { sentAt: requestStartedAt, failedAt: fetchedAt, message: 'HTTP 503' },
        ],
        ok: false,
        error: 'HTTP 503 after 3 attempts',
      };
    const rows: FuturesMarketRow[] = [];
    for (const [symbol, path] of this.futuresPath) {
      if (this.futuresOmit.has(symbol)) continue;
      const p = [...path].reverse().find((x) => x.atMs <= sentMs);
      if (!p) continue;
      rows.push({
        symbol,
        serverMs: Math.floor(sentMs / 1000) * 1000,
        lastPrice: p.price,
        turnover24h: p.turnover,
        volume24h: p.turnover,
        high24h: null,
        low24h: null,
        markPrice: null,
        instrumentStatus: '2',
      });
    }
    return {
      url,
      requestStartedAt,
      fetchedAt,
      failedAttempts,
      ok: true,
      rows,
      invalid: 0,
      sha256: `md${sentMs}`,
      body: JSON.stringify({
        data: rows.map((r) => ({
          symbol: r.symbol,
          lastTime: r.serverMs / 1000,
          lastPrice: r.lastPrice,
          turnover: r.turnover24h,
          volume: r.volume24h,
        })),
        error_code: 0,
        msg: 'Success',
      }),
    };
  }

  /** contract → minute → [open, high, low, close, qty]: its V3 `market` bar (default 1 / qty 1). */
  candleBars = new Map<string, Map<number, [string, string, string, string, string]>>();
  /** contract → minute ranges [from, to) V3 serves no bar for. */
  candleGaps = new Map<string, Array<[number, number]>>();
  candlesDown = new Set<string>();
  candleUnknown = new Set<string>();
  candleRequests: Array<{ contract: string; startTimeMs: number; limit: number }> = [];

  /** V3 kline as verified on 2026-12-01: `limit` bars ending at `startTime`, the current minute partial. */
  async futuresCandles(
    contract: string,
    startTimeMs: number,
    limit: number,
  ): Promise<FuturesCandleFetch> {
    this.candleRequests.push({ contract, startTimeMs, limit });
    const at = new Date(this.nowMs);
    const base = {
      url: 'fake://v3/kline',
      body: futuresKlineBody(contract, startTimeMs, limit),
      requestStartedAt: at,
      fetchedAt: at,
      failedAttempts: [],
    };
    if (this.candlesDown.has(contract))
      return { ...base, response: null, error: 'HTTP 503 after 3 attempts (simulated)' };
    const last = Math.min(Math.floor(startTimeMs / MIN), Math.floor(this.nowMs / MIN)) * MIN;
    const list = [];
    if (!this.candleUnknown.has(contract))
      for (let m = last - (limit - 1) * MIN; m <= last; m += MIN) {
        if (this.inRanges(this.candleGaps, contract, m)) continue;
        const [o, h, l, c, q] = this.candleBars.get(contract)?.get(m) ?? ['1', '1', '1', '1', '1'];
        list.push({ timestamp: String(m), open: o, high: h, low: l, close: c, qty: q, amount: q });
      }
    const body = this.candleUnknown.has(contract)
      ? { code: 404, message: `symbol not found: ${contract}`, data: { list: [] } }
      : { code: 200, message: 'Success', data: { list } };
    return {
      ...base,
      response: parseFuturesKlineResponse(JSON.stringify(body), this.nowMs),
      error: null,
    };
  }

  async futuresOrderBook(symbol: string, depth: number): Promise<FuturesBookFetch> {
    this.bookRequests.push(symbol);
    const at = new Date(this.nowMs);
    const base = {
      url: `fake://lbkperp/marketOrder?symbol=${symbol}&depth=${depth}`,
      requestStartedAt: at,
      fetchedAt: at,
      failedAttempts: [],
    };
    if (this.bookDown) return { ...base, ok: false, error: 'HTTP 503' };
    return {
      ...base,
      ok: true,
      bids: [{ price: '0.99', volume: '10', orders: '1' }],
      asks: [{ price: '1.01', volume: '12', orders: '2' }],
      sha256: 'book',
    };
  }

  /** Spot pair → latest price served by the all-pairs price request (default '1' for listed pairs). */
  spotPrice = new Map<string, string>();
  spotPriceDown = false;
  /** Pacing behind the Futures request, and network latency, of the Spot price request (ms). */
  spotPriceSendDelayMs = 0;
  spotPriceLatencyMs = 0;
  spotPriceRequests = 0;

  async spotPrices(): Promise<SpotPriceFetch> {
    this.spotPriceRequests++;
    const url = 'fake://spot/ticker/price';
    const requestStartedAt = new Date(this.nowMs + this.spotPriceSendDelayMs);
    const fetchedAt = new Date(requestStartedAt.getTime() + this.spotPriceLatencyMs);
    if (this.spotPriceDown)
      return {
        url,
        requestStartedAt,
        fetchedAt,
        failedAttempts: [{ sentAt: requestStartedAt, failedAt: fetchedAt, message: 'HTTP 503' }],
        ok: false,
        error: 'HTTP 503 after 3 attempts',
      };
    const prices = new Map([...this.spot.map((s) => [s, '1'] as const), ...this.spotPrice]);
    const rows = [...prices].map(([symbol, price]) => ({ symbol, price }));
    return {
      url,
      requestStartedAt,
      fetchedAt,
      failedAttempts: [],
      ok: true,
      rows,
      invalid: 0,
      serverAt: requestStartedAt,
      sha256: `sp${requestStartedAt.getTime()}`,
      body: JSON.stringify({
        result: true,
        data: rows,
        error_code: 0,
        ts: requestStartedAt.getTime(),
      }),
    };
  }
}

let app: Awaited<ReturnType<ReturnType<typeof Test.createTestingModule>['compile']>>;
let db: DataSource;
const lbank = new FakeLbank();

beforeAll(async () => {
  const mod = await Test.createTestingModule({
    imports: [AppModule.forRoot(testConfig({ LBANK_CANDLE_RETENTION_DAYS: '0' }), { http: false })],
  })
    .overrideProvider(LBANK_MARKET_SOURCE)
    .useValue(lbank)
    .compile();
  mod.useLogger(false);
  await mod.init();
  app = mod;
  db = mod.get(DataSource);
});
afterAll(async () => app.close());
beforeEach(async () => {
  await resetDb(db);
  await app.get(IngestionService).ensureProvider();
  Object.assign(lbank, {
    nowMs: 0,
    unsupported: new Set(),
    gaps: new Map(),
    quiet: new Map(),
    listedFrom: new Map(),
    shape: new Map(),
    minuteTrades: new Map(),
    barOverride: new Map(),
    klinesDown: new Set(),
    tradesDown: new Set(),
    spot: ['abc_usdt', 'def_usdt', 'thin_usdt', 'mno_usdt'],
    futures: [{ symbol: 'ABCUSDT', base: 'ABC', quote: 'USDT', volume24h: '1000' }],
    requests: [],
    tradeRequests: [],
    futuresPath: new Map(),
    futuresDown: false,
    futuresSendDelayMs: 0,
    futuresLatencyMs: 0,
    futuresFailAttempts: 0,
    futuresOmit: new Set(),
    bookDown: false,
    bookRequests: [],
    spotPrice: new Map(),
    spotPriceDown: false,
    spotPriceSendDelayMs: 0,
    spotPriceLatencyMs: 0,
    spotPriceRequests: 0,
  });
});

async function setCutover() {
  return app.get(CutoverService).set(P, CUTOVER, { now: t('2030-01-01T12:00:00Z'), setBy: 'test' });
}

async function batch(crawledAt: string): Promise<TriggerBatch> {
  const at = t(crawledAt);
  const repo = db.getRepository(CrawlBatch);
  // One batch per hourly slot (as the crawler stores them); sightings of one slot share it.
  const existing = await repo.findOneBy({ providerId: P, slotTime: slotOf(at) });
  if (existing)
    return {
      id: existing.id,
      providerId: P,
      slotTime: existing.slotTime,
      crawledAt: existing.crawledAt,
      status: 'COMPLETE',
      isLive: false,
    };
  const b = await repo.save(
    repo.create({
      providerId: P,
      slotTime: slotOf(at),
      isLive: false,
      startedAt: at,
      finishedAt: at,
      crawledAt: at,
      status: 'COMPLETE',
      statusReasons: [],
      listedTotal: 1,
      collected: 1,
      fieldCounts: {},
      missingRanks: [],
      duplicateRanks: [],
      errors: null,
      notes: [],
    }),
  );
  return {
    id: b.id,
    providerId: P,
    slotTime: b.slotTime,
    crawledAt: at,
    status: 'COMPLETE',
    isLive: false,
  };
}

const usdt = (sym: string): ResolvedPair => ({
  marketPair: `${sym.toUpperCase()}/USDT`,
  baseSymbol: sym.toUpperCase(),
  quoteSymbol: 'USDT',
  mapping: 'OK',
  trading: 'TRADING',
  tradingSource: 'listing',
  volumeUsd: '100000',
  lastUpdated: null,
  marketUrl: `https://www.lbank.com/en-US/trade/${sym}_usdt/?icode=670BP`,
  evidence: ["listed in CMC's LBank Spot markets (synthetic)"],
  decisionIds: [],
});

function row(
  cmcId: number,
  sym: string,
  stars: number,
  observedAt: string,
  over: Partial<TriggerRow> = {},
): TriggerRow {
  const at = t(observedAt);
  return {
    cmcId,
    stars,
    inQueue: true,
    eligibilityStatus: 'ELIGIBLE',
    lbankStatus: 'VERIFIED',
    price: new D('1.002'),
    currentStatus: 'OK',
    sourceUpdatedAt: new Date(at.getTime() - 2 * MIN),
    observedAt: at,
    identityUnique: true,
    symbol: sym.toUpperCase(),
    name: `${sym} (synthetic)`,
    slug: sym,
    rank: 150,
    snapshotId: null,
    platformChain: null,
    platformAddress: null,
    capUsd: new D('100000000'),
    volume24hUsd: new D('20000000'),
    currentVmc: new D('0.2'),
    vmc3dAvg: new D('0.1'),
    vmc7dAvg: new D('0.1'),
    vmc14dAvg: new D('0.1'),
    vmc30dAvg: new D('0.1'),
    multiple3d: new D('2'),
    multiple7d: stars >= 2 ? new D('2') : new D('1.2'),
    multiple30d: stars >= 3 ? new D('2') : new D('1.2'),
    pass3d: 'YES',
    pass7d: stars >= 2 ? 'YES' : 'NO',
    pass30d: stars >= 3 ? 'YES' : 'NO',
    queueOrder: 1,
    weightedPassPoints: stars === 3 ? 100 : stars === 2 ? 85 : 60,
    scoreComplete: true,
    weightedStrength: new D('1.5'),
    rankingRulesetVersion: 'weighted_star_v1',
    lbankPairs: [usdt(sym)],
    rulesetVersion: 'vmc-tier1-2',
    configVersion: 'test',
    inputsHash: 'test',
    scanSnapshot: { synthetic: true },
    ...over,
  };
}

/**
 * Publish one queue row as the pipeline would: with `scanCommitAt`, a pipeline run whose scan stage
 * finished then (SCAN_COMMIT); without, the intake's post-commit clock (crawl + 6 min, EVENT_COMMIT).
 */
async function intake(r: TriggerRow, opts: { scanCommitAt?: string } = {}) {
  const at = r.observedAt!.getTime();
  const b = await batch(r.observedAt!.toISOString());
  let pipelineRunId: string | null = null;
  if (opts.scanCommitAt) {
    const run = await db.getRepository(PipelineRun).save(
      db.getRepository(PipelineRun).create({
        kind: `test-${at}-${r.cmcId}-${r.stars}`,
        slotTime: b.slotTime,
        providerId: P,
        status: 'running',
        startedAt: new Date(at),
        isLiveData: false,
      }),
    );
    await db.getRepository(PipelineStage).insert({
      runId: run.id,
      stage: 'scan',
      status: 'succeeded',
      startedAt: new Date(at + 1_000),
      finishedAt: t(opts.scanCommitAt),
    });
    pipelineRunId = run.id;
  }
  return app.get(ObservationIntakeService).intake(b, 'PUBLISHED', [r], CUTOVER, {
    now: new Date(
      Math.max(at + 5 * MIN, opts.scanCommitAt ? t(opts.scanCommitAt).getTime() + 1 : 0),
    ),
    pipelineRunId,
    clock: () => new Date(at + 6 * MIN),
  });
}

async function runJob(atIso: string) {
  lbank.nowMs = t(atIso).getTime();
  return app.get(ObservationUpdateService).run(P, { now: t(atIso), trigger: 'cli' });
}

/** One Spot minute cycle (as LBANK_SPOT_MINUTE_CRON runs it) at `atIso`. */
async function minuteCycle(atIso: string) {
  lbank.nowMs = t(atIso).getTime();
  return app.get(ObservationUpdateService).run(P, { now: t(atIso), trigger: 'minute' });
}

const obsOf = async (cmcId: number, stars?: number) => {
  const e = await db
    .getRepository(ObsEvent)
    .findOneByOrFail(stars ? { cmcId, starCount: stars } : { cmcId });
  return db.getRepository(Observation).findOneByOrFail({ eventId: e.id });
};

/** A minute's exact trades (and so its candle), as LBank would serve them. */
function minute(
  symbol: string,
  m: number,
  trades: Array<[offsetMs: number, price: string, qty?: string]>,
) {
  const map = lbank.minuteTrades.get(symbol) ?? new Map<number, FakeTrade[]>();
  map.set(
    m,
    trades.map(([off, price, qty], i) => ({
      id: `${symbol}-${m}-${i}`,
      time: m + off,
      price,
      qty: qty ?? '1',
    })),
  );
  lbank.minuteTrades.set(symbol, map);
}

async function futuresList(at: string) {
  await db.getRepository(VenueCrawl).save(
    db.getRepository(VenueCrawl).create({
      providerId: P,
      kind: 'lbank_futures_pairs',
      cmcId: null,
      batchId: null,
      startedAt: t(at),
      finishedAt: new Date(t(at).getTime() + 5_000),
      status: 'COMPLETE',
      expectedCount: 1,
      fetchedCount: 1,
      requests: 1,
      pairs: [
        {
          exchange: 'lbank',
          exchangeName: 'LBank',
          marketPair: 'ABC/USDT',
          category: 'perpetual',
          baseSymbol: 'ABC',
          baseCurrencyId: 1,
          quoteSymbol: 'USDT',
          quoteCurrencyId: 825,
          volumeUsd: null,
          volumePercent: null,
          priceUsd: null,
          lastUpdated: null,
          marketUrl: 'https://www.lbank.com/futures/abcusdt/',
          tradingStatus: null,
          type: 'cex',
          flags: [],
        },
      ],
      summary: null,
      source: 'test',
      sourceParams: {},
      responseSha256: ['test'],
      error: null,
      notes: [],
    }),
  );
}

/** RFC 4180 cells of one CSV line (quoted cells may hold commas). */
function csvCells(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quoted && ch === '"' && line[i + 1] === '"') {
      cur += '"';
      i++;
    } else if (ch === '"') {
      quoted = !quoted;
    } else if (ch === ',' && !quoted) {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

describe('cutover and routing', () => {
  it('routes each sighting to exactly one tracker at a UTC-midnight cutover, enforced by the database', async () => {
    const cut = app.get(CutoverService);
    await expect(
      cut.set(P, t('2030-01-02T03:30:00Z'), { now: t('2030-01-01T12:00:00Z'), setBy: 't' }),
    ).rejects.toThrow(/UTC/);
    await expect(
      cut.set(P, CUTOVER, { now: t('2030-01-01T23:00:00Z'), setBy: 't' }),
    ).rejects.toThrow(/future/);
    expect(await setCutover()).toMatchObject({ cutoverAt: CUTOVER.toISOString(), passed: false });

    // Legacy before, LBank observation from the cutover instant on.
    const legacy = await app
      .get(ForwardCaptureService)
      .capture(
        await batch('2030-01-01T23:59:59.999Z'),
        'PUBLISHED',
        [row(1, 'abc', 2, '2030-01-01T23:59:59.999Z')],
        {
          now: t('2030-01-02T00:04:00Z'),
        },
      );
    expect(legacy.created).toHaveLength(1);
    const fresh = await intake(row(1, 'abc', 2, '2030-01-02T00:00:00.000Z'));
    expect(fresh.created).toHaveLength(1);

    // The database refuses an event in the wrong tracker, whatever code tries.
    await expect(
      app
        .get(ForwardCaptureService)
        .capture(
          await batch('2030-01-02T01:07:00Z'),
          'PUBLISHED',
          [row(2, 'def', 1, '2030-01-02T01:07:00Z')],
          {
            now: t('2030-01-02T01:10:00Z'),
          },
        ),
    ).rejects.toThrow(/legacy forward test takes no new events/);
    const early = await batch('2030-01-01T22:07:00Z');
    const r = await app
      .get(ObservationIntakeService)
      .intake(early, 'PUBLISHED', [row(2, 'def', 1, '2030-01-01T22:07:00Z')], CUTOVER, {
        now: t('2030-01-01T22:10:00Z'),
      });
    expect(r.rejected[0]!.reasons).toContain('BEFORE_CUTOVER');
    await expect(
      db.query(
        `INSERT INTO lbank_obs_event (provider_id, cmc_id, detected_utc_date, star_count, detected_at, source_updated_at, source_batch_id, slot_time, is_live, cmc_price_usd, symbol, name, pass_3d, pass_7d, pass_30d, lbank_pairs, ruleset_version, config_version, inputs_hash, scan_snapshot)
         VALUES ($1, 3, '2030-01-01', 1, '2030-01-01T10:00:00Z', '2030-01-01T10:00:00Z', $2, '2030-01-01T10:00:00Z', false, 1, 'X', 'X', 'YES', 'NO', 'NO', '[]', 'r', 'c', 'h', '{}')`,
        [P, early.id],
      ),
    ).rejects.toThrow(/before the cutover/);

    expect(await db.getRepository(ForwardEvent).count()).toBe(1);
    expect(await db.getRepository(ObsEvent).count()).toBe(1);
    // A cutover is fixed once it has passed (database guard; the real clock is past 2026 here).
    await db
      .query(`UPDATE signal_cutover SET cutover_at = '2026-01-01T00:00:00Z'`)
      .catch(() => undefined);
    await expect(db.query(`UPDATE signal_cutover SET note = 'x'`)).rejects.toThrow(
      /can no longer change/,
    );
  });

  it('opens one event per (coin, UTC date, stars), for a higher or a lower count, exactly once', async () => {
    await setCutover();
    const A = await intake(row(1, 'abc', 2, '2030-01-02T10:00:00Z'));
    const dupe = await intake(row(1, 'abc', 2, '2030-01-02T11:00:00Z'));
    const up = await intake(row(1, 'abc', 3, '2030-01-02T15:00:00Z'));
    const down = await intake(row(1, 'abc', 1, '2030-01-02T16:00:00Z'));
    const again = await intake(row(1, 'abc', 2, '2030-01-02T18:00:00Z'));
    const nextDay = await intake(row(1, 'abc', 2, '2030-01-03T09:00:00Z'));
    expect([A, dupe, up, down, again, nextDay].map((x) => x.created.length)).toEqual([
      1, 0, 1, 1, 0, 1,
    ]);
    expect(dupe.ignored[0]!.eventId).toBe(A.created[0]!.eventId);
    expect(await db.getRepository(ObsEvent).count()).toBe(4);
    expect(await db.getRepository(Observation).count()).toBe(4);
    const a = await db.getRepository(ObsEvent).findOneByOrFail({ id: A.created[0]!.eventId });
    expect(a.detectedAt.toISOString()).toBe('2030-01-02T10:00:00.000Z');

    // Concurrent intakes of one batch cannot duplicate an event or an observation.
    const b = await batch('2030-01-04T10:00:00Z');
    const svc = app.get(ObservationIntakeService);
    const rows = [
      row(2, 'def', 1, '2030-01-04T10:00:00Z'),
      row(3, 'thin', 1, '2030-01-04T10:00:00Z', { stars: 0, inQueue: false }),
    ];
    await Promise.all(
      [1, 2, 3].map(() =>
        svc.intake(b, 'PUBLISHED', rows, CUTOVER, { now: t('2030-01-04T10:03:00Z') }),
      ),
    );
    expect(await db.getRepository(ObsEvent).countBy({ cmcId: 2 })).toBe(1);
    expect(await db.getRepository(Observation).count()).toBe(5);
    // No missed row: every queue row is created, ignored or rejected with reasons.
    for (const run of await db.getRepository(ObsIntakeRun).find())
      expect(run.created + run.ignored + run.rejected).toBe(run.queueRows);
    const check = await app.get(ObservationReadService).routingCheck();
    expect(check).toMatchObject({
      intakeRowsUnaccounted: 0,
      eventsWithoutObservation: 0,
      legacyEventsAfterCutover: 0,
      duplicateKeysAcrossTrackers: 0,
    });
  });

  it('the window starts at the proven publication; key, UTC date and routing stay on the crawl time', async () => {
    await setCutover();
    // Crawled before the cutover, published after midnight: the legacy forward test's (by crawl time).
    const crawledBefore = row(7, 'abc', 2, '2030-01-01T23:07:00.050Z');
    const svc = app.get(ObservationIntakeService);
    const skipped = await svc.intakeBatch((await batch('2030-01-01T23:07:00.050Z')).id, {
      now: t('2030-01-02T00:03:00Z'),
    });
    expect(skipped).toMatchObject({ skipped: expect.stringMatching(/legacy forward test/) });
    const legacy = await app
      .get(ForwardCaptureService)
      .capture(await batch('2030-01-01T23:07:00.050Z'), 'PUBLISHED', [crawledBefore], {
        now: t('2030-01-02T00:03:00Z'),
      });
    expect(legacy.created).toHaveLength(1);

    // Crawled at 23:07, published 55 min later on the next UTC day: the key keeps the crawl date.
    const late = await intake(row(1, 'abc', 2, '2030-01-02T23:07:00.051Z'), {
      scanCommitAt: '2030-01-03T00:02:10.000Z',
    });
    const e = await db.getRepository(ObsEvent).findOneByOrFail({ id: late.created[0]!.eventId });
    expect(e.detectedUtcDate).toBe('2030-01-02');
    let o = await obsOf(1, 2);
    expect(o.t0.toISOString()).toBe('2030-01-02T23:07:00.051Z');
    expect(o.actionableSource).toBe('SCAN_COMMIT');
    expect(o.observationStart!.toISOString()).toBe('2030-01-03T00:02:10.000Z');
    expect(o.observationEnd!.toISOString()).toBe('2030-01-10T00:02:10.000Z');
    expect(o.rulesVersion).toBe(OBSERVATION_RULES_VERSION);
    expect(o.actionableEvidence).toMatchObject({
      crawlAt: '2030-01-02T23:07:00.051Z',
      cmcQuoteAt: '2030-01-02T23:05:00.051Z',
      afterCrawlMs: 55 * MIN + 9_949,
    });
    // The same stars crawled on the next UTC day are a new key (and a second, overlapping window).
    const next = await intake(row(1, 'abc', 2, '2030-01-03T00:07:00.040Z'), {
      scanCommitAt: '2030-01-03T00:07:03.100Z',
    });
    expect(next.created).toHaveLength(1);
    expect(await db.getRepository(ObsEvent).countBy({ cmcId: 1 })).toBe(2);

    // Without a scan record: the event's own commit, labelled uncertain.
    await intake(row(2, 'def', 1, '2030-01-03T05:07:00.000Z'));
    o = await obsOf(2);
    expect(o.actionableSource).toBe('EVENT_COMMIT');
    expect(o.observationStart!.toISOString()).toBe('2030-01-03T05:13:00.000Z');
    expect(o.actionableEvidence).toMatchObject({ uncertain: true });

    // An observation without a start (as before the change) gets one from the server's records.
    await db.query(
      `UPDATE lbank_observation SET observation_start = NULL, observation_end = NULL, actionable_at = NULL, actionable_source = NULL WHERE id = $1`,
      [o.id],
    );
    await runJob('2030-01-03T06:00:00Z');
    o = await obsOf(2);
    expect(o.actionableSource).toBe('JOB_FIRST_SEEN');
    expect(o.observationStart!.toISOString()).toBe('2030-01-03T06:00:00.000Z');
    expect((await app.get(ObservationReadService).routingCheck()).ok).toBe(true);
    // Never earlier than the crawl (database check).
    await expect(
      db.query(
        `UPDATE lbank_observation SET observation_start = t0 - interval '1 second', observation_end = t0 - interval '1 second' + interval '168 hours' WHERE id = $1`,
        [o.id],
      ),
    ).rejects.toThrow(/lbank_observation_start_after_crawl/);
  });
});

describe('LBank Spot measurement (rules v2)', () => {
  it('reference = first verified trade after the start; extremes = verified trades in exactly 168 h; frozen when final', async () => {
    await setCutover();
    await futuresList('2030-01-01T20:00:00Z');
    const S = t('2030-01-02T00:15:32.457Z').getTime();
    const sm = t('2030-01-02T00:15:00Z').getTime();
    const end = S + 168 * H;
    const em = Math.floor(end / MIN) * MIN;
    // Start minute: a trade before the start (never counted), then the reference.
    minute('abc_usdt', sm, [
      [10_000, '7'],
      [40_123, '1.01', '3'],
    ]);
    // A candle whose High is only its carried OPEN: its trades are at most 1.1.
    const A = sm + 100 * MIN;
    minute('abc_usdt', A, [
      [5_000, '1', '1'],
      [6_000, '1.1', '1'],
    ]);
    lbank.barOverride.set('abc_usdt', new Map([[A, ['1.3', '1.3', '1', '1.1', '2']]]));
    const B = sm + 2000 * MIN; // the real highest trade
    minute('abc_usdt', B, [[12_345, '1.25', '4']]);
    // Last minute: trades before the end count; at the end and after do not.
    minute('abc_usdt', em, [
      [32_000, '0.7'],
      [32_457, '0.1'],
      [50_000, '9'],
    ]);
    // Before the signal: never counted.
    lbank.shape.set('abc_usdt', new Map([[sm - 30 * MIN, ['70', '0.01']]]));
    await intake(row(1, 'abc', 3, '2030-01-02T00:07:00.078Z', { price: new D('1.003') }), {
      scanCommitAt: '2030-01-02T00:15:32.457Z',
    });

    await runJob('2030-01-02T00:20:00Z'); // evidence lists are read near the signal (≤ 2 h)
    await runJob('2030-01-02T03:20:00Z');
    let o = await obsOf(1);
    expect(o.status).toBe('ACTIVE');
    expect(o.reasons).toContain('WINDOW_OPEN');
    expect(o.referenceStatus).toBe('VERIFIED');
    expect(o.referencePrice!.toFixed()).toBe('1.01');
    expect(o.referenceAt!.toISOString()).toBe('2030-01-02T00:15:40.123Z');
    expect(o.referenceDelayMs).toBe(7_666);
    expect(o.referenceDelayed).toBe(false);
    expect(o.highestPrice!.toFixed()).toBe('1.1'); // provisional, trade-verified (not the 1.3 OPEN)
    expect(o.eligibility).toBe('SPOT_AND_FUTURES');
    expect(o.dataThrough!.toISOString()).toBe('2030-01-02T03:19:00.000Z');
    expect(o.lastSourceFetchAt!.toISOString()).toBe('2030-01-02T03:20:00.000Z');

    await runJob(new Date(end + 10 * MIN).toISOString());
    o = await obsOf(1);
    expect(o.status).toBe('FINAL');
    expect(o.reasons).toEqual([]);
    expect(o.minutesExpected).toBe(10_081);
    expect(o.minutesPresent).toBe(10_081);
    expect(o.gaps).toEqual([]);
    expect(o.highestPrice!.toFixed()).toBe('1.25');
    expect(o.highestAt!.getTime()).toBe(B + 12_345);
    expect(o.lowestPrice!.toFixed()).toBe('0.7');
    expect(o.lowestAt!.getTime()).toBe(em + 32_000);
    expect(o.highestReturnPct!.toFixed()).toBe(forStorage(pctChange(new D('1.25'), new D('1.01'))));
    expect(o.lowestReturnPct!.toFixed()).toBe(forStorage(pctChange(new D('0.7'), new D('1.01'))));
    expect(o.extremesOrder).toBe('HIGH_FIRST');
    expect(o.lowBeforeHighestPrice!.toFixed()).toBe('1');
    expect(o.extremesProven).toBe(true);
    expect(o.evidenceSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(o.finalizedAt).not.toBeNull();
    // Only the minutes the rules needed were read trade by trade, never the whole window.
    const checked = await db.query(`SELECT count(*)::int AS n FROM lbank_spot_trade_minute`);
    expect(checked[0].n).toBeLessThanOrEqual(8);
    expect(lbank.tradeRequests.length).toBeLessThanOrEqual(12);
    const results = await db.getRepository(ObservationResult).findBy({ observationId: o.id });
    expect(results.map((r) => [r.resultVersion, r.status, r.rulesVersion])).toEqual([
      [1, 'FINAL', OBSERVATION_RULES_VERSION],
    ]);
    expect(results[0]!.referencePrice!.toFixed()).toBe('1.01');
    // Candles: one look-back hour (23:15 …) and every minute touching the window, nothing after.
    expect(await db.getRepository(SpotCandle).count()).toBe(60 + 10_081);

    // Frozen: neither the observation nor its result can change; trades are immutable.
    await expect(
      db.query(`UPDATE lbank_observation SET highest_return_pct = 99 WHERE id = $1`, [o.id]),
    ).rejects.toThrow(/frozen/);
    await expect(db.query(`DELETE FROM lbank_observation_result`)).rejects.toThrow(/append-only/);
    await expect(db.query(`UPDATE lbank_spot_trade SET price = 2`)).rejects.toThrow(/immutable/);
    await expect(db.query(`UPDATE lbank_spot_trade_minute SET error = 'x'`)).rejects.toThrow(
      /verified minute is immutable/,
    );
    expect((await runJob(new Date(end + 70 * MIN).toISOString())).finalized).toBe(0);
  });

  it('trades.do boundary: a trade exactly at the start is the reference; one exactly at the end is not counted', async () => {
    await setCutover();
    await futuresList('2030-01-01T20:00:00Z');
    const S = t('2030-01-02T00:15:32.457Z').getTime();
    const sm = t('2030-01-02T00:15:00Z').getTime();
    const end = S + 168 * H;
    const em = Math.floor(end / MIN) * MIN;
    minute('abc_usdt', sm, [
      [32_456, '7'], // 1 ms before the start: never counted
      [32_457, '1'], // exactly at the start: the reference
      [40_000, '1.02'],
    ]);
    minute('abc_usdt', em, [
      [32_456, '0.9'], // 1 ms before the end: counted
      [32_457, '0.1'], // exactly at the end: not counted
      [50_000, '9'], // after the end: not counted
    ]);
    await intake(row(1, 'abc', 3, '2030-01-02T00:07:00.078Z', { price: new D('1.003') }), {
      scanCommitAt: '2030-01-02T00:15:32.457Z',
    });
    await runJob('2030-01-02T00:20:00Z');
    let o = await obsOf(1);
    expect(o.observationStart!.getTime()).toBe(S);
    expect(o.referenceTradeId).toBe(`abc_usdt-${sm}-1`);
    expect(o.referenceAt!.getTime()).toBe(S);
    expect(o.referenceDelayMs).toBe(0);
    // Each minute is read from time = minute − 1 ms: LBank returns trades strictly after `time`.
    const after = () =>
      lbank.tradeRequests.filter((r) => r.symbol === 'abc_usdt').map((r) => r.afterMs);
    expect(after()).toContain(sm - 1);

    await runJob(new Date(end + 10 * MIN).toISOString());
    o = await obsOf(1);
    expect(o.status).toBe('FINAL');
    expect(after()).toContain(em - 1);
    expect(o.lowestTradeId).toBe(`abc_usdt-${em}-0`);
    expect(o.lowestPrice!.toFixed()).toBe('0.9');
    expect(o.lowestAt!.getTime()).toBe(end - 1);
    expect(o.highestPrice!.toFixed()).toBe('1.02'); // not the pre-start 7 nor the post-end 9
  });

  it('overlapping events share candles and trade checks; each has its own window; archives keep the path', async () => {
    await setCutover();
    await intake(row(1, 'abc', 1, '2030-01-02T00:07:00Z'), {
      scanCommitAt: '2030-01-02T00:07:05.000Z',
    });
    await intake(row(1, 'abc', 2, '2030-01-02T06:07:00Z'), {
      scanCommitAt: '2030-01-02T06:07:04.000Z',
    });
    await runJob('2030-01-02T12:00:00Z');
    const stored = await db.getRepository(SpotCandle).count();
    expect(stored).toBe(
      (t('2030-01-02T11:59:00Z').getTime() - t('2030-01-01T23:07:00Z').getTime()) / MIN,
    );
    const [a, b] = [await obsOf(1, 1), await obsOf(1, 2)];
    expect([a.status, b.status]).toEqual(['ACTIVE', 'ACTIVE']);
    expect(a.referenceAt!.toISOString()).toBe('2030-01-02T00:07:30.000Z');
    expect(b.referenceAt!.toISOString()).toBe('2030-01-02T06:07:30.000Z');
    expect([a.referenceDelayMs, b.referenceDelayMs]).toEqual([25_000, 26_000]);

    const read = app.get(ObservationReadService);
    const ov = (await read.overlaps(a.id))!;
    expect(ov.coin).toEqual({ cmcId: 1, events: 2 });
    expect(ov.overlaps.map((x) => [x.id, x.relation, x.overlapHours])).toEqual([
      [b.id, 'same_utc_day', '162.0'],
    ]);
    expect(ov.overlaps[0]!.overlapStart).toBe('2030-01-02T06:07:04.000Z');
    expect((await read.overlaps(b.id))!.overlaps.map((x) => x.id)).toEqual([a.id]);
    expect(await read.overlaps('00000000-0000-4000-8000-000000000000')).toBeNull();

    // Retention: never a candle an unfinished observation needs; afterwards whole UTC days are
    // archived (gzip CSV + SHA-256) before the raw rows go, and read back from the archive.
    const candles = app.get(CandleStoreService);
    const pair = await db.getRepository(SpotPair).findOneByOrFail({ symbol: 'abc_usdt' });
    const before = await candles.loadBars(
      pair.id,
      t('2030-01-01T00:00:00Z').getTime(),
      t('2030-01-03T00:00:00Z').getTime(),
    );
    expect(await candles.prune(t('2030-01-20T00:00:00Z'), 7)).toEqual({
      deleted: 0,
      archivedDays: 0,
    });
    await db.query(`UPDATE lbank_observation SET finalized_at = '2030-01-09T12:00:00Z'`);
    expect(await candles.prune(t('2030-01-20T00:00:00Z'), 7)).toEqual({
      deleted: stored,
      archivedDays: 2,
    });
    expect(await db.getRepository(SpotCandle).count()).toBe(0);
    const after = await candles.loadBars(
      pair.id,
      t('2030-01-01T00:00:00Z').getTime(),
      t('2030-01-03T00:00:00Z').getTime(),
    );
    expect(after.map((x) => [x.openMs, x.close.toFixed(), x.volume.toFixed()])).toEqual(
      before.map((x) => [x.openMs, x.close.toFixed(), x.volume.toFixed()]),
    );
    expect(await db.getRepository(CandleArchive).count()).toBe(2);
    await expect(db.query(`DELETE FROM lbank_spot_candle_archive`)).rejects.toThrow(/immutable/);
    expect(await candles.prune(t('2030-01-20T00:00:00Z'), 0)).toEqual({
      deleted: 0,
      archivedDays: 0,
    });
  });

  it('gaps, outages, delisting, ambiguity and a quiet window each end with their own explicit status', async () => {
    await setCutover();
    const t0 = '2030-01-02T00:07:00Z';
    const commit = '2030-01-02T00:07:06.000Z';
    // abc: a 30-minute hole inside the window that never comes back.
    lbank.gaps.set('abc_usdt', [
      [t('2030-01-03T00:00:00Z').getTime(), t('2030-01-03T00:30:00Z').getTime()],
    ]);
    lbank.unsupported.add('def_usdt');
    // thin: listed and answering, but not one trade in the window.
    lbank.quiet.set('thin_usdt', [[0, t('2030-02-01T00:00:00Z').getTime()]]);
    // mno: LBank is down at first (candles and trades): an outage, never a quiet market.
    lbank.klinesDown.add('mno_usdt');
    lbank.tradesDown.add('mno_usdt');
    await intake(row(1, 'abc', 1, t0), { scanCommitAt: commit });
    await intake(row(2, 'def', 1, t0), { scanCommitAt: commit });
    await intake(row(3, 'thin', 1, t0), { scanCommitAt: commit });
    await intake(row(6, 'mno', 1, t0), { scanCommitAt: commit });
    await intake(
      row(4, 'ghi', 1, t0, {
        lbankPairs: [
          usdt('ghi'),
          {
            ...usdt('ghi'),
            marketPair: 'GHI2/USDT',
            marketUrl: 'https://www.lbank.com/en-US/trade/ghi2_usdt/',
          },
        ],
      }),
      { scanCommitAt: commit },
    );
    await intake(
      row(5, 'jkl', 1, t0, {
        lbankPairs: [
          {
            ...usdt('jkl'),
            quoteSymbol: 'USDC',
            marketUrl: 'https://www.lbank.com/en-US/trade/jkl_usdc/',
          },
        ],
      }),
      { scanCommitAt: commit },
    );

    let run = await runJob('2030-01-02T00:30:00Z');
    expect(run.status).toBe('partial'); // the trades outage is a failure, never "no trades"
    expect((await obsOf(2)).status).toBe('DATA_UNAVAILABLE');
    expect((await obsOf(2)).reasons).toContain('PAIR_UNSUPPORTED_BY_API');
    expect((await obsOf(4)).status).toBe('MAPPING_AMBIGUOUS');
    expect((await obsOf(5)).reasons).toEqual(['NO_USDT_PAIR']);
    let m = await obsOf(6);
    expect(m.status).toBe('ACTIVE');
    expect(m.referenceStatus).toBe('PENDING');
    expect(m.reasons).toEqual(expect.arrayContaining(['REFERENCE_PENDING', 'FETCH_ERROR']));
    expect(m.lastFetchError).toMatch(/ECONNREFUSED/);
    expect(m.minutesPresent).toBe(0);
    expect(m.gaps[0]).toMatchObject({ state: 'FETCH_FAILED' }); // not "no trades", not "no bar"
    expect(m.lastSourceFetchAt).toBeNull();

    // Candles are back, trades still down: the reference minute cannot be verified yet.
    lbank.klinesDown.clear();
    run = await runJob('2030-01-02T01:00:00Z');
    expect(run.status).toBe('partial'); // the trades are still failing
    m = await obsOf(6);
    expect(m.minutesPresent).toBeGreaterThan(0);
    expect(m.referenceStatus).toBe('PENDING');
    expect(m.gaps).toContainEqual(
      expect.objectContaining({ state: 'FETCH_FAILED', detail: 'reference search: FETCH_FAILED' }),
    );
    const q = await obsOf(3);
    expect([q.status, q.referenceStatus]).toEqual(['ACTIVE', 'PENDING']); // quiet so far, window open

    // The outage ends: the same minutes are read again and the reference is recovered.
    lbank.tradesDown.clear();
    run = await runJob('2030-01-02T01:30:00Z');
    expect(run.status).toBe('succeeded');
    expect(run.fetchedNewData).toBe(true);
    m = await obsOf(6);
    expect(m.referenceStatus).toBe('VERIFIED');
    expect(m.referenceAt!.toISOString()).toBe('2030-01-02T00:07:30.000Z');

    await runJob('2030-01-09T00:30:00Z');
    let o = await obsOf(1);
    expect(o.status).toBe('ACTIVE'); // gaps are retried for a day after the window
    expect(o.minutesMissing).toBe(30);
    expect(o.gaps).toContainEqual({
      from: '2030-01-03T00:00:00.000Z',
      to: '2030-01-03T00:30:00.000Z',
      state: 'NO_BAR',
    });
    expect((await obsOf(6)).status).toBe('FINAL');
    expect((await obsOf(3)).status).toBe('NO_TRADES');
    expect((await obsOf(3)).highestReturnPct).toBeNull();
    await runJob('2030-01-10T00:30:00Z');
    o = await obsOf(1);
    expect(o.status).toBe('PARTIAL');
    expect(o.reasons).toContain('MISSING_BARS');
    expect(o.highestReturnPct).not.toBeNull(); // values over the covered part stay visible
    const summary = await app.get(ObservationReadService).summary();
    expect(summary.summary.final.events).toBe(1); // mno only
    expect(summary.summary.partial.events).toBe(1);
    expect(summary.summary.noTrades.events).toBe(1);
    expect(summary.summary.unmeasured.events).toBe(3);
  });

  it('reads a minute’s trades completely: pages by time − 1, de-duplicates, refuses what cannot be proven', async () => {
    await setCutover();
    await intake(row(1, 'abc', 1, '2030-01-02T00:07:00Z'), {
      scanCommitAt: '2030-01-02T00:07:05Z',
    });
    lbank.nowMs = t('2030-01-02T02:00:00Z').getTime();
    const pair = await db.getRepository(SpotPair).findOneByOrFail({ symbol: 'abc_usdt' });
    const store = app.get(TradeStoreService);
    const m = t('2030-01-02T01:00:00Z').getTime();
    // 700 trades, 3 per millisecond around the page boundary: two pages, nothing lost or doubled.
    minute(
      'abc_usdt',
      m,
      Array.from(
        { length: 700 },
        (_, i) => [1_000 + Math.floor(i / 3), '1', '1'] as [number, string, string],
      ),
    );
    const bar = (v: string) => ({
      openMs: m,
      open: new D('1'),
      high: new D('1'),
      low: new D('1'),
      close: new D('1'),
      volume: new D(v),
    });
    let r = await store.checkMinute(pair, bar('700'), t('2030-01-02T02:00:00Z'));
    expect([r.check.status, r.check.tradeCount, r.requests]).toEqual(['VERIFIED', 700, 2]);
    expect(await db.getRepository(SpotTrade).count()).toBe(700);
    // More than a page in one millisecond cannot be paged past: unverified, no endless loop.
    const m2 = m + MIN;
    minute(
      'abc_usdt',
      m2,
      Array.from({ length: 650 }, () => [500, '1', '1'] as [number, string, string]),
    );
    r = await store.checkMinute(pair, { ...bar('650'), openMs: m2 }, t('2030-01-02T02:00:00Z'));
    expect(r.check.status).toBe('PAGING_INCOMPLETE');
    expect(r.check.error).toMatch(/one millisecond/);
    // Fewer trades than the candle counts: unverified; more: verified, the surplus recorded.
    const m3 = m + 2 * MIN;
    minute('abc_usdt', m3, [[1_000, '1', '3']]);
    r = await store.checkMinute(pair, { ...bar('5'), openMs: m3 }, t('2030-01-02T02:00:00Z'));
    expect(r.check.status).toBe('TRADES_BELOW_CANDLE');
    const m4 = m + 3 * MIN;
    minute('abc_usdt', m4, [[1_000, '1', '6']]);
    r = await store.checkMinute(pair, { ...bar('5'), openMs: m4 }, t('2030-01-02T02:00:00Z'));
    expect(r.check.status).toBe('VERIFIED');
    const [row4] = await db.query(
      `SELECT candle_surplus::text AS s FROM lbank_spot_trade_minute WHERE minute_at = $1`,
      [new Date(m4)],
    );
    expect(row4.s).toBe('1');
  });

  it('classifies Spot / Futures from evidence before and after the signal; unknown stays unknown', async () => {
    await setCutover();
    // No CMC futures list before the signal: Futures UNKNOWN even though LBank lists ABCUSDT now.
    await intake(row(1, 'abc', 1, '2030-01-02T00:07:00Z'), {
      scanCommitAt: '2030-01-02T00:07:05Z',
    });
    await runJob('2030-01-02T00:20:00Z');
    const o = await obsOf(1);
    expect(o.futuresStatus).toBe('UNKNOWN');
    expect(o.eligibility).toBe('SPOT_FUTURES_UNKNOWN');
    expect((o.eligibilityEvidence as { futures: { reasons: string[] } }).futures.reasons).toEqual([
      'FUTURES_LIST:LIST_NOT_FETCHED',
    ]);
  });

  it('lists, filters, sorts, summarizes and exports the displayed (v2) values; UI text names the same rules', async () => {
    await setCutover();
    const commit = '2030-01-02T00:07:05.000Z';
    // ABC: one isolated low print in a minute of its own (flagged, kept).
    minute('abc_usdt', t('2030-01-03T00:00:00Z').getTime(), [[26_747, '0.5', '7']]);
    await intake(row(1, 'abc', 3, '2030-01-02T00:07:00Z'), { scanCommitAt: commit });
    await intake(row(2, 'def', 1, '2030-01-02T00:07:00Z'), { scanCommitAt: commit });
    lbank.unsupported.add('def_usdt');
    // Every checked minute is counted once as verified or not, including the spike-context checks.
    for (const at of ['2030-01-02T00:20:00Z', '2030-01-09T00:20:00Z']) {
      const { trades } = await runJob(at);
      expect(trades.minutesChecked).toBeGreaterThan(0);
      expect(trades.verified + trades.failed).toBe(trades.minutesChecked);
    }
    const read = app.get(ObservationReadService);
    const all = await read.list({});
    expect(all.total).toBe(2);
    expect((await read.list({ status: 'FINAL' })).rows.map((r) => r.symbol)).toEqual(['ABC']);
    expect(
      (await read.list({ eligibility: 'SPOT_UNAVAILABLE' })).rows.map((r) => r.symbol),
    ).toEqual(['DEF']);
    expect((await read.list({ stars: 3 })).total).toBe(1);
    expect((await read.list({ coverage: 'complete' })).total).toBe(1);
    expect((await read.list({ flags: 'spike' })).rows.map((r) => r.symbol)).toEqual(['ABC']);
    expect((await read.list({ flags: 'none' })).rows.map((r) => r.symbol)).toEqual(['DEF']);
    expect((await read.list({ search: 'de' })).rows.map((r) => r.symbol)).toEqual(['DEF']);
    expect((await read.list({ sort: 'lowest', dir: 'asc' })).rows[0]!.symbol).toBe('ABC');
    const abc = (await read.list({ search: 'abc' })).rows[0]!;
    expect(abc.cmcPriceUsd).toBe('1.002');
    expect(abc.reference).toMatchObject({ status: 'VERIFIED', price: '1', delayMs: 25_000 });
    expect(abc.lowest).toMatchObject({ price: '0.5', pct: '-50' });
    expect(abc.highest).toMatchObject({ price: '1', pct: '0' });
    expect(abc.flags).toEqual(expect.arrayContaining(['SINGLE_TRADE_LOW']));
    expect(abc.window).toMatchObject({ start: '2030-01-02T00:07:05.000Z', source: 'SCAN_COMMIT' });
    expect(abc.provisional).toBe(false);
    expect(abc.rulesVersion).toBe(OBSERVATION_RULES_VERSION);
    const detail = (await read.detail(abc.id))!;
    expect(detail.flagsEvidence).toMatchObject({
      singleTradeLow: { minuteTrades: 1, previousTrade: { price: '1' }, nextTrade: { price: '1' } },
    });
    const s = await read.summary();
    expect(s.rulesVersion).toBe(OBSERVATION_RULES_VERSION);
    expect(s.summary.final).toMatchObject({ events: 1, coins: 1 });
    expect(s.summary.final.flagged.singleTrade).toEqual({ events: 1, coins: 1 });
    expect(s.summary.unmeasured).toEqual({ events: 1, coins: 1 });
    expect(s.priceSource).toMatch(/LBank Spot trades/);
    expect(s.lastRun).toMatchObject({ fetchedNewData: true });
    const csv = await read.csv({});
    const [head, ...lines] = csv.trim().split('\n');
    expect(head).toMatch(/^observation_id,event_id,cmc_id/);
    for (const col of [
      'observation_start_utc',
      'reference_trade_id',
      'highest_return_pct',
      'lowest_return_pct',
      'flags',
      'rules_version',
    ])
      expect(head!.split(',')).toContain(col);
    expect(lines).toHaveLength(2);
    expect(csv).toContain(OBSERVATION_RULES_VERSION);
    expect(csv).toContain('SYNTHETIC');
    // The help modal states the same rules version and the star rule (rises or falls).
    const guides = readFileSync('front/src/components/guides.tsx', 'utf8');
    expect(guides).toContain(OBSERVATION_RULES_VERSION);
    expect(guides).toMatch(/higher or lower/);
  });

  it('Overview ranking: one venue, the whole filtered set, deterministic ties; not-ranked rows counted', async () => {
    await setCutover();
    const commit = '2030-01-02T00:07:05.000Z';
    await intake(row(1, 'abc', 3, '2030-01-02T00:07:00Z'), { scanCommitAt: commit });
    await intake(row(2, 'def', 1, '2030-01-02T00:07:00Z'), { scanCommitAt: commit });
    await intake(row(3, 'ghi', 2, '2030-01-02T00:07:00Z'), { scanCommitAt: commit });
    lbank.unsupported.add('def_usdt');
    await runJob('2030-01-02T00:20:00Z');
    await runJob('2030-01-02T00:40:00Z');
    const read = app.get(ObservationReadService);
    const abc = await obsOf(1);
    const ghi = await obsOf(3);
    expect([abc.status, ghi.status]).toEqual(['ACTIVE', 'ACTIVE']);
    // Controlled values (test database only): an exact tie, decided by start then id.
    await db.query(`UPDATE lbank_observation SET highest_return_pct = 35.5 WHERE id = ANY($1)`, [
      [abc.id, ghi.id],
    ]);
    const now = t('2030-01-02T01:00:00Z');
    const top = await read.topRises({ venue: 'spot', status: 'all', since: '24h', limit: 10, now });
    expect(top.rows.map((r) => r.id)).toEqual([abc.id, ghi.id].sort());
    expect(top.ranked).toBe(2);
    expect(top.byPhase).toEqual({ active: 2, final: 0 });
    expect(top.notRanked).toEqual({ DATA_UNAVAILABLE: 1 });
    expect(top.rulesVersion).toBe(OBSERVATION_RULES_VERSION);
    // Each row is the event's own observation (Details, Chart) with its own time to high.
    expect(top.rows[0]!.timeToHigh.basis).toBe('SPOT_TRADE_TIME');
    // A higher value moves ahead; filters apply before the limit.
    await db.query(`UPDATE lbank_observation SET highest_return_pct = 36 WHERE id = $1`, [ghi.id]);
    const again = await read.topRises({
      venue: 'spot',
      status: 'all',
      since: '24h',
      limit: 1,
      now,
    });
    expect(again.rows.map((r) => r.symbol)).toEqual(['GHI']);
    expect(again.ranked).toBe(2);
    expect(
      (
        await read.topRises({ venue: 'spot', status: 'all', since: '24h', stars: 3, limit: 5, now })
      ).rows.map((r) => r.symbol),
    ).toEqual(['ABC']);
    expect(
      (await read.topRises({ venue: 'spot', status: 'final', since: '24h', limit: 5, now })).rows,
    ).toEqual([]);
    // The lookback is on the window start: the events lie outside "24 h" a day later.
    const later = t('2030-01-03T00:08:00Z');
    expect(
      (await read.topRises({ venue: 'spot', status: 'all', since: '24h', limit: 5, now: later }))
        .ranked,
    ).toBe(0);
    // Futures: ranked only from Futures rows of the current method; nothing from Spot leaks in.
    const fut = await read.topRises({
      venue: 'futures',
      status: 'all',
      since: '24h',
      limit: 5,
      now,
    });
    expect(fut.rulesVersion).toBe(FUTURES_QUOTE_RULES_VERSION);
    for (const r of fut.rows) expect(r.futuresSampled?.highest?.pct).toBeTruthy();
    expect(fut.ranked + Object.values(fut.notRanked).reduce((a, b) => a + b, 0)).toBe(3);

    const att = await read.attention();
    expect(att.spot.openWindows).toBe(2);
    expect(att.spot.pairsWithFetchErrors).toBeGreaterThanOrEqual(0);
    expect(att.spot.activeWithGaps).toBe(
      Number(
        (
          (await db.query(
            `SELECT count(*) AS n FROM lbank_observation WHERE status = 'ACTIVE' AND jsonb_array_length(gaps) > 0`,
          )) as [{ n: string }]
        )[0].n,
      ),
    );
  });

  it('Overview unique coins: grouped by CMC id over the whole set, the representative row is one event, history complete', async () => {
    await setCutover();
    const commit = '2030-01-02T00:07:05.000Z';
    // Coin 1 has two events (3★ and 1★, same day); coin 3 one; coin 2 cannot be ranked.
    await intake(row(1, 'abc', 3, '2030-01-02T00:07:00Z'), { scanCommitAt: commit });
    await intake(row(1, 'abc', 1, '2030-01-02T00:07:00Z'), { scanCommitAt: commit });
    await intake(row(2, 'def', 1, '2030-01-02T00:07:00Z'), { scanCommitAt: commit });
    await intake(row(3, 'ghi', 2, '2030-01-02T00:07:00Z'), { scanCommitAt: commit });
    lbank.unsupported.add('def_usdt');
    await runJob('2030-01-02T00:20:00Z');
    await runJob('2030-01-02T00:40:00Z');
    const read = app.get(ObservationReadService);
    const ids = (await db.query(
      `SELECT o.id, e.cmc_id, e.star_count FROM lbank_observation o JOIN lbank_obs_event e ON e.id = o.event_id`,
    )) as Array<{ id: string; cmc_id: number; star_count: number }>;
    const idOf = (cmc: number, stars: number) =>
      ids.find((x) => Number(x.cmc_id) === cmc && x.star_count === stars)!.id;
    const abc3 = idOf(1, 3);
    const abc1 = idOf(1, 1);
    const ghi = idOf(3, 2);
    // Controlled values (test database only): the 1★ event of coin 1 has the higher rise and a
    // different low; the 3★ one has the higher star. Coin 1's best beats coin 3.
    await db.query(
      `UPDATE lbank_observation SET highest_return_pct = $2, lowest_return_pct = $3 WHERE id = $1`,
      [abc1, '50', '-1'],
    );
    await db.query(
      `UPDATE lbank_observation SET highest_return_pct = $2, lowest_return_pct = $3 WHERE id = $1`,
      [abc3, '40', '-30'],
    );
    await db.query(`UPDATE lbank_observation SET highest_return_pct = 45 WHERE id = $1`, [ghi]);
    const now = t('2030-01-02T01:00:00Z');
    const q = { venue: 'spot' as const, status: 'all' as const, since: '24h' as const, now };

    const ev = await read.topRises({ ...q, limit: 15 });
    expect(ev.rows.map((r) => r.id)).toEqual([abc1, ghi, abc3]); // the event view repeats ABC

    const u = await read.topRiseCoins({ ...q, limit: 15 });
    expect(u.coins.map((c) => [c.rank, c.cmcId, c.signals, c.representativeId])).toEqual([
      [1, 1, 2, abc1],
      [2, 3, 1, ghi],
    ]);
    // Every representative value is that one event's: 1★, its own low, not the group's 3★ or -30 %.
    const rep = u.coins[0]!.representative;
    expect([rep.id, rep.stars, rep.lowest?.pct]).toEqual([
      abc1,
      1,
      expect.stringMatching(/^-1(\.0+)?$/),
    ]);
    expect(u.counts).toEqual({
      matchingEvents: 4,
      rankEligibleEvents: 3,
      eligibleAssets: 2,
      assetsWithoutEligible: 1,
      noVenueRow: 0,
    });
    expect(u.counts.rankEligibleEvents).toBe(ev.ranked);
    expect(u.notRanked).toEqual({ DATA_UNAVAILABLE: 1 });

    // The history: the same population (same asOf), every event, representative first.
    const h = await read.topRiseHistory({ ...q, cmcId: 1, asOf: new Date(u.asOf) });
    expect(h.total).toBe(u.coins[0]!.signals);
    expect(h.events.map((e) => e.row.id)).toEqual([abc1, abc3]);
    expect(h.representativeId).toBe(abc1);
    const h2 = await read.topRiseHistory({ ...q, cmcId: 2, asOf: new Date(u.asOf) });
    expect(h2.events.map((e) => [e.rankable, e.reason])).toEqual([[false, 'DATA_UNAVAILABLE']]);

    // A stars filter applies before grouping: with 3★ only, coin 1 is represented by its 3★ event.
    const s3 = await read.topRiseCoins({ ...q, stars: 3, limit: 15 });
    expect(s3.coins.map((c) => [c.cmcId, c.signals, c.representativeId])).toEqual([[1, 1, abc3]]);
    // The limit comes after grouping and ranking.
    expect((await read.topRiseCoins({ ...q, limit: 1 })).coins.map((c) => c.cmcId)).toEqual([1]);
    // Futures: its own population, never Spot values.
    const fu = await read.topRiseCoins({ ...q, venue: 'futures', limit: 15 });
    for (const c of fu.coins) expect(c.representative.futuresSampled?.highest?.pct).toBeTruthy();
    expect(fu.counts.matchingEvents + fu.counts.noVenueRow).toBe(4);
  });

  it('Overview top 5 over more than 500 events: no early cap, checked against a plain-SQL reference ranking', async () => {
    await setCutover();
    // Controlled data (test database only): 516 published events on three UTC dates. The newest two
    // dates hold 510 events of coins 2–86; the oldest holds coin 1 (the best rise) and coin 999, so
    // in detection order (newest first) both lie after position 500.
    const publish = async (crawlIso: string, commitIso: string, cmcIds: number[]) => {
      const b = await batch(crawlIso);
      const at = t(crawlIso).getTime();
      const run = await db.getRepository(PipelineRun).save(
        db.getRepository(PipelineRun).create({
          kind: `test-bulk-${at}`,
          slotTime: b.slotTime,
          providerId: P,
          status: 'running',
          startedAt: new Date(at),
          isLiveData: false,
        }),
      );
      await db.getRepository(PipelineStage).insert({
        runId: run.id,
        stage: 'scan',
        status: 'succeeded',
        startedAt: new Date(at + 1_000),
        finishedAt: t(commitIso),
      });
      const rows = cmcIds.flatMap((id) => [1, 2, 3].map((s) => row(id, `c${id}`, s, crawlIso)));
      await app.get(ObservationIntakeService).intake(b, 'PUBLISHED', rows, CUTOVER, {
        now: new Date(t(commitIso).getTime() + 1),
        pipelineRunId: run.id,
        clock: () => new Date(at + 6 * MIN),
      });
    };
    const others = Array.from({ length: 85 }, (_, i) => i + 2);
    await publish('2030-01-02T00:07:00Z', '2030-01-02T00:07:05Z', [1, 999]);
    await publish('2030-01-03T00:07:00Z', '2030-01-03T00:07:05Z', others);
    await publish('2030-01-04T00:07:00Z', '2030-01-04T00:07:05Z', others);
    // Every event rankable with a controlled rise: coin c, star s, date d → c + s/10 + d/100 (%);
    // coin 1 far above all (900 + …), coin 999 lowest (0.5 + …).
    await db.query(
      `UPDATE lbank_observation o
          SET status = 'ACTIVE', reference_status = 'VERIFIED', reference_price = 1,
              highest_return_pct = CASE e.cmc_id WHEN 1 THEN 900 WHEN 999 THEN 0.5 ELSE e.cmc_id END
                + e.star_count / 10.0 + extract(day FROM e.detected_utc_date) / 100.0,
              lowest_return_pct = -1
         FROM lbank_obs_event e WHERE e.id = o.event_id`,
    );
    const read = app.get(ObservationReadService);
    const now = t('2030-01-05T00:00:00Z');
    const q = { venue: 'spot' as const, status: 'all' as const, since: '7d' as const, now };

    // The list endpoint pages at most 500 rows; its total is a separate count, so a capped page is
    // never mistaken for the total.
    const page = await read.list({ limit: 1000 });
    expect([page.rows.length, page.total]).toEqual([500, 516]);
    const firstPageCmcIds = new Set(page.rows.map((r) => r.cmcId));
    expect(firstPageCmcIds.has(1)).toBe(false); // an early cap would have lost the best coin

    const u = await read.topRiseCoins({ ...q, limit: 5 });
    expect(u.counts).toEqual({
      matchingEvents: 516,
      rankEligibleEvents: 516,
      eligibleAssets: 87,
      assetsWithoutEligible: 0,
      noVenueRow: 0,
    });
    // Reference ranking in plain SQL over the whole table (independent of the TypeScript rules).
    const ref = (await db.query(
      `SELECT cmc_id, id, n FROM (
         SELECT DISTINCT ON (e.cmc_id) e.cmc_id, o.id, o.highest_return_pct, o.observation_start,
                count(*) OVER (PARTITION BY e.cmc_id) AS n
           FROM lbank_observation o JOIN lbank_obs_event e ON e.id = o.event_id
          WHERE o.observation_start >= $1
          ORDER BY e.cmc_id, o.highest_return_pct DESC, o.observation_start, o.id) r
        ORDER BY highest_return_pct DESC, observation_start, id LIMIT 5`,
      [new Date(now.getTime() - 7 * 24 * 3_600_000)],
    )) as Array<{ cmc_id: number; id: string; n: string }>;
    expect(u.coins.map((c) => [c.cmcId, c.representativeId, c.signals])).toEqual(
      ref.map((r) => [Number(r.cmc_id), r.id, Number(r.n)]),
    );
    expect(u.coins.map((c) => c.cmcId)).toEqual([1, 86, 85, 84, 83]);
    expect(u.coins[0]!.representative.stars).toBe(3);
    // Coin 86's history spans both newer dates (and the list's pages): all 6 events.
    const h = await read.topRiseHistory({ ...q, cmcId: 86, asOf: new Date(u.asOf) });
    expect([h.total, h.events.length]).toEqual([6, 6]);
    // A filter applies before the limit: 1★ only, still the best coin first, one signal each.
    const s1 = await read.topRiseCoins({ ...q, stars: 1, limit: 5 });
    expect(s1.counts.matchingEvents).toBe(172);
    expect(s1.coins.map((c) => [c.cmcId, c.signals])).toEqual([
      [1, 1],
      [86, 2],
      [85, 2],
      [84, 2],
      [83, 2],
    ]);
    // Fewer coins than the limit: the 24 h lookback keeps the newest date only (85 coins); none
    // qualify a day later.
    expect((await read.topRiseCoins({ ...q, since: '24h', limit: 5 })).counts.eligibleAssets).toBe(
      85,
    );
    const empty = await read.topRiseCoins({
      ...q,
      since: '24h',
      limit: 5,
      now: t('2030-01-09T00:00:00Z'),
    });
    expect([empty.coins.length, empty.counts.matchingEvents]).toEqual([0, 0]);
  });

  it('rules v1 rows move to v2 with an audit row; a finalized v1 result stays and reopens only through the log', async () => {
    await setCutover();
    await futuresList('2030-01-01T20:00:00Z');
    lbank.spot.push('def_usdt');
    // As on production: the queue was published by a pipeline run whose scan stage is recorded.
    await intake(row(1, 'abc', 1, '2030-01-02T00:07:00.078Z'), {
      scanCommitAt: '2030-01-02T00:15:32.457Z',
    });
    await intake(row(2, 'def', 1, '2030-01-02T00:07:00.078Z'), {
      scanCommitAt: '2030-01-02T00:15:32.457Z',
    });
    // Rows as rules v1 wrote them (crawl-time window, candle-OPEN entry); one already FINAL.
    for (const cmcId of [1, 2]) {
      const o = await obsOf(cmcId);
      const ev = await db.getRepository(ObsEvent).findOneByOrFail({ id: o.eventId });
      await db.query(`DELETE FROM lbank_observation WHERE id = $1`, [o.id]);
      const finalV1 = cmcId === 2;
      await db.query(
        `INSERT INTO lbank_observation (id, event_id, provider_id, is_live, t0, window_end, pair_id, pair_symbol, quote_asset,
           mapping_status, mapping_evidence, spot_status, futures_status, eligibility, eligibility_evidence,
           entry_at, entry_price, entry_delay_ms, entry_stale, high_price, high_bar_at, low_price, low_bar_at,
           max_rise_pct, max_drop_pct, extreme_order, expected_bars, covered_bars, traded_bars, missing_bars,
           missing_ranges, start_unobserved_ms, boundary_unobserved_ms, status, reasons, rules_version,
           result_version, finalized_at)
         VALUES ($1, $2, $3, false, $4, $4::timestamptz + interval '168 hours', $5, $6, 'USDT', 'OK', '{"reasons":[]}',
           'YES', 'NO', 'SPOT_ONLY', '{}', '2030-01-02T00:08:00Z', 1.05, 59922, false, 1.05, '2030-01-02T00:08:00Z',
           0.9, '2030-01-02T05:00:00Z', 0, -14.28, 'HIGH_FIRST', 10079, 10079, 10079, 0, '[]', 59922, 78,
           $7, '{}', $8, $9, $10)`,
        [
          o.id,
          ev.id,
          P,
          ev.detectedAt,
          o.pairId,
          o.pairSymbol,
          finalV1 ? 'FINAL' : 'ACTIVE',
          OBSERVATION_RULES_V1,
          finalV1 ? 1 : 0,
          finalV1 ? '2030-01-09T00:20:00Z' : null,
        ],
      );
      if (finalV1)
        await db.query(
          `INSERT INTO lbank_observation_result (observation_id, result_version, status, eligibility, reasons, rules_version,
             entry_price, max_rise_pct, max_drop_pct, expected_bars, covered_bars, traded_bars, missing_bars, missing_ranges, computed_at)
           VALUES ($1, 1, 'FINAL', 'SPOT_ONLY', '{}', $2, 1.05, 0, -14.28, 10079, 10079, 10079, 0, '[]', '2030-01-09T00:20:00Z')`,
          [o.id, OBSERVATION_RULES_V1],
        );
    }
    const v1Final = await obsOf(2);
    // The database refuses a silent rules change and any edit of a frozen v1 result.
    await expect(
      db.query(`UPDATE lbank_observation SET rules_version = $1 WHERE id = $2`, [
        OBSERVATION_RULES_VERSION,
        v1Final.id,
      ]),
    ).rejects.toThrow(/rules change needs its lbank_obs_rules_change row/);
    await expect(
      db.query(`UPDATE lbank_observation SET max_rise_pct = 5 WHERE id = $1`, [v1Final.id]),
    ).rejects.toThrow(/frozen/);

    const run = await runJob('2030-01-09T00:40:00Z');
    expect(run.rulesChanged).toBe(2);
    expect(run.timingAssigned).toBe(2); // backfilled from the pipeline's scan stage
    const changes = await db.getRepository(ObsRulesChange).find({ order: { fromStatus: 'ASC' } });
    expect(
      changes.map((c) => [c.fromRulesVersion, c.toRulesVersion, c.fromStatus, c.fromResultVersion]),
    ).toEqual([
      [OBSERVATION_RULES_V1, OBSERVATION_RULES_VERSION, 'ACTIVE', 0],
      [OBSERVATION_RULES_V1, OBSERVATION_RULES_VERSION, 'FINAL', 1],
    ]);
    expect(changes[1]!.previous).toMatchObject({ maxRisePct: '0', entry: { price: '1.05' } });
    for (const cmcId of [1, 2]) {
      const o = await obsOf(cmcId);
      expect(o.rulesVersion).toBe(OBSERVATION_RULES_VERSION);
      expect(o.entryPrice!.toFixed()).toBe('1.05'); // the v1 values stay as an audit record
      expect(o.maxRisePct!.toFixed()).toBe('0');
      expect(o.actionableSource).toBe('SCAN_COMMIT');
      expect(o.observationStart!.toISOString()).toBe('2030-01-02T00:15:32.457Z');
      expect(o.referenceStatus).toBe('VERIFIED');
      // The v2 window (from the scan commit) has ended: a v2 result, frozen.
      expect(o.status).toBe('FINAL');
    }
    // The v1 result row is kept; the corrected v2 result is the next version.
    const results = await db.getRepository(ObservationResult).find({
      where: { observationId: v1Final.id },
      order: { resultVersion: 'ASC' },
    });
    expect(results.map((r) => [r.resultVersion, r.rulesVersion, r.status])).toEqual([
      [1, OBSERVATION_RULES_V1, 'FINAL'],
      [2, OBSERVATION_RULES_VERSION, 'FINAL'],
    ]);
    expect(results[0]!.maxDropPct!.toFixed()).toBe('-14.28');
    expect(results[1]!.lowestReturnPct!.toFixed()).toBe('0');
    await expect(
      db.query(`UPDATE lbank_observation SET entry_price = 2 WHERE id = $1`, [v1Final.id]),
    ).rejects.toThrow(/frozen|audit record/);
    const d = (await app.get(ObservationReadService).detail(v1Final.id))!;
    expect(d.legacyV1).toMatchObject({ entryPrice: '1.05', maxRisePct: '0' });
    expect(d.rulesChanges).toHaveLength(1);
    expect(d.displayedRulesVersion).toBe(OBSERVATION_RULES_VERSION);
  });
});

describe('legacy forward test wind-down', () => {
  async function legacyEvent(
    cmcId: number,
    at: string,
    status: ForwardEvent['status'],
    peak: 'EXACT' | 'LOWER_BOUND' | 'NONE',
  ) {
    const r = await app
      .get(ForwardCaptureService)
      .capture(await batch(at), 'PUBLISHED', [row(cmcId, `c${cmcId}`, 1, at)], {
        now: new Date(t(at).getTime() + 5 * MIN),
      });
    const id = r.created[0]!.eventId;
    await db.getRepository(ForwardEvent).update({ id }, { status, resultVersion: 1 });
    await db.getRepository(ForwardOutcome).insert({
      eventId: id,
      resultVersion: 1,
      revisionReason: 'first',
      rulesVersion: 'star-forward-2',
      status,
      coverageStatus: status === 'FINAL' ? 'COMPLETE' : 'INCOMPLETE',
      peakKind: peak,
      peakReturnPct: (peak === 'NONE' ? null : '12.5') as never,
      effectiveHorizonHours: '180' as never,
      day0State: 'EXACT',
      expectedDays: 8,
      completedDays: 8,
      coveredDays: peak === 'NONE' ? 0 : 7,
      missingDates: peak === 'EXACT' ? [] : ['2029-12-30'],
      invalidDates: [],
      reasons: peak === 'EXACT' ? [] : ['HIGH_MISSING'],
      highIds: [] as never,
      contentHash: 'x',
      computedAt: t(at),
    });
    return id;
  }

  it('records explicit terminal outcomes, retires once all are terminal, then stops updating', async () => {
    await setCutover();
    await legacyEvent(11, '2029-12-20T10:07:00Z', 'FINAL', 'EXACT');
    await legacyEvent(12, '2029-12-25T10:07:00Z', 'INCOMPLETE', 'LOWER_BOUND');
    await legacyEvent(13, '2029-12-26T10:07:00Z', 'AWAITING_FINAL_DAY', 'NONE');
    const retire = app.get(ForwardRetirementService);

    // Before the retries end (evaluation_end + 3 days) only the FINAL event is terminal.
    let s = await retire.evaluate(P, t('2030-01-03T00:00:00Z'), { write: true });
    expect(s).toMatchObject({ state: 'closing', events: 3, terminal: 1, pending: 2 });
    expect(await db.getRepository(ForwardLegacyClosure).count()).toBe(1);

    s = await retire.evaluate(P, t('2030-01-06T00:00:00Z'), { write: true });
    expect(s.state).toBe('retired');
    expect(s.retirement).toMatchObject({
      events: 3,
      closures: { FINAL: 1, INCOMPLETE: 1, DATA_UNAVAILABLE: 1 },
      reasons: { STATUS: 2, HIGH_MISSING: 2 },
    });
    const closures = await db
      .getRepository(ForwardLegacyClosure)
      .find({ order: { closure: 'ASC' } });
    expect(closures.map((c) => c.closure).sort()).toEqual([
      'DATA_UNAVAILABLE',
      'FINAL',
      'INCOMPLETE',
    ]);
    // The legacy events and outcomes themselves are untouched.
    expect(await db.getRepository(ForwardEvent).count()).toBe(3);
    expect(await db.getRepository(ForwardOutcome).count()).toBe(3);

    const after = await app
      .get(ForwardTestService)
      .afterPublication(P, (await batch('2030-01-06T01:07:00Z')).id, {
        now: t('2030-01-06T01:10:00Z'),
        pipelineRunId: null,
      });
    expect(after.update).toEqual({ skipped: 'the legacy forward test is retired' });
    expect(after.capture).toMatchObject({ skipped: expect.stringMatching(/after the cutover/) });
    expect(await app.get(PipelineService).startForwardUpdate()).toMatchObject({
      started: false,
      reason: expect.stringMatching(/retired/),
    });
  });
});

describe('fixture mode end to end', () => {
  it('after the cutover the hourly run opens LBank observation events only, and the job measures them', async () => {
    const { FixtureCmcMarket } = await import('../src/modules/sources/fixture/fixture-cmc.js');
    const { FixtureLbankSource } =
      await import('../src/modules/lbank-observation/lbank-market.source.js');
    const clock = { at: new Date() };
    const market = new FixtureCmcMarket(new Date().toISOString().slice(0, 10));
    const mod = await Test.createTestingModule({
      imports: [AppModule.forRoot(testConfig(), { http: false })],
    })
      .overrideProvider(LBANK_MARKET_SOURCE)
      .useValue(new FixtureLbankSource(async () => market, { now: () => clock.at }))
      .compile();
    mod.useLogger(false);
    await mod.init();
    try {
      const mdb = mod.get(DataSource);
      await resetDb(mdb);
      await mod.get(IngestionService).ensureProvider();
      // The real clock throughout: the pipeline records its stage times with it, and the observation
      // start is the recorded scan commit. The cutover is this UTC day's midnight.
      const now = new Date();
      const cutover = new Date(Math.floor(now.getTime() / 86_400_000) * 86_400_000);
      await mod
        .get(CutoverService)
        .set(P, cutover, { now: new Date(cutover.getTime() - 3 * H), setBy: 'test' });

      const pipeline = mod.get(PipelineService);
      clock.at = now;
      const r = await pipeline.runSlot(now);
      expect(r.stages.observe).toBe('succeeded');
      const events = await mdb.getRepository(ObsEvent).find();
      expect(events.length).toBeGreaterThan(0);
      expect(await mdb.getRepository(ForwardEvent).count()).toBe(0);
      expect(await mdb.getRepository(Observation).count()).toBe(events.length);

      clock.at = new Date(Date.now() + 25 * MIN);
      const run = await mod.get(ObservationUpdateService).run(P, { now: clock.at, trigger: 'cli' });
      expect(run.status).toBe('succeeded');
      const observed = await mdb.getRepository(Observation).find();
      const measured = observed.filter((o) => o.referenceStatus === 'VERIFIED');
      expect(measured.length).toBeGreaterThan(0);
      for (const o of measured) {
        expect(o.status).toBe('ACTIVE');
        expect(o.rulesVersion).toBe(OBSERVATION_RULES_VERSION);
        expect(o.actionableSource).toBe('SCAN_COMMIT');
        expect(o.observationStart!.getTime()).toBeGreaterThan(o.t0.getTime());
        expect(o.referenceAt!.getTime()).toBeGreaterThanOrEqual(o.observationStart!.getTime());
        expect(o.referenceDelayMs).toBe(o.referenceAt!.getTime() - o.observationStart!.getTime());
        expect(o.highestReturnPct!.gte(0)).toBe(true);
        expect(o.lowestReturnPct!.lte(0)).toBe(true);
        expect(o.isLive).toBe(false);
      }
      const check = await mod.get(ObservationReadService).routingCheck();
      expect(check).toMatchObject({
        ok: true,
        batchesAfterCutover: 1,
        legacyEventsAfterCutover: 0,
      });
    } finally {
      await mod.close();
    }
  });
});

describe('LBank Futures observed quote (lbank-futures-quote-1)', () => {
  const quotes = () => app.get(FuturesQuoteService);
  const sampler = () => app.get(FuturesSamplerService);
  const S = t('2030-01-02T00:15:32.457Z').getTime(); // the actionable start (scan commit)
  const at = (msAt: number) => {
    lbank.nowMs = msAt;
    const clock = { now: () => new Date(lbank.nowMs) };
    quotes().clock = clock;
    sampler().clock = clock;
  };
  const tick = async (msAt: number) => {
    at(msAt);
    return sampler().tick();
  };
  const publishAt = async (msAt: number, trigger: 'PUBLICATION' | 'RETRY' = 'PUBLICATION') => {
    at(msAt);
    const e = await db.getRepository(ObsEvent).findOneByOrFail({ cmcId: 1 });
    await quotes().capture(e.sourceBatchId, trigger, 99); // 99: no automatic retry in tests
  };
  const futOf = async (cmcId: number, stars?: number) =>
    db
      .getRepository(FuturesObservation)
      .findOneByOrFail({ observationId: (await obsOf(cmcId, stars)).id });
  const refOf = async (cmcId: number, kind = 'ENTRY', stars?: number) =>
    (
      await db.query(
        `SELECT r.*, r.last_price::text AS price FROM lbank_futures_reference r WHERE r.futures_observation_id = $1 AND r.kind = $2`,
        [(await futOf(cmcId, stars)).id, kind],
      )
    )[0] as
      | {
          id: string;
          price: string;
          source: string;
          poll_id: string;
          request_started_at: Date;
          response_received_at: Date;
          stored_at: Date;
          quote_refreshed_at: Date | null;
          failed_attempts_before: number;
        }
      | undefined;
  const setup = async () => {
    await setCutover();
    await futuresList('2030-01-01T20:00:00Z'); // CMC: ABCUSDT is CMC id 1 (URL-pinned)
    sampler().clearBuffer();
  };
  const intakeAbc = (
    stars = 3,
    crawl = '2030-01-02T00:07:00.078Z',
    scan = '2030-01-02T00:15:32.457Z',
  ) => intake(row(1, 'abc', stars, crawl, { price: new D('1.003') }), { scanCommitAt: scan });

  it('publication between ticks: the first valid lastPrice of a request sent after the start, timed to its response', async () => {
    await setup();
    // A pre-signal trade at 1.000; turnover then FALLS and the price stays unchanged.
    lbank.futuresPath.set('ABCUSDT', [
      { atMs: S - 30_000, price: '1.000', turnover: '100' },
      { atMs: S + 30_000, price: '1.000', turnover: '90' },
    ]);
    await intakeAbc();
    const spotBefore = await obsOf(1);
    lbank.futuresSendDelayMs = 120; // queue / rate-limit wait
    lbank.futuresLatencyMs = 530; // network
    await publishAt(S + 15); // fired 15 ms after the scan commit, between minute ticks
    const r = (await refOf(1))!;
    expect(new D(r.price).toFixed()).toBe('1'); // the API's own digits are kept ('1.000')
    expect(r).toMatchObject({ source: 'PUBLICATION', failed_attempts_before: 0 });
    expect(r.request_started_at.getTime()).toBe(S + 135);
    expect(r.response_received_at.getTime()).toBe(S + 665);
    expect(r.stored_at).toBeInstanceOf(Date);
    // LBank's lastTime is the snapshot's refresh second, never a trade time.
    expect(r.quote_refreshed_at!.getTime()).toBe(Math.floor((S + 135) / 1000) * 1000);
    const f = await futOf(1);
    expect(f).toMatchObject({
      rulesVersion: 'lbank-futures-quote-1',
      mappingStatus: 'OK',
      contract: 'ABCUSDT',
      status: 'ACTIVE',
    });
    expect(f.referencePrice!.toFixed()).toBe('1');

    // API and CSV: same values; delay = response receipt − start (not send, not storage, not a tick).
    const read = app.get(ObservationReadService);
    const row = (await read.list({ search: 'abc' })).rows[0]!;
    expect(row.futuresSampled).toMatchObject({
      method: 'OBSERVED_QUOTE',
      quote: {
        price: '1',
        delayMs: 665,
        publicationToRequestMs: 135,
        requestToResponseMs: 530,
        source: 'PUBLICATION',
      },
    });
    const csv = (await read.csv({ search: 'abc' })).trim().split('\n');
    const head = csvCells(csv[0]!);
    const cells = csvCells(csv[1]!);
    expect(cells).toHaveLength(head.length);
    const c = (k: string) => cells[head.indexOf(k)];
    expect(c('futures_method')).toBe('OBSERVED_QUOTE');
    expect(c('futures_first_observed_price')).toBe('1');
    expect(c('futures_first_observed_delay_ms')).toBe('665');
    expect(c('futures_publication_to_request_ms')).toBe('135');
    expect(c('futures_request_to_response_ms')).toBe('530');
    expect(c('futures_reference_trade_after_utc')).toBe(''); // old-method columns stay empty

    // Order-book context: separate, after the quote.
    await quotes().books([f.id]);
    const books = await db.getRepository(FuturesBook).findBy({ futuresObservationId: f.id });
    expect(books.map((x) => [x.ok, x.bestBid?.toFixed(), x.bestAsk?.toFixed()])).toEqual([
      [true, '0.99', '1.01'],
    ]);
    // Spot untouched.
    expect({ ...(await obsOf(1)), updatedAt: null }).toEqual({ ...spotBefore, updatedAt: null });
  });

  it('later signals in a window: each carries its own observed quote, delays from its own publication', async () => {
    await setup();
    const S2 = t('2030-01-02T06:07:04.250Z').getTime();
    lbank.futuresPath.set('ABCUSDT', [
      { atMs: S - 30_000, price: '1.000', turnover: '100' },
      { atMs: S2 - 1_000, price: '1.250', turnover: '140' },
    ]);
    await intakeAbc(3);
    await publishAt(S + 15);
    await intake(row(1, 'abc', 2, '2030-01-02T06:07:00.000Z', { price: new D('1.25') }), {
      scanCommitAt: new Date(S2).toISOString(),
    });
    lbank.futuresSendDelayMs = 100;
    lbank.futuresLatencyMs = 400;
    at(S2 + 20);
    const e2 = await db.getRepository(ObsEvent).findOneByOrFail({ cmcId: 1, starCount: 2 });
    await quotes().capture(e2.sourceBatchId, 'PUBLICATION', 99);

    const base = await obsOf(1, 3);
    const s = (await app.get(ObservationReadService).subsequentSignals(base.id))!;
    expect(s.signals).toHaveLength(1);
    const x = s.signals[0]!;
    const r = (await refOf(1, 'ENTRY', 2))!;
    const baseRef = (await refOf(1, 'ENTRY', 3))!;
    expect(x.row.futuresSampled).toMatchObject({
      method: 'OBSERVED_QUOTE',
      rulesVersion: 'lbank-futures-quote-1',
      quote: { price: '1.25', pollId: r.poll_id },
    });
    expect(r.poll_id).not.toBe(baseRef.poll_id);
    // Request sent / response received / stored − this signal's own publication (our clock).
    expect(x.times).toMatchObject({
      futuresRequestDelayMs: r.request_started_at.getTime() - S2,
      futuresResponseDelayMs: r.response_received_at.getTime() - S2,
      futuresStorageDelayMs: r.stored_at.getTime() - S2,
    });
    expect(x.times.futuresRequestDelayMs).toBe(120);
    expect(x.times.futuresResponseDelayMs).toBe(520);
    // The marker stays at the publication, never at the response time.
    expect(x.publishedAt).toBe('2030-01-02T06:07:04.250000Z');
  });

  it('a request sent before the start never qualifies, even when answered after it; old snapshots never do', async () => {
    await setup();
    lbank.futuresPath.set('ABCUSDT', [
      { atMs: S - 3 * H, price: '0.5', turnover: '1' },
      { atMs: S - 1_000, price: '0.9', turnover: '2' },
      { atMs: S + 2_000, price: '1.1', turnover: '3' },
    ]);
    await tick(S - 3 * H); // an old snapshot of the contract (not needed yet: not stored)
    await intakeAbc();
    lbank.futuresLatencyMs = 900;
    await tick(S - 300); // sent 300 ms before the start, answered 600 ms after it
    expect(await refOf(1)).toBeUndefined();
    lbank.futuresLatencyMs = 400;
    await publishAt(S + 2_500);
    const r = (await refOf(1))!;
    expect(new D(r.price).toFixed()).toBe('1.1');
    expect(r.request_started_at.getTime()).toBe(S + 2_500);
  });

  it('earliest receipt wins across concurrent requests, retries and replays; a later one never replaces it', async () => {
    await setup();
    lbank.futuresPath.set('ABCUSDT', [{ atMs: S - 1, price: '1', turnover: '5' }]);
    await intakeAbc();
    // R1: sent first but slow (answer at +5 s). R2: sent later, answered first (+2.5 s).
    at(S + 100);
    lbank.futuresLatencyMs = 4_900;
    const r1 = await quotes().recordRequest(await lbank.futuresMarketData(), {
      trigger: 'PUBLICATION',
      queuedAt: new Date(S + 100),
      batchId: null,
      keepBody: true,
    });
    lbank.futuresPath.set('ABCUSDT', [{ atMs: S - 1, price: '1.2', turnover: '5' }]);
    at(S + 2_000);
    lbank.futuresLatencyMs = 500;
    const r2 = await quotes().recordRequest(await lbank.futuresMarketData(), {
      trigger: 'RETRY',
      queuedAt: new Date(S + 2_000),
      batchId: null,
      keepBody: true,
    });
    const [row] = await quotes().quoteRows();
    await quotes().ensureRows();
    const rows = await quotes().quoteRows();
    // Concurrent settles with both responses, in both orders.
    await Promise.all([
      quotes().settle(rows, r1!),
      quotes().settle(rows, r2!),
      quotes().settle(rows, r1!),
    ]);
    let ref = (await refOf(1))!;
    expect(ref.response_received_at.getTime()).toBe(S + 2_500);
    expect(new D(ref.price).toFixed()).toBe('1.2');
    // A replay of the slower response does not move it; neither can a direct update to a later receipt.
    await quotes().settle(rows, r1!);
    ref = (await refOf(1))!;
    expect(ref.poll_id).toBe(r2!.pollId);
    await expect(
      db.query(
        `UPDATE lbank_futures_reference SET response_received_at = response_received_at + interval '1 second' WHERE id = $1`,
        [ref.id],
      ),
    ).rejects.toThrow(/only an earlier response/);
    await expect(
      db.query(`DELETE FROM lbank_futures_reference WHERE id = $1`, [ref.id]),
    ).rejects.toThrow(/never deleted/);
    expect(row === undefined || row.id !== undefined).toBe(true);
  });

  it('API failure and timeouts are logged with their times; the first valid quote keeps its real (late) delay', async () => {
    await setup();
    lbank.futuresPath.set('ABCUSDT', [{ atMs: S - 1, price: '1', turnover: '5' }]);
    await intakeAbc();
    lbank.futuresFailAttempts = 2; // two timeouts inside the publication request …
    lbank.futuresDown = true; // … then it fails for good
    await publishAt(S + 10);
    lbank.futuresDown = false;
    const failed = await db.getRepository(FuturesPoll).findBy({ ok: false });
    expect(failed.map((x) => [x.trigger, x.attempt])).toEqual([
      ['PUBLICATION', 1],
      ['PUBLICATION', 2],
      ['PUBLICATION', 3],
    ]);
    expect(failed.every((x) => x.requestStartedAt && x.fetchedAt >= x.requestStartedAt)).toBe(true);
    expect(await refOf(1)).toBeUndefined();
    expect((await futOf(1)).status).toBe('PENDING');
    // The contract is missing from the next answer (invalid price): still no quote.
    lbank.futuresOmit.add('ABCUSDT');
    await publishAt(S + 7_000, 'RETRY');
    expect(await refOf(1)).toBeUndefined();
    lbank.futuresOmit.clear();
    lbank.futuresLatencyMs = 300;
    await tick(S + 60_000); // the minute sampler gets the first valid price
    const r = (await refOf(1))!;
    expect(r).toMatchObject({ source: 'TICK', failed_attempts_before: 3 });
    expect(new D(r.price).toFixed()).toBe('1');
    const q = (await app.get(ObservationReadService).list({ search: 'abc' })).rows[0]!
      .futuresSampled!.quote!;
    expect(q.delayMs).toBe(60_300); // the real delay, not backdated
    expect(q.source).toBe('TICK');
    // Valid under the rule, but not an immediate entry (the publication request failed).
    const fv = (await app.get(ObservationReadService).list({ search: 'abc' })).rows[0]!
      .futuresSampled!;
    expect([fv.evidenceClass, fv.immediateEntry]).toEqual(['TICK_QUOTE', false]);
  });

  it('mapping without a CMC Futures list as of the crawl: unknown, never guessed', async () => {
    await setCutover();
    sampler().clearBuffer();
    lbank.futuresPath.set('ABCUSDT', [{ atMs: S - 1, price: '1', turnover: '1' }]);
    await intakeAbc();
    await publishAt(S + 10);
    expect(await futOf(1)).toMatchObject({ status: 'MAPPING_UNKNOWN', referencePrice: null });
    expect(await refOf(1)).toBeUndefined();
  });

  it('mapping: no contract anywhere, a ticker-only contract, a contract missing from the response', async () => {
    await setup();
    lbank.futuresPath.set('XYZUSDT', [{ atMs: S - 1, price: '5', turnover: '1' }]);
    lbank.futuresOmit.add('ABCUSDT'); // CMC attributes ABCUSDT to coin 1, but it is not in this answer
    lbank.futuresPath.set('ABCUSDT', [{ atMs: S - 1, price: '1', turnover: '1' }]);
    await intakeAbc();
    await intake(row(2, 'def', 2, '2030-01-02T00:07:00.078Z'), {
      scanCommitAt: '2030-01-02T00:15:32.457Z',
    });
    await intake(row(3, 'xyz', 1, '2030-01-02T00:07:00.078Z'), {
      scanCommitAt: '2030-01-02T00:15:32.457Z',
    });
    await publishAt(S + 10);
    expect((await futOf(2)).status).toBe('NO_CONTRACT');
    expect(await futOf(3)).toMatchObject({
      status: 'MAPPING_AMBIGUOUS',
      reasons: ['FUTURES_TICKER_ONLY'],
      referencePrice: null,
    });
    expect(await futOf(1)).toMatchObject({
      status: 'PENDING',
      mappingStatus: 'PENDING',
      reasons: ['FUTURES_NOT_IN_LBANK_LIST'],
    });
    lbank.futuresOmit.clear();
    await publishAt(S + 3_000, 'RETRY');
    expect(await futOf(1)).toMatchObject({ status: 'ACTIVE', contract: 'ABCUSDT' });
    expect((await refOf(1))!.request_started_at.getTime()).toBe(S + 3_000);
  });

  it('overlapping events of one contract: each has its own start and its own first observed quote', async () => {
    await setup();
    const S2 = t('2030-01-02T06:07:05.000Z').getTime();
    lbank.futuresPath.set('ABCUSDT', [
      { atMs: S - 1, price: '1', turnover: '5' },
      { atMs: S2 - 1, price: '2', turnover: '4' },
    ]);
    await intakeAbc(3);
    await publishAt(S + 10);
    await intake(row(1, 'abc', 2, '2030-01-02T06:07:00.000Z', { price: new D('2') }), {
      scanCommitAt: '2030-01-02T06:07:05.000Z',
    });
    at(S2 + 10);
    const e2 = await db.getRepository(ObsEvent).findOneByOrFail({ cmcId: 1, starCount: 2 });
    await quotes().capture(e2.sourceBatchId, 'PUBLICATION', 99);
    expect(new D((await refOf(1, 'ENTRY', 3))!.price).toFixed()).toBe('1');
    expect(new D((await refOf(1, 'ENTRY', 2))!.price).toFixed()).toBe('2');
    expect((await refOf(1, 'ENTRY', 2))!.request_started_at.getTime()).toBe(S2 + 10);
  });

  it('observed extremes stay inside [start, end); a response at the end is excluded; CLOSED, never FINAL', async () => {
    await setup();
    const end = S + 168 * H;
    lbank.futuresPath.set('ABCUSDT', [
      { atMs: S - 1, price: '1', turnover: '5' },
      { atMs: S + 50_000, price: '1.4', turnover: '4' },
      { atMs: S + 110_000, price: '0.8', turnover: '4' },
      { atMs: end - 2_000, price: '3', turnover: '4' },
    ]);
    await intakeAbc();
    await publishAt(S + 10);
    lbank.futuresLatencyMs = 0;
    await tick(S + 60_000);
    await tick(S + 120_000);
    lbank.futuresLatencyMs = 2_000;
    await tick(end - 2_000); // answered exactly at the end: outside the window
    lbank.futuresLatencyMs = 0;
    await tick(end + 1_000); // sent after the end: the window is over
    const f = await futOf(1);
    expect(f.status).toBe('CLOSED');
    expect(f.finalizedAt).not.toBeNull();
    expect(f.highestPrice!.toFixed()).toBe('1.4');
    expect(f.lowestPrice!.toFixed()).toBe('0.8');
    expect(f.highestReturnPct!.toFixed()).toBe(
      forStorage(new D('1.4').div('1').minus(1).times(100)),
    );
  });

  it('older-method events: their reference is untouched, the first post-fix quote is kept apart, and the snapshot storage defect is fixed', async () => {
    await setup();
    lbank.futuresPath.set('ABCUSDT', [{ atMs: S - 3 * H, price: '0.7', turnover: '1' }]);
    await intakeAbc();
    // An event of the earlier method, with its reference and an old snapshot of its contract.
    const o = await obsOf(1);
    const legacy = await db.getRepository(FuturesObservation).save(
      db.getRepository(FuturesObservation).create({
        observationId: o.id,
        providerId: P,
        rulesVersion: 'lbank-futures-sampled-1',
        mappingStatus: 'OK',
        contract: 'ABCUSDT',
        status: 'ACTIVE',
        reasons: ['WINDOW_OPEN'],
        referencePrice: new D('0.95') as never,
        referenceAfter: new Date(S + 60_000),
        referenceBefore: new Date(S + 121_000),
        // Its fold as the earlier method left it (the reference lives in the fold).
        fold: {
          ...emptyFold(),
          anchorMs: S - 3 * H,
          prev: { serverMs: S + 120_000, turnover: '1' },
          firstAfterStartMs: S + 60_000,
          samplesInWindow: 2,
          bracketedInWindow: 1,
          reference: {
            price: '0.95',
            afterMs: S + 60_000,
            beforeMs: S + 121_000,
            sampleMs: S + 120_000,
          },
          highest: {
            price: '0.95',
            afterMs: S + 60_000,
            beforeMs: S + 121_000,
            sampleMs: S + 120_000,
          },
          lowest: {
            price: '0.95',
            afterMs: S + 60_000,
            beforeMs: S + 121_000,
            sampleMs: S + 120_000,
          },
          throughMs: S + 120_000,
        } as never,
      }),
    );
    await db.query(
      `INSERT INTO lbank_futures_sample (contract, server_at, fetched_at, last_price, turnover_24h, volume_24h, response_sha256)
       VALUES ('ABCUSDT', $1, $1, 0.7, 1, 1, 'old')`,
      [new Date(S - 3 * H)],
    );
    lbank.futuresPath.set('ABCUSDT', [{ atMs: S - 3 * H, price: '0.96', turnover: '1' }]);
    await db.query(
      `UPDATE lbank_futures_observation SET mapping_status = 'PENDING' WHERE id = $1`,
      [legacy.id],
    );
    await tick(S + 3 * H); // contract not needed (mapping pending): only buffered
    await db.query(`UPDATE lbank_futures_observation SET mapping_status = 'OK' WHERE id = $1`, [
      legacy.id,
    ]);
    await tick(S + 3 * H + 60_000); // needed again: both buffered snapshots are stored (fix)
    const samples = await db.query(
      `SELECT server_at FROM lbank_futures_sample WHERE contract = 'ABCUSDT' ORDER BY server_at`,
    );
    expect(samples).toHaveLength(3);
    const f = await db.getRepository(FuturesObservation).findOneByOrFail({ id: legacy.id });
    expect(f.rulesVersion).toBe('lbank-futures-sampled-1');
    expect(f.referencePrice!.toFixed()).toBe('0.95'); // the old reference is kept as recorded
    const pf = (await refOf(1, 'POST_FIX'))!;
    expect(new D(pf.price).toFixed()).toBe('0.96');
    expect(pf.response_received_at.getTime()).toBe(S + 3 * H); // first post-fix observation, true time
    expect(await refOf(1, 'ENTRY')).toBeUndefined(); // never presented as an entry quote
    const v = (await app.get(ObservationReadService).list({ search: 'abc' })).rows[0]!
      .futuresSampled!;
    expect(v.method).toBe('LEGACY_TURNOVER_BRACKET');
    expect(v.postFixQuote?.delayMs).toBe(3 * H);
    // Time to observed high: never derived from an old-method bracket (LBank's snapshot clock).
    await db.query(
      `UPDATE lbank_futures_observation SET highest_price = 0.95, highest_after = $2, highest_before = $3 WHERE id = $1`,
      [legacy.id, new Date(S + 60_000), new Date(S + 121_000)],
    );
    const old = (await app.get(ObservationReadService).list({ search: 'abc' })).rows[0]!
      .futuresSampled!;
    expect(old.highest).toMatchObject({ price: '0.95' });
    expect(old.timeToHigh).toMatchObject({
      status: 'UNAVAILABLE',
      ms: null,
      evidenceAt: null,
      reason: 'FUTURES_OLD_METHOD',
    });
  });

  // ── Publication requests, freshness and evidence (M020) ──────────────────────────────────

  it('publication: both venues are queued together, never simultaneous; the indicative Spot quote stays apart from every Spot value', async () => {
    await setup();
    const sm = Math.floor(S / MIN) * MIN;
    lbank.futuresPath.set('ABCUSDT', [{ atMs: S - 30_000, price: '1.000', turnover: '100' }]);
    lbank.spotPrice.set('abc_usdt', '1.004'); // the pair's latest price at publication
    minute('abc_usdt', sm, [[40_123, '1.01', '3']]); // the first trade after the start
    // The pipeline publishes before the intake: both requests are queued at S + 10.
    const b = await batch('2030-01-02T00:07:00.078Z');
    at(S + 10);
    lbank.futuresSendDelayMs = 6;
    lbank.futuresLatencyMs = 404;
    lbank.spotPriceSendDelayMs = 1_006; // paced one interval behind the Futures request
    lbank.spotPriceLatencyMs = 1_400;
    await quotes().publish(b.id);
    expect(lbank.spotPriceRequests).toBe(1);
    const [sreq] = await db.query(
      `SELECT request_queued_at, request_started_at, response_received_at, ok FROM lbank_spot_price_request`,
    );
    expect(sreq).toMatchObject({ ok: true });
    expect(sreq.request_queued_at.getTime()).toBe(S + 10);
    // The intake commits the observation; then each venue settles on its own.
    await intakeAbc();
    await app.get(SpotQuoteService).assignBatch(b.id);
    await quotes().settleBatch(b.id);
    await app.get(SpotQuoteService).assignBatch(b.id); // idempotent
    const [q] = await db.query(
      `SELECT price::text, request_queued_at, request_started_at, response_received_at FROM lbank_spot_indicative_quote`,
    );
    expect(q.price).toBe('1.004');
    expect(q.request_started_at.getTime()).toBe(S + 1_016);
    expect(q.response_received_at.getTime()).toBe(S + 2_416);
    const r = (await refOf(1))!;
    expect(r.request_started_at.getTime()).toBe(S + 16);
    expect(r.response_received_at.getTime()).toBe(S + 420);
    await expect(db.query(`UPDATE lbank_spot_indicative_quote SET price = 2`)).rejects.toThrow(
      /immutable/,
    );

    // The Spot reference is the first verified trade: its id, time and price, not the quote.
    await runJob('2030-01-02T00:16:06Z');
    const read = app.get(ObservationReadService);
    const row = (await read.list({ search: 'abc' })).rows[0]!;
    expect(row.reference).toMatchObject({
      status: 'VERIFIED',
      tradeId: `abc_usdt-${sm}-0`,
      at: new Date(sm + 40_123).toISOString(),
      price: '1.01',
    });
    expect(row.highest?.price).toBe('1.01');
    expect(row.lowest?.price).toBe('1.01');
    expect(row.spotIndicative).toMatchObject({ price: '1.004', pair: 'abc_usdt', delayMs: 2_416 });
    // Initiated together, answered 2 s apart: reported as such, never as simultaneous.
    expect(row.publicationQuotes).toEqual({
      futuresSource: 'PUBLICATION',
      futuresRequestStartedAt: new Date(S + 16).toISOString(),
      spotRequestStartedAt: new Date(S + 1_016).toISOString(),
      sentDifferenceMs: 1_000,
      futuresObservedAt: new Date(S + 420).toISOString(),
      spotObservedAt: new Date(S + 2_416).toISOString(),
      receivedDifferenceMs: 1_996,
      queuedTogether: true,
    });
    const d = (await read.detail(row.id)) as unknown as {
      publicationRequests: {
        futures: Array<{ trigger: string; queuedAt: string; startedAt: string }>;
        spot: Array<{ queuedAt: string; startedAt: string; receivedAt: string; ok: boolean }>;
      };
    };
    expect(d.publicationRequests.futures[0]).toMatchObject({
      trigger: 'PUBLICATION',
      queuedAt: new Date(S + 10).toISOString(),
    });
    expect(d.publicationRequests.spot[0]).toMatchObject({
      queuedAt: new Date(S + 10).toISOString(),
      startedAt: new Date(S + 1_016).toISOString(),
      ok: true,
    });
    const csv = (await read.csv({ search: 'abc' })).trim().split('\n');
    const head = csvCells(csv[0]!);
    const cells = csvCells(csv[1]!);
    expect(cells).toHaveLength(head.length);
    const c = (k: string) => cells[head.indexOf(k)];
    expect(c('reference_price')).toBe('1.01');
    expect(c('spot_indicative_price_at_publication')).toBe('1.004');
    expect(c('publication_spot_minus_futures_sent_ms')).toBe('1000');
    expect(c('publication_spot_minus_futures_response_ms')).toBe('1996');
    expect(c('publication_requests_queued_together')).toBe('true');
  });

  it('a failed Spot price request at publication is recorded with its times and leaves no quote', async () => {
    await setup();
    lbank.futuresPath.set('ABCUSDT', [{ atMs: S - 1, price: '1', turnover: '5' }]);
    await intakeAbc();
    const e = await db.getRepository(ObsEvent).findOneByOrFail({ cmcId: 1 });
    lbank.spotPriceDown = true;
    at(S + 10);
    await quotes().publish(e.sourceBatchId);
    const [req] = await db.query(
      `SELECT ok, error, failed_attempts, request_started_at FROM lbank_spot_price_request`,
    );
    expect(req).toMatchObject({ ok: false, error: 'HTTP 503 after 3 attempts' });
    expect(req.failed_attempts).toHaveLength(1);
    expect(await db.query(`SELECT 1 FROM lbank_spot_indicative_quote`)).toHaveLength(0);
    // The Futures quote does not wait for (or depend on) the Spot request.
    expect((await refOf(1))!.source).toBe('PUBLICATION');
    const row = (await app.get(ObservationReadService).list({ search: 'abc' })).rows[0]!;
    expect(row.spotIndicative).toBeNull();
    expect(row.publicationQuotes).toBeNull();
  });

  it('change token: a Futures-only value change moves it, a minute re-evaluation that changes nothing does not', async () => {
    await setup();
    lbank.futuresPath.set('ABCUSDT', [{ atMs: S - 1, price: '1', turnover: '5' }]);
    await intakeAbc();
    const read = app.get(ObservationReadService);
    const v0 = await read.version();
    await publishAt(S + 10);
    const v1 = await read.version();
    expect(v1.futuresToken).not.toBe(v0.futuresToken); // quote stored, reference set
    expect(v1.spotToken).toBe(v0.spotToken); // nothing Spot changed
    // Re-evaluating with nothing new (as each minute does when no sample arrived) changes nothing.
    await quotes().evaluate(await quotes().quoteRows());
    const v2 = await read.version();
    expect(v2.futuresToken).toBe(v1.futuresToken);
    // A new sample advances data-through and coverage: the token moves, the row shows it.
    await tick(S + 60_000);
    const v3 = await read.version();
    expect(v3.futuresToken).not.toBe(v2.futuresToken);
    expect(v3.spotToken).toBe(v0.spotToken);
    let f = (await read.list({ search: 'abc' })).rows[0]!.futuresSampled!;
    expect(f.observedThrough).toBe(new Date(S + 60_000).toISOString());
    expect(f.valuesChangedAt).not.toBeNull();
    // A new observed high: the token moves again and the row carries the new extreme.
    lbank.futuresPath.set('ABCUSDT', [{ atMs: S - 1, price: '1.25', turnover: '5' }]);
    await tick(S + 120_000);
    const v4 = await read.version();
    expect(v4.futuresToken).not.toBe(v3.futuresToken);
    f = (await read.list({ search: 'abc' })).rows[0]!.futuresSampled!;
    expect(f.highest?.price).toBe('1.25');
    expect(v4.futures.oldestOpenObservedThrough).toBe(new Date(S + 120_000).toISOString());
  });

  it('each method keeps its own "through" time base; the coverage difference between venues is shown, never hidden', async () => {
    await setup();
    const sm = Math.floor(S / MIN) * MIN;
    minute('abc_usdt', sm, [[40_123, '1.01', '3']]);
    lbank.futuresPath.set('ABCUSDT', [{ atMs: S - 1, price: '1', turnover: '5' }]);
    await intakeAbc();
    await publishAt(S + 10);
    await runJob('2030-01-02T00:16:06Z'); // Spot candles through the start minute only
    for (let m = 1; m <= 5; m++) await tick(sm + m * MIN + 450);
    const read = app.get(ObservationReadService);
    const row = (await read.list({ search: 'abc' })).rows[0]!;
    const f = row.futuresSampled!;
    expect(f.throughBasis).toBe('OUR_RESPONSE_RECEIVED');
    expect(f.observedThrough).toBe(new Date(sm + 5 * MIN + 450).toISOString());
    expect(f.lbankSnapshotThrough).toBeNull();
    expect(row.coverageTimes.spotDataThrough).toBe(row.freshness.dataThrough);
    expect(row.coverageTimes.futuresBasis).toBe('OUR_RESPONSE_RECEIVED');
    expect(row.coverageTimes.differenceMs).toBe(
      Date.parse(f.observedThrough!) - Date.parse(row.freshness.dataThrough!),
    );
    expect(row.coverageTimes.differs).toBe(true); // Futures reaches minutes further than Spot
    // Order-book context (read in the background after the quote): its own capture time and how
    // long after the quote it was answered — a later book, never the book at the quote's moment.
    await quotes().books([(await futOf(1)).id]);
    const b = (await read.list({ search: 'abc' })).rows[0]!.futuresSampled!.book!;
    expect(b.afterQuoteMs).toBe(Date.parse(b.responseReceivedAt) - Date.parse(f.quote!.observedAt));
    expect(b.afterQuoteMs).toBeGreaterThanOrEqual(0);

    // An older-method row: its stored through time is LBank's snapshot time, shown as such.
    await intake(row2('2030-01-02T01:07:00.000Z'), { scanCommitAt: '2030-01-02T01:07:05.000Z' });
    const o2 = await obsOf(2);
    await db.query(
      `INSERT INTO lbank_futures_observation (observation_id, provider_id, rules_version, mapping_status, contract, status, reasons, sampled_through, max_gap_ms)
       VALUES ($1, $2, 'lbank-futures-sampled-1', 'OK', 'DEFUSDT', 'ACTIVE', ARRAY['WINDOW_OPEN'], $3, 61000)
       ON CONFLICT (observation_id) DO UPDATE SET rules_version = EXCLUDED.rules_version, contract = 'DEFUSDT',
         mapping_status = 'OK', status = 'ACTIVE', sampled_through = EXCLUDED.sampled_through`,
      [o2.id, P, t('2030-01-02T01:20:57.000Z')],
    );
    const legacy = (await read.list({ search: 'def' })).rows[0]!.futuresSampled!;
    expect(legacy).toMatchObject({
      method: 'LEGACY_TURNOVER_BRACKET',
      throughBasis: 'LBANK_SNAPSHOT_TIME',
      observedThrough: null,
      lbankSnapshotThrough: '2030-01-02T01:20:57.000Z',
    });
    const csv = (await read.csv({})).trim().split('\n');
    const head = csvCells(csv[0]!);
    const byId = new Map(csv.slice(1).map((l) => [csvCells(l)[0], csvCells(l)]));
    const cell = (id: string, k: string) => byId.get(id)![head.indexOf(k)];
    expect(head).not.toContain('futures_sampled_through_utc'); // one meaning per column
    expect(cell(row.id, 'futures_time_basis')).toBe('OUR_RESPONSE_RECEIVED');
    expect(cell(row.id, 'futures_observed_through_utc_our_response_received')).toBe(
      f.observedThrough,
    );
    expect(cell(row.id, 'futures_old_method_through_utc_lbank_snapshot_time')).toBe('');
    expect(cell(o2.id, 'futures_time_basis')).toBe('LBANK_SNAPSHOT_TIME');
    expect(cell(o2.id, 'futures_observed_through_utc_our_response_received')).toBe('');
    expect(cell(o2.id, 'futures_old_method_through_utc_lbank_snapshot_time')).toBe(
      '2030-01-02T01:20:57.000Z',
    );
    expect(cell(row.id, 'coverage_differs_over_1_min')).toBe('true');
  });

  it('evidence classes keep old and new Futures results apart; only quotes fired at publication count as immediate entries', async () => {
    await setup();
    // Collection begins at 00:30 (the first stored request).
    const first = t('2030-01-02T00:30:00.400Z');
    const poll = async (fetched: Date, started: Date | null) =>
      (
        await db.query(
          `INSERT INTO lbank_futures_poll (fetched_at, server_at, ok, contracts, request_started_at, trigger)
           VALUES ($1, $1, true, 2, $2, 'TICK') RETURNING id::text`,
          [fetched, started],
        )
      )[0].id as string;
    await poll(first, null);
    const legacyRow = async (cmcId: number, sym: string, crawl: string, scan: string) => {
      await intake(row(cmcId, sym, 1, crawl), { scanCommitAt: scan });
      const o = await obsOf(cmcId);
      await db.query(
        `INSERT INTO lbank_futures_observation (observation_id, provider_id, rules_version, mapping_status, contract, status, reasons)
         VALUES ($1, $2, 'lbank-futures-sampled-1', 'OK', $3, 'ACTIVE', ARRAY['WINDOW_OPEN'])`,
        [o.id, P, `${sym.toUpperCase()}USDT`],
      );
      return o;
    };
    // Started before collection existed.
    const before = await legacyRow(
      2,
      'def',
      '2030-01-02T00:07:00.000Z',
      '2030-01-02T00:07:05.000Z',
    );
    // Started after it: the first response after the start was kept for its contract …
    const kept = await legacyRow(3, 'mno', '2030-01-02T01:07:00.000Z', '2030-01-02T01:07:05.000Z');
    const p1 = await poll(t('2030-01-02T01:08:00.400Z'), null);
    await db.query(
      `INSERT INTO lbank_futures_sample (contract, server_at, fetched_at, last_price, turnover_24h, volume_24h, response_sha256, poll_id)
       VALUES ('MNOUSDT', '2030-01-02T01:07:59Z', '2030-01-02T01:08:00.400Z', 2.5, 1, 1, 'x', $1)`,
      [p1],
    );
    // … or was not (the snapshot storage defect fixed 2026-11-27).
    const lost = await legacyRow(4, 'thin', '2030-01-02T02:07:00.000Z', '2030-01-02T02:07:05.000Z');
    await poll(t('2030-01-02T02:08:00.400Z'), null);
    // New method: first quote from the publication request.
    lbank.futuresPath.set('ABCUSDT', [{ atMs: S - 1, price: '1', turnover: '5' }]);
    await intakeAbc();
    await publishAt(S + 10);
    const read = app.get(ObservationReadService);
    const cls = async (o: { id: string }) => {
      const d = (await read.detail(o.id))!;
      return [d.futuresSampled!.evidenceClass, d.futuresSampled!.immediateEntry];
    };
    expect(await cls(await obsOf(1))).toEqual(['IMMEDIATE_QUOTE', true]);
    expect(await cls(before)).toEqual(['LEGACY_BEFORE_COLLECTION', false]);
    expect(await cls(kept)).toEqual(['LEGACY_FIRST_RESPONSE_RETAINED', false]);
    expect(await cls(lost)).toEqual(['LEGACY_FIRST_RESPONSE_LOST', false]);
    const s = await read.summary();
    expect(s.futures.immediateEntries).toBe(1);
    expect(s.futures.byEvidence).toMatchObject({
      IMMEDIATE_QUOTE: 1,
      LEGACY_BEFORE_COLLECTION: 1,
      LEGACY_FIRST_RESPONSE_RETAINED: 1,
      LEGACY_FIRST_RESPONSE_LOST: 1,
    });
    // Nothing was rewritten: the old rows keep their rules version and (empty) reference.
    const olds = await db.query(
      `SELECT rules_version, reference_price FROM lbank_futures_observation WHERE rules_version = 'lbank-futures-sampled-1'`,
    );
    expect(olds).toHaveLength(3);
    expect(olds.every((x: { reference_price: string | null }) => x.reference_price === null)).toBe(
      true,
    );
  });
});

/** A second coin's queue row (def_usdt) for the time-base test. */
function row2(crawl: string): TriggerRow {
  return row(2, 'def', 1, crawl);
}

describe('Spot minute cadence (docs § 7a)', () => {
  const cfg = () => app.get<AppConfig>(APP_CONFIG);
  let budget = 0;
  beforeAll(() => {
    budget = cfg().LBANK_MONTHLY_REQUEST_BUDGET;
  });
  beforeEach(() => {
    // A budget large enough that the rate share decides, unless a test narrows it.
    cfg().LBANK_MONTHLY_REQUEST_BUDGET = 1e12;
  });
  afterAll(() => {
    cfg().LBANK_MONTHLY_REQUEST_BUDGET = budget;
  });
  const klinesOf = (symbol: string) =>
    lbank.requests.filter((r) => r.symbol === symbol && r.fromMs !== 1000);
  const runRows = async () => db.getRepository(ObsRun).count();

  it('each cycle fetches only the newly closed minute, once per pair, for new, existing and overlapping events', async () => {
    await setCutover();
    // An existing active event, caught up by the sweep.
    await intake(row(1, 'abc', 1, '2030-01-02T00:07:00Z'), {
      scanCommitAt: '2030-01-02T00:07:05.000Z',
    });
    await runJob('2030-01-02T06:00:00Z');
    expect((await obsOf(1, 1)).dataThrough!.toISOString()).toBe('2030-01-02T05:59:00.000Z');
    // Newly published: one on another pair, one overlapping on the same pair.
    await intake(row(2, 'def', 1, '2030-01-02T06:07:00Z'), {
      scanCommitAt: '2030-01-02T06:07:04.500Z',
    });
    await intake(row(1, 'abc', 2, '2030-01-02T06:07:00Z'), {
      scanCommitAt: '2030-01-02T06:07:04.500Z',
    });
    // A silent minute on the shared pair: a zero-volume candle, no trade request.
    lbank.quiet.set('abc_usdt', [
      [t('2030-01-02T06:08:00Z').getTime(), t('2030-01-02T06:09:00Z').getTime()],
    ]);
    lbank.requests = [];
    lbank.tradeRequests = [];

    // 06:08:07: minute 06:07 closed at 06:08:00 (+5 s margin). abc catches up 05:59 … 06:07 in one
    // request shared by both of its events; def's first request starts one hour before its start.
    const c1 = await minuteCycle('2030-01-02T06:08:07Z');
    expect(c1.mode).toBe('minute');
    expect(c1.cadence.closedThrough).toBe('2030-01-02T06:08:00.000Z');
    expect(klinesOf('abc_usdt').map((r) => new Date(r.fromMs).toISOString())).toEqual([
      '2030-01-02T05:59:00.000Z',
    ]);
    expect(klinesOf('def_usdt').map((r) => new Date(r.fromMs).toISOString())).toEqual([
      '2030-01-02T05:07:00.000Z',
    ]);
    for (const [id, stars] of [
      [1, 1],
      [1, 2],
      [2, 1],
    ] as const)
      expect((await obsOf(id, stars)).dataThrough!.toISOString()).toBe('2030-01-02T06:08:00.000Z');
    // Both new events: the reference is the first verified trade after the start (06:07:30).
    for (const [id, stars] of [
      [1, 2],
      [2, 1],
    ] as const) {
      const o = await obsOf(id, stars);
      expect(o.referenceStatus).toBe('VERIFIED');
      expect(o.referenceAt!.toISOString()).toBe('2030-01-02T06:07:30.000Z');
      expect(o.status).toBe('ACTIVE');
    }
    expect(c1.cadence.spotThroughOldest).toBe('2030-01-02T06:08:00.000Z');

    // 06:09:06.990 (the cron 10 ms early, as measured on production): still due — intervals are
    // whole minutes — and exactly the one new minute per pair (06:08, from what LBank answered).
    lbank.requests = [];
    lbank.tradeRequests = [];
    const c2 = await minuteCycle('2030-01-02T06:09:06.990Z');
    expect(klinesOf('abc_usdt').map((r) => [new Date(r.fromMs).toISOString(), r.size])).toEqual([
      ['2030-01-02T06:08:00.000Z', 2],
    ]);
    expect(klinesOf('def_usdt')).toHaveLength(1);
    expect(c2.cadence.pairsDue).toBe(2);
    expect(c2.cadence.pairsDeferred).toBe(0);
    // The silent minute is a present, zero-volume minute: covered, and no trades were read for it.
    expect(lbank.tradeRequests.filter((r) => r.symbol === 'abc_usdt')).toEqual([]);
    const a2 = await obsOf(1, 2);
    expect(a2.dataThrough!.toISOString()).toBe('2030-01-02T06:09:00.000Z');
    expect(a2.minutesPresent).toBe(2); // 06:07 (start minute) and 06:08 (silent), through 06:09
    expect(a2.gaps).toEqual([]);
    const ex = await obsOf(1, 1);
    expect(ex.dataThrough!.toISOString()).toBe('2030-01-02T06:09:00.000Z');
    expect(ex.referenceAt!.toISOString()).toBe('2030-01-02T00:07:30.000Z');

    // 06:09:40: no minute closed since: no request, nothing re-saved, no run row.
    lbank.requests = [];
    const before = await runRows();
    const c3 = await minuteCycle('2030-01-02T06:09:40Z');
    expect(lbank.requests).toEqual([]);
    expect(c3.cadence.pairsDue).toBe(0);
    expect(c3.cadence.pairsEvaluated).toBe(0);
    expect(await runRows()).toBe(before);
  });

  it('a failed candle or trade request is retried: candles in the next cycle, a trade check after its backoff', async () => {
    await setCutover();
    await intake(row(2, 'def', 1, '2030-01-02T06:07:00Z'), {
      scanCommitAt: '2030-01-02T06:07:04.500Z',
    });
    await minuteCycle('2030-01-02T06:09:07Z');
    expect((await obsOf(2)).dataThrough!.toISOString()).toBe('2030-01-02T06:09:00.000Z');

    // Candle outage: data-through stays; the minute is not invented, the error is shown.
    lbank.klinesDown.add('def_usdt');
    const c = await minuteCycle('2030-01-02T06:10:07Z');
    expect(c.status).toBe('partial');
    let o = await obsOf(2);
    expect(o.dataThrough!.toISOString()).toBe('2030-01-02T06:09:00.000Z');
    expect(o.lastFetchError).toMatch(/ECONNREFUSED/);
    expect(o.status).toBe('ACTIVE');

    // Back: one request catches up both missed minutes. Minute 06:10 holds a new high and low,
    // so its trades are needed — and that request fails.
    lbank.klinesDown.clear();
    lbank.shape.set('def_usdt', new Map([[t('2030-01-02T06:10:00Z').getTime(), ['2', '0.5']]]));
    lbank.tradesDown.add('def_usdt');
    lbank.requests = [];
    await minuteCycle('2030-01-02T06:11:07Z');
    expect(klinesOf('def_usdt').map((r) => new Date(r.fromMs).toISOString())).toEqual([
      '2030-01-02T06:09:00.000Z',
    ]);
    o = await obsOf(2);
    expect(o.dataThrough!.toISOString()).toBe('2030-01-02T06:11:00.000Z');
    // The candle's High alone is never the highest: unproven until its trades are verified.
    expect(o.highestPrice!.toFixed()).toBe('1');
    expect(o.extremesProven).toBe(false);
    expect(o.gaps).toContainEqual(
      expect.objectContaining({ from: '2030-01-02T06:10:00.000Z', state: 'TRADES_UNVERIFIED' }),
    );

    // LBank answers again; the failed check is due one minute after it was made.
    lbank.tradesDown.clear();
    lbank.tradeRequests = [];
    await minuteCycle('2030-01-02T06:12:07Z');
    expect(lbank.tradeRequests.length).toBeGreaterThan(0);
    o = await obsOf(2);
    expect(o.highestPrice!.toFixed()).toBe('2');
    expect(o.highestAt!.toISOString()).toBe('2030-01-02T06:10:10.000Z');
    expect(o.lowestPrice!.toFixed()).toBe('0.5');
    expect(o.gaps).toEqual([]);
    const [m] = (await db.query(
      `SELECT status::text AS status, attempts FROM lbank_spot_trade_minute WHERE minute_at = $1`,
      [t('2030-01-02T06:10:00Z')],
    )) as Array<{ status: string; attempts: number }>;
    expect(m).toEqual({ status: 'VERIFIED', attempts: 2 });
  });

  it('the last minute: the window ends exclusively; FINAL in the first cycle after it; nothing fetched past it', async () => {
    await setCutover();
    const S = t('2030-01-02T00:15:32.457Z').getTime();
    const end = S + 168 * H;
    const em = Math.floor(end / MIN) * MIN;
    minute('abc_usdt', Math.floor(S / MIN) * MIN, [[40_123, '1.01', '3']]);
    minute('abc_usdt', em, [
      [32_000, '0.7'],
      [32_457, '0.1'], // exactly at the end: outside [start, end)
      [50_000, '9'],
    ]);
    await intake(row(1, 'abc', 3, '2030-01-02T00:07:00.078Z'), {
      scanCommitAt: '2030-01-02T00:15:32.457Z',
    });
    await runJob('2030-01-02T00:20:00Z');
    await runJob(new Date(em - 2 * MIN).toISOString()); // the sweep catches up the week
    // em − 1 min + 7 s: the minute before the last has closed; the last is still open.
    await minuteCycle(new Date(em + 7_000).toISOString());
    let o = await obsOf(1);
    expect(o.status).toBe('ACTIVE');
    expect(o.dataThrough!.getTime()).toBe(em);
    // The last (partial) minute closed: verified, the window final.
    const c = await minuteCycle(new Date(em + MIN + 7_000).toISOString());
    expect(c.finalized).toBe(1);
    o = await obsOf(1);
    expect(o.status).toBe('FINAL');
    expect(o.dataThrough!.getTime()).toBe(em + MIN);
    expect(o.minutesExpected).toBe(10_081);
    expect(o.minutesPresent).toBe(10_081);
    expect(o.lowestPrice!.toFixed()).toBe('0.7');
    expect(o.lowestAt!.getTime()).toBe(em + 32_000);
    expect(o.highestPrice!.toFixed()).toBe('1.01');
    expect(o.referencePrice!.toFixed()).toBe('1.01');
    // Afterwards the pair has no open window: no request, no re-save.
    lbank.requests = [];
    const after = await minuteCycle(new Date(em + 2 * MIN + 7_000).toISOString());
    expect(lbank.requests).toEqual([]);
    expect(after.cadence.pairsEvaluated).toBe(0);
  });

  for (const inFlight of [1, 4])
    it(`a busy cycle stays inside its allowance: the stalest pairs go first, the rest lead the next cycle (${inFlight} in flight)`, async () => {
      cfg().LBANK_MAX_IN_FLIGHT = inFlight;
      try {
        await busyCycle();
      } finally {
        cfg().LBANK_MAX_IN_FLIGHT = 1;
      }
    });

  async function busyCycle() {
    await setCutover();
    for (const [id, sym] of [
      [1, 'abc'],
      [2, 'def'],
      [3, 'thin'],
      [4, 'mno'],
    ] as const)
      await intake(row(id, sym, 1, '2030-01-02T06:07:00Z'), {
        scanCommitAt: '2030-01-02T06:07:04.500Z',
      });
    await runJob('2030-01-02T06:30:00Z');
    // Narrow the monthly budget so each cycle may send exactly 2 requests.
    const now = t('2030-01-02T06:33:07Z').getTime();
    const left = cycleAllowance({
      requestsPerMinute: 60,
      monthlyBudget: 0,
      budgetUsed: 0,
      nowMs: now,
    }).minutesLeftInMonth;
    cfg().LBANK_MONTHLY_REQUEST_BUDGET = left * (BUDGET_RESERVE_PER_MINUTE + 2);
    const c1 = await minuteCycle('2030-01-02T06:33:07Z');
    expect(c1.cadence.allowance).toMatchObject({ requests: 2, limitedBy: 'budget' });
    expect(c1.cadence.pairsDue).toBe(4);
    expect(c1.cadence.pairsSynced).toBe(2);
    expect(c1.cadence.pairsDeferred).toBe(2);
    expect(c1.cadence.requestsUsed).toBe(2);
    expect(c1.notes.join(' ')).toMatch(/cycle bound reached/);
    const through = async () =>
      (
        (await db.query(
          `SELECT p.symbol, p.synced_until FROM lbank_spot_pair p ORDER BY p.symbol`,
        )) as Array<{ symbol: string; synced_until: Date }>
      ).map((r) => [r.symbol, r.synced_until.toISOString().slice(11, 16)]);
    const t1 = await through();
    expect(t1.filter(([, x]) => x === '06:33')).toHaveLength(2);
    expect(t1.filter(([, x]) => x === '06:29')).toHaveLength(2);
    // Next cycle: the two deferred pairs (stalest) are served; nobody is left more than 2 min behind.
    const c2 = await minuteCycle('2030-01-02T06:34:07Z');
    expect(c2.cadence.pairsSynced).toBe(2);
    const t2 = await through();
    expect(t2.filter(([, x]) => x === '06:34')).toHaveLength(2);
    expect(t2.every(([, x]) => x === '06:33' || x === '06:34')).toBe(true);
  }

  it('a restart in the middle of a cycle releases the lease, so the next process is not locked out', async () => {
    await setCutover();
    await intake(row(2, 'def', 1, '2030-01-02T06:07:00Z'), {
      scanCommitAt: '2030-01-02T06:07:04.500Z',
    });
    const svc = app.get(ObservationService);
    const clock = svc.clock;
    const klines = lbank.klines.bind(lbank);
    let entered!: () => void;
    let open!: () => void;
    const inside = new Promise<void>((r) => (entered = r));
    const gate = new Promise<void>((r) => (open = r));
    lbank.klines = async (...a: Parameters<FakeLbank['klines']>) => {
      entered();
      await gate;
      return klines(...a);
    };
    lbank.nowMs = t('2030-01-02T06:09:07Z').getTime();
    svc.clock = { now: () => t('2030-01-02T06:09:07Z') };
    const leases = async () =>
      (
        (await db.query(
          `SELECT count(*)::int AS n FROM job_lease WHERE name = 'lbank-observation'`,
        )) as Array<{ n: number }>
      )[0]!.n;
    try {
      const run = svc.runNow('minute');
      await inside; // the cycle holds the lease and waits on LBank
      expect(await leases()).toBe(1);
      await svc.beforeApplicationShutdown();
      expect(await leases()).toBe(0);
      open();
      await run;
    } finally {
      lbank.klines = klines;
      svc.clock = clock;
    }
  });

  it('change token: a re-evaluation that changes nothing keeps it; a new closed minute moves it', async () => {
    await setCutover();
    await intake(row(2, 'def', 1, '2030-01-02T06:07:00Z'), {
      scanCommitAt: '2030-01-02T06:07:04.500Z',
    });
    await runJob('2030-01-02T06:20:00Z');
    const read = app.get(ObservationReadService);
    const v1 = await read.version();
    const changed1 = (await obsOf(2)).valuesChangedAt!.toISOString();
    // The same instant again: every row re-saved with the same values.
    await runJob('2030-01-02T06:20:00Z');
    const v2 = await read.version();
    expect(v2.spotToken).toBe(v1.spotToken);
    expect((await obsOf(2)).valuesChangedAt!.toISOString()).toBe(changed1);
    expect(v2.lastRunId).not.toBe(v1.lastRunId); // the run itself is still recorded
    await minuteCycle('2030-01-02T06:21:07Z');
    const v3 = await read.version();
    expect(v3.spotToken).not.toBe(v2.spotToken);
    expect(v3.spot.oldestOpenDataThrough).toBe('2030-01-02T06:21:00.000Z');
    expect(v3.spot.lastCycle).toMatchObject({ trigger: 'minute', pairsDue: 1, pairsDeferred: 0 });
  });
});

describe('reference latency (follow-up runs, timeline, change token)', () => {
  it('a follow-up is due when the start minute closes, and stops once the reference is verified', async () => {
    await setCutover();
    const S = t('2030-01-02T00:15:32.457Z').getTime();
    const sm = Math.floor(S / MIN) * MIN;
    minute('abc_usdt', sm, [[40_123, '1.01', '3']]);
    await intake(row(1, 'abc', 3, '2030-01-02T00:07:00.078Z'), {
      scanCommitAt: '2030-01-02T00:15:32.457Z',
    });
    const svc = app.get(ObservationService);
    // Start minute 00:15 closes at 00:16:00; its candle is final 5 s later (+1 s slack).
    expect(await svc.nextFollowUpAt(S + 10_000)).toBe(t('2030-01-02T00:16:06.000Z').getTime());
    // Already closed and still pending (e.g. a failed request): retried a minute later.
    expect(await svc.nextFollowUpAt(sm + 2 * MIN)).toBe(sm + 2 * MIN + 60_000);
    // Only young starts are followed (the cron covers the rest).
    expect(await svc.nextFollowUpAt(S + 61 * MIN)).toBeNull();

    await runJob('2030-01-02T00:16:06Z');
    const o = await obsOf(1);
    expect(o.referenceStatus).toBe('VERIFIED');
    expect(await svc.nextFollowUpAt(S + 40_000)).toBeNull();

    const read = app.get(ObservationReadService);
    const d = (await read.detail(o.id)) as unknown as {
      timeline: {
        publishedAt: string;
        startMinuteReadableAt: string;
        marketDelayMs: number;
        processingDelayMs: number;
        referenceCheck: { status: string; checkedAt: string; run: { trigger: string } | null };
      };
    };
    expect(d.timeline.publishedAt).toBe('2030-01-02T00:15:32.457Z');
    expect(d.timeline.startMinuteReadableAt).toBe('2030-01-02T00:16:05.000Z');
    expect(d.timeline.marketDelayMs).toBe(7_666);
    expect(d.timeline.referenceCheck.status).toBe('VERIFIED');
    expect(d.timeline.referenceCheck.run?.trigger).toBe('cli');
    // Market delay (start → trade) and processing delay (trade → verified) are separate numbers.
    expect(d.timeline.processingDelayMs).toBe(
      Date.parse(d.timeline.referenceCheck.checkedAt) - t('2030-01-02T00:15:40.123Z').getTime(),
    );
    const v1 = await read.version();
    await runJob('2030-01-02T00:30:00Z');
    const v2 = await read.version();
    expect(v2.lastRunId).not.toBe(v1.lastRunId);
  });
});

describe('signal push token (docs/adr/0021-signal-stream.md)', () => {
  it('moves when an event opens, when its reference and Spot listing are decided and when it closes; not on new minutes', async () => {
    await setCutover();
    const feed = app.get(SignalFeedService);
    const empty = await feed.state();
    expect(empty).toMatchObject({ open: 0, lastPublishedAt: null });

    const S = t('2030-01-02T00:15:32.457Z').getTime();
    const sm = Math.floor(S / MIN) * MIN;
    minute('abc_usdt', sm, [[40_123, '1.01', '3']]);
    await intake(row(1, 'abc', 3, '2030-01-02T00:07:00.078Z'), {
      scanCommitAt: '2030-01-02T00:15:32.457Z',
    });
    const opened = await feed.state();
    expect(opened).toMatchObject({ open: 1, lastPublishedAt: '2030-01-02T00:15:32.457Z' });
    expect(opened.token).not.toBe(empty.token);
    // Published but not decided yet: a client that needs Spot YES must hear of the next change.
    let o = await obsOf(1);
    expect([o.spotStatus, o.referenceStatus]).toEqual(['UNKNOWN', 'PENDING']);

    await runJob('2030-01-02T00:16:06Z');
    o = await obsOf(1);
    expect(o.referenceStatus).toBe('VERIFIED');
    expect(o.spotStatus).not.toBe('UNKNOWN');
    const decided = await feed.state();
    expect(decided.token).not.toBe(opened.token);
    expect(decided.open).toBe(1);

    // New minutes move prices, extremes and data-through, never the token.
    minute('abc_usdt', sm + 20 * MIN, [[1_000, '1.2', '1']]);
    await runJob('2030-01-02T00:40:00Z');
    expect((await obsOf(1)).dataThrough!.getTime()).toBeGreaterThan(sm + 20 * MIN);
    expect((await feed.state()).token).toBe(decided.token);

    // The window ends: the observation leaves the open set.
    await runJob(new Date(S + 168 * H + 10 * MIN).toISOString());
    expect((await obsOf(1)).status).not.toBe('ACTIVE');
    expect(await feed.state()).toMatchObject({ open: 0, token: empty.token });
  });
});

describe('deleted observation cohort (M021)', () => {
  it('a deleted batch is never reopened; its keys stay taken; new keys still open events normally', async () => {
    await setCutover();
    // Batch A (01:07): two events; batch B (02:07, same UTC day): a sighting of A's ABC 3★ and a new coin.
    await intake(row(1, 'abc', 3, '2030-01-02T01:07:00.050Z'), {
      scanCommitAt: '2030-01-02T01:07:05.000Z',
    });
    await intake(row(2, 'def', 2, '2030-01-02T01:07:00.050Z'), {
      scanCommitAt: '2030-01-02T01:07:05.000Z',
    });
    const a = await db.getRepository(ObsEvent).findOneByOrFail({ cmcId: 1 });
    // The operator's deletion, as the one-time script records and performs it.
    const [del] = await db.query(
      `INSERT INTO lbank_obs_cohort_deletion (provider_id, through_batch_id, through_crawled_at, reason, counts, backup)
       VALUES ($1, $2, $3, 'test', '{"events": 2}', 'test.dump') RETURNING id`,
      [P, a.sourceBatchId, a.detectedAt],
    );
    await db.query(
      `INSERT INTO lbank_obs_deleted_batch (batch_id, deletion_id, events) VALUES ($1, $2, 2)`,
      [a.sourceBatchId, del.id],
    );
    await db.query(
      `INSERT INTO lbank_obs_deleted_key (provider_id, cmc_id, detected_utc_date, star_count, event_id, batch_id)
       SELECT provider_id, cmc_id, detected_utc_date, star_count, id, source_batch_id FROM lbank_obs_event WHERE source_batch_id = $1`,
      [a.sourceBatchId],
    );
    await db.query(
      `DELETE FROM lbank_futures_observation WHERE observation_id IN (SELECT o.id FROM lbank_observation o JOIN lbank_obs_event e ON e.id = o.event_id WHERE e.source_batch_id = $1)`,
      [a.sourceBatchId],
    );
    await db.query(
      `DELETE FROM lbank_observation WHERE event_id IN (SELECT id FROM lbank_obs_event WHERE source_batch_id = $1)`,
      [a.sourceBatchId],
    );
    await db.query(`DELETE FROM lbank_obs_event WHERE source_batch_id = $1`, [a.sourceBatchId]);
    await db.query(`DELETE FROM lbank_obs_intake_run WHERE batch_id = $1`, [a.sourceBatchId]);

    // Re-running the deleted batch (e.g. a forced re-run of its slot) reopens nothing.
    const again = await app
      .get(ObservationIntakeService)
      .intakeBatch(a.sourceBatchId, { now: t('2030-01-02T03:00:00Z') });
    expect(again).toMatchObject({ skipped: expect.stringMatching(/deleted/) });
    // A later batch the same UTC day: ABC 3★ is ignored as the original's duplicate would have been
    // (labelled), a new coin opens its event — Spot observation and, once sampled, its Futures row.
    const r1 = await intake(row(1, 'abc', 3, '2030-01-02T02:07:00.050Z'), {
      scanCommitAt: '2030-01-02T02:07:05.000Z',
    });
    expect(r1.created).toHaveLength(0);
    expect(r1.ignored).toEqual([{ cmcId: 1, stars: 3, eventId: null, deletedKey: true }]);
    const r2 = await intake(row(3, 'mno', 1, '2030-01-02T02:07:00.050Z'), {
      scanCommitAt: '2030-01-02T02:07:05.000Z',
    });
    expect(r2.created).toHaveLength(1);
    expect((await obsOf(3)).observationStart?.toISOString()).toBe('2030-01-02T02:07:05.000Z');
    // A different star count of a deleted coin is a new key: it opens normally.
    const r3 = await intake(row(1, 'abc', 2, '2030-01-02T02:07:00.050Z'), {
      scanCommitAt: '2030-01-02T02:07:05.000Z',
    });
    expect(r3.created).toHaveLength(1);
    // The database skips the insert of a deleted key whatever the path (no row, no error).
    const raw = await db.query(
      `INSERT INTO lbank_obs_event
       SELECT (jsonb_populate_record(NULL::lbank_obs_event,
                 to_jsonb(e) || jsonb_build_object('id', gen_random_uuid(), 'cmc_id', 1, 'star_count', 3))).*
         FROM lbank_obs_event e WHERE e.cmc_id = 3
       RETURNING id`,
    );
    expect(raw).toHaveLength(0);
    // The routing check accounts for the deleted batch; the summary names the deletion.
    const read = app.get(ObservationReadService);
    const rc = await read.routingCheck();
    expect(rc.deletedBatches).toBe(1);
    expect(rc.batchesWithoutIntake).toEqual([]);
    const s = await read.summary();
    expect(s.deletions).toEqual([
      expect.objectContaining({ throughBatchId: a.sourceBatchId, batches: 1, events: 2 }),
    ]);
    // The deletion record and the keys are immutable.
    await expect(db.query(`DELETE FROM lbank_obs_deleted_key`)).rejects.toThrow(/immutable/);
    await expect(db.query(`UPDATE lbank_obs_cohort_deletion SET reason = 'x'`)).rejects.toThrow(
      /immutable/,
    );
  });
});

describe('time to observed high (docs § 5a)', () => {
  const read = () => app.get(ObservationReadService);
  const quotes = () => app.get(FuturesQuoteService);
  const sampler = () => app.get(FuturesSamplerService);
  const at = (msAt: number) => {
    lbank.nowMs = msAt;
    const clock = { now: () => new Date(lbank.nowMs) };
    quotes().clock = clock;
    sampler().clock = clock;
  };
  const tick = async (msAt: number) => {
    at(msAt);
    return sampler().tick();
  };
  const iso = (ms: number) => new Date(ms).toISOString();
  const pick = (
    r: { timeToHigh: unknown; futuresSampled: { timeToHigh: unknown } | null } | null | undefined,
    venue: 'spot' | 'futures',
  ) => (venue === 'spot' ? r?.timeToHigh : r?.futuresSampled?.timeToHigh);
  const idOf = async (cmcId: number, stars: number) => (await obsOf(cmcId, stars)).id;

  /** The value the table serves, after checking Details, every overlap list and the CSV agree. */
  async function served(id: string, venue: 'spot' | 'futures') {
    const rows = (await read().list({})).rows;
    const value = pick(
      rows.find((r) => r.id === id),
      venue,
    ) as {
      status: string;
      ms: number | null;
      reason: string | null;
    };
    expect(pick(await read().detail(id), venue)).toEqual(value);
    for (const r of rows.filter((x) => x.overlapping && x.id !== id)) {
      const x = (await read().overlaps(r.id))!.overlaps.find((o) => o.id === id);
      if (x) expect(pick(x, venue)).toEqual(value);
    }
    const [head, ...lines] = (await read().csv({})).trim().split('\n').map(csvCells);
    const line = lines.find((c) => c[head!.indexOf('observation_id')] === id)!;
    const c = (k: string) => line[head!.indexOf(`${venue === 'spot' ? '' : 'futures_'}${k}`)];
    expect([
      c('time_to_observed_high_status'),
      c('time_to_observed_high_ms'),
      c('time_to_observed_high_reason'),
    ]).toEqual([value.status, value.ms === null ? '' : String(value.ms), value.reason ?? '']);
    return value;
  }

  it('Spot: the earliest verified trade at the highest price, from each overlapping event’s own start; moves while Active, stable once Final; the same on every surface', async () => {
    await setCutover();
    await futuresList('2030-01-01T20:00:00Z');
    const SA = t('2030-01-02T00:07:05.000Z').getTime();
    const SB = t('2030-01-02T06:07:04.000Z').getTime();
    const m = (s: string) => t(s).getTime();
    // Only A's window holds the 2 (B starts later); both hold three equal 1.5 highs: the earliest counts.
    minute('abc_usdt', m('2030-01-02T01:00:00Z'), [[20_000, '2']]);
    minute('abc_usdt', m('2030-01-02T08:00:00Z'), [
      [10_000, '1.5'],
      [40_000, '1.5'],
    ]);
    minute('abc_usdt', m('2030-01-02T09:00:00Z'), [[5_000, '1.5']]);
    // Later a 1.8 (below A's 2): B's high and its time move, A's do not.
    minute('abc_usdt', m('2030-01-03T00:00:00Z'), [[30_000, '1.8']]);
    lbank.unsupported.add('def_usdt');
    await intake(row(1, 'abc', 1, '2030-01-02T00:07:00Z'), {
      scanCommitAt: '2030-01-02T00:07:05.000Z',
    });
    await intake(row(1, 'abc', 2, '2030-01-02T06:07:00Z'), {
      scanCommitAt: '2030-01-02T06:07:04.000Z',
    });
    await intake(row(2, 'def', 1, '2030-01-02T00:07:00Z'), {
      scanCommitAt: '2030-01-02T00:07:05.000Z',
    });
    const [a, b, d] = [await idOf(1, 1), await idOf(1, 2), await idOf(2, 1)];

    // Before any LBank data: no reference yet, so no time (never estimated).
    expect(await served(a, 'spot')).toMatchObject({
      status: 'UNAVAILABLE',
      ms: null,
      reason: 'NO_REFERENCE',
      provisional: true,
    });

    await runJob('2030-01-02T12:00:00Z');
    const a1 = await served(a, 'spot');
    expect(a1).toEqual({
      status: 'AVAILABLE',
      ms: m('2030-01-02T01:00:20Z') - SA, // 53 min 15 s
      from: iso(SA),
      evidenceAt: '2030-01-02T01:00:20.000Z',
      basis: 'SPOT_TRADE_TIME',
      provisional: true,
      reason: null,
    });
    const b1 = await served(b, 'spot');
    expect(b1).toMatchObject({
      status: 'AVAILABLE',
      ms: m('2030-01-02T08:00:10Z') - SB, // the first of the equal highs, from B's own start
      from: iso(SB),
      evidenceAt: '2030-01-02T08:00:10.000Z',
      provisional: true,
    });
    expect(
      (await read().list({ search: '1' })).rows.find((r) => r.id === b)!.highest,
    ).toMatchObject({
      price: '1.5',
      at: '2030-01-02T08:00:10.000Z',
    });
    // Data unavailable (LBank 10008): no reference, so no time.
    expect(await served(d, 'spot')).toMatchObject({
      status: 'UNAVAILABLE',
      reason: 'NO_REFERENCE',
    });

    // The audit agrees; a later equal high put in place of the earliest is caught, and the next
    // recomputation puts the earliest back.
    let audit = await timeToHighAudit(db, read(), P);
    expect(audit.problems).toEqual([]);
    expect(audit.spot).toMatchObject({ available: 2, settled: 0, provisional: 2 });
    expect(audit.unavailable.map((f) => [f.symbol, f.venue, f.timeToHigh.reason])).toEqual(
      expect.arrayContaining([['DEF', 'spot', 'NO_REFERENCE']]),
    );
    // As on production (2026-12-01, BLESS): a run stamps its rows with its start clock
    // (`last_update_at`), fetches the highest trade about 10 s later and writes the row right after
    // it (`updated_at`). That trade was seen by the recomputation and still counts.
    const [hb] = await db.query(
      `SELECT t.fetched_at FROM lbank_spot_trade t JOIN lbank_observation o
          ON o.pair_id = t.pair_id AND t.trade_id = o.highest_trade_id WHERE o.id = $1`,
      [b],
    );
    const fetchedMs = (hb.fetched_at as Date).getTime();
    await db.query(
      `UPDATE lbank_observation SET last_update_at = $2, updated_at = $3 WHERE id = $1`,
      [b, new Date(fetchedMs - 9_918), new Date(fetchedMs + 31)],
    );
    expect((await obsOf(1, 2)).lastUpdateAt!.getTime()).toBeLessThan(fetchedMs);
    expect((await timeToHighAudit(db, read(), P)).problems).toEqual([]);
    const m08 = m('2030-01-02T08:00:00Z');
    await db.query(
      `UPDATE lbank_observation SET highest_at = $2, highest_trade_id = $3 WHERE id = $1`,
      [b, new Date(m08 + 40_000), `abc_usdt-${m08}-1`],
    );
    audit = await timeToHighAudit(db, read(), P);
    expect(audit.ok).toBe(false);
    expect(audit.problems.map((f) => [f.observationId, f.venue])).toEqual([[b, 'spot']]);
    expect(audit.problems[0]!.problems.join(' ')).toMatch(
      /not the earliest verified trade at that price \(earliest 2030-01-02T08:00:10\.000Z\)/,
    );
    expect(renderTimeToHighAudit(audit)).toMatch(/NOT RELIABLE \(1\)/);
    await runJob('2030-01-02T12:15:00Z');
    expect((await served(b, 'spot')).ms).toBe(b1.ms);

    // A later, higher trade inside B's window: B's high and its time move; A keeps its own.
    await runJob('2030-01-03T01:00:00Z');
    expect(await served(a, 'spot')).toEqual(a1);
    const b2 = await served(b, 'spot');
    expect(b2).toMatchObject({
      ms: m('2030-01-03T00:00:30Z') - SB,
      evidenceAt: '2030-01-03T00:00:30.000Z',
      provisional: true,
    });

    // Final: same high, same time, no longer provisional; frozen, so it never changes again.
    await runJob(iso(SB + 168 * H + 10 * MIN));
    expect((await obsOf(1, 1)).status).toBe('FINAL');
    expect((await obsOf(1, 2)).status).toBe('FINAL');
    const aF = await served(a, 'spot');
    const bF = await served(b, 'spot');
    expect(aF).toEqual({ ...a1, provisional: false });
    expect(bF).toEqual({ ...b2, provisional: false });
    expect((await runJob(iso(SB + 168 * H + 70 * MIN))).finalized).toBe(0);
    expect([await served(a, 'spot'), await served(b, 'spot')]).toEqual([aF, bF]);
    audit = await timeToHighAudit(db, read(), P);
    expect(audit.ok).toBe(true);
    expect(audit.spot).toMatchObject({ available: 2, settled: 2, provisional: 0 });
    expect(renderTimeToHighAudit(audit)).toMatch(/^Reliable: every surface/m);
  });

  it('Futures: the earliest response carrying the highest observed price, the reference included; each overlapping event from its own start; stable once Closed', async () => {
    await setCutover();
    await futuresList('2030-01-01T20:00:00Z'); // CMC: ABCUSDT is CMC id 1 (URL-pinned)
    sampler().clearBuffer();
    const SA = t('2030-01-02T00:15:32.457Z').getTime();
    const SB = t('2030-01-02T06:07:05.457Z').getTime();
    lbank.futuresPath.set('ABCUSDT', [
      { atMs: SA - 1, price: '1', turnover: '5' },
      { atMs: SB + 30 * MIN, price: '1.3', turnover: '6' },
    ]);
    const batchOf = async (cmcId: number, stars: number) =>
      (await db.getRepository(ObsEvent).findOneByOrFail({ cmcId, starCount: stars })).sourceBatchId;
    await intake(row(1, 'abc', 3, '2030-01-02T00:07:00.078Z'), {
      scanCommitAt: '2030-01-02T00:15:32.457Z',
    });
    await intake(row(2, 'def', 1, '2030-01-02T00:07:00.078Z'), {
      scanCommitAt: '2030-01-02T00:15:32.457Z',
    });
    at(SA + 10);
    await quotes().capture(await batchOf(1, 3), 'PUBLICATION', 99);
    await tick(SA + MIN);
    await intake(row(1, 'abc', 2, '2030-01-02T06:07:00.000Z'), {
      scanCommitAt: '2030-01-02T06:07:05.457Z',
    });
    // A minute tick 200 ms before B's start stores LBank's snapshot of that second (A needs the
    // contract). B's publication request in the same second gets the same snapshot, so its own row
    // cannot be stored: the sample table only holds later observations of B's reference price.
    await tick(SB - 200);
    at(SB + 10);
    await quotes().capture(await batchOf(1, 2), 'PUBLICATION', 99);
    await tick(SB + MIN);
    await tick(SB + 2 * MIN);
    const [a, b, d] = [await idOf(1, 3), await idOf(1, 2), await idOf(2, 1)];
    const ref = await db.query(
      `SELECT r.response_received_at FROM lbank_futures_reference r
         JOIN lbank_futures_observation f ON f.id = r.futures_observation_id
        WHERE f.observation_id = $1 AND r.kind = 'ENTRY'`,
      [b],
    );
    expect(ref[0].response_received_at.getTime()).toBe(SB + 10);

    // B's price never rose above its reference: the earliest observation of it is the reference.
    expect(await served(b, 'futures')).toEqual({
      status: 'AVAILABLE',
      ms: 10,
      from: iso(SB),
      evidenceAt: iso(SB + 10),
      basis: 'FUTURES_RESPONSE_RECEIVED',
      provisional: true,
      reason: null,
    });
    expect(await served(a, 'futures')).toMatchObject({ ms: 10, evidenceAt: iso(SA + 10) });
    // No Futures contract: no reference, so no time.
    expect((await read().detail(d))!.futuresSampled!.status).toBe('NO_CONTRACT');
    expect(await served(d, 'futures')).toMatchObject({
      status: 'UNAVAILABLE',
      reason: 'NO_REFERENCE',
    });
    let audit = await timeToHighAudit(db, read(), P);
    expect(audit.problems).toEqual([]);
    expect(audit.futures).toMatchObject({ available: 2, provisional: 2 });
    // A later observation of the same price stored in its place is caught; the next minute's
    // evaluation puts the earliest back.
    await db.query(
      `UPDATE lbank_futures_observation SET highest_observed_at = $2 WHERE observation_id = $1`,
      [b, new Date(SB + 2 * MIN)],
    );
    audit = await timeToHighAudit(db, read(), P);
    expect(audit.problems.map((f) => [f.observationId, f.venue])).toEqual([[b, 'futures']]);
    expect(audit.problems[0]!.problems.join(' ')).toMatch(
      new RegExp(`not the earliest eligible quote at that price \\(earliest ${iso(SB + 10)}\\)`),
    );
    await tick(SB + 3 * MIN);
    expect((await served(b, 'futures')).ms).toBe(10);

    // A higher price observed twice: the first response carrying it, each event from its own start.
    await tick(SB + 31 * MIN);
    await tick(SB + 32 * MIN);
    expect(await served(b, 'futures')).toMatchObject({
      ms: 31 * MIN,
      evidenceAt: iso(SB + 31 * MIN),
      provisional: true,
    });
    const aOpen = await served(a, 'futures');
    expect(aOpen).toMatchObject({ ms: SB + 31 * MIN - SA, evidenceAt: iso(SB + 31 * MIN) });

    // Closed (a request sent after both windows ended): same values, no longer provisional, frozen.
    await tick(SB + 168 * H + 1_000);
    expect((await read().detail(b))!.futuresSampled!.status).toBe('CLOSED');
    const bC = await served(b, 'futures');
    expect(bC).toMatchObject({ ms: 31 * MIN, provisional: false });
    expect(await served(a, 'futures')).toEqual({ ...aOpen, provisional: false });
    await tick(SB + 168 * H + MIN);
    expect(await served(b, 'futures')).toEqual(bC);
    await expect(
      db.query(
        `UPDATE lbank_futures_observation SET highest_observed_at = now() WHERE observation_id = $1`,
        [b],
      ),
    ).rejects.toThrow();
    audit = await timeToHighAudit(db, read(), P);
    expect(audit.ok).toBe(true);
    expect(audit.futures).toMatchObject({ available: 2, settled: 2, provisional: 0 });
  });
});

describe('price path for the Chart view (docs § 8a)', () => {
  const cfg = () => app.get<AppConfig>(APP_CONFIG);
  const paths = () => app.get(PricePathService);
  const read = () => app.get(ObservationReadService);
  const quotes = () => app.get(FuturesQuoteService);
  const sampler = () => app.get(FuturesSamplerService);
  let budget = 0;
  beforeAll(() => {
    budget = cfg().LBANK_MONTHLY_REQUEST_BUDGET;
  });
  beforeEach(() => {
    // Minute cycles: a budget large enough that the rate share decides.
    cfg().LBANK_MONTHLY_REQUEST_BUDGET = 1e12;
    sampler().clearBuffer();
  });
  afterAll(() => {
    cfg().LBANK_MONTHLY_REQUEST_BUDGET = budget;
  });
  const at = (msAt: number) => {
    lbank.nowMs = msAt;
    const clock = { now: () => new Date(lbank.nowMs) };
    quotes().clock = clock;
    sampler().clock = clock;
  };
  const tick = async (msAt: number) => {
    at(msAt);
    return sampler().tick();
  };
  /** The Futures request fired at the publication of the coin's batch. */
  const publish = async (msAt: number, cmcId: number, stars?: number) => {
    at(msAt);
    const e = await db
      .getRepository(ObsEvent)
      .findOneByOrFail(stars ? { cmcId, starCount: stars } : { cmcId });
    await quotes().capture(e.sourceBatchId, 'PUBLICATION', 99); // 99: no automatic retry in tests
  };
  const iso = (x: number) => new Date(x).toISOString();
  const floorMin = (x: number) => Math.floor(x / MIN) * MIN;
  const pathOf = async (id: string, nowMs: number) =>
    (await paths().path(id, new Date(nowMs))) as PricePathView;

  /** The Spot line as points: minute (open time), kind, price, last verified trade time. */
  const pointsOf = (v: PricePathView) => {
    const L = v.spot.line!;
    let i = 0;
    let j = 0;
    return [...L.kinds].map((k, idx) => ({
      m: L.m0 + idx * MIN,
      k,
      p: 'VCQ'.includes(k) ? L.prices[i++]! : null,
      t: k === 'V' ? L.tradeTimes[j++]! : null,
    }));
  };
  /** VERIFIED trade-checked minutes of a pair (open times). */
  const verifiedMinutes = async (symbol: string) =>
    new Set(
      (
        (await db.query(
          `SELECT c.minute_at FROM lbank_spot_trade_minute c JOIN lbank_spot_pair p ON p.id = c.pair_id
            WHERE p.symbol = $1 AND c.status = 'VERIFIED'`,
          [symbol],
        )) as Array<{ minute_at: Date }>
      ).map((r) => r.minute_at.getTime()),
    );
  /** V exactly where a traded minute's trades were verified; C on the other traded minutes. */
  async function kindsMatchChecks(v: PricePathView, symbol: string) {
    const verified = await verifiedMinutes(symbol);
    const bars = new Map(
      (
        (await db.query(
          `SELECT c.open_time, c.close::text AS close, c.volume::text AS volume
             FROM lbank_spot_candle c JOIN lbank_spot_pair p ON p.id = c.pair_id WHERE p.symbol = $1`,
          [symbol],
        )) as Array<{ open_time: Date; close: string; volume: string }>
      ).map((r) => [r.open_time.getTime(), r]),
    );
    for (const x of pointsOf(v)) {
      const b = bars.get(x.m);
      if (x.k === 'M') expect(b).toBeUndefined();
      if (x.k === 'V') expect(verified.has(x.m) && Number(b!.volume) > 0).toBe(true);
      if (x.k === 'C') {
        expect(!verified.has(x.m) && Number(b!.volume) > 0).toBe(true);
        expect(x.p).toBe(new D(b!.close).toFixed());
      }
      if (x.k === 'Q') expect(Number(b!.volume)).toBe(0);
    }
  }
  /** What an open chart holding `v` sends: `<spot minutes>.<futures points>.<candle minutes>.<hash>`. */
  const haveOf = (v: PricePathView) => {
    const k = v.spot.line?.kinds.length ?? 0;
    const n = v.futures.points?.t.length ?? 0;
    const c = v.futures.candles?.kinds.length ?? 0;
    return `${k}.${n}.${c}.${prefixHash(v.spot.line, v.futures.points, v.futures.candles, k, n, c)}`;
  };
  /** A held view with a delta appended, as the chart merges it. */
  const merged = (held: PricePathView, d: PricePathView): PricePathView => {
    const [a, b] = [held.spot.line!, d.spot.line!];
    const [fa, fb] = [held.futures.points!, d.futures.points!];
    return {
      ...d,
      delta: null,
      spot: {
        ...d.spot,
        line: {
          m0: b.m0,
          kinds: a.kinds + b.kinds,
          prices: [...a.prices, ...b.prices],
          tradeTimes: [...a.tradeTimes, ...b.tradeTimes],
          highs: [...a.highs, ...b.highs],
          lows: [...a.lows, ...b.lows],
        },
      },
      futures: {
        ...d.futures,
        points: {
          t: [...fa.t, ...fb.t],
          lag: [...fa.lag, ...fb.lag],
          p: [...fa.p, ...fb.p],
          src: fa.src + fb.src,
        },
        candles:
          held.futures.candles && d.futures.candles
            ? {
                m0: d.futures.candles.m0,
                kinds: held.futures.candles.kinds + d.futures.candles.kinds,
                highs: [...held.futures.candles.highs, ...d.futures.candles.highs],
                lows: [...held.futures.candles.lows, ...d.futures.candles.lows],
                closes: [...held.futures.candles.closes, ...d.futures.candles.closes],
              }
            : d.futures.candles,
      },
    };
  };

  /** Each marker and time of a path is the stored value the table and Details serve. */
  async function matchesDetail(id: string, p: PricePathView) {
    const d = (await read().detail(id))!;
    const start = d.window ? Date.parse(d.window.start) : null;
    const end = d.window ? Date.parse(d.window.end) : null;
    expect(p.window).toEqual(d.window ? { start: d.window.start, end: d.window.end } : null);
    expect(p.spot.status).toBe(d.status);
    expect(p.spot.dataThrough).toBe(d.freshness.dataThrough);
    if (p.spot.reference) {
      expect(d.reference).toMatchObject({
        status: 'VERIFIED',
        price: p.spot.reference.price,
        at: p.spot.reference.at,
        tradeId: p.spot.reference.tradeId,
        delayed: p.spot.reference.delayed,
      });
      expect(p.spot.reference.fromStartMs).toBe(Date.parse(p.spot.reference.at) - start!);
    } else expect(d.reference.status).not.toBe('VERIFIED');
    for (const k of ['highest', 'lowest'] as const) {
      const x = p.spot[k];
      if (!x) {
        expect(d[k]).toBeNull();
        continue;
      }
      expect(d[k]).toEqual({ price: x.price, at: x.at, tradeId: x.tradeId, pct: x.pct });
      expect(x.fromStartMs).toBe(Date.parse(x.at) - start!);
    }
    expect(p.spot.order).toBe(d.order);
    expect(p.spot.extremesProven).toBe(d.extremesProven);
    expect(p.spot.timeToHigh).toEqual(d.timeToHigh);
    // Time to low: the same function, with the lowest's trade as the evidence.
    expect(p.spot.timeToLow).toEqual(
      timeToHigh({
        basis: 'SPOT_TRADE_TIME',
        startMs: start,
        endMs: end,
        referenceMs:
          d.reference.status === 'VERIFIED' && d.reference.price !== null && d.reference.at
            ? Date.parse(d.reference.at)
            : null,
        hasHighest: d.lowest !== null,
        highestMs: d.lowest ? Date.parse(d.lowest.at) : null,
        provisional: d.status !== 'FINAL',
      }),
    );
    const f = d.futuresSampled;
    expect(p.futures.status).toBe(f?.status ?? null);
    if (!f || f.method !== 'OBSERVED_QUOTE') return;
    expect(p.futures.observedThrough).toBe(f.observedThrough);
    if (p.futures.reference)
      expect(f.quote).toMatchObject({
        price: p.futures.reference.price,
        observedAt: p.futures.reference.at,
        requestStartedAt: p.futures.reference.sentAt,
        source: p.futures.reference.source,
        pollId: p.futures.reference.pollId,
        delayMs: p.futures.reference.fromStartMs,
      });
    else expect(f.quote).toBeNull();
    for (const k of ['highest', 'lowest'] as const) {
      const x = p.futures[k];
      if (!x) {
        expect(f[k]).toBeNull();
        continue;
      }
      expect(f[k]).toMatchObject({ price: x.price, pct: x.pct, observedAt: x.at });
      expect(x.fromStartMs).toBe(Date.parse(x.at) - start!);
    }
    expect(p.futures.timeToHigh).toEqual(f.timeToHigh);
    expect(p.futures.timeToLow).toEqual(
      timeToHigh({
        basis: 'FUTURES_RESPONSE_RECEIVED',
        startMs: start,
        endMs: end,
        referenceMs: f.quote ? Date.parse(f.quote.observedAt) : null,
        hasHighest: f.lowest !== null,
        highestMs: f.lowest?.observedAt ? Date.parse(f.lowest.observedAt) : null,
        provisional: f.status !== 'CLOSED',
      }),
    );
  }

  it('a newly published event: from nothing after t = 0 to the first observed quote, then one Spot point per minute from the reference minute, each venue on its own clock', async () => {
    await setCutover();
    await futuresList('2030-01-01T20:00:00Z'); // CMC: ABCUSDT is CMC id 1 (URL-pinned)
    const S = t('2030-01-02T00:15:32.457Z').getTime(); // the scan commit: t = 0
    const sm = floorMin(S);
    // The start minute: a trade before t = 0, the reference, and a final trade the candle missed
    // (as LBank served 12 production minutes on 2026-12-01: close = an earlier trade, volume short).
    minute('abc_usdt', sm, [
      [10_000, '7'],
      [40_123, '1.01', '3'],
      [50_000, '1.02'],
    ]);
    lbank.barOverride.set('abc_usdt', new Map([[sm, ['1', '7', '1.01', '1.01', '4']]]));
    minute('abc_usdt', sm + MIN, [
      [5_000, '1.05'],
      [50_000, '0.98'],
    ]);
    minute('abc_usdt', sm + 2 * MIN, [[20_000, '1.08']]);
    lbank.quiet.set('abc_usdt', [[sm + 3 * MIN, sm + 4 * MIN]]); // no trade: its candle says 1
    lbank.futuresPath.set('ABCUSDT', [
      { atMs: S - 30_000, price: '1.020', turnover: '100' },
      { atMs: S + 90_000, price: '1.03', turnover: '101' },
      { atMs: S + 150_000, price: '0.995', turnover: '102' },
    ]);
    lbank.futuresLatencyMs = 400;
    await intake(row(1, 'abc', 2, '2030-01-02T00:07:00.078Z', { price: new D('1.003') }), {
      scanCommitAt: '2030-01-02T00:15:32.457Z',
    });
    const id = (await obsOf(1)).id;

    // Published, nothing observed yet: no path on either venue, an empty timeline at t = 0.
    const p0 = await pathOf(id, S + 200);
    expect(p0).toMatchObject({
      window: { start: iso(S), end: iso(S + 168 * H) },
      windowOpen: true,
      available: { from: iso(S), to: iso(S) },
      delta: null,
    });
    expect(p0.spot).toMatchObject({
      available: false,
      reason: 'NO_DATA_YET',
      dataThrough: null,
      reference: null,
      drawFrom: null,
      line: { m0: sm, kinds: '', prices: [], tradeTimes: [] },
      gaps: [],
    });
    expect(p0.futures).toMatchObject({ available: false, reason: 'NO_FUTURES_ROW', points: null });

    // The publication request: its quote is the only Futures point (sent after t = 0); no Spot yet.
    await publish(S + 10, 1);
    const p1 = await pathOf(id, S + 1_000);
    expect(p1.futures).toMatchObject({
      available: true,
      reason: null,
      method: 'OBSERVED_QUOTE',
      status: 'ACTIVE',
      contract: 'ABCUSDT',
      observedThrough: iso(S + 410),
      reference: {
        price: '1.02',
        at: iso(S + 410),
        sentAt: iso(S + 10),
        fromStartMs: 410,
        source: 'PUBLICATION',
      },
      points: { t: [410], lag: [400], p: ['1.02'], src: 'P' },
      gaps: [],
    });
    expect(p1.spot).toMatchObject({ available: false, reason: 'NO_DATA_YET' });
    expect(p1.available).toEqual({ from: iso(S), to: iso(S + 410) });
    await matchesDetail(id, p1);

    // A minute tick, then the Spot minute cycle once the start minute has closed.
    await tick(sm + MIN + 300); // 00:16:00.300: still the pre-move price
    await minuteCycle('2030-01-02T00:16:07Z');
    const p2 = await pathOf(id, t('2030-01-02T00:16:10Z').getTime());
    expect(p2.spot).toMatchObject({
      available: true,
      reason: null,
      dataThrough: '2030-01-02T00:16:00.000Z',
      reference: { price: '1.01', at: '2030-01-02T00:15:40.123Z', fromStartMs: 7_666 },
      drawFrom: iso(sm),
      drawBasis: 'REFERENCE_MINUTE',
      gaps: [],
    });
    // The start minute's point is the price at its end: its last verified trade (1.02), not the
    // candle close (1.01) and never the trade before t = 0 (7).
    expect(p2.spot.line).toEqual({
      m0: sm,
      kinds: 'V',
      prices: ['1.02'],
      tradeTimes: [sm + 50_000],
      // The candle's own high / low (hover detail): the start minute's high is the trade before
      // t = 0 (7), so the dashboard says so for this minute.
      highs: ['7'],
      lows: ['1.01'],
    });
    const [stored] = await db.query(
      `SELECT c.close::text AS close FROM lbank_spot_candle c WHERE c.open_time = $1`,
      [new Date(sm)],
    );
    expect(stored.close).toBe('1.01');
    expect(futuresPointsOf(p2).map((x) => [x.t, x.p, x.src])).toEqual([
      [S + 410, '1.02', 'PUBLICATION'],
      [sm + MIN + 700, '1.02', 'TICK'],
    ]);
    expect(p2.futures.observedThrough).toBe(iso(sm + MIN + 700));
    // The timeline runs to the later of the two venues' data-through times.
    expect(p2.available).toEqual({ from: iso(S), to: iso(sm + MIN + 700) });
    await matchesDetail(id, p2);

    // The next minutes: Futures moves up then down; Spot fetches each newly closed minute.
    await tick(sm + 2 * MIN + 5_000); // 00:17:05 → 1.03
    await minuteCycle('2030-01-02T00:17:07Z');
    await tick(sm + 3 * MIN + 5_000); // 00:18:05 → 0.995
    await minuteCycle('2030-01-02T00:18:07Z');
    await minuteCycle('2030-01-02T00:19:07Z');
    await minuteCycle('2030-01-02T00:20:07Z');
    const now3 = t('2030-01-02T00:20:10Z').getTime();
    const p3 = await pathOf(id, now3);
    expect(p3.spot.dataThrough).toBe('2030-01-02T00:20:00.000Z');
    // One point per minute: the verified lows and highs at their last trades, the quiet minute repeats
    // the 1.08 before it (not its candle's 1), the unread minute is its candle close.
    expect(pointsOf(p3)).toEqual([
      { m: sm, k: 'V', p: '1.02', t: sm + 50_000 },
      { m: sm + MIN, k: 'V', p: '0.98', t: sm + MIN + 50_000 },
      { m: sm + 2 * MIN, k: 'V', p: '1.08', t: sm + 2 * MIN + 20_000 },
      { m: sm + 3 * MIN, k: 'Q', p: '1.08', t: null },
      { m: sm + 4 * MIN, k: 'C', p: '1', t: null },
    ]);
    expect([...(await verifiedMinutes('abc_usdt'))].sort()).toEqual([sm, sm + MIN, sm + 2 * MIN]);
    await kindsMatchChecks(p3, 'abc_usdt');
    expect(p3.spot).toMatchObject({
      highest: { price: '1.08', at: iso(sm + 2 * MIN + 20_000) },
      lowest: { price: '0.98', at: iso(sm + MIN + 50_000) },
      order: 'LOW_FIRST',
    });
    // Futures: every observation after t = 0, by receipt; the extremes are the stored observed values.
    const f3 = futuresPointsOf(p3);
    expect(f3.map((x) => [x.t, x.p])).toEqual([
      [S + 410, '1.02'],
      [sm + MIN + 700, '1.02'],
      [sm + 2 * MIN + 5_400, '1.03'],
      [sm + 3 * MIN + 5_400, '0.995'],
    ]);
    expect(f3.every((x) => x.s >= S)).toBe(true);
    expect(p3.futures).toMatchObject({
      highest: { price: '1.03', at: iso(sm + 2 * MIN + 5_400) },
      lowest: { price: '0.995', at: iso(sm + 3 * MIN + 5_400) },
      observedThrough: iso(sm + 3 * MIN + 5_400),
      // No Futures observation since 00:18: nothing is drawn after it.
      gaps: [{ from: sm + 3 * MIN + 5_400, to: now3, trailing: true }],
    });
    // Two venues, two references: different prices at different instants.
    expect([p3.spot.reference!.price, p3.futures.reference!.price]).toEqual(['1.01', '1.02']);
    expect(p3.spot.reference!.at).not.toBe(p3.futures.reference!.at);
    expect(p3.available).toEqual({ from: iso(S), to: '2030-01-02T00:20:00.000Z' });
    expect(Date.parse(p3.spot.dataThrough!)).toBeGreaterThan(Date.parse(p2.spot.dataThrough!));
    expect(Date.parse(p3.futures.observedThrough!)).toBeGreaterThan(
      Date.parse(p2.futures.observedThrough!),
    );
    await matchesDetail(id, p3);
  });

  /** The fixture coin of the first scenario up to 00:20:10, with `override` candles (synthetic). */
  async function recordScenario(
    override: Map<number, [string, string, string, string, string]> = new Map(),
    tradesFailAtEnd = false,
  ) {
    await setCutover();
    await futuresList('2030-01-01T20:00:00Z');
    const S = t('2030-01-02T00:15:32.457Z').getTime();
    const sm = floorMin(S);
    minute('abc_usdt', sm, [
      [10_000, '7'],
      [40_123, '1.01', '3'],
      [50_000, '1.02'],
    ]);
    lbank.barOverride.set(
      'abc_usdt',
      new Map([[sm, ['1', '7', '1.01', '1.01', '4']], ...override]),
    );
    minute('abc_usdt', sm + MIN, [
      [5_000, '1.05'],
      [50_000, '0.98'],
    ]);
    minute('abc_usdt', sm + 2 * MIN, [[20_000, '1.08']]);
    lbank.quiet.set('abc_usdt', [[sm + 3 * MIN, sm + 4 * MIN]]);
    lbank.futuresPath.set('ABCUSDT', [
      { atMs: S - 30_000, price: '1.020', turnover: '100' },
      { atMs: S + 90_000, price: '1.03', turnover: '101' },
      { atMs: S + 150_000, price: '0.995', turnover: '102' },
    ]);
    lbank.futuresLatencyMs = 400;
    await intake(row(1, 'abc', 2, '2030-01-02T00:07:00.078Z', { price: new D('1.003') }), {
      scanCommitAt: '2030-01-02T00:15:32.457Z',
    });
    const id = (await obsOf(1)).id;
    await publish(S + 10, 1);
    await tick(sm + MIN + 300);
    await minuteCycle('2030-01-02T00:16:07Z');
    await tick(sm + 2 * MIN + 5_000);
    await minuteCycle('2030-01-02T00:17:07Z');
    await tick(sm + 3 * MIN + 5_000);
    await minuteCycle('2030-01-02T00:18:07Z');
    await minuteCycle('2030-01-02T00:19:07Z');
    if (tradesFailAtEnd) lbank.tradesDown.add('abc_usdt'); // 00:19's trades cannot be read
    await minuteCycle('2030-01-02T00:20:07Z');
    return { id, S, sm, now: t('2030-01-02T00:20:10Z').getTime() };
  }
  const recordSeq = (v: PricePathView['spot']['milestones']) =>
    v.milestones.map((m) => [m.type, m.price, m.at, m.superseded]);

  it('record milestones (docs § 8c): Spot from verified trades only, Futures from the observed quotes; the latest records agree with the stored highest / lowest; a delta carries them whole', async () => {
    const { id, S, sm, now } = await recordScenario();
    const v = await pathOf(id, now);
    // Spot, reference 1.01 at 00:15:40.123: 1.02 then 1.05 (one HIGH run: 1.05 kept), 0.98, 1.08.
    // The trade before t = 0 (7) and the start minute's candle high (7) are never records; the
    // unread minute 00:19 (candle 1, inside 0.98–1.08) cannot hold one, so it is passed.
    expect(v.spot.milestones).toMatchObject({
      status: 'DERIVED',
      basis: 'SPOT_VERIFIED_TRADES',
      reference: { price: '1.01', at: '2030-01-02T00:15:40.123Z' },
      knownThrough: '2030-01-02T00:20:00.000Z',
      stop: null,
      records: 4,
    });
    expect(recordSeq(v.spot.milestones)).toEqual([
      ['HIGH', '1.05', iso(sm + MIN + 5_000), 1],
      ['LOW', '0.98', iso(sm + MIN + 50_000), 0],
      ['HIGH', '1.08', iso(sm + 2 * MIN + 20_000), 0],
    ]);
    expect(v.spot.milestones.milestones[0]!.firstOfRun).toMatchObject({
      price: '1.02',
      at: iso(sm + 50_000),
    });
    expect(v.spot.milestones.latestHigh).toMatchObject({
      price: v.spot.highest!.price,
      at: v.spot.highest!.at,
      evidenceId: v.spot.highest!.tradeId,
      pct: v.spot.highest!.pct,
    });
    expect(v.spot.milestones.latestLow).toMatchObject({
      price: v.spot.lowest!.price,
      at: v.spot.lowest!.at,
      pct: v.spot.lowest!.pct,
    });
    // Futures, reference 1.02 (publication request): the equal 1.02 tick is no record.
    expect(v.futures.milestones).toMatchObject({
      status: 'DERIVED',
      basis: 'FUTURES_OBSERVED_QUOTES',
      reference: { price: '1.02', at: iso(S + 410) },
      knownThrough: v.futures.observedThrough,
      records: 2,
    });
    expect(recordSeq(v.futures.milestones)).toEqual([
      ['HIGH', '1.03', iso(sm + 2 * MIN + 5_400), 0],
      ['LOW', '0.995', iso(sm + 3 * MIN + 5_400), 0],
    ]);
    expect(v.futures.milestones.latestHigh).toMatchObject({
      price: v.futures.highest!.price,
      at: v.futures.highest!.at,
      pct: v.futures.highest!.pct,
    });
    // An annotation: the stored values are what Details serves, unchanged.
    await matchesDetail(id, v);
    // An open chart's delta read still gets the whole sequence.
    const d = (await paths().path(id, new Date(now), undefined, haveOf(v))) as PricePathView;
    expect(d.delta).not.toBeNull();
    expect(d.spot.milestones).toEqual(v.spot.milestones);
    expect(d.futures.milestones).toEqual(v.futures.milestones);
  });

  it('record milestones stop where an unread minute’s candle could hold a record: INCOMPLETE, and no candle value becomes a record', async () => {
    const sm = floorMin(t('2030-01-02T00:15:32.457Z').getTime());
    const { id, now } = await recordScenario(
      new Map([
        [sm + 4 * MIN, ['1', '1.2', '0.9', '1', '2'] as [string, string, string, string, string]],
      ]),
      true,
    );
    const v = await pathOf(id, now);
    expect(pointsOf(v).at(-1)).toMatchObject({ m: sm + 4 * MIN, k: 'C' });
    expect(v.spot.milestones).toMatchObject({
      status: 'INCOMPLETE',
      knownThrough: iso(sm + 4 * MIN),
      stop: { at: iso(sm + 4 * MIN), reason: 'TRADES_NOT_VERIFIED' },
    });
    expect(recordSeq(v.spot.milestones).map((x) => x[1])).toEqual(['1.05', '0.98', '1.08']);
    expect(v.spot.milestones.milestones.some((m) => m.price === '1.2' || m.price === '0.9')).toBe(
      false,
    );
  });

  it('overlapping events of one coin share the stored series, each read from its own start: nothing from the earlier event or an older snapshot', async () => {
    await setCutover();
    await futuresList('2030-01-01T20:00:00Z');
    const SA = t('2030-01-02T00:15:32.457Z').getTime();
    const SB = t('2030-01-02T06:07:05.457Z').getTime();
    lbank.futuresPath.set('ABCUSDT', [
      { atMs: SA - 1, price: '1', turnover: '5' },
      { atMs: SB + 30 * MIN, price: '1.3', turnover: '6' },
    ]);
    await intake(row(1, 'abc', 3, '2030-01-02T00:07:00.078Z'), {
      scanCommitAt: '2030-01-02T00:15:32.457Z',
    });
    await publish(SA + 10, 1, 3);
    await tick(SA + MIN);
    await intake(row(1, 'abc', 2, '2030-01-02T06:07:00.000Z'), {
      scanCommitAt: '2030-01-02T06:07:05.457Z',
    });
    // A tick 200 ms before B's start stores LBank's snapshot of that second (A needs the contract);
    // B's publication request in the same second gets the same snapshot, so its own row is not stored.
    await tick(SB - 200);
    await publish(SB + 10, 1, 2);
    await tick(SB + MIN);
    await tick(SB + 2 * MIN);
    await runJob('2030-01-02T06:20:00Z');
    const [a, b] = [(await obsOf(1, 3)).id, (await obsOf(1, 2)).id];
    const now = t('2030-01-02T06:20:10Z').getTime();
    const pa = await pathOf(a, now);
    const pb = await pathOf(b, now);

    // Futures: A's path holds the tick sent 200 ms before B's start; B's never does.
    expect(futuresPointsOf(pa).some((x) => x.s === SB - 200)).toBe(true);
    const fb = futuresPointsOf(pb);
    expect(fb.every((x) => x.s >= SB && x.t >= SB)).toBe(true);
    expect(fb.map((x) => [x.t, x.src])).toEqual([
      [SB + 10, 'PUBLICATION'],
      [SB + MIN, 'TICK'],
      [SB + 2 * MIN, 'TICK'],
    ]);
    // B's first observed quote is on its path although another request stored that snapshot first.
    const ref = pb.futures.reference!;
    expect(fb[0]).toEqual({
      t: Date.parse(ref.at),
      s: Date.parse(ref.sentAt),
      p: ref.price,
      src: 'PUBLICATION',
    });
    const own = await db.query(
      `SELECT count(*)::int AS n FROM lbank_futures_sample WHERE poll_id = $1`,
      [ref.pollId],
    );
    expect(own[0].n).toBe(0);

    // Spot: one stored series, each line from its own start minute and its own first trade.
    for (const [p, S] of [
      [pa, SA],
      [pb, SB],
    ] as const) {
      expect(p.spot.available).toBe(true);
      expect(p.spot.line!.m0).toBe(floorMin(S));
      expect(Date.parse(p.spot.reference!.at)).toBeGreaterThanOrEqual(S);
      expect(p.spot.drawFrom).toBe(iso(floorMin(Date.parse(p.spot.reference!.at))));
      const pts = pointsOf(p);
      expect(pts.length).toBeGreaterThan(0);
      expect(pts.every((x) => x.m >= floorMin(S))).toBe(true);
      for (const x of pts)
        if (x.m < Date.parse(p.spot.drawFrom!)) expect(['B', 'M']).toContain(x.k);
        else expect(['V', 'C', 'Q', 'M']).toContain(x.k);
      expect(p.spot.gaps.every((g) => g.from >= floorMin(S))).toBe(true);
      expect(pts.filter((x) => x.t !== null).every((x) => x.t! >= S)).toBe(true);
      await kindsMatchChecks(p, 'abc_usdt');
    }
    // A's start minute traded only before t = 0: not drawn; its first point is the next minute.
    expect(pa.spot.reference!.at).toBe('2030-01-02T00:16:30.000Z');
    expect(
      pointsOf(pa)
        .slice(0, 2)
        .map((x) => x.k),
    ).toEqual(['B', 'V']);
    expect(pb.spot.reference!.at).toBe('2030-01-02T06:07:30.000Z');
    expect(pointsOf(pb)[0]).toMatchObject({ m: floorMin(SB), k: 'V' });
    await matchesDetail(a, pa);
    await matchesDetail(b, pb);
  });

  it('extremes in time order from the trades’ own times: lowest first, highest first, and one millisecond left unresolved', async () => {
    await setCutover();
    const t0 = '2030-01-02T00:07:00Z';
    const commit = '2030-01-02T00:07:05.000Z';
    const sm = t(t0).getTime();
    const mm = (k: number) => sm + k * MIN;
    minute('abc_usdt', mm(2), [[10_000, '0.90']]);
    minute('abc_usdt', mm(4), [[20_000, '1.20']]);
    minute('def_usdt', mm(2), [[15_000, '1.30']]);
    minute('def_usdt', mm(5), [[25_000, '0.85']]);
    minute('mno_usdt', mm(3), [
      [12_000, '1.40'],
      [12_000, '0.70'],
    ]);
    await intake(row(1, 'abc', 1, t0), { scanCommitAt: commit });
    await intake(row(2, 'def', 1, t0), { scanCommitAt: commit });
    await intake(row(6, 'mno', 1, t0), { scanCommitAt: commit });
    await runJob('2030-01-02T00:30:00Z');
    const now = t('2030-01-02T00:30:10Z').getTime();
    const cases = [
      [1, 'abc_usdt', 'LOW_FIRST', mm(4) + 20_000, mm(2) + 10_000],
      [2, 'def_usdt', 'HIGH_FIRST', mm(2) + 15_000, mm(5) + 25_000],
      [6, 'mno_usdt', 'SAME_MS', mm(3) + 12_000, mm(3) + 12_000],
    ] as const;
    for (const [cmcId, sym, order, hiAt, loAt] of cases) {
      const id = (await obsOf(cmcId)).id;
      const p = await pathOf(id, now);
      expect(p.spot.order).toBe(order);
      // Each marker sits at its own trade's time, so the order shows on the time axis.
      expect([Date.parse(p.spot.highest!.at), Date.parse(p.spot.lowest!.at)]).toEqual([hiAt, loAt]);
      expect([p.spot.highest!.fromStartMs, p.spot.lowest!.fromStartMs]).toEqual([
        hiAt - Date.parse(commit),
        loAt - Date.parse(commit),
      ]);
      if (order === 'LOW_FIRST') expect(loAt).toBeLessThan(hiAt);
      if (order === 'HIGH_FIRST') expect(hiAt).toBeLessThan(loAt);
      // The extremes' minutes were read trade by trade: their points are verified trades.
      const pts = pointsOf(p);
      for (const x of [hiAt, loAt])
        expect(pts.find((y) => y.m === floorMin(x))).toMatchObject({ k: 'V' });
      await kindsMatchChecks(p, sym);
      await matchesDetail(id, p);
    }
    // Two different trades in one millisecond: the same instant, order unknown; the minute's point
    // is the last of them in LBank's (stable) list order.
    const same = await pathOf((await obsOf(6)).id, now);
    expect(same.spot.highest!.tradeId).not.toBe(same.spot.lowest!.tradeId);
    expect(same.spot.highest!.at).toBe(same.spot.lowest!.at);
    expect(pointsOf(same).find((x) => x.m === mm(3))).toEqual({
      m: mm(3),
      k: 'V',
      p: '0.7',
      t: mm(3) + 12_000,
    });
  });

  it('gaps and unavailable venues are shown as such, with reasons; the read-only audit agrees with every stored value', async () => {
    await setCutover();
    // CMC's LBank Futures list as of the crawl: ABCUSDT is CMC id 1, DEFUSDT CMC id 2 (URL-pinned).
    const perp = (sym: string, cmcId: number) => ({
      exchange: 'lbank',
      exchangeName: 'LBank',
      marketPair: `${sym}/USDT`,
      category: 'perpetual',
      baseSymbol: sym,
      baseCurrencyId: cmcId,
      quoteSymbol: 'USDT',
      quoteCurrencyId: 825,
      volumeUsd: null,
      volumePercent: null,
      priceUsd: null,
      lastUpdated: null,
      marketUrl: `https://www.lbank.com/futures/${sym.toLowerCase()}usdt/`,
      tradingStatus: null,
      type: 'cex',
      flags: [],
    });
    await db.getRepository(VenueCrawl).save(
      db.getRepository(VenueCrawl).create({
        providerId: P,
        kind: 'lbank_futures_pairs',
        cmcId: null,
        batchId: null,
        startedAt: t('2030-01-01T20:00:00Z'),
        finishedAt: t('2030-01-01T20:00:05Z'),
        status: 'COMPLETE',
        expectedCount: 2,
        fetchedCount: 2,
        requests: 1,
        pairs: [perp('ABC', 1), perp('DEF', 2)],
        summary: null,
        source: 'test',
        sourceParams: {},
        responseSha256: ['test'],
        error: null,
        notes: [],
      }),
    );
    const S = t('2030-01-02T00:07:05.000Z').getTime();
    const mm = (k: number) => floorMin(S) + k * MIN;
    lbank.futuresPath.set('ABCUSDT', [{ atMs: S - 1, price: '1.02', turnover: '5' }]);
    lbank.futuresPath.set('DEFUSDT', [{ atMs: S - 1, price: '5.5', turnover: '5' }]);
    minute('abc_usdt', mm(4), [[30_000, '1.3']]);
    lbank.gaps.set('abc_usdt', [[mm(5), mm(7)]]); // LBank answers without these two candles
    lbank.quiet.set('abc_usdt', [[mm(7), mm(8)]]); // right after the gap: no trade, candle says 1
    lbank.unsupported.add('def_usdt'); // 10008: no Spot data at all
    lbank.unsupported.add('xyz_usdt');
    lbank.quiet.set('mno_usdt', [[mm(0), mm(3)]]); // silent until the reference at 00:10:30
    const t0 = '2030-01-02T00:07:00Z';
    for (const [cmcId, sym] of [
      [1, 'abc'],
      [2, 'def'],
      [3, 'thin'],
      [6, 'mno'],
      [7, 'xyz'],
    ] as const)
      await intake(row(cmcId, sym, 1, t0), { scanCommitAt: '2030-01-02T00:07:05.000Z' });
    // thin: a Futures row of the earlier method (rules lbank-futures-sampled-1), already terminal.
    await db.getRepository(FuturesObservation).save(
      db.getRepository(FuturesObservation).create({
        observationId: (await obsOf(3)).id,
        providerId: P,
        rulesVersion: 'lbank-futures-sampled-1',
        mappingStatus: 'OK',
        contract: 'THINUSDT',
        status: 'HISTORY_UNAVAILABLE',
        reasons: ['HISTORY_UNAVAILABLE'],
        fold: emptyFold() as never,
        finalizedAt: new Date(S + MIN),
      }),
    );
    await publish(S + 10, 1);
    const T1 = mm(1) + 300; // 00:08:00.300
    await tick(T1);
    await tick(T1 + MIN);
    // the 00:10 tick never ran
    await tick(T1 + 3 * MIN);
    await runJob('2030-01-02T01:00:00Z');
    const now = t('2030-01-02T01:00:30Z').getTime();
    const idOf = async (c: number) => (await obsOf(c)).id;
    const [abc, def, thin, mno, xyz] = await Promise.all(
      [1, 2, 3, 6, 7].map(async (c) => pathOf(await idOf(c), now)),
    );

    // Missing candles: M minutes (a break) with the stored state, never a price; the quiet minute
    // right after the gap shows its candle's carried price, not the 1.3 from before the gap.
    expect(abc!.spot.gaps).toEqual([{ from: mm(5), to: mm(7), state: 'NO_BAR' }]);
    expect(
      pointsOf(abc!)
        .slice(4, 8)
        .map((x) => [x.k, x.p]),
    ).toEqual([
      ['V', '1.3'],
      ['M', null],
      ['M', null],
      ['Q', '1'],
    ]);
    await kindsMatchChecks(abc!, 'abc_usdt');
    // A missed Futures minute, and nothing observed since the sampler stopped.
    expect(abc!.futures.gaps).toEqual([
      { from: T1 + MIN, to: T1 + 3 * MIN, trailing: false },
      { from: T1 + 3 * MIN, to: now, trailing: true },
    ]);
    // Futures only: LBank does not serve the Spot pair.
    expect(def!.spot).toMatchObject({ available: false, reason: 'PAIR_UNSUPPORTED', gaps: [] });
    expect(def!.spot.line?.prices ?? []).toEqual([]);
    expect(def!.futures).toMatchObject({ available: true, reference: { price: '5.5' } });
    // An earlier-method Futures record: labelled, no observed-quote path drawn from it.
    expect(thin!.futures).toMatchObject({
      available: false,
      reason: 'OLD_METHOD',
      method: 'LEGACY_TURNOVER_BRACKET',
      rulesVersion: 'lbank-futures-sampled-1',
      points: null,
      timeToHigh: { status: 'UNAVAILABLE', reason: 'FUTURES_OLD_METHOD' },
    });
    expect(thin!.spot.available).toBe(true);
    // A delayed reference: the silent minutes before it repeat a price from before t = 0 and are not
    // drawn; the reference minute's point is its last verified trade.
    expect(mno!.spot).toMatchObject({
      reference: { at: iso(mm(3) + 30_000), delayed: true },
      drawFrom: iso(mm(3)),
    });
    expect(pointsOf(mno!).slice(0, 4)).toEqual([
      { m: mm(0), k: 'B', p: null, t: null },
      { m: mm(1), k: 'B', p: null, t: null },
      { m: mm(2), k: 'B', p: null, t: null },
      { m: mm(3), k: 'V', p: '1', t: mm(3) + 30_000 },
    ]);
    expect(mno!.futures).toMatchObject({ available: false, reason: 'NO_CONTRACT' });
    // Neither venue.
    expect([xyz!.spot.reason, xyz!.futures.reason]).toEqual(['PAIR_UNSUPPORTED', 'NO_CONTRACT']);
    for (const [c, p] of [
      [1, abc],
      [2, def],
      [3, thin],
      [6, mno],
      [7, xyz],
    ] as const)
      await matchesDetail(await idOf(c), p!);

    const audit = await pricePathAudit(db, paths(), read(), P, () => new Date(now));
    expect(audit.problems).toEqual([]);
    const kinds = [abc, thin, mno].map((p) => p!.spot.line!.kinds).join('');
    const n = (k: string) => [...kinds].filter((x) => x === k).length;
    expect(audit).toMatchObject({
      ok: true,
      observations: 5,
      coverage: { both: 1, spotOnly: 2, futuresOnly: 1, neither: 1 },
      spotUnavailable: { PAIR_UNSUPPORTED: 2 },
      futuresUnavailable: { NO_CONTRACT: 2, OLD_METHOD: 1 },
      spot: {
        withPath: 3,
        final: 0,
        provisional: 3,
        points: { verifiedTrade: n('V'), candleClose: n('C'), noTrade: n('Q') },
        minutesWithoutCandle: 2,
        pendingBeyond: 0,
      },
      futures: {
        withPath: 2,
        closed: 0,
        open: 2,
        observations: abc!.futures.points!.t.length + def!.futures.points!.t.length,
      },
    });
    expect(n('V') + n('C') + n('Q')).toBeGreaterThan(100);
  });

  it('completed windows keep their path (Final Spot, Closed Futures) over the whole window, nothing at or after the end, the same from the candle archive', async () => {
    await setCutover();
    await futuresList('2030-01-01T20:00:00Z');
    const S = t('2030-01-02T00:15:32.457Z').getTime();
    const sm = floorMin(S);
    const end = S + 168 * H;
    const em = floorMin(end);
    minute('abc_usdt', sm, [
      [10_000, '7'],
      [40_123, '1.01', '3'],
    ]);
    minute('abc_usdt', sm + 2000 * MIN, [[12_345, '1.25', '4']]);
    // The last minute: a trade before the end counts; at the end and after do not.
    minute('abc_usdt', em, [
      [32_000, '0.7'],
      [32_457, '0.1'],
      [50_000, '9'],
    ]);
    lbank.futuresPath.set('ABCUSDT', [
      { atMs: S - 1, price: '1.02', turnover: '5' },
      { atMs: S + 30 * MIN, price: '1.10', turnover: '6' },
      { atMs: end - 2_000, price: '3', turnover: '7' },
    ]);
    await intake(row(1, 'abc', 3, '2030-01-02T00:07:00.078Z', { price: new D('1.003') }), {
      scanCommitAt: '2030-01-02T00:15:32.457Z',
    });
    const id = (await obsOf(1)).id;
    await publish(S + 10, 1);
    await tick(S + MIN);
    await tick(S + 31 * MIN);
    await runJob('2030-01-02T00:20:00Z');
    lbank.futuresLatencyMs = 2_000;
    await tick(end - 2_000); // answered exactly at the end: outside the window
    lbank.futuresLatencyMs = 0;
    await tick(end + 1_000); // sent after the end: Futures CLOSED
    await runJob(iso(end + 10 * MIN)); // Spot FINAL
    expect((await obsOf(1)).status).toBe('FINAL');

    const nowF = end + 20 * MIN;
    const p1 = await pathOf(id, nowF);
    expect(p1).toMatchObject({
      windowOpen: false,
      available: { from: iso(S), to: iso(end) },
      delta: null,
    });
    expect(p1.spot).toMatchObject({
      available: true,
      status: 'FINAL',
      final: true,
      highest: { price: '1.25', at: iso(sm + 2000 * MIN + 12_345) },
      lowest: { price: '0.7', at: iso(em + 32_000) },
      timeToHigh: { status: 'AVAILABLE', provisional: false },
    });
    // Every whole minute of the window, one point each, up to the minute holding the end (not drawn:
    // it also holds trades after the end; its 0.7 before the end is the lowest marker only).
    const L = p1.spot.line!;
    expect(L.m0).toBe(sm);
    expect(L.kinds).toHaveLength(10_080);
    expect(L.m0 + L.kinds.length * MIN).toBe(em);
    expect(L.prices.some((x) => x === '9' || x === '0.1' || x === '0.7' || x === '7')).toBe(false);
    expect(pointsOf(p1).find((x) => x.m === sm + 2000 * MIN)).toEqual({
      m: sm + 2000 * MIN,
      k: 'V',
      p: '1.25',
      t: sm + 2000 * MIN + 12_345,
    });
    expect(p1.futures).toMatchObject({
      available: true,
      status: 'CLOSED',
      closed: true,
      highest: { price: '1.1', at: iso(S + 31 * MIN) },
      lowest: { price: '1.02', at: iso(S + 10) },
      timeToHigh: { status: 'AVAILABLE', provisional: false },
    });
    // Nothing at or after the end: the response received exactly at the end is out.
    const f1 = futuresPointsOf(p1);
    expect(f1.map((x) => x.t)).toEqual([S + 10, S + MIN, S + 31 * MIN]);
    expect(f1.some((x) => x.p === '3')).toBe(false);
    expect(p1.futures.gaps).toEqual([
      { from: S + MIN, to: S + 31 * MIN, trailing: false },
      { from: S + 31 * MIN, to: end, trailing: true },
    ]);
    await matchesDetail(id, p1);

    // Excel export (docs § 8e): the real FINAL and CLOSED rows are "Completed", with the same values;
    // the window start's Asia/Tehran date (00:15:32 UTC = 03:45:32 on 2030-01-02) bounds the range.
    const exp = app.get(ObservationReadService);
    const done = await exp.exportRows({ market: 'all', group: 'completed' }, new Date(nowF));
    expect(done.map((x) => [x.market, x.method, x.status])).toEqual([
      ['Spot', 'SPOT_TRADES', 'FINAL'],
      ['Futures', 'FUTURES_QUOTES', 'CLOSED'],
    ]);
    expect(done[0]).toMatchObject({
      signalStartMs: S,
      highest: 1.25,
      lowest: 0.7,
      coverage: 'Complete',
      group: 'completed',
    });
    expect(done[1]).toMatchObject({
      reference: 1.02,
      highest: 1.1,
      lowest: 1.02,
      coverage: 'Closed (window ended)',
    });
    expect(await exp.exportRows({ market: 'all', group: 'in_progress' }, new Date(nowF))).toEqual(
      [],
    );
    const spotOn = (from?: string, to?: string) =>
      exp.exportRows({ market: 'spot', group: 'all', from, to }).then((r) => r.length);
    expect(await spotOn('2030-01-02', '2030-01-02')).toBe(1);
    expect(await spotOn(undefined, '2030-01-01')).toBe(0);
    expect(await spotOn('2030-01-03')).toBe(0);
    expect(await exp.exportRows({ market: 'all', group: 'all', stars: 2 })).toEqual([]);

    // Later reads give the same path (only the read time differs).
    const p2 = await pathOf(id, end + 3 * 24 * H);
    expect({ ...p2, now: null }).toEqual({ ...p1, now: null });
    // Retention: whole UTC days archived and the raw candles deleted; the archive gives the same path.
    const raw = await db.getRepository(SpotCandle).count();
    expect(raw).toBeGreaterThan(10_080);
    expect(await app.get(CandleStoreService).prune(new Date(end + 30 * 24 * H), 7)).toMatchObject({
      deleted: raw,
    });
    expect(await db.getRepository(SpotCandle).count()).toBe(0);
    expect(await db.getRepository(CandleArchive).count()).toBeGreaterThan(0);
    expect(await pathOf(id, nowF)).toEqual(p1);
  });

  it('live refresh: unchanged while nothing moved; an open chart gets only the new tail after a matching prefix, the whole path otherwise', async () => {
    await setCutover();
    await futuresList('2030-01-01T20:00:00Z');
    const S = t('2030-01-02T00:15:32.457Z').getTime();
    const sm = floorMin(S);
    lbank.futuresPath.set('ABCUSDT', [
      { atMs: S - 1, price: '1.02', turnover: '5' },
      { atMs: S + 3 * MIN, price: '1.04', turnover: '6' },
    ]);
    minute('abc_usdt', sm, [[40_000, '1.01']]); // the reference, inside the start minute
    await intake(row(1, 'abc', 2, '2030-01-02T00:07:00.078Z'), {
      scanCommitAt: '2030-01-02T00:15:32.457Z',
    });
    const id = (await obsOf(1)).id;
    await publish(S + 10, 1);
    await tick(sm + MIN + 300);
    await minuteCycle('2030-01-02T00:16:07Z');
    const T1 = t('2030-01-02T00:16:10Z').getTime();
    const v1 = await pathOf(id, T1);
    expect(v1).toMatchObject({
      delta: null,
      spot: { available: true },
      futures: { available: true },
    });
    expect(v1.sig).toMatch(/^[0-9a-f]{20}$/);

    // Nothing behind the chart moved: one row read, no path.
    expect(await paths().path(id, new Date(T1 + 5_000), v1.sig)).toEqual({
      observationId: id,
      sig: v1.sig,
      unchanged: true,
    });
    // The same with what the chart holds: still unchanged (the signature decides first).
    expect(await paths().path(id, new Date(T1 + 5_000), v1.sig, haveOf(v1))).toMatchObject({
      unchanged: true,
    });

    // New minutes on both venues.
    await tick(sm + 2 * MIN + 300);
    await minuteCycle('2030-01-02T00:17:07Z');
    await tick(sm + 3 * MIN + 40_000); // 00:18:40 → 1.04
    await minuteCycle('2030-01-02T00:18:07Z');
    await minuteCycle('2030-01-02T00:19:07Z');
    const T2 = t('2030-01-02T00:19:10Z').getTime();
    const full2 = await pathOf(id, T2);
    expect(full2.sig).not.toBe(v1.sig);
    expect(full2.delta).toBeNull();
    // A stale signature returns the whole path.
    expect(await paths().path(id, new Date(T2), v1.sig)).toEqual(full2);
    // The chart holds v1: only what follows it, and head + tail is exactly the whole path.
    const d2 = (await paths().path(id, new Date(T2), v1.sig, haveOf(v1))) as PricePathView;
    expect(d2.delta).toEqual({
      spotFrom: v1.spot.line!.kinds.length,
      futuresFrom: v1.futures.points!.t.length,
      candlesFrom: 0,
    });
    expect(d2.spot.line!.kinds).toHaveLength(
      full2.spot.line!.kinds.length - v1.spot.line!.kinds.length,
    );
    expect(d2.futures.points!.t).toHaveLength(
      full2.futures.points!.t.length - v1.futures.points!.t.length,
    );
    expect(d2.spot.line!.kinds.length).toBeGreaterThan(0);
    expect(d2.futures.points!.t.length).toBeGreaterThan(0);
    expect(merged(v1, d2)).toEqual(full2);
    // A hash that does not match what the server holds (tampered, or claiming more than exists):
    // the whole path, never a splice onto a wrong head.
    const [k, n] = [v1.spot.line!.kinds.length, v1.futures.points!.t.length];
    const real = prefixHash(v1.spot.line, v1.futures.points, null, k, n, 0);
    const wrong = real === '00000000' ? '00000001' : '00000000';
    for (const have of [
      `${k}.${n}.0.${wrong}`,
      `${k + 100}.${n}.0.${real}`,
      `${k}.${n + 100}.0.${real}`,
      `${k}.${n}.5.${real}`,
      // A dashboard from before the candles (three parts): never a splice.
      `${k}.${n}.${real}`,
    ])
      expect(await paths().path(id, new Date(T2), v1.sig, have)).toEqual(full2);

    // A minute LBank first answers without a candle, filled by a later re-request: the held head
    // changed (M → a price), so the next refresh is the whole path.
    lbank.gaps.set('abc_usdt', [[sm + 4 * MIN, sm + 5 * MIN]]);
    await minuteCycle('2030-01-02T00:20:07Z');
    await minuteCycle('2030-01-02T00:21:07Z');
    const T3 = t('2030-01-02T00:21:10Z').getTime();
    const v3 = await pathOf(id, T3);
    expect(pointsOf(v3).find((x) => x.m === sm + 4 * MIN)).toMatchObject({ k: 'M', p: null });
    expect(v3.spot.gaps).toEqual([{ from: sm + 4 * MIN, to: sm + 5 * MIN, state: 'NO_BAR' }]);
    lbank.gaps.delete('abc_usdt');
    await runJob('2030-01-02T00:22:00Z'); // the sweep re-requests known gaps
    const T4 = t('2030-01-02T00:22:10Z').getTime();
    const full4 = await pathOf(id, T4);
    expect(pointsOf(full4).find((x) => x.m === sm + 4 * MIN)!.k).not.toBe('M');
    expect(full4.spot.gaps).toEqual([]);
    const d4 = (await paths().path(id, new Date(T4), v3.sig, haveOf(v3))) as PricePathView;
    expect(d4.delta).toBeNull();
    expect(d4).toEqual(full4);
    // From the new head on, appending works again.
    await minuteCycle('2030-01-02T00:23:07Z');
    const T5 = t('2030-01-02T00:23:10Z').getTime();
    const d5 = (await paths().path(id, new Date(T5), full4.sig, haveOf(full4))) as PricePathView;
    expect(d5.delta).not.toBeNull();
    expect(merged(full4, d5)).toEqual(await pathOf(id, T5));
  });

  it('Futures 1-minute candles: traded-price bars of each window’s whole minutes, a high inside a minute, never the start minute, gaps, an overlapping event, the change token and the price-type guard', async () => {
    const collector = () => app.get(FuturesCandleService);
    const runCandles = async (msAt: number) => {
      at(msAt);
      collector().clock = { now: () => new Date(lbank.nowMs) };
      return collector().tick();
    };
    const pct = (p: string, ref: string) => forStorage(pctChange(new D(p), new D(ref)));
    await setCutover();
    await futuresList('2030-01-01T20:00:00Z');
    const S = t('2030-01-02T00:15:32.457Z').getTime();
    const sm = floorMin(S);
    lbank.futuresPath.set('ABCUSDT', [
      { atMs: S - 1, price: '1.02', turnover: '5' },
      { atMs: S + 2 * MIN, price: '1.0', turnover: '6' },
    ]);
    minute('abc_usdt', sm, [[40_000, '1.01']]);
    // V3 `market` bars [open, high, low, close, qty]: the start minute traded at 9 and 0.5 before
    // t = 0; 00:16 traded up to 1.08 inside the minute (closed at 1.03); 00:17 down to 0.97;
    // 00:18 is not served; 00:19 up to 1.1; 00:20 without a trade (a flat bar).
    lbank.candleBars.set(
      'ABCUSDT',
      new Map<number, [string, string, string, string, string]>([
        [sm, ['1.0', '9', '0.5', '1.02', '7']],
        [sm + MIN, ['1.02', '1.08', '1.01', '1.03', '5']],
        [sm + 2 * MIN, ['1.03', '1.03', '0.97', '0.99', '4']],
        [sm + 4 * MIN, ['0.99', '1.1', '0.99', '1.0', '3']],
        [sm + 5 * MIN, ['1.0', '1.0', '1.0', '1.0', '0']],
      ]),
    );
    lbank.candleGaps.set('ABCUSDT', [[sm + 3 * MIN, sm + 4 * MIN]]);
    await intake(row(1, 'abc', 2, '2030-01-02T00:07:00.078Z'), {
      scanCommitAt: '2030-01-02T00:15:32.457Z',
    });
    const id = (await obsOf(1, 2)).id;
    await publish(S + 10, 1, 2);
    expect((await pathOf(id, S + 1_000)).futures).toMatchObject({
      available: true,
      candles: null,
      minuteRange: null,
      candleReason: 'NOT_READ_YET',
    });

    // One request per contract: [start minute, last closed minute], ending at 00:20.
    const token0 = (await read().version()).futuresToken;
    const r1 = await runCandles(sm + 6 * MIN + 40_000);
    expect(r1).toMatchObject({ contracts: 1, requests: 1, ok: 1, failed: 0, barsStored: 5 });
    expect(lbank.candleRequests.at(-1)).toEqual({
      contract: 'ABCUSDT',
      startTimeMs: sm + 5 * MIN,
      limit: 6,
    });
    expect(JSON.parse(futuresKlineBody('ABCUSDT', sm + 5 * MIN, 6))).toMatchObject({
      category: 'linear',
      interval: '1m',
      type: 'market',
    });
    expect((await read().version()).futuresToken).not.toBe(token0);
    expect(
      await db.query(`SELECT price_type, count(*)::int AS n FROM lbank_futures_candle GROUP BY 1`),
    ).toEqual([{ price_type: 'MARKET', n: 5 }]);
    // Not due again five seconds later.
    expect(await runCandles(sm + 6 * MIN + 45_000)).toMatchObject({ requests: 0 });

    const v = await pathOf(id, sm + 6 * MIN + 45_000);
    expect(v.futures.reference?.price).toBe('1.02');
    expect(v.futures.candles).toEqual({
      m0: sm + MIN,
      kinds: 'TTMTZ',
      highs: ['1.08', '1.03', '1.1', '1'],
      lows: ['1.01', '0.97', '0.99', '1'],
      closes: ['1.03', '0.99', '1', '1'],
    });
    expect(v.futures.minuteRange).toMatchObject({
      rulesVersion: 'lbank-futures-candle-1',
      source: 'LBANK_V3_KLINE_1M_MARKET',
      priceType: 'MARKET',
      firstMinuteMs: sm + MIN,
      throughMs: sm + 6 * MIN,
      expected: 5,
      present: 4,
      missing: 1,
      gaps: [{ from: sm + 3 * MIN, to: sm + 4 * MIN }],
      traded: 3,
      firstTradedMinuteMs: sm + MIN,
      highest: { price: '1.1', minuteMs: sm + 4 * MIN, pct: pct('1.1', '1.02') },
      lowest: { price: '0.97', minuteMs: sm + 2 * MIN, pct: pct('0.97', '1.02') },
      order: 'LOW_MINUTE_FIRST',
      status: 'RUNNING',
    });
    // The quote-based values are unchanged and stay their own (1.02 → 1.0, observed quotes).
    expect([v.futures.highest?.price, v.futures.lowest?.price]).toEqual(['1.02', '1.02']);

    // An overlapping event on the same coin, from 00:17:30: its own whole minutes (from 00:18) and
    // reference. 00:19 is its first traded bar: its low equals its open (00:18's close, before its
    // t = 0), so that bar's close stands in for it.
    await intake(row(1, 'abc', 3, '2030-01-02T00:17:00Z'), {
      scanCommitAt: '2030-01-02T00:17:30.000Z',
    });
    const id2 = (await obsOf(1, 3)).id;
    await publish(t('2030-01-02T00:17:40Z').getTime(), 1, 3);
    const v2 = await pathOf(id2, sm + 6 * MIN + 50_000);
    expect(v2.futures.reference?.price).toBe('1');
    expect(v2.futures.minuteRange).toMatchObject({
      firstMinuteMs: sm + 3 * MIN,
      expected: 3,
      missing: 1,
      highest: { price: '1.1', minuteMs: sm + 4 * MIN, pct: '10' },
      lowest: { price: '1', minuteMs: sm + 4 * MIN, pct: '0' },
      order: 'SAME_MINUTE',
    });
    expect((await pathOf(id, sm + 6 * MIN + 50_000)).futures.minuteRange).toEqual(
      v.futures.minuteRange,
    );
    // Excel export (docs § 8e): each event's candle row holds the Chart's minute range against the
    // first observed quote, its observed-quote row keeps the quote values; the events stay apart.
    const ex = await read().exportRows(
      { market: 'futures', group: 'all' },
      new Date(sm + 6 * MIN + 50_000),
    );
    const exOf = (oid: string, m: string) =>
      ex.filter((x) => x.observationId === oid && x.method === m);
    const frac = (p: string) => Number(new D(p).div(100).toString());
    expect(exOf(id, 'FUTURES_CANDLES')).toEqual([
      expect.objectContaining({
        reference: 1.02,
        highest: 1.1,
        highestPct: frac(pct('1.1', '1.02')),
        lowest: 0.97,
        lowestPct: frac(pct('0.97', '1.02')),
        dataThroughMs: sm + 6 * MIN,
        rulesVersion: 'lbank-futures-candle-1',
        coverage: 'Provisional (window open)',
      }),
    ]);
    // The observed-quote values as stored now (the second event's publication quote, 1, lies in this
    // window too), the same as the Chart's.
    const q1 = (await pathOf(id, sm + 6 * MIN + 50_000)).futures;
    expect(exOf(id, 'FUTURES_QUOTES')).toEqual([
      expect.objectContaining({
        reference: 1.02,
        highest: Number(q1.highest!.price),
        lowest: Number(q1.lowest!.price),
      }),
    ]);
    expect([q1.highest!.price, q1.lowest!.price]).toEqual(['1.02', '1']);
    expect(exOf(id2, 'FUTURES_CANDLES')).toEqual([
      expect.objectContaining({
        reference: 1,
        highest: 1.1,
        lowest: 1,
        highestPct: 0.1,
        lowestPct: 0,
      }),
    ]);

    // Later minutes append; the minute not served stays a gap, never filled.
    expect(await runCandles(sm + 11 * MIN + 40_000)).toMatchObject({ requests: 1, barsStored: 5 });
    const v3 = await pathOf(id, sm + 11 * MIN + 45_000);
    expect(v3.futures.candles!.kinds).toBe('TTMTZTTTTT');
    expect(v3.futures.minuteRange).toMatchObject({ expected: 10, missing: 1, status: 'RUNNING' });
    const d3 = (await paths().path(
      id,
      new Date(sm + 11 * MIN + 45_000),
      v.sig,
      haveOf(v),
    )) as PricePathView;
    expect(d3.delta?.candlesFrom).toBe(5);
    expect(d3.futures.candles!.kinds).toBe('TTTTT');

    // Stored bars never change; only MARKET bars can be stored.
    await expect(
      db.query(`UPDATE lbank_futures_candle SET high = 99 WHERE contract = 'ABCUSDT'`),
    ).rejects.toThrow(/immutable/);
    await expect(
      db.query(
        `INSERT INTO lbank_futures_candle (contract, open_time, price_type, open, high, low, close, qty, amount, fetched_at)
         VALUES ('ABCUSDT', '2030-01-02T01:00:00Z', 'MARK', 1, 1, 1, 1, 1, 1, now())`,
      ),
    ).rejects.toThrow(/lbank_futures_candle_type/);

    // An unknown contract and an outage: recorded, retried later, nothing stored.
    lbank.candleUnknown.add('ABCUSDT');
    expect(await runCandles(sm + 17 * MIN + 40_000)).toMatchObject({ requests: 1, unsupported: 1 });
    expect((await pathOf(id, sm + 17 * MIN + 45_000)).futures.candleReason).toBe('UNSUPPORTED');
    expect(await runCandles(sm + 23 * MIN + 40_000)).toMatchObject({ requests: 0 });
    lbank.candleUnknown.delete('ABCUSDT');
    lbank.candlesDown.add('ABCUSDT');
    expect(await runCandles(sm + 78 * MIN + 40_000)).toMatchObject({ requests: 1, failed: 1 });
    lbank.candlesDown.delete('ABCUSDT');

    // The audit: candles consistent; the price-type guard compares every stored observed quote with
    // its LBank minute's candle (the publication quotes of 00:15 and 00:17 lie inside theirs).
    const now = sm + 78 * MIN + 50_000;
    const ok = await pricePathAudit(db, paths(), read(), P, () => new Date(now));
    expect(ok.problems).toEqual([]);
    expect(ok.candles).toMatchObject({ withRange: 2, quotesChecked: 2, quotesOutside: 0 });
    // A bar that cannot hold a stored quote (as a mark or index bar would not): reported.
    await db.query(
      `DELETE FROM lbank_futures_candle WHERE contract = 'ABCUSDT' AND open_time = $1`,
      [new Date(sm + 2 * MIN)],
    );
    await db.query(
      `INSERT INTO lbank_futures_candle (contract, open_time, price_type, open, high, low, close, qty, amount, fetched_at)
       VALUES ('ABCUSDT', $1, 'MARKET', 5, 6, 5, 5, 1, 1, now())`,
      [new Date(sm + 2 * MIN)],
    );
    const bad = await pricePathAudit(db, paths(), read(), P, () => new Date(now));
    expect(bad.ok).toBe(false);
    expect(bad.candles.quotesOutside).toBe(1);
    expect(bad.problems.map((x) => x.problems.join(' '))).toContainEqual(
      expect.stringMatching(/outside their LBank minute's traded-price candle/),
    );
  });

  // ── Research API (docs/adr/0019-research-api-delta.md) ──────────────────────────────────────
  const research = () => app.get(ResearchService);
  const countIn = (s: string, chars: string) => [...s].filter((c) => chars.includes(c)).length;
  /** A client's copy with one delta item applied: each changed series replaced from `from` on. */
  function applyChange(held: PricePathView, c: PathChange): PricePathView {
    const splice = <T>(a: readonly T[], keep: number, b: readonly T[]) => [
      ...a.slice(0, keep),
      ...b,
    ];
    let line = held.spot.line;
    if (c.from.spot !== null) {
      const b = c.spot.line;
      if (!b) line = null;
      else {
        const a = line ?? { m0: b.m0, kinds: '', prices: [], tradeTimes: [], highs: [], lows: [] };
        // The client must hold every minute before the restart point.
        expect(a.kinds.length).toBeGreaterThanOrEqual(c.from.spot);
        const head = a.kinds.slice(0, c.from.spot);
        const n = countIn(head, 'VCQ');
        line = {
          m0: b.m0,
          kinds: head + b.kinds,
          prices: splice(a.prices, n, b.prices),
          tradeTimes: splice(a.tradeTimes, countIn(head, 'V'), b.tradeTimes),
          highs: splice(a.highs, n, b.highs),
          lows: splice(a.lows, n, b.lows),
        };
      }
    }
    let points = held.futures.points;
    if (c.from.futures !== null) {
      const b = c.futures.points;
      if (!b) points = null;
      else {
        const a = points ?? { t: [], lag: [], p: [], src: '' };
        const k = c.from.futures;
        expect(a.t.length).toBeGreaterThanOrEqual(k);
        points = {
          t: splice(a.t, k, b.t),
          lag: splice(a.lag, k, b.lag),
          p: splice(a.p, k, b.p),
          src: a.src.slice(0, k) + b.src,
        };
      }
    }
    let candles = held.futures.candles;
    if (c.from.candles !== null) {
      const b = c.futures.candles;
      if (!b) candles = null;
      else {
        const a = candles ?? { m0: b.m0, kinds: '', highs: [], lows: [], closes: [] };
        expect(a.kinds.length).toBeGreaterThanOrEqual(c.from.candles);
        const head = a.kinds.slice(0, c.from.candles);
        const n = countIn(head, 'TZ');
        candles = {
          m0: b.m0,
          kinds: head + b.kinds,
          highs: splice(a.highs, n, b.highs),
          lows: splice(a.lows, n, b.lows),
          closes: splice(a.closes, n, b.closes),
        };
      }
    }
    return {
      ...held,
      sig: c.sig,
      window: c.window,
      windowOpen: c.windowOpen,
      available: c.available,
      spot: { ...held.spot, ...c.spot, line },
      futures: { ...held.futures, ...c.futures, points, candles },
    };
  }
  /** The whole path with the parts a delta does not carry (reasons, gaps, milestones) taken from it. */
  const asHeld = (held: PricePathView, fresh: PricePathView): PricePathView => ({
    ...held,
    now: fresh.now,
    delta: fresh.delta,
    spot: {
      ...held.spot,
      available: fresh.spot.available,
      reason: fresh.spot.reason,
      drawFrom: fresh.spot.drawFrom,
      drawBasis: fresh.spot.drawBasis,
      gaps: fresh.spot.gaps,
      milestones: fresh.spot.milestones,
    },
    futures: {
      ...held.futures,
      available: fresh.futures.available,
      reason: fresh.futures.reason,
      gaps: fresh.futures.gaps,
      minuteRange: fresh.futures.minuteRange,
      milestones: fresh.futures.milestones,
    },
  });

  it('Research delta: a client that applies every changes page holds exactly the whole paths, through new minutes, quotes, candles, a filled gap and late trade checks; paged, idempotent, never ahead of a cursor', async () => {
    const collector = () => app.get(FuturesCandleService);
    const runCandles = async (msAt: number) => {
      at(msAt);
      collector().clock = { now: () => new Date(lbank.nowMs) };
      return collector().tick();
    };
    await setCutover();
    await futuresList('2030-01-01T20:00:00Z');
    const S = t('2030-01-02T00:15:32.457Z').getTime();
    const sm = floorMin(S);
    minute('abc_usdt', sm, [
      [10_000, '7'],
      [40_123, '1.01', '3'],
      [50_000, '1.02'],
    ]);
    minute('abc_usdt', sm + MIN, [
      [5_000, '1.05'],
      [50_000, '0.98'],
    ]);
    minute('abc_usdt', sm + 2 * MIN, [[20_000, '1.08']]);
    lbank.quiet.set('abc_usdt', [[sm + 3 * MIN, sm + 4 * MIN]]);
    // 00:20 is not served at first (a Spot gap), filled later by the sweep's gap retry.
    lbank.gaps.set('abc_usdt', [[sm + 5 * MIN, sm + 6 * MIN]]);
    minute('abc_usdt', sm + 6 * MIN, [[30_000, '1.2']]);
    lbank.futuresPath.set('ABCUSDT', [
      { atMs: S - 30_000, price: '1.020', turnover: '100' },
      { atMs: S + 90_000, price: '1.03', turnover: '101' },
      { atMs: S + 150_000, price: '0.995', turnover: '102' },
      { atMs: S + 330_000, price: '1.04', turnover: '103' },
    ]);
    lbank.futuresLatencyMs = 400;
    lbank.candleBars.set(
      'ABCUSDT',
      new Map<number, [string, string, string, string, string]>([
        [sm + MIN, ['1.02', '1.08', '1.01', '1.03', '5']],
        [sm + 2 * MIN, ['1.03', '1.03', '0.97', '0.99', '4']],
        [sm + 4 * MIN, ['0.99', '1.1', '0.99', '1.0', '3']],
      ]),
    );

    // The client starts: no cursor → load everything, then use this cursor.
    const start = await research().changes(undefined, 500, new Date(S));
    expect(start).toMatchObject({ full: true, reset: 'NO_CURSOR', items: [], hasMore: false });
    let cursor = start.nextCursor;

    // Two events of one coin (2 and 3 stars): the same pair and contract, each its own path.
    await intake(row(1, 'abc', 2, '2030-01-02T00:07:00.078Z', { price: new D('1.003') }), {
      scanCommitAt: '2030-01-02T00:15:32.457Z',
    });
    await intake(row(1, 'abc', 3, '2030-01-02T00:07:00.078Z', { price: new D('1.003') }), {
      scanCommitAt: '2030-01-02T00:15:32.457Z',
    });
    const ids = [(await obsOf(1, 2)).id, (await obsOf(1, 3)).id].sort();
    const held = new Map<string, PricePathView>();
    const loaded = await research().bulk({ ids, limit: 50 }, new Date(S + 200));
    for (const p of loaded.items) held.set(p.observationId, p);
    expect([...held.keys()].sort()).toEqual(ids);

    /** One refresh: every page (one item per page), applied; then each copy equals its whole path. */
    const rewrites: Array<{ id: string; series: string; from: number; held: number }> = [];
    async function refresh(nowMs: number) {
      let pages = 0;
      for (let more = true; more; pages++) {
        const p = await research().changes(cursor, 1, new Date(nowMs));
        expect(p.full).toBe(false);
        expect(p.removed).toEqual([]);
        expect(p.items.length).toBeLessThanOrEqual(1);
        for (const c of p.items) {
          const h = held.get(c.observationId)!;
          const lens = {
            spot: h.spot.line?.kinds.length ?? 0,
            futures: h.futures.points?.t.length ?? 0,
            candles: h.futures.candles?.kinds.length ?? 0,
          };
          for (const k of ['spot', 'futures', 'candles'] as const)
            if (c.from[k] !== null && c.from[k]! < lens[k])
              rewrites.push({ id: c.observationId, series: k, from: c.from[k]!, held: lens[k] });
          const next = applyChange(h, c);
          // Idempotent: the same item applied twice changes nothing more (a replacement, not an append).
          expect(applyChange(next, c)).toEqual(next);
          held.set(c.observationId, next);
        }
        cursor = p.nextCursor;
        more = p.hasMore;
      }
      for (const id of ids) {
        const fresh = await pathOf(id, nowMs);
        expect(asHeld(held.get(id)!, fresh)).toEqual(fresh);
      }
      return pages;
    }

    await publish(S + 10, 1, 2);
    await publish(S + 10, 1, 3);
    await refresh(S + 1_000);
    await tick(sm + MIN + 300);
    await minuteCycle('2030-01-02T00:16:07Z');
    // Both events changed: two pages of one item each, then the last (empty) page.
    expect(await refresh(t('2030-01-02T00:16:10Z').getTime())).toBeGreaterThanOrEqual(2);
    await tick(sm + 2 * MIN + 5_000);
    await minuteCycle('2030-01-02T00:17:07Z');
    await refresh(t('2030-01-02T00:17:10Z').getTime());
    await tick(sm + 3 * MIN + 5_000);
    await minuteCycle('2030-01-02T00:18:07Z');
    await refresh(t('2030-01-02T00:18:10Z').getTime());
    // 00:18 is quiet: its point repeats 00:17's verified 1.08, not its candle's 1. A tail starting
    // there would be wrong; it restarts at the last traded minute instead.
    await minuteCycle('2030-01-02T00:19:07Z');
    await refresh(t('2030-01-02T00:19:10Z').getTime());
    expect(held.get(ids[0]!)!.spot.line!.kinds.slice(2, 4)).toBe('VQ');
    expect(held.get(ids[0]!)!.spot.line!.prices.slice(2, 4)).toEqual(['1.08', '1.08']);
    await runCandles(sm + 5 * MIN + 40_000);
    await refresh(t('2030-01-02T00:20:50Z').getTime());
    // 00:21's trades cannot be read: a candle close (C) for now, below the data-through later.
    lbank.tradesDown.add('abc_usdt');
    await tick(sm + 5 * MIN + 30_000);
    await minuteCycle('2030-01-02T00:21:07Z');
    await minuteCycle('2030-01-02T00:22:07Z');
    const before = held.get(ids[0]!)!;
    await refresh(t('2030-01-02T00:22:10Z').getTime());
    const mid = held.get(ids[0]!)!;
    expect(mid.spot.line!.kinds[5]).toBe('M'); // 00:20 not served yet
    expect(mid.spot.line!.kinds.length).toBeGreaterThan(before.spot.line!.kinds.length);

    // The sweep: the gap is filled and the unread trades are read, both below the data-through.
    lbank.gaps.delete('abc_usdt');
    lbank.tradesDown.clear();
    rewrites.length = 0;
    await runJob('2030-01-02T00:40:07Z');
    await runCandles(t('2030-01-02T00:40:40Z').getTime());
    await tick(t('2030-01-02T00:40:45Z').getTime());
    await refresh(t('2030-01-02T00:40:50Z').getTime());
    const after = held.get(ids[0]!)!;
    expect(after.spot.line!.kinds[5]).not.toBe('M');
    // The filled minute came as a tail that restarts inside what the client held: a rewrite, not an append.
    expect(rewrites.some((r) => r.series === 'spot' && r.from <= 5)).toBe(true);

    // Nothing changed since: no item, the cursor stays usable.
    const quiet = await research().changes(
      cursor,
      500,
      new Date(t('2030-01-02T00:40:55Z').getTime()),
    );
    expect(quiet).toMatchObject({ full: false, items: [], hasMore: false });

    // A malformed cursor is refused; one older than the retention horizon asks for a full load.
    await expect(research().changes('bm90LWEtY3Vyc29y', 10)).rejects.toMatchObject({ status: 400 });
    await db.query(`UPDATE research_change SET logged_at = now() - interval '7 days'`);
    expect(await research().prune()).toBeGreaterThan(0);
    // The first cursor predates pruned rows: it could miss changes, so it is answered with a reset.
    expect(await research().changes(start.nextCursor, 10)).toMatchObject({
      full: true,
      reset: 'CURSOR_EXPIRED',
      items: [],
    });
    // The current cursor is newer than every pruned row: it loses nothing and stays valid.
    expect(await research().changes(cursor, 10)).toMatchObject({ full: false, items: [] });
  });

  it('Research bulk: each item is exactly the single /path at the same instant; pages by crawl time cover every event once; the size cap leaves the rest to fetch', async () => {
    const { id, now } = await recordScenario();
    await intake(row(2, 'def', 2, '2030-01-02T01:07:00.078Z'), {
      scanCommitAt: '2030-01-02T01:15:00.000Z',
    });
    const id2 = (await obsOf(2)).id;
    const at0 = new Date(now);
    const b = await research().bulk(
      { ids: [id2, id, '00000000-0000-4000-8000-000000000000'], limit: 50 },
      at0,
    );
    expect(b.items.map((x) => x.observationId)).toEqual([id2, id]);
    expect(b.missing).toEqual(['00000000-0000-4000-8000-000000000000']);
    expect(b).toMatchObject({ remaining: [], hasMore: false, nextCursor: null });
    for (const item of b.items) expect(item).toEqual(await paths().path(item.observationId, at0));
    // The list's pathSig is the path's sig.
    const sigs = await paths().signatures([id, id2]);
    expect(sigs.get(id)).toBe(b.items[1]!.sig);
    expect(sigs.get(id2)).toBe(b.items[0]!.sig);

    // Pages of one: every event once, in crawl-time order, then no cursor.
    const seen: string[] = [];
    let after: string | undefined;
    for (let i = 0; i < 5; i++) {
      const p = await research().bulk({ after, limit: 1 }, at0);
      seen.push(...p.items.map((x) => x.observationId));
      if (!p.nextCursor) break;
      after = p.nextCursor;
    }
    expect(seen).toEqual([id, id2]);
    await expect(research().bulk({ after: 'bm9wZQ', limit: 1 })).rejects.toMatchObject({
      status: 400,
    });

    // A cap smaller than one path: one path per response, the rest named in order.
    const c = cfg();
    const max = c.RESEARCH_MAX_RESPONSE_BYTES;
    c.RESEARCH_MAX_RESPONSE_BYTES = 1;
    try {
      const capped = await research().bulk({ ids: [id, id2], limit: 50 }, at0);
      expect(capped.items.map((x) => x.observationId)).toEqual([id]);
      expect(capped).toMatchObject({ remaining: [id2], hasMore: true });
      const paged = await research().bulk({ limit: 50 }, at0);
      expect(paged.items).toHaveLength(1);
      expect(paged.nextCursor).not.toBeNull();
      const rest = await research().bulk({ after: paged.nextCursor!, limit: 50 }, at0);
      expect(rest.items.map((x) => x.observationId)).toEqual([id2]);
    } finally {
      c.RESEARCH_MAX_RESPONSE_BYTES = max;
    }
  });
});

describe('later published signals in a window (docs § 8b)', () => {
  const read = () => app.get(ObservationReadService);
  const obsIdOf = async (cmcId: number, date: string, stars: number) => {
    const e = await db
      .getRepository(ObsEvent)
      .findOneByOrFail({ cmcId, detectedUtcDate: date, starCount: stars });
    const o = await db.getRepository(Observation).findOneByOrFail({ eventId: e.id });
    return { event: e, obs: o };
  };

  it('strictly inside the window by publication time, same CMC id, each event once; recalculated per event', async () => {
    await setCutover();
    // Base: 1★, published (scan commit) at S; its window is [S, S + 168 h).
    const S = '2030-01-02T00:07:05.173Z';
    const END = '2030-01-09T00:07:05.173Z';
    await intake(row(1, 'abc', 1, '2030-01-02T00:07:00Z'), { scanCommitAt: S });
    // Controlled edge cases (synthetic): published exactly at the start (excluded), 1 ms after it.
    await intake(row(1, 'abc', 2, '2030-01-02T00:07:00Z'), { scanCommitAt: S });
    await intake(row(1, 'abc', 3, '2030-01-02T00:07:00Z'), {
      scanCommitAt: '2030-01-02T00:07:05.174Z',
    });
    // Inside, on later UTC days: a 2★ and a 1★.
    await intake(row(1, 'abc', 2, '2030-01-04T10:07:00Z'), {
      scanCommitAt: '2030-01-04T10:07:06.500Z',
    });
    await intake(row(1, 'abc', 1, '2030-01-05T23:07:00Z'), {
      scanCommitAt: '2030-01-05T23:07:09.000Z',
    });
    // 1 ms before the end (included), exactly at the end and after it (excluded).
    await intake(row(1, 'abc', 1, '2030-01-09T00:07:00Z'), {
      scanCommitAt: '2030-01-09T00:07:05.172Z',
    });
    await intake(row(1, 'abc', 2, '2030-01-09T00:07:00Z'), { scanCommitAt: END });
    await intake(row(1, 'abc', 3, '2030-01-09T00:07:00Z'), {
      scanCommitAt: '2030-01-09T00:07:05.174Z',
    });
    // Another coin with the same ticker (another CMC id) inside the window: never this coin's signal.
    await intake(row(2, 'abc', 3, '2030-01-04T10:07:00Z', { name: 'Other ABC (synthetic)' }), {
      scanCommitAt: '2030-01-04T10:07:06.000Z',
    });
    // A row that was not in the published queue opens no event, so it can never be a marker.
    await intake(row(1, 'abc', 3, '2030-01-06T05:07:00Z', { inQueue: false }), {
      scanCommitAt: '2030-01-06T05:07:08.000Z',
    });
    expect(
      await db.getRepository(ObsEvent).countBy({ cmcId: 1, detectedUtcDate: '2030-01-06' }),
    ).toBe(0);

    const base = await obsIdOf(1, '2030-01-02', 1);
    expect(base.obs.actionableAt!.toISOString()).toBe(S);
    const s = (await read().subsequentSignals(base.obs.id))!;
    expect(s.base).toEqual({
      observationId: base.obs.id,
      eventId: base.event.id,
      cmcId: 1,
      symbol: 'ABC',
      window: { start: '2030-01-02T00:07:05.173000Z', end: '2030-01-09T00:07:05.173000Z' },
    });
    const want = [
      ['2030-01-02', 3, '2030-01-02T00:07:05.174000Z'],
      ['2030-01-04', 2, '2030-01-04T10:07:06.500000Z'],
      ['2030-01-05', 1, '2030-01-05T23:07:09.000000Z'],
      ['2030-01-09', 1, '2030-01-09T00:07:05.172000Z'],
    ] as const;
    expect(s.signals.map((x) => [x.stars, x.publishedAt])).toEqual(
      want.map(([, stars, at]) => [stars, at]),
    );
    for (const [i, [date, stars]] of want.entries()) {
      const e = await obsIdOf(1, date, stars);
      const x = s.signals[i]!;
      // The marker's identity is the event's own: observation id, event id, CMC id, stars.
      expect([x.observationId, x.eventId, x.cmcId, x.row.id, x.row.eventId]).toEqual([
        e.obs.id,
        e.event.id,
        1,
        e.obs.id,
        e.event.id,
      ]);
      // Its publication is its own actionable start (never the crawl time), and its own window.
      expect(x.publishedAt.replace('000Z', 'Z')).toBe(e.obs.actionableAt!.toISOString());
      expect(x.row.window!.start).toBe(e.obs.observationStart!.toISOString());
      expect(x.sinceBaseStartMs).toBe(e.obs.actionableAt!.getTime() - t(S).getTime());
      // No market data yet: the marker is there, the references are explicitly pending.
      expect(x.row.reference.status).toBe('PENDING');
      expect(x.times.spotReferenceTradeDelayMs).toBeNull();
    }
    // Repeated reads give the same list (no duplicates from joins or refreshes).
    expect(await read().subsequentSignals(base.obs.id)).toEqual(s);
    expect(s.unplaced).toEqual([]);

    // Opening a later event recalculates relative to its own window: the base is earlier, so it is
    // not listed; the later ones inside its own [start, start + 168 h) are.
    const mid = await obsIdOf(1, '2030-01-04', 2);
    const m = (await read().subsequentSignals(mid.obs.id))!;
    expect(m.base.window!.start).toBe('2030-01-04T10:07:06.500000Z');
    expect(m.signals.map((x) => x.publishedAt)).toEqual([
      '2030-01-05T23:07:09.000000Z',
      '2030-01-09T00:07:05.172000Z',
      '2030-01-09T00:07:05.173000Z',
      '2030-01-09T00:07:05.174000Z',
    ]);
    expect(await read().subsequentSignals('00000000-0000-4000-8000-000000000000')).toBeNull();
  });

  it('each signal carries its own Spot reference once verified; the base event’s values do not change', async () => {
    await setCutover();
    await intake(row(1, 'abc', 1, '2030-01-02T00:07:00Z'), {
      scanCommitAt: '2030-01-02T00:07:05.000Z',
    });
    await intake(row(1, 'abc', 2, '2030-01-02T06:07:00Z'), {
      scanCommitAt: '2030-01-02T06:07:04.000Z',
    });
    const [a, b] = [await obsOf(1, 1), await obsOf(1, 2)];
    const pending = (await read().subsequentSignals(a.id))!.signals[0]!;
    expect([pending.observationId, pending.row.reference.status]).toEqual([b.id, 'PENDING']);

    await runJob('2030-01-02T12:00:00Z');
    const baseBefore = (await read().detail(a.id))!;
    const s = (await read().subsequentSignals(a.id))!;
    expect(s.signals).toHaveLength(1);
    const x = s.signals[0]!;
    // The later event's own first verified trade after its own start (06:07:30), not the base's (00:07:30).
    expect(x.row.reference).toMatchObject({ status: 'VERIFIED', at: '2030-01-02T06:07:30.000Z' });
    expect(x.row.reference.price).not.toBeNull();
    expect(x.times.spotReferenceTradeDelayMs).toBe(26_000);
    // The marker stays at the publication, not at the reference trade.
    expect(x.publishedAt).toBe('2030-01-02T06:07:04.000000Z');
    const baseAfter = (await read().detail(a.id))!;
    expect(baseAfter.reference).toEqual(baseBefore.reference);
    expect([baseAfter.highest, baseAfter.lowest]).toEqual([baseBefore.highest, baseBefore.lowest]);
    expect(baseAfter.reference.at).toBe('2030-01-02T00:07:30.000Z');
  });
});
