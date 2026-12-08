import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import type { AddressInfo } from 'node:net';
import { DataSource } from 'typeorm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { AppModule } from '../src/app.module.js';
import { RedactingLogger } from '../src/common/logging/redacting.logger.js';
import { M024ApiTokens1793923200024 } from '../src/database/migrations/1793923200024-M024ApiTokens.js';
import { M025ResearchChangeLog1793923200025 } from '../src/database/migrations/1793923200025-M025ResearchChangeLog.js';
import { configureHttpApp } from '../src/http-app.js';
import { hashToken } from '../src/modules/auth/api-token.js';
import { ApiTokenService } from '../src/modules/auth/api-token.service.js';
import { ApiTokenEvent } from '../src/modules/auth/entities/api-token-event.entity.js';
import { ApiToken } from '../src/modules/auth/entities/api-token.entity.js';
import { AppUser } from '../src/modules/auth/entities/app-user.entity.js';
import { UsersService } from '../src/modules/auth/users.service.js';
import { SignalFeedService } from '../src/modules/lbank-observation/signal-feed.service.js';

import { makeApp, resetDb, testConfig } from './utils/helpers.js';

/**
 * Personal read-only API tokens (docs/adr/0018-personal-api-tokens.md): the token store against the
 * test database, then the whole HTTP stack (CORS, guard, limits, proxy IPs) on a real listener.
 */

const LAB = 'http://localhost:8765';

