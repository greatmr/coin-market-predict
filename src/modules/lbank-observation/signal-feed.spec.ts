import type { DataSource } from 'typeorm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppConfig } from '../../config/index.js';

import {
  SIGNAL_FEED_CHECK_MS,
  type SignalFeedChange,
  type SignalFeedState,
  nextChange,
  sseFrame,
} from './signal-feed.js';
import { SignalFeedService } from './signal-feed.service.js';

const state = (token: string, open = 1): SignalFeedState => ({
  token,
  open,
  lastPublishedAt: '2026-12-08T10:07:12.000Z',
  checkedAt: '2026-12-08T10:07:15.000Z',
});

describe('signal feed: what a check broadcasts', () => {
  it('sets a baseline first, then reports only a moved token', () => {
    expect(nextChange(null, state('a'), null)).toBeNull();
    expect(nextChange(state('a'), state('a'), null)).toBeNull();
    expect(nextChange(state('a'), state('b', 2), null)).toMatchObject({
      reason: 'changed',
      token: 'b',
      open: 2,
      eventIds: [],
    });
  });

  it('reports published events even when the token was read before their commit', () => {
    expect(nextChange(state('a'), state('a'), ['e1', 'e2', 'e1'])).toMatchObject({
      reason: 'published',
      eventIds: ['e1', 'e2'],
    });
    expect(nextChange(null, state('a'), ['e1'])).toMatchObject({ reason: 'published' });
    expect(nextChange(state('a'), state('b'), [])).toMatchObject({ reason: 'changed' });
  });
});

describe('signal feed: SSE frames', () => {
  it('writes one event line and one single-line JSON data line', () => {
    const f = sseFrame('signals', { note: 'two\nlines', n: 1 });
    expect(f).toBe('event: signals\ndata: {"note":"two\\nlines","n":1}\n\n');
    expect(f.trimEnd().split('\n')).toHaveLength(2);
  });

  it('refuses event names that would break the framing', () => {
    expect(() => sseFrame('bad\nevent', {})).toThrow();
    expect(() => sseFrame('', {})).toThrow();
  });
});

describe('SignalFeedService', () => {
  let tokens: string[];
  let queries: number;
  let feed: SignalFeedService;

  beforeEach(() => {
    vi.useFakeTimers();
    tokens = ['t1'];
    queries = 0;
    const db = {
      query: async () => {
        queries++;
        return [{ open: 3, last_start: new Date('2026-12-08T10:07:12Z'), token: tokens[0] }];
      },
    } as unknown as DataSource;
    feed = new SignalFeedService(db, { DATA_SOURCE: 'coinmarketcap_web' } as AppConfig);
  });
  afterEach(() => {
    feed.onModuleDestroy();
    vi.useRealTimers();
  });

  it('reads nothing while no stream is open', async () => {
    feed.notePublished(['e1']);
    await vi.advanceTimersByTimeAsync(SIGNAL_FEED_CHECK_MS * 3);
    expect(queries).toBe(0);
    expect(await feed.state()).toMatchObject({
      token: 't1',
      open: 3,
      lastPublishedAt: '2026-12-08T10:07:12.000Z',
    });
  });

  it('tells every stream when the token moves, once per change', async () => {
    const a: SignalFeedChange[] = [];
    const b: SignalFeedChange[] = [];
    const offA = feed.subscribe((c) => a.push(c));
    feed.subscribe((c) => b.push(c));
    await vi.advanceTimersByTimeAsync(SIGNAL_FEED_CHECK_MS * 2);
    expect(a).toHaveLength(0);
    tokens[0] = 't2';
    await vi.advanceTimersByTimeAsync(SIGNAL_FEED_CHECK_MS);
    await vi.advanceTimersByTimeAsync(SIGNAL_FEED_CHECK_MS);
    expect(a.map((c) => [c.reason, c.token])).toEqual([['changed', 't2']]);
    expect(b).toHaveLength(1);
    offA();
    tokens[0] = 't3';
    await vi.advanceTimersByTimeAsync(SIGNAL_FEED_CHECK_MS);
    expect(a).toHaveLength(1);
    expect(b.map((c) => c.token)).toEqual(['t2', 't3']);
  });

  it('pushes a publication at once, without waiting for the next check', async () => {
    const got: SignalFeedChange[] = [];
    feed.subscribe((c) => got.push(c));
    await vi.advanceTimersByTimeAsync(10);
    feed.notePublished(['e1', 'e2']);
    await vi.advanceTimersByTimeAsync(10);
    expect(got).toEqual([expect.objectContaining({ reason: 'published', eventIds: ['e1', 'e2'] })]);
  });

  it('stops reading when the last stream closes', async () => {
    const off = feed.subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(SIGNAL_FEED_CHECK_MS);
    const before = queries;
    off();
    expect(feed.subscribers).toBe(0);
    await vi.advanceTimersByTimeAsync(SIGNAL_FEED_CHECK_MS * 5);
    expect(queries).toBe(before);
  });

  it('keeps the other streams when one listener throws', async () => {
    const got: string[] = [];
    feed.subscribe(() => {
      throw new Error('socket gone');
    });
    feed.subscribe((c) => got.push(c.token));
    await vi.advanceTimersByTimeAsync(10);
    tokens[0] = 't9';
    await vi.advanceTimersByTimeAsync(SIGNAL_FEED_CHECK_MS);
    expect(got).toEqual(['t9']);
  });
});
