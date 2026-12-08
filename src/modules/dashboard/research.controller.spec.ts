import { Reflector } from '@nestjs/core';
import type { Response } from 'express';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ResearchService } from '../lbank-observation/research.service.js';
import {
  SIGNAL_STREAM_HEARTBEAT_MS,
  SIGNAL_STREAM_MAX_MS,
  type SignalFeedChange,
  type SignalFeedState,
} from '../lbank-observation/signal-feed.js';
import type { SignalFeedService } from '../lbank-observation/signal-feed.service.js';

import { ResearchController } from './research.controller.js';

/** A response that records what the route writes. */
class FakeResponse extends EventEmitter {
  statusCode = 0;
  headers: Record<string, string> = {};
  chunks: string[] = [];
  flushed = false;
  writableEnded = false;
  destroyed = false;
  status(c: number) {
    this.statusCode = c;
    return this;
  }
  setHeader(k: string, v: string) {
    this.headers[k.toLowerCase()] = v;
  }
  flushHeaders() {
    this.flushed = true;
  }
  write(c: string) {
    this.chunks.push(c);
    return true;
  }
  end() {
    this.writableEnded = true;
    this.emit('close');
  }
}

const hello: SignalFeedState = {
  token: 'tok-1',
  open: 4,
  lastPublishedAt: '2026-12-08T10:07:12.000Z',
  checkedAt: '2026-12-08T10:07:20.000Z',
};

describe('GET /api/research/signals/stream', () => {
  let listener: ((c: SignalFeedChange) => void) | null;
  let unsubscribed: number;
  let controller: ResearchController;

  beforeEach(() => {
    vi.useFakeTimers();
    listener = null;
    unsubscribed = 0;
    const feed = {
      state: async () => hello,
      subscribe: (fn: (c: SignalFeedChange) => void) => {
        listener = fn;
        return () => {
          unsubscribed++;
          listener = null;
        };
      },
    } as unknown as SignalFeedService;
    controller = new ResearchController({} as ResearchService, feed);
  });
  afterEach(() => vi.useRealTimers());

  it('is a read-only API-token route limited as a stream', () => {
    const r = new Reflector();
    const h = ResearchController.prototype.signalStream;
    expect(r.get('auth:allow-bearer', h)).toBe(true);
    expect(r.get('auth:bearer-stream', h)).toBe(true);
    expect(r.get('auth:permission', h)).toBeUndefined();
  });

  it('opens an unbuffered event stream with hello, pushes changes, keeps it alive, then says bye', async () => {
    const res = new FakeResponse();
    await controller.signalStream(res as unknown as Response);
    expect(res.statusCode).toBe(200);
    expect(res.flushed).toBe(true);
    expect(res.headers['content-type']).toBe('text/event-stream; charset=utf-8');
    expect(res.headers['cache-control']).toBe('no-cache, no-transform');
    expect(res.headers['x-accel-buffering']).toBe('no');
    expect(res.chunks[0]).toMatch(/^retry: \d+\n\n$/);
    expect(res.chunks[1]).toBe(
      `event: hello\ndata: ${JSON.stringify({ ...hello, maxStreamMs: SIGNAL_STREAM_MAX_MS })}\n\n`,
    );

    listener!({ ...hello, token: 'tok-2', reason: 'published', eventIds: ['e1'] });
    expect(res.chunks[2]).toMatch(/^event: signals\ndata: \{.*"reason":"published".*\}\n\n$/);

    await vi.advanceTimersByTimeAsync(SIGNAL_STREAM_HEARTBEAT_MS);
    expect(res.chunks.at(-1)).toBe(': keep-alive\n\n');

    await vi.advanceTimersByTimeAsync(SIGNAL_STREAM_MAX_MS);
    expect(res.chunks.some((c) => c.startsWith('event: bye\n'))).toBe(true);
    expect(res.writableEnded).toBe(true);
    expect(unsubscribed).toBe(1);
  });

  it('stops writing and unsubscribes when the client goes away', async () => {
    const res = new FakeResponse();
    await controller.signalStream(res as unknown as Response);
    res.destroyed = true;
    res.emit('close');
    expect(unsubscribed).toBe(1);
    const n = res.chunks.length;
    await vi.advanceTimersByTimeAsync(SIGNAL_STREAM_HEARTBEAT_MS * 2);
    expect(res.chunks).toHaveLength(n);
  });
});
