import { describe, expect, it } from 'vitest';

import { readFixture } from '../../../common/testing/fixtures.js';
import { D, parseExactJson } from '../../../common/utils/decimal.js';

import { PoliteHttpClient, SourceUnavailableError } from '../http/polite-client.js';
import { InMemorySourceHealthStore } from '../http/source-health.js';

import {
  CmcWebClient,
  WEB_COIN_PAIRS,
  WEB_EXCHANGE_PAIRS,
  WEB_HISTORY,
  WEB_LISTING,
  webResponseStatus,
} from './client.js';
import {
  CmcWebTier1Source,
  CoinMarketCapWebSource,
  RANK_REREAD_ATTEMPTS,
  RANK_REREAD_DELAY_MS,
  WEB_LISTING_PAGE_SIZE,
  sharedRanks,
} from './coinmarketcap-web.adapter.js';
import { stopsCrawl } from './errors.js';
import {
  parseVenuePairs,
  parseWebContext,
  parseWebDaily,
  parseWebHourly,
  parseWebListing,
  websiteData,
} from './parse.js';

/** Trimmed real public CMC responses (listing/history 2026-11-03, market pairs 2026-11-05). */
const fixture = readFixture;
const json = (name: string) => parseExactJson(fixture(name));
const NOW = new Date('2026-11-03T16:00:00Z');

function client(respond: (url: URL, call: number) => Response, cacheMs = 0) {
  let ms = NOW.getTime(),
    calls = 0;
  const times: number[] = [];
  const urls: URL[] = [];
  const headers: unknown[] = [];
  const store = new InMemorySourceHealthStore();
  const http = new PoliteHttpClient({
    providerId: 'web',
    requestsPerMinute: 6,
    monthlyBudget: 100,
    maxAttempts: 2,
    responseStatus: webResponseStatus,
    store,
    clock: { now: () => new Date(ms) },
    sleep: async (delay) => {
      ms += delay;
    },
    fetchImpl: (async (input, init) => {
      times.push(ms);
      const u = new URL(String(input));
      urls.push(u);
      headers.push(init?.headers ?? {});
      return respond(u, calls++);
    }) as typeof fetch,
  });
  return { web: new CmcWebClient(http, cacheMs, () => new Date(ms)), store, times, urls, headers };
}

describe('CMC website listing (gaps G1–G3)', () => {
  it('keeps cmcRank, dateAdded, raw tags and slug next to the USD quote', () => {
    const p = parseWebListing(json('cmc-web-listing.json'));
    expect(p.skipped).toBe(0);
    expect(p.total).toBe(8045);
    const btc = p.observations.find((o) => o.providerAssetId === '1')!;
    expect(btc).toMatchObject({
      symbol: 'BTC',
      rank: 1,
      slug: 'bitcoin',
      marketCap: 1553655641898.8628,
      volume24h: 25234595702.145897,
    });
    expect(btc.dateAdded!.toISOString()).toBe('2010-07-13T00:00:00.000Z');
    expect(btc.tags).toContain('layer-1');
    expect(btc.observedAt!.toISOString()).toBe('2026-11-03T15:36:03.026Z');
    // Featured index row: no cmcRank → null (RANK_MISSING downstream), never a page-number guess.
    expect(p.observations.find((o) => o.providerAssetId === '38442')!.rank).toBeNull();
    expect(p.observations.find((o) => o.providerAssetId === '38442')!.platform).toEqual({
      chain: 'bnb',
      address: '0x2f8A339B5889FfaC4c5A956787cdA593b3c36867',
    });
  });

  it('rejects malformed and application-error envelopes', () => {
    expect(() => websiteData({ status: { error_code: '500' }, data: {} })).toThrow(/envelope/);
    expect(() => parseWebListing({ status: { error_code: 0 }, data: {} })).toThrow(/listing/);
  });
});

