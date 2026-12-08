import { Controller, Get, Query, Res } from '@nestjs/common';
import type { Response } from 'express';

import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe.js';

import { BearerBulk, BearerStream } from '../auth/auth.guard.js';
import { ResearchService } from '../lbank-observation/research.service.js';
import {
  SIGNAL_STREAM_HEARTBEAT_MS,
  SIGNAL_STREAM_MAX_MS,
  SIGNAL_STREAM_RETRY_MS,
  sseFrame,
} from '../lbank-observation/signal-feed.js';
import { SignalFeedService } from '../lbank-observation/signal-feed.service.js';

import { type ResearchPathsQueryDto, ResearchPathsQuerySchema } from './dto/observation.dto.js';

/**
 * Research API bulk reads (docs/adr/0019-research-api-delta.md), market-derived data (`data:read`),
 * also with a read-only API token. Read-only.
 */
@Controller('research')
export class ResearchController {
  constructor(
    private readonly research: ResearchService,
    private readonly signalFeed: SignalFeedService,
  ) {}

  /**
   * Whole price paths, each exactly `GET /api/observations/:id/path`: `ids` (at most 50) or pages of
   * every observation (`after`, `limit` ≤ 50). A response stops below RESEARCH_MAX_RESPONSE_BYTES;
   * what is left is `remaining` (ids) or `nextCursor` (pages). `changesCursor` starts the delta.
   */
  @BearerBulk()
  @Get('paths')
  paths(@Query(new ZodValidationPipe(ResearchPathsQuerySchema)) q: ResearchPathsQueryDto) {
    return this.research.bulk(q);
  }

  /**
   * The signal push channel (docs/adr/0021-signal-stream.md): Server-Sent Events, not the JSON
   * envelope. `hello` with the open-signal token on connect; `signals` when the pipeline opens
   * events (`published`) or the token moves (`changed`); `bye` before the server ends the stream
   * after SIGNAL_STREAM_MAX_MS, so a reconnect re-checks the token. Comment lines keep proxies open.
   * It carries no rows: a client reads them from `GET /api/observations`. Under `/api/research/`,
   * which both nginx layers proxy unbuffered.
   */
  @BearerStream()
  @Get('signals/stream')
  async signalStream(@Res() res: Response): Promise<void> {
    // Read before any byte is sent: a failure here is still an ordinary JSON error.
    const hello = await this.signalFeed.state();
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    const send = (chunk: string) => {
      if (!res.writableEnded && !res.destroyed) res.write(chunk);
    };
    send(`retry: ${SIGNAL_STREAM_RETRY_MS}\n\n`);
    send(sseFrame('hello', { ...hello, maxStreamMs: SIGNAL_STREAM_MAX_MS }));
    const unsubscribe = this.signalFeed.subscribe((change) => send(sseFrame('signals', change)));
    const heartbeat = setInterval(() => send(': keep-alive\n\n'), SIGNAL_STREAM_HEARTBEAT_MS);
    const expiry = setTimeout(() => {
      send(sseFrame('bye', { reason: 'max-duration', reconnectMs: SIGNAL_STREAM_RETRY_MS }));
      res.end();
    }, SIGNAL_STREAM_MAX_MS);
    heartbeat.unref?.();
    expiry.unref?.();
    res.once('close', () => {
      clearInterval(heartbeat);
      clearTimeout(expiry);
      unsubscribe();
    });
  }
}
