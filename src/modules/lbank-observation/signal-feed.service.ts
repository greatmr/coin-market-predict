import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';

import { redact } from '../../common/security/redact.js';

import { APP_CONFIG, type AppConfig } from '../../config/index.js';

import {
  SIGNAL_FEED_CHECK_MS,
  type SignalFeedChange,
  type SignalFeedState,
  nextChange,
} from './signal-feed.js';

type Listener = (change: SignalFeedChange) => void;

/**
 * The signal push channel's server side (docs/adr/0021-signal-stream.md). One watcher, running only
 * while a stream is open, reads the open-signal token every SIGNAL_FEED_CHECK_MS and tells every
 * stream when it moved; the pipeline also reports newly opened events at once (`notePublished`), so a
 * publication reaches the streams without waiting for the next check. Read-only.
 */
@Injectable()
export class SignalFeedService implements OnModuleDestroy {
  private readonly log = new Logger(SignalFeedService.name);
  private readonly listeners = new Set<Listener>();
  private timer: NodeJS.Timeout | null = null;
  private last: SignalFeedState | null = null;
  private running: Promise<void> | null = null;
  private published: string[] | null = null;

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
  ) {}

  get providerId() {
    return this.cfg.DATA_SOURCE;
  }

  /** The open-signal token now (also served on `GET /api/observations/version` as `signals`). */
  async state(): Promise<SignalFeedState> {
    const [r] = (await this.db.query(
      `SELECT count(*)::int AS open,
              max(o.observation_start) AS last_start,
              md5(coalesce(string_agg(
                concat_ws(':', o.id, o.status, o.spot_status, o.mapping_status, o.reference_status,
                          (extract(epoch FROM o.observation_start) * 1000)::bigint),
                ',' ORDER BY o.id), '')) AS token
         FROM lbank_observation o
        WHERE o.provider_id = $1 AND o.status = 'ACTIVE'`,
      [this.providerId],
    )) as Array<{ open: number; last_start: Date | null; token: string }>;
    return {
      token: r?.token ?? '',
      open: r?.open ?? 0,
      lastPublishedAt: r?.last_start ? r.last_start.toISOString() : null,
      checkedAt: new Date().toISOString(),
    };
  }

  /** Called with every change until the returned function is called. */
  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    if (!this.timer) {
      this.timer = setInterval(() => void this.check(), SIGNAL_FEED_CHECK_MS);
      this.timer.unref?.();
      void this.check();
    }
    return () => {
      this.listeners.delete(fn);
      if (!this.listeners.size) this.stop();
    };
  }

  get subscribers(): number {
    return this.listeners.size;
  }

  /**
   * The pipeline opened these events from a published Review Queue (after the intake committed):
   * the streams hear it now, not at the next check.
   */
  notePublished(eventIds: readonly string[]): void {
    if (!this.listeners.size || !eventIds.length) return;
    this.published = [...(this.published ?? []), ...eventIds];
    void this.check();
  }

  onModuleDestroy() {
    this.listeners.clear();
    this.stop();
  }

  private stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.last = null;
  }

  /** One check at a time; ids reported while one runs get their own check right after it. */
  check(): Promise<void> {
    if (!this.listeners.size) return Promise.resolve();
    this.running ??= this.doCheck().finally(() => {
      this.running = null;
      if (this.published && this.listeners.size) void this.check();
    });
    return this.running;
  }

  private async doCheck() {
    let cur: SignalFeedState;
    try {
      cur = await this.state();
    } catch (err) {
      this.log.warn(`signal feed check failed: ${redact(err)}`);
      return;
    }
    const published = this.published;
    this.published = null;
    const change = nextChange(this.last, cur, published);
    this.last = cur;
    if (!change) return;
    for (const fn of [...this.listeners]) {
      try {
        fn(change);
      } catch (err) {
        this.log.warn(`signal stream write failed: ${redact(err)}`);
      }
    }
  }
}