describe('API token store', () => {
  let ctx: Awaited<ReturnType<typeof makeApp>>;
  let tokens: ApiTokenService;
  let users: UsersService;
  let owner: AppUser;

  beforeAll(async () => {
    ctx = await makeApp();
    tokens = ctx.app.get(ApiTokenService);
    users = ctx.app.get(UsersService);
  });
  afterAll(async () => ctx.app.close());
  /** Backdate a token so it has expired (created_at moves too: expiry must follow creation). */
  const expire = (id: string) =>
    ctx.db.query(
      `UPDATE api_token SET created_at = now() - interval '2 days', expires_at = now() - interval '1 second' WHERE id = $1`,
      [id],
    );
  beforeEach(async () => {
    await resetDb(ctx.db);
    const u = await users.create(
      { username: 'boss', role: 'owner', password: 'owner-pass-123' },
      { temporary: false },
    );
    owner = (await users.findById(u.id))!;
  });

  it('shows the token once and stores only its hash and display prefix', async () => {
    const t = await tokens.create(
      owner,
      { name: 'lab', scopes: ['research:read'] },
      { ip: '203.0.113.9' },
    );
    expect(t.token).toMatch(/^cpt_[A-Za-z0-9_-]{43}$/);
    expect(t.prefix).toBe(t.token.slice(0, 12));
    const row = await ctx.repo(ApiToken).findOneByOrFail({ id: t.id });
    expect(row.tokenHash).toBe(hashToken(t.token));
    expect(row.createdIp).toBe('203.0.113.9');
    const dump = JSON.stringify(
      await ctx.db.query(
        `SELECT t.*, e.* FROM api_token t LEFT JOIN api_token_event e ON e.token_id = t.id`,
      ),
    );
    expect(dump).not.toContain(t.token.slice(4));
    expect(JSON.stringify(await tokens.list(owner.id))).not.toContain(t.token.slice(4));
    expect(
      await ctx.repo(ApiTokenEvent).findOneBy({ kind: 'token_created', tokenId: t.id }),
    ).toMatchObject({
      userId: owner.id,
      ip: '203.0.113.9',
    });
  });

  it('defaults to 30 days, allows up to API_TOKEN_MAX_DAYS (90) and no more', async () => {
    const now = new Date('2026-12-04T00:00:00Z');
    const d = await tokens.create(owner, { name: 'a', scopes: ['research:read'] }, {}, now);
    expect(d.expiresAt).toBe('2027-01-03T00:00:00.000Z');
    const max = await tokens.create(
      owner,
      { name: 'b', expiresInDays: 90, scopes: ['research:read'] },
      {},
      now,
    );
    expect(new Date(max.expiresAt).getTime() - now.getTime()).toBe(90 * 86_400_000);
    await expect(
      tokens.create(owner, { name: 'c', expiresInDays: 91, scopes: ['research:read'] }, {}, now),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('allows at most 5 active tokens per user; revoked or expired ones do not count', async () => {
    const made = [];
    for (let i = 0; i < 5; i++)
      made.push(await tokens.create(owner, { name: `t${i}`, scopes: ['research:read'] }));
    await expect(
      tokens.create(owner, { name: 'six', scopes: ['research:read'] }),
    ).rejects.toMatchObject({
      code: 'TOKEN_LIMIT_REACHED',
    });
    await tokens.revoke(owner.id, made[0]!.id);
    await expire(made[1]!.id);
    await tokens.create(owner, { name: 'six', scopes: ['research:read'] });
    await tokens.create(owner, { name: 'seven', scopes: ['research:read'] });
    await expect(
      tokens.create(owner, { name: 'eight', scopes: ['research:read'] }),
    ).rejects.toMatchObject({
      code: 'TOKEN_LIMIT_REACHED',
    });
  });

  it('holds the limit under concurrent creation', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) =>
        tokens.create(owner, { name: `p${i}`, scopes: ['research:read'] }),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(5);
  });

  it("refuses roles without tokens:manage, and revokes only the user's own tokens", async () => {
    const a = await users.create(
      { username: 'ana', role: 'analyzer', password: 'analyzer-pass-1' },
      { temporary: false },
    );
    const analyzer = (await users.findById(a.id))!;
    await expect(
      tokens.create(analyzer, { name: 'x', scopes: ['research:read'] }),
    ).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
    const t = await tokens.create(owner, { name: 'lab', scopes: ['research:read'] });
    await expect(tokens.revoke(analyzer.id, t.id)).rejects.toMatchObject({
      code: 'TOKEN_NOT_FOUND',
    });
    const r = await tokens.revoke(owner.id, t.id);
    expect(r.active).toBe(false);
    expect(await ctx.repo(ApiTokenEvent).countBy({ kind: 'token_revoked', tokenId: t.id })).toBe(1);
    await tokens.revoke(owner.id, t.id); // again: no second event, same revocation time
    expect(await ctx.repo(ApiTokenEvent).countBy({ kind: 'token_revoked', tokenId: t.id })).toBe(1);
  });

  it('authenticates a live token and refuses revoked, expired, disabled-user and deleted-user tokens', async () => {
    const live = await tokens.create(owner, { name: 'live', scopes: ['research:read'] });
    expect(await tokens.authenticate(live.token, 'data:read')).toMatchObject({
      ok: true,
      tokenId: live.id,
    });
    expect(await tokens.authenticate(live.token, 'exports:read')).toMatchObject({
      ok: false,
      reason: 'scope',
    });

    const revoked = await tokens.create(owner, { name: 'r', scopes: ['research:read'] });
    await tokens.revoke(owner.id, revoked.id);
    expect(await tokens.authenticate(revoked.token, 'data:read')).toMatchObject({
      reason: 'revoked',
    });

    const expired = await tokens.create(owner, { name: 'e', scopes: ['research:read'] });
    await expire(expired.id);
    expect(await tokens.authenticate(expired.token, 'data:read')).toMatchObject({
      reason: 'expired',
    });

    expect(await tokens.authenticate(`cpt_${'x'.repeat(43)}`, 'data:read')).toMatchObject({
      reason: 'unknown',
    });
    expect(await tokens.authenticate('nonsense', 'data:read')).toMatchObject({
      reason: 'malformed',
    });

    await ctx.repo(AppUser).update({ id: owner.id }, { isActive: false });
    expect(await tokens.authenticate(live.token, 'data:read')).toMatchObject({
      reason: 'user_unusable',
    });
    await ctx.repo(AppUser).update({ id: owner.id }, { isActive: true, role: 'reviewer' });
    expect(await tokens.authenticate(live.token, 'data:read')).toMatchObject({
      reason: 'holder_permission',
    });

    await ctx.repo(AppUser).delete({ id: owner.id });
    expect(await ctx.repo(ApiToken).count()).toBe(0); // cascade
    expect(await tokens.authenticate(live.token, 'data:read')).toMatchObject({ reason: 'unknown' });
    // The audit trail outlives the user and the tokens.
    expect(await ctx.repo(ApiTokenEvent).countBy({ kind: 'token_created' })).toBe(3);
  });

  it('enforces the scope allowlist and hash shape in the database too', async () => {
    const base = {
      user_id: owner.id,
      name: 'x',
      token_prefix: 'cpt_xxxxxxxx',
      expires_at: new Date(Date.now() + 1e6),
    };
    const insert = (scopes: string[], hash: string) =>
      ctx.db.query(
        `INSERT INTO api_token (user_id, name, token_prefix, token_hash, scopes, expires_at) VALUES ($1, $2, $3, $4, $5, $6)`,
        [base.user_id, base.name, base.token_prefix, hash, scopes, base.expires_at],
      );
    await expect(insert(['admin:all'], 'a'.repeat(64))).rejects.toThrow(/api_token_scopes_check/);
    await expect(insert([], 'a'.repeat(64))).rejects.toThrow(/api_token_scopes_check/);
    await expect(insert(['research:read'], 'cpt_plaintext')).rejects.toThrow(
      /api_token_hash_check/,
    );
  });

  it('migrates M024 down and up again (inside a rolled-back transaction)', async () => {
    const qr = ctx.db.createQueryRunner();
    await qr.connect();
    await qr.startTransaction();
    try {
      const m = new M024ApiTokens1793923200024();
      await m.down(qr);
      expect(await qr.hasTable('api_token')).toBe(false);
      expect(await qr.hasTable('api_token_event')).toBe(false);
      await m.up(qr);
      expect(await qr.hasTable('api_token')).toBe(true);
      expect(await qr.hasTable('api_token_event')).toBe(true);
    } finally {
      await qr.rollbackTransaction();
      await qr.release();
    }
  });

  it('migrates M025 down and up again (inside a rolled-back transaction)', async () => {
    const qr = ctx.db.createQueryRunner();
    await qr.connect();
    await qr.startTransaction();
    const triggers = async () =>
      Number(
        (
          (await qr.query(
            `SELECT count(*)::int AS n FROM pg_trigger WHERE tgname LIKE 'research_change%' AND NOT tgisinternal`,
          )) as { n: number }[]
        )[0]?.n,
      );
    try {
      const m = new M025ResearchChangeLog1793923200025();
      expect(await triggers()).toBeGreaterThan(0);
      await m.down(qr);
      expect(await qr.hasTable('research_change')).toBe(false);
      expect(await qr.hasTable('research_change_horizon')).toBe(false);
      expect(await triggers()).toBe(0);
      await m.up(qr);
      expect(await qr.hasTable('research_change')).toBe(true);
      expect(await qr.hasTable('research_change_horizon')).toBe(true);
      expect(await triggers()).toBeGreaterThan(0);
    } finally {
      await qr.rollbackTransaction();
      await qr.release();
    }
  });
});

describe('API tokens over HTTP', () => {
  let app: NestExpressApplication;
  let db: DataSource;
  let base: string;
  let cookie: string;
  let output = '';
  const writes = {
    out: process.stdout.write.bind(process.stdout),
    err: process.stderr.write.bind(process.stderr),
  };

  // From loopback (the web container's place), with the host proxy's X-Forwarded-* headers.
  const viaProxy = (client: string, extra: Record<string, string> = {}) => ({
    'x-forwarded-for': `6.6.6.6, ${client}, 172.18.0.1`,
    'x-forwarded-proto': 'https',
    ...extra,
  });

  async function call(
    method: string,
    path: string,
    headers: Record<string, string> = {},
    body?: unknown,
  ) {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return {
      status: res.status,
      headers: res.headers,
      // Response bodies are checked field by field below; a loose type keeps the assertions short.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      json: text ? (JSON.parse(text) as Record<string, any>) : null,
    };
  }

  async function newToken(name: string) {
    const r = await call('POST', '/api/auth/tokens', { cookie }, { name });
    expect(r.status).toBe(201);
    return r.json!.data as { id: string; token: string };
  }

  beforeAll(async () => {
    const cfg = testConfig({
      TRUST_PROXY: 'loopback, uniquelocal',
      API_TOKEN_CORS_ORIGINS: LAB,
      API_TOKEN_RATE_LIMIT_PER_MIN: '6',
      API_TOKEN_FAILED_AUTH_PER_MIN: '4',
      TELEGRAM_COMMANDS_ENABLED: 'false',
    });
    const mod = await Test.createTestingModule({ imports: [AppModule.forRoot(cfg)] }).compile();
    app = mod.createNestApplication<NestExpressApplication>({ logger: new RedactingLogger() });
    configureHttpApp(app, cfg);
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    db = app.get(DataSource);
    await resetDb(db);
    await app
      .get(UsersService)
      .create(
        { username: 'boss', role: 'owner', password: 'owner-pass-123' },
        { temporary: false },
      );
    const login = await call(
      'POST',
      '/api/auth/login',
      {},
      { username: 'boss', password: 'owner-pass-123' },
    );
    expect(login.status).toBe(200);
    cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    // Everything the server prints from here on, to prove no token reaches the logs.
    process.stdout.write = ((c: string | Uint8Array, ...a: unknown[]) => {
      output += String(c);
      return (writes.out as (...x: unknown[]) => boolean)(c, ...a);
    }) as typeof process.stdout.write;
    process.stderr.write = ((c: string | Uint8Array, ...a: unknown[]) => {
      output += String(c);
      return (writes.err as (...x: unknown[]) => boolean)(c, ...a);
    }) as typeof process.stderr.write;
  });
  afterAll(async () => {
    process.stdout.write = writes.out;
    process.stderr.write = writes.err;
    await app?.close();
  });
  afterEach(async () => {
    // Each test starts with no tokens (the limit is 5 per user).
    await db.query(`UPDATE api_token SET revoked_at = now() WHERE revoked_at IS NULL`);
  });

  it('creates a token with the cookie (no-store), lists it without secrets, never via Bearer', async () => {
    const r = await call('POST', '/api/auth/tokens', { cookie }, { name: 'lab', expiresInDays: 7 });
    expect(r.status).toBe(201);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.json!.data).toMatchObject({ name: 'lab', scopes: ['research:read'], active: true });
    const token = r.json!.data.token as string;
    const list = await call('GET', '/api/auth/tokens', { cookie });
    expect(list.headers.get('cache-control')).toBe('no-store');
    expect(JSON.stringify(list.json)).not.toContain(token.slice(4));
    expect(list.json!.data[0]).not.toHaveProperty('token');
    // Token management itself is cookie-only.
    const viaBearer = await call(
      'GET',
      '/api/auth/tokens',
      viaProxy('203.0.113.1', { authorization: `Bearer ${token}` }),
    );
    expect(viaBearer.status).toBe(403);
    expect(viaBearer.json!.errors[0].code).toBe('BEARER_NOT_ALLOWED');
    // Extra body fields and unknown scopes are refused.
    expect(
      (await call('POST', '/api/auth/tokens', { cookie }, { name: 'x', scopes: ['admin'] })).status,
    ).toBe(400);
  });

  it('serves an allowlisted GET with Bearer from the lab origin, read-only CORS, no credentials', async () => {
    const { token } = await newToken('lab');
    const r = await call(
      'GET',
      '/api/observations/version',
      viaProxy('203.0.113.2', { authorization: `Bearer ${token}`, origin: LAB }),
    );
    expect(r.status).toBe(200);
    expect(r.json!.data).toBeTruthy();
    expect(r.headers.get('access-control-allow-origin')).toBe(LAB);
    expect(r.headers.get('access-control-allow-credentials')).toBeNull();
    expect(r.headers.get('access-control-expose-headers')).toContain('Retry-After');
    expect(r.headers.get('vary')).toMatch(/Origin/);
    expect(r.headers.get('cache-control')).toBe('private, no-cache');
    const list = await call(
      'GET',
      '/api/observations?page=1',
      viaProxy('203.0.113.2', { authorization: `Bearer ${token}` }),
    );
    expect(list.status).toBe(200);
    const reviews = await call(
      'GET',
      '/api/reviews/latest?limit=5',
      viaProxy('203.0.113.2', { authorization: `Bearer ${token}` }),
    );
    expect(reviews.status).toBe(200);
    expect(Array.isArray(reviews.json!.data.rows)).toBe(true);
    // The per-coin review history stays cookie-only.
    const history = await call(
      'GET',
      '/api/reviews?cmcId=1',
      viaProxy('203.0.113.2', { authorization: `Bearer ${token}` }),
    );
    expect(history.status).toBe(403);
    expect(history.json!.errors[0].code).toBe('BEARER_NOT_ALLOWED');
    const head = await fetch(`${base}/api/observations/version`, {
      method: 'HEAD',
      headers: viaProxy('203.0.113.2', { authorization: `Bearer ${token}` }),
    });
    expect(head.status).toBe(200);
  });

  it('answers preflights without auth: allowed origin 204, others 403 with no CORS headers', async () => {
    const pre = (origin: string) =>
      call('OPTIONS', '/api/observations', {
        origin,
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'authorization',
      });
    const ok = await pre(LAB);
    expect(ok.status).toBe(204);
    expect(ok.headers.get('access-control-allow-origin')).toBe(LAB);
    expect(ok.headers.get('access-control-allow-methods')).toBe('GET, HEAD, OPTIONS');
    expect(ok.headers.get('access-control-allow-headers')).toMatch(/Authorization/);
    expect(ok.headers.get('access-control-max-age')).toBe('600');
    expect(ok.headers.get('access-control-allow-credentials')).toBeNull();
    for (const origin of ['https://evil.example', 'null']) {
      const no = await pre(origin);
      expect(no.status).toBe(403);
      expect(no.headers.get('access-control-allow-origin')).toBeNull();
      expect(no.json).toBeNull();
    }
  });

  it('refuses Bearer on writes and on GET routes outside the allowlist (403), cookie flow unchanged', async () => {
    const { token } = await newToken('lab');
    const auth = { authorization: `Bearer ${token}` };
    const post = await call('POST', '/api/observations/update', viaProxy('203.0.113.3', auth), {});
    expect(post.status).toBe(403);
    expect(post.json!.errors[0].code).toBe('BEARER_NOT_ALLOWED');
    const del = await call(
      'DELETE',
      `/api/auth/tokens/${'0'.repeat(8)}-0000-4000-8000-000000000000`,
      viaProxy('203.0.113.3', auth),
      {},
    );
    expect(del.status).toBe(403);
    for (const path of [
      '/api/overview',
      '/api/auth/me',
      '/api/observations/export.csv',
      '/api/users',
    ]) {
      const r = await call('GET', path, viaProxy('203.0.113.3', auth));
      expect(r.status, path).toBe(403);
      expect(r.json!.errors[0].code).toBe('BEARER_NOT_ALLOWED');
    }
    // The cookie still works everywhere it did, and is ignored when a Bearer header is present.
    expect((await call('GET', '/api/observations/version', { cookie })).status).toBe(200);
    const both = await call(
      'GET',
      '/api/auth/me',
      viaProxy('203.0.113.3', { cookie, authorization: 'Bearer wrong' }),
    );
    expect(both.status).toBe(403);
  });

  it('gives expired, revoked, wrong and deleted-user tokens the same 401', async () => {
    const revoked = await newToken('r');
    await call('DELETE', `/api/auth/tokens/${revoked.id}`, { cookie }, {});
    const expired = await newToken('e');
    await db.query(
      `UPDATE api_token SET created_at = now() - interval '2 days', expires_at = now() - interval '1 second' WHERE id = $1`,
      [expired.id],
    );
    const bodies = [];
    for (const [i, t] of [revoked.token, expired.token, `cpt_${'z'.repeat(43)}`].entries()) {
      const r = await call(
        'GET',
        '/api/observations/version',
        viaProxy(`203.0.113.${40 + i}`, { authorization: `Bearer ${t}` }),
      );
      expect(r.status).toBe(401);
      expect(r.headers.get('www-authenticate')).toMatch(/^Bearer/);
      bodies.push(JSON.stringify(r.json));
    }
    expect(new Set(bodies).size).toBe(1);
    // A token in the query string is never read.
    const q = await call(
      'GET',
      `/api/observations/version?access_token=${revoked.token}`,
      viaProxy('203.0.113.49'),
    );
    expect(q.status).toBe(401); // no cookie, no Bearer: sign in
    expect(q.json!.errors[0].code).toBe('AUTH_REQUIRED');
  });

  it('rate-limits a token (429 + Retry-After) and throttles failed auth per real client IP', async () => {
    const { token } = await newToken('busy');
    const hit = () =>
      call(
        'GET',
        '/api/observations/version',
        viaProxy('203.0.113.60', { authorization: `Bearer ${token}`, origin: LAB }),
      );
    for (let i = 0; i < 6; i++) expect((await hit()).status).toBe(200);
    const limited = await hit();
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(limited.json!.errors[0].code).toBe('RATE_LIMITED');
    // The lab can read Retry-After cross-origin.
    expect(limited.headers.get('access-control-allow-origin')).toBe(LAB);

    // 4 failures from one client IP, then 429 for that IP only. The first X-Forwarded-For entry is
    // spoofed by the client; the proxies' own entries are trusted and skipped.
    const bad = (ip: string) =>
      call('GET', '/api/observations/version', viaProxy(ip, { authorization: 'Bearer nope' }));
    for (let i = 0; i < 4; i++) expect((await bad('198.51.100.20')).status).toBe(401);
    expect((await bad('198.51.100.20')).status).toBe(429);
    expect((await bad('198.51.100.21')).status).toBe(401);
    const ips = (await db.query(
      `SELECT DISTINCT ip FROM api_token_event WHERE kind = 'auth_failed'`,
    )) as Array<{ ip: string }>;
    expect(ips.map((r) => r.ip)).toContain('198.51.100.20');
    expect(ips.map((r) => r.ip)).not.toContain('6.6.6.6');
    expect(ips.map((r) => r.ip)).not.toContain('172.18.0.1');
  });

  it('refuses Bearer over plain HTTP (no X-Forwarded-Proto: https from the proxy)', async () => {
    const { token } = await newToken('plain');
    const r = await call('GET', '/api/observations/version', { authorization: `Bearer ${token}` });
    expect(r.status).toBe(403);
    expect(r.json!.errors[0].code).toBe('BEARER_NOT_ALLOWED');
  });

  it('Research API over HTTP: changes and bulk paths with Bearer, budget headers, list ETag / 304; read-only', async () => {
    const a = await newToken('research-a');
    const auth = viaProxy('203.0.113.70', { authorization: `Bearer ${a.token}`, origin: LAB });
    const start = await call('GET', '/api/observations/changes', auth);
    expect(start.status).toBe(200);
    expect(start.json!.data).toMatchObject({
      full: true,
      reset: 'NO_CURSOR',
      items: [],
      hasMore: false,
    });
    // The budget is stated on every Bearer response and readable cross-origin.
    expect(start.headers.get('x-ratelimit-limit')).toBe('6');
    expect(start.headers.get('x-ratelimit-remaining')).toBe('5');
    expect(Number(start.headers.get('x-ratelimit-reset'))).toBeGreaterThan(0);
    expect(start.headers.get('access-control-expose-headers')).toMatch(
      /X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset/,
    );
    const next = await call(
      'GET',
      `/api/observations/changes?since=${start.json!.data.nextCursor}&limit=100`,
      auth,
    );
    expect(next.status).toBe(200);
    expect(next.json!.data).toMatchObject({ full: false, reset: null, items: [] });
    expect(next.headers.get('x-ratelimit-remaining')).toBe('4');
    const junk = await call('GET', '/api/observations/changes?since=bm90LWEtY3Vyc29y', auth);
    expect(junk.status).toBe(400);
    expect(junk.json!.errors[0].code).toBe('RESEARCH_CURSOR_INVALID');
    const bulk = await call('GET', '/api/research/paths?limit=5', auth);
    expect(bulk.status).toBe(200);
    expect(bulk.json!.data).toMatchObject({ items: [], hasMore: false, nextCursor: null });
    expect(typeof bulk.json!.data.changesCursor).toBe('string');
    const both = await call(
      'GET',
      `/api/research/paths?ids=${'0'.repeat(8)}-0000-4000-8000-000000000000&after=abc`,
      auth,
    );
    expect(both.status).toBe(400);
    // The sixth request this minute is the last one allowed.
    expect(both.headers.get('x-ratelimit-remaining')).toBe('1');

    const b = await newToken('research-b');
    const authB = viaProxy('203.0.113.71', { authorization: `Bearer ${b.token}` });
    // Read-only: there is no write route under /api/research at all.
    const write = await call('POST', '/api/research/paths', authB, {});
    expect(write.status).toBe(404);
    // The list answers with an ETag; the same list again with If-None-Match is 304, no body.
    const l1 = await call('GET', '/api/observations?limit=5', authB);
    expect(l1.status).toBe(200);
    const etag = l1.headers.get('etag');
    expect(etag).toMatch(/^W\/"/);
    const l2 = await call('GET', '/api/observations?limit=5', {
      ...authB,
      'if-none-match': etag!,
    });
    expect(l2.status).toBe(304);
    expect(l2.json).toBeNull();
    // The dashboard's cookie reaches the same routes (data:read).
    expect((await call('GET', '/api/research/paths?limit=1', { cookie })).status).toBe(200);
  });

  it('signal push stream (ADR-0021): SSE with Bearer, hello then published, slot freed on close; read-only', async () => {
    const { token } = await newToken('trade-bot');
    const auth = viaProxy('203.0.113.7', { authorization: `Bearer ${token}` });
    const version = await call('GET', '/api/observations/version', auth);
    expect(version.status).toBe(200);
    expect(version.json!.data.signals).toMatchObject({ open: 0, lastPublishedAt: null });
    expect(version.json!.data.signals.token).toMatch(/^[0-9a-f]{32}$/);

    const open = async () => {
      const ac = new AbortController();
      const res = await fetch(`${base}/api/research/signals/stream`, {
        headers: auth,
        signal: ac.signal,
      });
      let buf = '';
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      const until = async (re: RegExp) => {
        while (!re.test(buf)) {
          const { value, done } = await reader.read();
          if (done) throw new Error(`stream ended before ${re}: ${buf}`);
          buf += dec.decode(value, { stream: true });
        }
        return buf;
      };
      return { res, until, close: () => ac.abort() };
    };
    const s = await open();
    expect(s.res.status).toBe(200);
    expect(s.res.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    expect(s.res.headers.get('cache-control')).toBe('no-cache, no-transform');
    await s.until(/event: hello\ndata: \{[^\n]*"token":"[0-9a-f]{32}"[^\n]*\}\n\n/);
    const feed = app.get(SignalFeedService);
    expect(feed.subscribers).toBe(1);
    feed.notePublished(['00000000-0000-4000-8000-000000000001']);
    const got = await s.until(/event: signals\ndata: [^\n]*\n\n/);
    expect(got).toMatch(/"reason":"published"/);
    expect(got).toMatch(/"eventIds":\["00000000-0000-4000-8000-000000000001"\]/);
    s.close();
    await expect.poll(() => feed.subscribers).toBe(0);

    // The stream slot was given back: another stream opens at once.
    const again = await open();
    expect(again.res.status).toBe(200);
    await again.until(/event: hello\n/);
    again.close();
    // Read-only (there is no write route at this path), and never without a token.
    expect((await call('POST', '/api/research/signals/stream', auth)).status).toBe(404);
    expect(
      (await call('GET', '/api/research/signals/stream', viaProxy('203.0.113.7'))).status,
    ).toBe(401);
  });

  it('refuses an owner every Claude chat route while the chat is switched off', async () => {
    const me = await call('GET', '/api/auth/me', { cookie });
    expect(me.json!.data.user.permissions).toContain('agent:use');
    expect(me.json!.data.user.permissions).not.toContain('chat:use');
    expect((await call('GET', '/api/chat/status', { cookie })).status).toBe(403);
    expect((await call('GET', '/api/chat/conversations', { cookie })).status).toBe(403);
    expect((await call('POST', '/api/chat/messages', { cookie }, { message: 'hi' })).status).toBe(
      403,
    );
  });

  it('never wrote a token to the logs or the audit table', async () => {
    const tokens = (await db.query(`SELECT token_prefix FROM api_token`)) as Array<{
      token_prefix: string;
    }>;
    expect(tokens.length).toBeGreaterThan(0);
    expect(output).not.toMatch(/cpt_[A-Za-z0-9_-]{20,}/);
    const events = JSON.stringify(await db.query(`SELECT * FROM api_token_event`));
    expect(events).not.toMatch(/cpt_/);
  });
});
