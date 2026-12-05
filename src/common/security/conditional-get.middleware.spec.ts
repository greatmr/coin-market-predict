import type { Request, Response } from 'express';
import { describe, expect, it } from 'vitest';

import { conditionalGet } from './conditional-get.middleware.js';

function run(method: string, url: string, headers: Record<string, string>) {
  const req = { method, originalUrl: url, headers: { ...headers } } as unknown as Request;
  let called = 0;
  conditionalGet(req, {} as Response, () => called++);
  expect(called).toBe(1);
  return req.headers;
}

describe('conditionalGet', () => {
  it('drops the no-cache that fetch adds to an explicit If-None-Match on an /api GET or HEAD', () => {
    for (const method of ['GET', 'HEAD'])
      expect(
        run(method, '/api/observations?limit=5', {
          'if-none-match': 'W/"2c-x"',
          'cache-control': 'no-cache',
          pragma: 'no-cache',
        }),
      ).toEqual({ 'if-none-match': 'W/"2c-x"' });
  });

  it('leaves everything else alone: other directives, no If-None-Match, writes, non-API paths', () => {
    const keep = { 'if-none-match': 'W/"x"', 'cache-control': 'max-age=0' };
    expect(run('GET', '/api/observations', keep)).toEqual(keep);
    const noTag = { 'cache-control': 'no-cache' };
    expect(run('GET', '/api/observations', noTag)).toEqual(noTag);
    const write = { 'if-none-match': 'W/"x"', 'cache-control': 'no-cache' };
    expect(run('POST', '/api/observations/update', write)).toEqual(write);
    expect(run('GET', '/healthz', write)).toEqual(write);
  });
});