describe('CMC website daily history (completed UTC days)', () => {
  it('keeps exact source digits and the close price; skips the open day', () => {
    const b = JSON.parse(fixture('cmc-web-history.json'));
    b.data.quotes.push({
      timeOpen: '2026-11-03T00:00:00.000Z',
      timeClose: '2026-11-03T23:59:59.999Z',
      quote: { name: '2781', volume: 10, marketCap: 20 },
    });
    const parsed = parseWebDaily(parseExactJson(JSON.stringify(b)), 52, NOW);
    expect(parsed.rows).toHaveLength(4);
    expect(parsed.incompleteSkipped).toBe(1);
    expect(parsed.rows[0]).toMatchObject({
      dateUtc: '2026-10-30',
      volume: '3896970078.85',
      marketCap: '79469228389.15',
      close: '1.2544089281',
      invalidReasons: [],
    });
    expect(parsed.rows[0]!.sourceCloseAt!.toISOString()).toBe('2026-10-30T23:59:59.999Z');
    // The documented time of the day's High / Low (forward test, signal-day proof).
    expect(parsed.rows[0]).toMatchObject({ high: '1.266065191', low: '1.2031531798' });
    expect(parsed.rows[0]!.timeHigh!.toISOString()).toBe('2026-10-30T06:41:00.000Z');
    expect(parsed.rows[0]!.timeLow!.toISOString()).toBe('2026-10-30T01:53:00.000Z');
    expect(() => parseWebDaily(b, 1, NOW)).toThrow(/id/);
  });

  it('preserves source digits beyond floating-point precision', () => {
    const body = parseExactJson(
      '{"status":{"error_code":"0"},"data":{"id":52,"quotes":[{"timeOpen":"2026-11-02T00:00:00.000Z","timeClose":"2026-11-02T23:59:59.999Z","quote":{"name":"2781","volume":12345678901234567.89,"marketCap":20000000000000000.01}}]}}',
    );
    const row = parseWebDaily(body, 52, NOW).rows[0]!;
    expect(row.volume).toBe('12345678901234567.89');
    expect(row.marketCap).toBe('20000000000000000.01');
  });

  it('marks non-USD quotes and periods that are not one UTC day invalid instead of guessing', () => {
    const b = JSON.parse(fixture('cmc-web-history.json'));
    b.data.quotes[0].quote.name = 'BTC';
    b.data.quotes[1].timeOpen = '2026-10-31T04:00:00.000Z';
    const rows = parseWebDaily(b, 52, NOW).rows;
    expect(rows.find((r) => r.dateUtc === '2026-10-30')!.invalidReasons).toContain('quote_not_usd');
    expect(rows.find((r) => r.dateUtc === '2026-10-31')!.invalidReasons).toContain(
      'period_not_one_utc_day',
    );
  });
});

