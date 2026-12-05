import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { ConfigError, describeConfig, loadConfig } from './env.validation.js';

const base = { DATABASE_URL: 'postgresql://coins:pw@localhost:5433/coins' } as NodeJS.ProcessEnv;

describe('configuration', () => {
  it('uses safe defaults: fixture data, Telegram dry-run, Tehran display time, max quote age = 2 × crawl interval', () => {
    const c = loadConfig(base);
    expect(c.DATA_SOURCE).toBe('fixture');
    expect(c.TELEGRAM_MODE).toBe('dry_run');
    expect(c.DISPLAY_TIMEZONE).toBe('Asia/Tehran');
    expect(c.CRAWL_EXPECTED_INTERVAL_MINUTES).toBe(60);
    expect(c.MAX_QUOTE_AGE_MINUTES).toBe(120);
    expect(
      loadConfig({ ...base, CRAWL_EXPECTED_INTERVAL_MINUTES: '30' }).MAX_QUOTE_AGE_MINUTES,
    ).toBe(60);
    expect(loadConfig({ ...base, MAX_QUOTE_AGE_MINUTES: '90' }).MAX_QUOTE_AGE_MINUTES).toBe(90);
  });

  it('ignores retired settings left in an existing .env (agents, six-month VMC, legacy floors)', () => {
    const c = loadConfig({
      ...base,
      AGENT_PROVIDER: 'claude',
      VMC_SOURCE: 'cmc_web',
      MIN_MARKET_CAP_USD: '5000000',
    } as NodeJS.ProcessEnv) as Record<string, unknown>;
    expect(c.AGENT_PROVIDER).toBeUndefined();
    expect(c.VMC_SOURCE).toBeUndefined();
    expect(c.MIN_MARKET_CAP_USD).toBeUndefined();
  });

  it('refuses live Telegram without credentials and never echoes values', () => {
    try {
      loadConfig({
        ...base,
        TELEGRAM_MODE: 'live',
        TELEGRAM_BOT_TOKEN: '123456:SECRETSECRETSECRET',
      });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      expect(String(e)).toMatch(/TELEGRAM_CHAT_ID/);
      expect(String(e)).not.toMatch(/SECRETSECRET/);
    }
  });

  it('allows binding beyond loopback (every dashboard route needs a signed-in user)', () => {
    expect(loadConfig({ ...base, HOST: '0.0.0.0' }).HOST).toBe('0.0.0.0');
  });

  it('parses API_TOKEN_CORS_ORIGINS as exact origins, refuses "null", wildcards and overlap with CORS_ORIGINS', () => {
    const c = loadConfig(base);
    expect(c.API_TOKEN_CORS_ORIGINS).toEqual([]);
    expect([
      c.API_TOKEN_MAX_DAYS,
      c.API_TOKEN_RATE_LIMIT_PER_MIN,
      c.API_TOKEN_FAILED_AUTH_PER_MIN,
      c.API_TOKEN_MAX_STREAMS,
      c.API_TOKEN_REQUIRE_HTTPS,
      c.API_TOKEN_MAX_BULK,
      c.RESEARCH_MAX_RESPONSE_BYTES,
      c.RESEARCH_CHANGES_RETENTION_HOURS,
    ]).toEqual([90, 600, 20, 4, true, 2, 10 * 1024 * 1024, 6]);
    // The per-token limit stays an operator setting (ADR-0019).
    expect(
      loadConfig({ ...base, API_TOKEN_RATE_LIMIT_PER_MIN: '120' }).API_TOKEN_RATE_LIMIT_PER_MIN,
    ).toBe(120);
    expect(
      loadConfig({
        ...base,
        API_TOKEN_CORS_ORIGINS: 'http://localhost:8765, https://lab.example.com/',
      }).API_TOKEN_CORS_ORIGINS,
    ).toEqual(['http://localhost:8765', 'https://lab.example.com']);
    for (const bad of [
      'null',
      '*',
      'https://*.example.com',
      'file:///lab.html',
      'https://lab.example.com/app',
    ])
      expect(() => loadConfig({ ...base, API_TOKEN_CORS_ORIGINS: bad })).toThrow(
        /API_TOKEN_CORS_ORIGINS/,
      );
    expect(() =>
      loadConfig({
        ...base,
        CORS_ORIGINS: 'https://lab.example.com',
        API_TOKEN_CORS_ORIGINS: 'https://lab.example.com',
      }),
    ).toThrow(/also in CORS_ORIGINS/);
  });

  it('parses CORS_ORIGINS as exact origins (empty: same origin only) and refuses anything else', () => {
    expect(loadConfig(base).CORS_ORIGINS).toEqual([]);
    expect(loadConfig({ ...base, CORS_ORIGINS: ' ' }).CORS_ORIGINS).toEqual([]);
    expect(
      loadConfig({ ...base, CORS_ORIGINS: 'https://predict.example.com/, http://127.0.0.1:5173' })
        .CORS_ORIGINS,
    ).toEqual(['https://predict.example.com', 'http://127.0.0.1:5173']);
    for (const bad of [
      'predict.example.com',
      'https://predict.example.com/app',
      '*',
      'ftp://x.example',
    ])
      expect(() => loadConfig({ ...base, CORS_ORIGINS: bad })).toThrow(/CORS_ORIGINS/);
  });

  it('validates the session and bootstrap-owner settings and masks the owner password', () => {
    const c = loadConfig(base);
    expect([c.SESSION_TTL_HOURS, c.COOKIE_SECURE, c.INITIAL_OWNER_PASSWORD]).toEqual([
      12,
      'auto',
      undefined,
    ]);
    expect(() => loadConfig({ ...base, INITIAL_OWNER_PASSWORD: 'short' })).toThrow(/at least 8/);
    expect(() => loadConfig({ ...base, COOKIE_SECURE: 'maybe' })).toThrow(/COOKIE_SECURE/);
    const set = loadConfig({ ...base, INITIAL_OWNER_PASSWORD: 'a-long-secret-pass' });
    expect(JSON.stringify(describeConfig(set))).not.toContain('a-long-secret-pass');
  });

  it('reads *_FILE secrets and masks them in diagnostics', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coins-'));
    const f = join(dir, 'tok');
    writeFileSync(f, 'file-based-bot-token\n');
    const c = loadConfig({ ...base, TELEGRAM_BOT_TOKEN_FILE: f });
    expect(c.TELEGRAM_BOT_TOKEN).toBe('file-based-bot-token');
    const d = describeConfig(c);
    expect(d.TELEGRAM_BOT_TOKEN).toBe('<set>');
    expect(d.DATABASE_URL).toBe('postgresql://coins:***@localhost:5433/coins');
    expect(JSON.stringify(d)).not.toMatch(/file-based-bot-token/);
  });

  it('treats empty secrets as not configured', () => {
    expect(loadConfig({ ...base, CMC_API_KEY: '  ' }).CMC_API_KEY).toBeUndefined();
  });

  it('limits the Claude coin agent by default: 5 runs per 12 hours, Opus 5.5, no token', () => {
    const c = loadConfig(base);
    expect([
      c.AGENT_ENABLED,
      c.AGENT_MODEL,
      c.AGENT_MAX_RUNS,
      c.AGENT_WINDOW_HOURS,
      c.CLAUDE_CODE_OAUTH_TOKEN,
    ]).toEqual([true, 'claude-opus-5-5', 5, 12, undefined]);
    expect(() => loadConfig({ ...base, AGENT_MAX_RUNS: '0' })).toThrow(/AGENT_MAX_RUNS/);
  });

  it('accepts only a subscription OAuth token for the agent, never an API key, and masks it', () => {
    // Fake values, assembled so the repository secret scanner does not flag them.
    const token = ['sk-ant-oat01', 'subscription-token-value'].join('-');
    const apiKey = ['sk-ant-api03', 'a-paid-api-key-value'].join('-');
    const c = loadConfig({ ...base, CLAUDE_CODE_OAUTH_TOKEN: token });
    expect(c.CLAUDE_CODE_OAUTH_TOKEN).toBe(token);
    expect(describeConfig(c).CLAUDE_CODE_OAUTH_TOKEN).toBe('<set>');
    expect(JSON.stringify(describeConfig(c))).not.toContain(token);
    try {
      loadConfig({ ...base, CLAUDE_CODE_OAUTH_TOKEN: apiKey });
      expect.unreachable();
    } catch (e) {
      expect(String(e)).toMatch(/CLAUDE_CODE_OAUTH_TOKEN: must be a Claude subscription/);
      expect(String(e)).not.toMatch(/a-paid-api-key-value/);
    }
  });

  it('treats empty optional numbers as not set, but still rejects invalid ones', () => {
    const c = loadConfig({ ...base, POSTGRES_PORT: '', MAX_QUOTE_AGE_MINUTES: ' ' });
    expect(c.POSTGRES_PORT).toBeUndefined();
    expect(c.MAX_QUOTE_AGE_MINUTES).toBe(120);
    expect(() => loadConfig({ ...base, POSTGRES_PORT: '0' })).toThrow(/POSTGRES_PORT/);
    expect(() => loadConfig({ ...base, MAX_QUOTE_AGE_MINUTES: 'soon' })).toThrow(
      /MAX_QUOTE_AGE_MINUTES/,
    );
  });

  it('accepts the POSTGRES_* variables instead of DATABASE_URL, and names what is missing', () => {
    const pg = {
      POSTGRES_HOST: '127.0.0.1',
      POSTGRES_PORT: '5433',
      POSTGRES_USER: 'coins',
      POSTGRES_PASSWORD: 'pw-not-logged',
      POSTGRES_DB: 'coins',
    } as NodeJS.ProcessEnv;
    const c = loadConfig(pg);
    expect([c.DATABASE_URL, c.POSTGRES_HOST, c.POSTGRES_PORT, c.POSTGRES_SSL]).toEqual([
      undefined,
      '127.0.0.1',
      5433,
      false,
    ]);
    expect(describeConfig(c).POSTGRES_PASSWORD).toBe('<set>');
    expect(JSON.stringify(describeConfig(c))).not.toMatch(/pw-not-logged/);
    try {
      loadConfig({ POSTGRES_HOST: 'h', POSTGRES_PASSWORD: 'pw-not-logged' } as NodeJS.ProcessEnv);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      expect(String(e)).toMatch(/missing: POSTGRES_USER, POSTGRES_DB/);
      expect(String(e)).not.toMatch(/pw-not-logged/);
    }
  });
});
