import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { describe, expect, it, vi } from 'vitest';

import { ApiTokenLimits } from './api-token-limits.js';
import type { ApiTokenService, TokenAuthResult } from './api-token.service.js';
import { AllowBearer, AuthGuard, BearerStream, RequirePermission } from './auth.guard.js';
import type { AuthService } from './auth.service.js';
import type { AppUser } from './entities/app-user.entity.js';

class Routes {
  @AllowBearer() list() {}
  @AllowBearer() @RequirePermission('exports:read') exportish() {}
  @BearerStream() stream() {}
  plain() {}
}

const owner = { id: 'u1', role: 'owner', isActive: true, mustChangePassword: false } as AppUser;
const GOOD = 'good-token';

function setup(
  cfg: { requireHttps?: boolean; perMin?: number; failedPerMin?: number; streams?: number } = {},
) {
  const recorded: Array<[string, Record<string, unknown>]> = [];
  const authenticate = vi.fn(async (raw: string): Promise<TokenAuthResult> =>
    raw === GOOD
      ? { ok: true, user: owner, tokenId: 't1' }
      : { ok: false, reason: 'unknown', tokenId: null, userId: null },
  );
  const tokens = {
    authenticate,
    record: (kind: string, detail: Record<string, unknown>) => recorded.push([kind, detail]),
  } as unknown as ApiTokenService;
  const limits = new ApiTokenLimits({
    API_TOKEN_RATE_LIMIT_PER_MIN: cfg.perMin ?? 120,
    API_TOKEN_FAILED_AUTH_PER_MIN: cfg.failedPerMin ?? 20,
    API_TOKEN_MAX_STREAMS: cfg.streams ?? 4,
  });
  const userForToken = vi.fn(async () => ({ user: owner, sessionId: 's1' }));
  const guard = new AuthGuard(
    new Reflector(),
    { userForToken } as unknown as AuthService,
    { CORS_ORIGINS: [], API_TOKEN_REQUIRE_HTTPS: cfg.requireHttps ?? false },
    tokens,
    limits,
  );
  function run(
    handler: keyof Routes,
    o: { method?: string; auth?: string; ip?: string; secure?: boolean; cookie?: boolean } = {},
  ) {
    const headers: Record<string, string> = {};
    const closers: Array<() => void> = [];
    const req: Record<string, unknown> = {
      originalUrl: '/api/observations',
      method: o.method ?? 'GET',
      ip: o.ip ?? '203.0.113.9',
      secure: o.secure ?? false,
      headers: {
        host: 'api.example',
        ...(o.cookie === false ? {} : { cookie: 'cp_session=good' }),
        authorization: o.auth ?? `Bearer ${GOOD}`,
      },
      is: () => 'application/json',
    };
    const res = {
      setHeader: (k: string, v: string) => (headers[k] = v),
      once: (_: string, fn: () => void) => closers.push(fn),
    };
    const ctx = {
      getType: () => 'http',
      getHandler: () => Routes.prototype[handler],
      getClass: () => Routes,
      switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
    } as unknown as ExecutionContext;
    return {
      result: guard.canActivate(ctx),
      req,
      headers,
      close: () => closers.forEach((f) => f()),
    };
  }
  return { run, recorded, authenticate, userForToken };
}

