import { sha256 } from '../../../common/utils/decimal.js';

import type {
  CollectOptions,
  CollectResult,
  ContextFetch,
  ContextSourceRow,
  DailyFetch,
  DiscoveryResult,
  ExchangeMarketsSpec,
  MarketDataSource,
  ProviderInfo,
  Tier1Source,
  VenueFetch,
} from '../source.types.js';

import { FIXTURE_LISTED, FixtureCmcMarket } from './fixture-cmc.js';

export const FIXTURE_PROVIDER: ProviderInfo = {
  id: 'fixture',
  name: 'Synthetic fixture market (NOT real data)',
  accessMethod: 'fixture',
  isLive: false,
  baseUrl: null,
  termsUrl: null,
  attribution: 'Synthetic fixture data generated locally — not market data',
};

type MarketFactory = () => Promise<FixtureCmcMarket>;

/** First period of the SYNTHETIC BTC / ETH context series (ids 990101 / 990102). */
export const FIXTURE_CONTEXT_START = Date.parse('2026-06-01T00:00:00.000Z');

/**
 * One SYNTHETIC context period: deterministic integers (never market data), a volume spike every
 * 97th hour and a price step every 131st, so events occur in fixture runs.
 */
export function fixtureContextRow(cmcId: number, t: number, step: number): ContextSourceRow {
  const i = Math.floor((t - FIXTURE_CONTEXT_START) / 3_600_000);
  const scale = cmcId === 990101 ? 1 : 0.05;
  const price = Math.round((50_000 + ((i * 7919) % 1500) - (i % 131 === 0 ? 2500 : 0)) * scale);
  const volume = Math.round(
    (20_000_000_000 + ((i * 104_729) % 3_000_000_000)) * (i % 97 === 0 ? 2 : 1) * scale,
  );
  const supply = cmcId === 990101 ? 20_000_000 : 120_000_000;
  const cap = price * supply;
  return {
    periodStart: new Date(t),
    periodEnd: new Date(t + step),
    open: String(price),
    high: String(price),
    low: String(price),
    close: String(price),
    volume: String(volume),
    marketCap: String(cap),
    circulatingSupply: String(supply),
    sourceTimestamp: new Date(t + step - 1),
  };
}

export class FixtureSource implements MarketDataSource {
  readonly info = FIXTURE_PROVIDER;

  constructor(private readonly market: MarketFactory) {}

  async discover(): Promise<DiscoveryResult> {
    const m = await this.market();
    const assets = m.observations(new Date()).map((o) => ({
      providerAssetId: o.providerAssetId,
      name: o.name,
      symbol: o.symbol,
      sourceUrl: o.sourceUrl,
      platforms: [],
      categories: o.categories,
    }));
    return {
      assets,
      complete: true,
      sourceTotal: assets.length,
      pagesFetched: 1,
      requestsUsed: 0,
      categoryMembers: {},
      notes: ['fixture listing is complete by construction'],
    };
  }

  async collect(opts: CollectOptions): Promise<CollectResult> {
    const observations = (await this.market()).observations(opts.slot);
    return {
      observations,
      complete: true,
      pagesFetched: 1,
      requestsUsed: 0,
      universeSize: observations.length,
      notes: [`SYNTHETIC fixture listing (ranks 1–${FIXTURE_LISTED} plus unranked coins)`],
      quoteCurrency: 'USD',
    };
  }
}

/** Synthetic Tier 1 inputs; its LBank feed includes trading status so VERIFIED can be shown offline. */
export class FixtureTier1Source implements Tier1Source {
  readonly providerId = FIXTURE_PROVIDER.id;

  constructor(private readonly market: MarketFactory) {}

  async dailyHistory(
    asset: { cmcId: number },
    from: string,
    to: string,
    now: Date,
  ): Promise<DailyFetch> {
    const today = now.toISOString().slice(0, 10);
    const all = (await this.market()).dailyRows(asset.cmcId, from, to);
    const rows = all.filter((r) => r.dateUtc < today);
    return {
      rows,
      incompleteSkipped: all.length - rows.length,
      outOfRange: 0,
      source: 'fixture:daily',
      params: { cmcId: String(asset.cmcId), from, to },
      responseSha256: sha256(JSON.stringify(rows)),
      retrievedAt: now,
    };
  }

  async contextHistory(
    cmcId: number,
    interval: '1h' | '1d',
    timeEnd: Date,
    now: Date,
  ): Promise<ContextFetch> {
    const step = interval === '1h' ? 3_600_000 : 86_400_000;
    const rows: ContextSourceRow[] = [];
    if (cmcId === 990101 || cmcId === 990102) {
      const last =
        Math.floor((Math.min(timeEnd.getTime() + 1, now.getTime()) - step) / step) * step;
      for (let t = last; t > last - 400 * step && t >= FIXTURE_CONTEXT_START; t -= step)
        rows.unshift(fixtureContextRow(cmcId, t, step));
    }
    return {
      rows,
      skipped: 0,
      endpoint: 'fixture:context',
      params: { cmcId: String(cmcId), interval, timeEnd: timeEnd.toISOString() },
      responseSha256: sha256(JSON.stringify(rows)),
      retrievedAt: now,
    };
  }

  async lbankSpotPairs(at: Date): Promise<VenueFetch> {
    const pairs = (await this.market()).lbankPairs(at);
    return {
      pairs,
      expectedCount: pairs.length,
      complete: true,
      requests: 0,
      source: 'fixture:lbank_spot_pairs',
      params: {},
      responseSha256: [sha256(JSON.stringify(pairs))],
      retrievedAt: at,
      notes: ['SYNTHETIC LBank pairs (with explicit trading status)'],
    };
  }

  async exchangePairs(spec: ExchangeMarketsSpec, at: Date): Promise<VenueFetch> {
    const pairs = (await this.market()).exchangePairs(spec.exchange, spec.categories, at);
    return {
      pairs,
      expectedCount: pairs.length,
      complete: true,
      requests: 0,
      source: `fixture:exchange_pairs:${spec.exchange}`,
      params: { exchange: spec.exchange, category: spec.categories.join(',') },
      responseSha256: [sha256(JSON.stringify(pairs))],
      retrievedAt: at,
      notes: [`SYNTHETIC ${spec.exchange} ${spec.categories.join(' + ')} pairs`],
    };
  }

  async assetMarkets(asset: { cmcId: number }, at: Date): Promise<VenueFetch> {
    const m = (await this.market()).assetMarkets(asset.cmcId, at);
    return {
      pairs: m.pairs,
      expectedCount: m.expected,
      complete: true,
      requests: 0,
      source: 'fixture:asset_markets',
      params: { cmcId: String(asset.cmcId) },
      responseSha256: [sha256(JSON.stringify(m.pairs))],
      retrievedAt: at,
      notes: [],
    };
  }
}
