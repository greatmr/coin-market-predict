import { Inject, Injectable } from '@nestjs/common';

import { ConcurrencyLimiter, FixedWindowLimiter } from '../../common/security/rate-limit.js';

import { APP_CONFIG, type AppConfig } from '../../config/index.js';

/** The process-wide limits of Bearer traffic (in memory: one `api` process per deployment). */
@Injectable()
export class ApiTokenLimits {
  /** Requests per token per minute. */
  readonly perToken: FixedWindowLimiter;
  /** Failed Bearer authentications per client IP per minute. */
  readonly failedAuth: FixedWindowLimiter;
  /** Open streaming responses per token. */
  readonly streams: ConcurrencyLimiter;
  /** Bulk reads in progress per token. */
  readonly bulk: ConcurrencyLimiter;

  constructor(
    @Inject(APP_CONFIG)
    cfg: Pick<
      AppConfig,
      | 'API_TOKEN_RATE_LIMIT_PER_MIN'
      | 'API_TOKEN_FAILED_AUTH_PER_MIN'
      | 'API_TOKEN_MAX_STREAMS'
      | 'API_TOKEN_MAX_BULK'
    >,
  ) {
    this.perToken = new FixedWindowLimiter(cfg.API_TOKEN_RATE_LIMIT_PER_MIN);
    this.failedAuth = new FixedWindowLimiter(cfg.API_TOKEN_FAILED_AUTH_PER_MIN);
    this.streams = new ConcurrencyLimiter(cfg.API_TOKEN_MAX_STREAMS);
    this.bulk = new ConcurrencyLimiter(cfg.API_TOKEN_MAX_BULK);
  }
}
