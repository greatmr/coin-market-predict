import type { NextFunction, Request, Response } from 'express';
import { describe, expect, it } from 'vitest';

import { tokenCors } from './token-cors.middleware.js';

const mw = tokenCors({
  tokenOrigins: ['http://localhost:8765'],
  dashboardOrigins: ['https://dash.example'],
});

function run(opts: { url?: string; method?: string; origin?: string; acrm?: string }) {
  const headers: Record<string, string> = {};
  const vary: string[] = [];
  let status: number | null = null;
  let ended = false;
  let nexted = false;
  const req = {
    originalUrl: opts.url ?? '/api/observations',
    method: opts.method ?? 'GET',
    headers: {
      ...(opts.origin ? { origin: opts.origin } : {}),
      ...(opts.acrm ? { 'access-control-request-method': opts.acrm } : {}),
    },
  } as unknown as Request;
  const res = {
    setHeader: (k: string, v: string) => (headers[k.toLowerCase()] = v),
    vary: (f: string) => vary.push(f),
    status(s: number) {
      status = s;
      return this;
    },
    end: () => (ended = true),
  } as unknown as Response;
  mw(req, res, (() => (nexted = true)) as NextFunction);
  return { headers, vary, status, ended, nexted };
}

describe('token CORS', () => {
  it('answers a preflight from an allowed origin itself (no auth), read-only, no credentials', () => {
    const r = run({ method: 'OPTIONS', origin: 'http://localhost:8765', acrm: 'GET' });
    expect(r).toMatchObject({ status: 204, ended: true, nexted: false });
    expect(r.headers).toMatchObject({
      'access-control-allow-origin': 'http://localhost:8765',
      'access-control-allow-methods': 'GET, HEAD, OPTIONS',
      'access-control-allow-headers': 'Authorization, Content-Type, If-None-Match',
      'access-control-expose-headers':
        'ETag, X-Next-Cursor, Retry-After, X-Request-Id, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset',
      'access-control-max-age': '600',
    });
    expect(r.headers['access-control-allow-credentials']).toBeUndefined();
    expect(r.vary).toContain('Origin');
  });

  it('refuses a preflight from any other origin with 403 and no CORS headers', () => {
    for (const origin of [
      'https://evil.example',
      'null',
      'http://localhost:8766',
      'http://localhost:8765/',
    ]) {
      const r = run({ method: 'OPTIONS', origin, acrm: 'GET' });
      expect(r).toMatchObject({ status: 403, ended: true, nexted: false });
      expect(Object.keys(r.headers).filter((k) => k.startsWith('access-control'))).toEqual([]);
      expect(r.vary).toContain('Origin');
    }
  });

  it('marks actual calls from an allowed origin, and passes others on without CORS headers', () => {
    const ok = run({ origin: 'http://localhost:8765' });
    expect(ok).toMatchObject({ nexted: true, status: null });
    expect(ok.headers['access-control-allow-origin']).toBe('http://localhost:8765');
    expect(ok.headers['access-control-allow-credentials']).toBeUndefined();
    const other = run({ origin: 'https://evil.example' });
    expect(other.nexted).toBe(true);
    expect(other.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('leaves same-origin calls, dashboard origins and non-/api paths exactly as before', () => {
    for (const r of [
      run({}),
      run({ origin: 'https://dash.example', method: 'OPTIONS', acrm: 'POST' }),
      run({ url: '/mcp', origin: 'http://localhost:8765', method: 'OPTIONS', acrm: 'POST' }),
    ]) {
      expect(r.nexted).toBe(true);
      expect(r.headers).toEqual({});
    }
  });
});
