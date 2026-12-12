import type { AppConfig } from '../../config/index.js';

import type { AppStateService } from '../app-state/app-state.service.js';
import { lbankV3ResponseStatus } from '../lbank-observation/futures-candle.js';
import { lbankResponseStatus } from '../lbank-observation/kline.js';
import {
  LBANK_SPOT_PROVIDER_INFO,
  LBANK_V3_PROVIDER_INFO,
  LbankApiSource,
  type LbankMarketSource,
} from '../lbank-observation/lbank-market.source.js';
import { createLbankSource } from '../lbank-observation/lbank-observation.module.js';
import { PoliteHttpClient } from '../sources/http/polite-client.js';
import type { ProviderService } from '../sources/provider.service.js';
import type { SourceHealthService } from '../sources/source-health.service.js';
import type { ProviderInfo } from '../sources/source.types.js';

import { BACKFILL_SPOT_PROVIDER, BACKFILL_V3_PROVIDER } from './backfill.constants.js';

export const BACKFILL_SOURCE = Symbol('BACKFILL_SOURCE');

export const BACKFILL_SPOT_PROVIDER_INFO: ProviderInfo = {
  ...LBANK_SPOT_PROVIDER_INFO,
  id: BACKFILL_SPOT_PROVIDER,
  name: 'LBank public market data, backfill client (Spot klines and trades of the legacy signals)',
};

export const BACKFILL_V3_PROVIDER_INFO: ProviderInfo = {
  ...LBANK_V3_PROVIDER_INFO,
  id: BACKFILL_V3_PROVIDER,
  name: 'LBank V3 public market data, backfill client (Futures 1-minute traded-price candles)',
};

const USER_AGENT = 'CoinsPredicts/0.1 (research backfill; LBank public market data, read-only)';

/**
 * The backfill's LBank source: the same endpoints and parsers as the live one, through two clients of
 * its own (providers `lbank_spot_backfill` and `lbank_v3_backfill`): own pace, monthly budget, circuit
 * and request queue, so it never spends the live budget or waits in front of a live request. The
 * synthetic fixture when the live source is not selected (offline, tests).
 */
export function createBackfillSource(
  cfg: AppConfig,
  state: AppStateService,
  health: SourceHealthService,
  providers: ProviderService,
): LbankMarketSource {
  const api =
    cfg.LBANK_OBSERVATION_SOURCE === 'api' ||
    (cfg.LBANK_OBSERVATION_SOURCE === 'auto' && cfg.DATA_SOURCE !== 'fixture');
  if (!api) return createLbankSource(cfg, state, health, providers);
  const client = (info: ProviderInfo, rpm: number, status: (r: Response, b: string) => number) =>
    new PoliteHttpClient({
      providerId: info.id,
      requestsPerMinute: rpm,
      monthlyBudget: cfg.LBANK_BACKFILL_MONTHLY_REQUEST_BUDGET,
      maxAttempts: 3,
      userAgent: USER_AGENT,
      responseStatus: status,
      store: {
        load: (id) => health.load(id),
        save: async (id, s) => {
          await providers.ensureExists(info);
          await health.save(id, s);
        },
      },
    });
  return new LbankApiSource(
    client(BACKFILL_SPOT_PROVIDER_INFO, cfg.LBANK_BACKFILL_SPOT_REQUESTS_PER_MINUTE, (res, body) =>
      lbankResponseStatus(res.status, body),
    ),
    cfg.LBANK_API_BASE_URL.replace(/\/+$/, ''),
    cfg.LBANK_FUTURES_API_BASE_URL.replace(/\/+$/, ''),
    undefined,
    {
      http: client(
        BACKFILL_V3_PROVIDER_INFO,
        cfg.LBANK_BACKFILL_V3_REQUESTS_PER_MINUTE,
        (res, body) => lbankV3ResponseStatus(res.status, body),
      ),
      base: cfg.LBANK_V3_API_BASE_URL.replace(/\/+$/, ''),
    },
  );
}