describe('CMC market pairs (gaps G6, G7)', () => {
  it("parses LBank spot pairs with CMC's own base-asset id and no invented trading status", () => {
    const p = parseVenuePairs(json('cmc-web-lbank-pairs.json'));
    expect(p.expected).toBe(900);
    expect(p.pairs[0]).toMatchObject({
      exchange: 'lbank',
      marketPair: 'BTC/USDT',
      category: 'spot',
      baseSymbol: 'BTC',
      baseCurrencyId: 1,
      quoteSymbol: 'USDT',
      quoteCurrencyId: 825,
      volumeUsd: '259086321.36423135',
      tradingStatus: null,
      lastUpdated: '2026-11-05T06:06:11.000Z',
    });
    expect(p.pairs.every((x) => x.tradingStatus === null)).toBe(true);
  });

  it("parses a coin's Markets table with per-pair USD volume and share", () => {
    const p = parseVenuePairs(json('cmc-web-market-pairs.json'));
    expect(p.expected).toBe(500);
    expect(p.pairs.map((x) => x.exchange)).toEqual(
      expect.arrayContaining(['binance', 'coinbase-exchange', 'okx']),
    );
    expect(p.pairs.every((x) => x.baseCurrencyId === 2 && x.category === 'spot')).toBe(true);
    expect(p.pairs[0]!.volumePercent).toBe('6.276960259101');
  });

  it('pages LBank pairs by what the server returns and reports partial coverage honestly', async () => {
    const page = JSON.parse(fixture('cmc-web-lbank-pairs.json'));
    const c = client(() => new Response(JSON.stringify(page)));
    const r = await new CmcWebTier1Source(c.web).lbankSpotPairs();
    expect(r.complete).toBe(false); // the same 5 rows come back: 5 of 900 reported pairs
    expect(r.pairs).toHaveLength(5);
    expect(r.notes.join(' ')).toMatch(/partial LBank pair list: 5\/900/);
    expect(c.urls[0]!.pathname).toBe(WEB_EXCHANGE_PAIRS);
    expect(c.urls[0]!.searchParams.get('slug')).toBe('lbank');
    page.data.numMarketPairs = 5;
    expect(
      (
        await new CmcWebTier1Source(
          client(() => new Response(JSON.stringify(page))).web,
        ).lbankSpotPairs()
      ).complete,
    ).toBe(true);
  });

  it('keeps two assets that share a pair name and survives a ranking shift between page requests', async () => {
    const template = JSON.parse(fixture('cmc-web-lbank-pairs.json')).data.marketPairs[0];
    const row = (i: number, extra: Record<string, unknown> = {}) => ({
      ...template,
      rank: i,
      marketId: 100_000 + i,
      marketPair: `T${i}/USDT`,
      baseSymbol: `T${i}`,
      baseCurrencyId: 500_000 + i,
      ...extra,
    });
    // 1,100 pairs; two different CMC assets are both listed as "DUP/USDT" (different market ids).
    const rows = Array.from({ length: 1100 }, (_, k) => row(k + 1));
    rows[10] = row(11, { marketPair: 'DUP/USDT', baseSymbol: 'DUP', baseCurrencyId: 111 });
    rows[20] = row(21, { marketPair: 'DUP/USDT', baseSymbol: 'DUP', baseCurrencyId: 222 });
    let served = 0;
    const c = client((u) => {
      const start = Number(u.searchParams.get('start')),
        limit = Number(u.searchParams.get('limit'));
      // After the first page, the pairs at positions 499 and 502 swap places (volume moved): a
      // pager that advanced by exactly one page would never see the pair that moved backwards.
      const view =
        served++ === 0
          ? rows
          : rows.map((r, k) => (k === 498 ? rows[501] : k === 501 ? rows[498] : r));
      return new Response(
        JSON.stringify({
          status: { error_code: '0' },
          data: { numMarketPairs: 1100, marketPairs: view.slice(start - 1, start - 1 + limit) },
        }),
      );
    });
    const r = await new CmcWebTier1Source(c.web).lbankSpotPairs();
    expect(r.complete).toBe(true);
    expect(r.pairs).toHaveLength(1100);
    expect(
      r.pairs
        .filter((p) => p.marketPair === 'DUP/USDT')
        .map((p) => p.baseCurrencyId)
        .sort(),
    ).toEqual([111, 222]);
    expect(new Set(r.pairs.map((p) => p.marketId)).size).toBe(1100);
    expect(c.urls.map((u) => u.searchParams.get('start'))).toEqual(['1', '451', '901']);
  });

  it("reads LBank Futures from LBank's own perpetual and futures lists, by CMC id (ADR-0007)", async () => {
    const perpetual = JSON.parse(fixture('cmc-web-lbank-perpetual-pairs.json'));
    const futures = fixture('cmc-web-lbank-futures-pairs.json');
    const c = client(
      (u) =>
        new Response(
          u.searchParams.get('category') === 'perpetual' ? JSON.stringify(perpetual) : futures,
        ),
    );
    const src = new CmcWebTier1Source(c.web);
    const r = await src.exchangePairs({ exchange: 'lbank', categories: ['perpetual', 'futures'] });
    expect(r.pairs.find((p) => p.marketPair === 'BTC/USDT')).toMatchObject({
      exchange: 'lbank',
      category: 'perpetual',
      baseCurrencyId: 1,
      tradingStatus: null,
    });
    expect(r.pairs.every((p) => p.category === 'perpetual' && p.baseCurrencyId !== null)).toBe(
      true,
    );
    // 5 of 737 perpetual pairs (a trimmed page served twice) and the empty dated-futures list.
    expect([r.complete, r.expectedCount, r.pairs.length]).toEqual([false, 737, 5]);
    expect(r.notes.join(' ')).toMatch(/partial lbank perpetual pair list: 5\/737/);
    expect(
      new Set(c.urls.map((u) => `${u.searchParams.get('slug')}:${u.searchParams.get('category')}`)),
    ).toEqual(new Set(['lbank:perpetual', 'lbank:futures']));
    expect(c.urls.every((u) => u.pathname === WEB_EXCHANGE_PAIRS)).toBe(true);
    perpetual.data.numMarketPairs = 5;
    const whole = await new CmcWebTier1Source(
      client(
        (u) =>
          new Response(
            u.searchParams.get('category') === 'perpetual' ? JSON.stringify(perpetual) : futures,
          ),
      ).web,
    ).exchangePairs({ exchange: 'lbank', categories: ['perpetual', 'futures'] });
    expect([whole.complete, whole.expectedCount, whole.params.category]).toEqual([
      true,
      5,
      'perpetual,futures',
    ]);
  });

  it('reads Bithumb Spot pairs (KRW, BTC quotes) with their CMC ids', async () => {
    const p = parseVenuePairs(json('cmc-web-bithumb-pairs.json'));
    expect(p.expected).toBe(497);
    expect(p.pairs.find((x) => x.marketPair === 'XRP/KRW')).toMatchObject({
      exchange: 'bithumb',
      category: 'spot',
      baseSymbol: 'XRP',
      baseCurrencyId: 52,
      quoteSymbol: 'KRW',
    });
    const c = client(() => new Response(fixture('cmc-web-bithumb-pairs.json')));
    const r = await new CmcWebTier1Source(c.web).exchangePairs({
      exchange: 'bithumb',
      categories: ['spot'],
    });
    expect([r.complete, r.pairs.length]).toEqual([false, 5]);
    expect(c.urls[0]!.searchParams.get('slug')).toBe('bithumb');
    await expect(
      new CmcWebTier1Source(c.web).exchangePairs({ exchange: 'bit humb', categories: ['spot'] }),
    ).rejects.toMatchObject({ kind: 'bad_request' });
  });

  it("requires a usable slug for a coin's Markets table", async () => {
    const c = client(() => new Response(fixture('cmc-web-market-pairs.json')));
    const src = new CmcWebTier1Source(c.web);
    await expect(src.assetMarkets({ cmcId: 2, slug: null })).rejects.toMatchObject({
      kind: 'bad_request',
    });
    const r = await src.assetMarkets({ cmcId: 2, slug: 'litecoin' });
    expect(r).toMatchObject({ complete: false, expectedCount: 500 });
    expect(c.urls[0]!.pathname).toBe(WEB_COIN_PAIRS);
  });

  it('requests completed days only and filters rows outside the requested range', async () => {
    const c = client(() => new Response(fixture('cmc-web-history.json')));
    const r = await new CmcWebTier1Source(c.web).dailyHistory(
      { cmcId: 52 },
      '2026-10-31',
      '2026-11-01',
      NOW,
    );
    expect(r.rows.map((x) => x.dateUtc)).toEqual(['2026-10-31', '2026-11-01']);
    expect(r.outOfRange).toBe(2);
    expect(c.urls[0]!.pathname).toBe(WEB_HISTORY);
    expect(c.urls[0]!.searchParams.get('interval')).toBe('1d');
    expect(r.responseSha256).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('website transport and coverage', () => {
  it('serializes and spaces requests and caches identical ones; no API key is sent', async () => {
    const c = client(() => new Response(fixture('cmc-web-history.json')), 60_000);
    await Promise.all([
      c.web.get(WEB_HISTORY, { id: 52 }),
      c.web.get(WEB_HISTORY, { id: 52 }),
      c.web.get(WEB_HISTORY, { id: 1 }),
    ]);
    expect(c.times).toHaveLength(2);
    expect(c.times[1]! - c.times[0]!).toBeGreaterThanOrEqual(10_000);
    expect(JSON.stringify(c.headers)).not.toMatch(/X-CMC_PRO_API_KEY/);
  });

  it('only allows the documented website routes', async () => {
    const c = client(() => new Response('{}'));
    await expect(c.web.get('/data-api/v3/cryptocurrency/detail', { id: 1 })).rejects.toThrow(
      /Unsupported/,
    );
    await expect(c.web.get(WEB_LISTING, {})).rejects.toBeDefined();
  });

  it('stops on a challenge page and classifies it as access denial', async () => {
    const c = client(() => new Response('<html>Just a moment cf-chl-</html>'));
    const err = await c.web.get(WEB_HISTORY, { id: 52 }).catch((e) => e);
    expect(err).toMatchObject({ kind: 'auth' });
    expect(err.cause).toBeInstanceOf(SourceUnavailableError);
    expect(stopsCrawl(err)).toBe(true);
    expect(c.times).toHaveLength(1);
  });

  it('honors HTTP-200 application rate limits', async () => {
    const c = client(
      (_url, call) =>
        new Response(
          call === 0
            ? '{"status":{"error_code":"429","error_message":"Too many requests"}}'
            : fixture('cmc-web-history.json'),
          { headers: { 'retry-after': '30' } },
        ),
    );
    await c.web.get(WEB_HISTORY, { id: 52 });
    expect(c.times[1]! - c.times[0]!).toBeGreaterThanOrEqual(30_000);
    expect((await c.store.load('web')).budgetUsed).toBe(2);
  });

  it('treats an invalid interval as an error rather than empty history', async () => {
    const c = client(
      () => new Response('{"status":{"error_code":"500","error_message":"Unexpected value: 3d"}}'),
    );
    const err = await c.web.get(WEB_HISTORY, { interval: '3d' }).catch((e) => e);
    expect(String(err)).toMatch(/HTTP 400/);
    expect(stopsCrawl(err)).toBe(false);
  });

  it('deduplicates featured coins and reports capped or repeated pagination as partial', async () => {
    const b = JSON.parse(fixture('cmc-web-listing.json'));
    const c = client(() => new Response(JSON.stringify(b)));
    const source = new CoinMarketCapWebSource(c.web, 3);
    const result = await source.discover();
    expect(result.complete).toBe(false);
    expect(result.pagesFetched).toBe(2);
    expect(result.assets).toHaveLength(3);
  });

  it('reports full coverage only after the reported universe has been collected', async () => {
    const b = JSON.parse(fixture('cmc-web-listing.json'));
    b.data.totalCount = '3';
    const c = client(() => new Response(JSON.stringify(b)));
    expect((await new CoinMarketCapWebSource(c.web).discover()).complete).toBe(true);
  });

  it('keeps previously collected pages when a later page fails, without claiming full coverage', async () => {
    const c = client((_url, call) =>
      call === 0
        ? new Response(fixture('cmc-web-listing.json'))
        : new Response('denied', { status: 403 }),
    );
    const r = await new CoinMarketCapWebSource(c.web).collect({ slot: NOW, maxPages: 3 });
    expect(r.observations).toHaveLength(3);
    expect(r.complete).toBe(false);
    expect(r.notes.join(' ')).toMatch(/stopped on page 2/);
  });
});

describe('CMC website listing with ranks from two rank-cache refreshes (A12)', () => {
  /** The 3-coin listing fixture (CMC20, BTC, ETH) with the given `cmcRank`s, fully listed. */
  const listing = (ranks: Array<number | null>) => {
    const b = JSON.parse(fixture('cmc-web-listing.json'));
    b.data.totalCount = '3';
    (b.data.cryptoCurrencyList as Array<{ cmcRank: number | null }>).forEach((c, i) => {
      c.cmcRank = ranks[i] ?? null;
    });
    return JSON.stringify(b);
  };
  const TORN = listing([2, 1, 2]);
  const CLEAN = listing([3, 1, 2]);

  function source(
    reads: string[],
    opts: { now?: Date; fail?: number; cacheMs?: number } = {},
  ): { c: ReturnType<typeof client>; src: CoinMarketCapWebSource; slept: number[] } {
    const c = client(
      (_url, call) =>
        call >= (opts.fail ?? Number.POSITIVE_INFINITY)
          ? new Response('upstream error', { status: 500 })
          : new Response(reads[Math.min(call, reads.length - 1)]),
      opts.cacheMs ?? 0,
    );
    const slept: number[] = [];
    const src = new CoinMarketCapWebSource(c.web, 50, WEB_LISTING_PAGE_SIZE, {
      sleep: async (ms) => {
        slept.push(ms);
      },
      now: () => opts.now ?? NOW,
    });
    return { c, src, slept };
  }

  it('finds rank values given to more than one coin, ignoring missing ranks', () => {
    expect(sharedRanks([{ rank: 306 }, { rank: 304 }, { rank: 306 }, { rank: null }, {}])).toEqual([
      306,
    ]);
    expect(sharedRanks([{ rank: 1 }, { rank: 3 }])).toEqual([]);
  });

  it('reads again, bypassing the response cache, and stores the first read with unique ranks', async () => {
    const { c, src, slept } = source([TORN, CLEAN], { cacheMs: 60_000 });
    const r = await src.collect({ slot: NOW, maxPages: 3 });
    expect(slept).toEqual([RANK_REREAD_DELAY_MS]);
    expect(c.urls).toHaveLength(2);
    expect(r.observations.map((o) => o.rank).sort()).toEqual([1, 2, 3]);
    expect(r.complete).toBe(true);
    expect(r.requestsUsed).toBe(2);
    expect(r.pagesFetched).toBe(2);
    // Crawl time of the stored read, not of the first request: no look-ahead from the batch as-of.
    expect(r.fetchedAt?.getTime()).toBe(c.times[1]);
    expect(r.fetchedAt!.getTime()).toBeGreaterThan(c.times[0]!);
    expect(r.notes.join(' | ')).toMatch(
      /read 1: CMC gave 1 rank\(s\) to more than one coin \(2\); reading again in 60s \| listing read 2: ranks unique/,
    );
  });

  it('makes no extra request and keeps the run clock when the ranks are unique', async () => {
    const { c, src, slept } = source([CLEAN]);
    const r = await src.collect({ slot: NOW, maxPages: 3 });
    expect(slept).toEqual([]);
    expect(c.urls).toHaveLength(1);
    expect(r.fetchedAt).toBeUndefined();
    expect(r.notes).toEqual([]);
  });

  it('is bounded: after every re-read still shares a rank, the last read is stored and flagged', async () => {
    const { c, src, slept } = source([TORN]);
    const r = await src.collect({ slot: NOW, maxPages: 3 });
    expect(slept).toHaveLength(RANK_REREAD_ATTEMPTS);
    expect(c.urls).toHaveLength(RANK_REREAD_ATTEMPTS + 1);
    expect(sharedRanks(r.observations)).toEqual([2]);
    expect(r.fetchedAt?.getTime()).toBe(c.times[RANK_REREAD_ATTEMPTS]);
    expect(r.notes.join(' ')).toMatch(
      new RegExp(`read ${RANK_REREAD_ATTEMPTS + 1}: .*no re-read left, this read is stored`),
    );
  });

  it('keeps the first read when the re-read fails, so a re-read never loses the hour', async () => {
    const { src } = source([TORN], { fail: 1 });
    const r = await src.collect({ slot: NOW, maxPages: 3 });
    expect(r.observations).toHaveLength(3);
    expect(r.complete).toBe(true);
    expect(sharedRanks(r.observations)).toEqual([2]);
    expect(r.fetchedAt).toBeUndefined();
    expect(r.notes.join(' ')).toMatch(/listing read 2 failed .*read 1 is stored/);
  });

  it('never reads again past the end of the slot', async () => {
    const lateInSlot = new Date(NOW.getTime() + 3_600_000 - RANK_REREAD_DELAY_MS / 2);
    const { c, src, slept } = source([TORN, CLEAN], { now: lateInSlot });
    const r = await src.collect({ slot: NOW, maxPages: 3 });
    expect(slept).toEqual([]);
    expect(c.urls).toHaveLength(1);
    expect(r.notes.join(' ')).toMatch(/no time left in the slot/);
  });
});

describe('CMC website hourly history (forward-test signal day, gap U1)', () => {
  const AFTER_DAY = new Date('2026-11-18T00:00:00Z');

  it("keeps the requested UTC date's 24 closed hours with exact digits and CMC's time of each High", () => {
    // Trimmed real response (JCT, CMC 38909, 9–10 Nov 2026); the route returns other dates too.
    const r = parseWebHourly(json('cmc-web-history-1h.json'), 38909, '2026-11-10', AFTER_DAY);
    expect(r.candles).toHaveLength(24);
    expect([
      r.candles[0]!.periodStart.toISOString(),
      r.candles[23]!.periodEnd.toISOString(),
    ]).toEqual(['2026-11-10T00:00:00.000Z', '2026-11-10T23:59:59.999Z']);
    expect(r.candles.every((c) => c.invalidReasons.length === 0 && c.timeHigh && c.high)).toBe(
      true,
    );
    // Its largest hourly High is the stored daily High of that day (0.0108326663 at 01:02 UTC).
    const top = r.candles.reduce((m, c) => (new D(c.high!).gt(new D(m.high!)) ? c : m));
    expect([top.high, top.timeHigh?.toISOString()]).toEqual([
      '0.0108326663',
      '2026-11-10T01:02:00.000Z',
    ]);
  });

  it('drops hours not yet closed and rejects a response for another id', () => {
    const open = parseWebHourly(
      json('cmc-web-history-1h.json'),
      38909,
      '2026-11-10',
      new Date('2026-11-10T12:30:00Z'),
    );
    expect(open.candles.map((c) => c.periodStart.toISOString().slice(11, 16)).at(-1)).toBe('11:00');
    expect(() =>
      parseWebHourly(json('cmc-web-history-1h.json'), 1, '2026-11-10', AFTER_DAY),
    ).toThrow(/id or quotes missing/);
  });

  it('asks the existing history route for interval=1h over one UTC date', async () => {
    const c = client(() => new Response(fixture('cmc-web-history-1h.json')));
    const r = await new CmcWebTier1Source(c.web).hourlyHistory(
      { cmcId: 38909 },
      '2026-11-10',
      AFTER_DAY,
    );
    const u = c.urls[0]!;
    expect(u.pathname).toBe(WEB_HISTORY);
    expect(Object.fromEntries(u.searchParams)).toMatchObject({
      id: '38909',
      convertId: '2781',
      interval: '1h',
      timeStart: String(Date.parse('2026-11-10T00:00:00Z') / 1000),
      timeEnd: String(Date.parse('2026-11-11T00:00:00Z') / 1000 - 1),
    });
    expect([r.candles.length, r.source]).toEqual([24, `cmc_web:${WEB_HISTORY}?interval=1h`]);
  });
});

describe('parseWebContext (BTC / ETH market context)', () => {
  const now = new Date('2026-12-06T15:00:00.000Z');
  const page = (quotes: unknown[], id: unknown = 1) => ({
    data: { id, quotes },
    status: { error_code: '0', error_message: 'SUCCESS' },
  });
  const hour = (open: string, close: string) => ({
    timeOpen: open,
    timeClose: close,
    quote: {
      name: '2781',
      open: '1',
      high: '2',
      low: '0.5',
      close: '1.5',
      volume: '1000.12',
      marketCap: '99999.99',
      circulatingSupply: '21',
      timestamp: close,
    },
  });

  it('reads an empty page without an id (a hole in CMC history) as no rows, not an error', () => {
    const body = { data: { quotes: [] }, status: { error_code: '0', error_message: 'SUCCESS' } };
    expect(parseWebContext(body, 1, '1h', now)).toEqual({ rows: [], skipped: 0 });
  });

  it('still refuses another coin, or a page without quotes', () => {
    expect(() =>
      parseWebContext(
        page([hour('2020-01-01T00:00:00.000Z', '2020-01-01T00:59:59.999Z')], 1027),
        1,
        '1h',
        now,
      ),
    ).toThrow();
    expect(() =>
      parseWebContext({ data: { id: 1 }, status: { error_code: '0' } }, 1, '1h', now),
    ).toThrow();
  });

  it('keeps closed whole hours with exact digits and skips the open one', () => {
    const r = parseWebContext(
      page([
        hour('2026-12-06T13:00:00.000Z', '2026-12-06T13:59:59.999Z'),
        hour('2026-12-06T15:00:00.000Z', '2026-12-06T15:59:59.999Z'),
      ]),
      1,
      '1h',
      now,
    );
    expect(r.rows.map((x) => x.periodStart.toISOString())).toEqual(['2026-12-06T13:00:00.000Z']);
    expect(r.rows[0]!.volume).toBe('1000.12');
    expect(r.skipped).toBe(1);
  });
});