describe('auth guard: personal API tokens (Bearer)', () => {
  it('accepts a good token on an @AllowBearer GET / HEAD and ignores the cookie', async () => {
    const s = setup();
    for (const method of ['GET', 'HEAD']) {
      const r = s.run('list', { method });
      await expect(r.result).resolves.toBe(true);
      expect(r.req.auth).toMatchObject({ user: owner, apiTokenId: 't1', sessionId: '', token: '' });
      expect(r.headers['Cache-Control']).toBe('private, no-cache');
    }
    expect(s.userForToken).not.toHaveBeenCalled();
  });

  it('refuses Bearer on writes with 403 BEARER_NOT_ALLOWED, before any token lookup', async () => {
    const s = setup();
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'])
      await expect(s.run('list', { method }).result).rejects.toMatchObject({
        status: 403,
        response: { code: 'BEARER_NOT_ALLOWED' },
      });
    expect(s.authenticate).not.toHaveBeenCalled();
    expect(s.recorded.every(([k, d]) => k === 'bearer_refused' && d.reason === 'method')).toBe(
      true,
    );
  });

  it('refuses Bearer on a GET route that is not on the allowlist, even with a good token', async () => {
    const s = setup();
    await expect(s.run('plain').result).rejects.toMatchObject({
      status: 403,
      response: { code: 'BEARER_NOT_ALLOWED' },
    });
    expect(s.authenticate).not.toHaveBeenCalled();
  });

  it('gives every unusable token the same 401, with WWW-Authenticate and no reason', async () => {
    const s = setup();
    for (const auth of ['Bearer wrong', 'Bearer', 'Bearer cpt_whatever']) {
      const r = s.run('list', { auth });
      await expect(r.result).rejects.toMatchObject({
        status: 401,
        response: { code: 'TOKEN_INVALID', message: 'Invalid or expired API token.' },
      });
      expect(r.headers['WWW-Authenticate']).toMatch(/^Bearer /);
    }
    expect(s.recorded.filter(([k]) => k === 'auth_failed')).toHaveLength(3);
  });

  it('asks the token service for the route permission (scope AND role decided there)', async () => {
    const s = setup();
    await s.run('exportish').result;
    expect(s.authenticate).toHaveBeenLastCalledWith(GOOD, 'exports:read');
    await s.run('list').result;
    expect(s.authenticate).toHaveBeenLastCalledWith(GOOD, 'data:read');
  });

  it('throttles failed authentications per client IP with 429 and Retry-After', async () => {
    const s = setup({ failedPerMin: 3 });
    for (let i = 0; i < 3; i++)
      await expect(s.run('list', { auth: 'Bearer bad' }).result).rejects.toMatchObject({
        status: 401,
      });
    const blocked = s.run('list', { auth: 'Bearer bad' });
    await expect(blocked.result).rejects.toMatchObject({
      status: 429,
      response: { code: 'RATE_LIMITED' },
    });
    expect(Number(blocked.headers['Retry-After'])).toBeGreaterThan(0);
    // Even a good token waits out the block from that IP; another IP is unaffected.
    await expect(s.run('list').result).rejects.toMatchObject({ status: 429 });
    await expect(s.run('list', { ip: '198.51.100.7' }).result).resolves.toBe(true);
  });

  it('limits requests per token with 429 and Retry-After', async () => {
    const s = setup({ perMin: 2 });
    await s.run('list').result;
    await s.run('list').result;
    const r = s.run('list');
    await expect(r.result).rejects.toMatchObject({ status: 429 });
    expect(r.headers['Retry-After']).toBeDefined();
    expect(s.recorded.at(-1)).toEqual([
      'rate_limited',
      expect.objectContaining({ reason: 'per_token' }),
    ]);
  });

  it('caps open streaming responses per token and frees a slot when one closes', async () => {
    const s = setup({ streams: 2 });
    const a = s.run('stream');
    const b = s.run('stream');
    await a.result;
    await b.result;
    await expect(s.run('stream').result).rejects.toMatchObject({ status: 429 });
    a.close();
    await expect(s.run('stream').result).resolves.toBe(true);
    // Ordinary Bearer routes are not counted as streams.
    await expect(s.run('list').result).resolves.toBe(true);
  });

  it('refuses Bearer over plain HTTP when HTTPS is required (behind the proxy: X-Forwarded-Proto)', async () => {
    const s = setup({ requireHttps: true });
    await expect(s.run('list', { secure: false }).result).rejects.toMatchObject({
      status: 403,
      response: { code: 'BEARER_NOT_ALLOWED' },
    });
    await expect(s.run('list', { secure: true }).result).resolves.toBe(true);
  });

  it('leaves the cookie flow unchanged when no Bearer header is sent', async () => {
    const s = setup();
    const r = s.run('plain', { auth: '' });
    await expect(r.result).resolves.toBe(true);
    expect(r.req.auth).toMatchObject({ sessionId: 's1' });
    // Another scheme is not a Bearer attempt either.
    await expect(s.run('plain', { auth: 'Basic abc' }).result).resolves.toBe(true);
    expect(s.authenticate).not.toHaveBeenCalled();
  });
});
