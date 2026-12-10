import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import type { AddressInfo } from 'node:net';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { AppModule } from '../src/app.module.js';
import { RedactingLogger } from '../src/common/logging/redacting.logger.js';
import { configureHttpApp } from '../src/http-app.js';
import { UsersService } from '../src/modules/auth/users.service.js';
import { loadLabEngine } from '../src/modules/backtest-lab/engine.js';
import { LabForwardService } from '../src/modules/backtest-lab/lab-forward.service.js';
import { LAB_BANNER, LabViewService } from '../src/modules/backtest-lab/lab-view.service.js';
import { FUTURES_QUOTE_RULES_VERSION } from '../src/modules/lbank-observation/futures-quote-rules.js';

import { makeApp, resetDb, testConfig } from './utils/helpers.js';

/**
 * Backtest Lab forward paper test (docs/backtest-lab.md, README §§ 4–6): synthetic observations
 * seeded straight into the test database, the worker's runs, the stored results and the routes.
 * All prices and symbols here are synthetic.
 */

const MIN = 60_000;
const H = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const t = (s: string) => Date.parse(s);

interface Seed {
  cmc: number;
  symbol: string;
  stars: number;
  start: number;
  futures?: { status: string; mapping: string; contract: string | null };
  ref?: { atMs: number; price: string } | null;
  /** Closes of the window's minutes from ceil(start), one per minute. */
  closes?: number[];
  syncUntil?: number;
}

async function seedBase(db: DataSource): Promise<string> {
  await db.query(
    `INSERT INTO provider (id, name, access_method, is_live)
     VALUES ('fixture', 'Synthetic fixture (test)', 'fixture', false) ON CONFLICT (id) DO NOTHING`,
  );
  await db.query(
    `INSERT INTO signal_cutover (provider_id, cutover_at, set_at, set_by)
     VALUES ('fixture', '2026-11-20T00:00:00Z', now(), 'e2e')`,
  );
  const [b] = (await db.query(
    `INSERT INTO crawl_batch (provider_id, slot_time, is_live, started_at, finished_at, crawled_at,
                              status, collected, field_counts)
     VALUES ('fixture', '2026-11-20T00:00:00Z', false, now(), now(), now(), 'COMPLETE', 0, '{}')
     RETURNING id`,
  )) as Array<{ id: string }>;
  return b!.id;
}

/** One observation with its Futures row, ENTRY reference and MARKET candles; returns its id. */
async function seedEvent(db: DataSource, batch: string, s: Seed): Promise<string> {
  const detected = s.start - 8 * MIN;
  const [ev] = (await db.query(
    `INSERT INTO lbank_obs_event
       (provider_id, cmc_id, detected_utc_date, star_count, detected_at, source_updated_at, source_batch_id,
        slot_time, is_live, cmc_price_usd, symbol, name, pass_3d, pass_7d, pass_30d, weighted_pass_points,
        lbank_pairs, ruleset_version, config_version, inputs_hash, scan_snapshot)
     VALUES ('fixture', $1, ($2::timestamptz AT TIME ZONE 'UTC')::date, $3, $2, $2, $4,
             date_trunc('hour', $2::timestamptz), false, 1, $5, $5, 'YES', 'YES', 'YES', 100,
             '[]', 'test', 'test', 'synthetic', '{}')
     RETURNING id`,
    [s.cmc, iso(detected), s.stars, batch, s.symbol],
  )) as Array<{ id: string }>;
  const [obs] = (await db.query(
    `INSERT INTO lbank_observation
       (event_id, provider_id, is_live, t0, window_end, mapping_status, mapping_evidence, spot_status,
        futures_status, eligibility, eligibility_evidence, status, rules_version, observation_start,
        observation_end)
     VALUES ($1, 'fixture', false, $2, $2::timestamptz + interval '168 hours', 'OK', '{}', 'YES', 'YES',
             'SPOT_AND_FUTURES', '{}', 'ACTIVE', 'lbank-spot-obs-2', $3, $3::timestamptz + interval '168 hours')
     RETURNING id`,
    [ev!.id, iso(detected), iso(s.start)],
  )) as Array<{ id: string }>;
  const f = s.futures ?? { status: 'ACTIVE', mapping: 'OK', contract: `${s.symbol}USDT` };
  const [fo] = (await db.query(
    `INSERT INTO lbank_futures_observation (observation_id, provider_id, rules_version, mapping_status, contract, status)
     VALUES ($1, 'fixture', $2, $3, $4, $5) RETURNING id`,
    [obs!.id, FUTURES_QUOTE_RULES_VERSION, f.mapping, f.contract, f.status],
  )) as Array<{ id: string }>;
  if (s.ref && f.contract) {
    const [poll] = (await db.query(
      `INSERT INTO lbank_futures_poll (fetched_at, ok, trigger) VALUES ($1, true, 'PUBLICATION') RETURNING id`,
      [iso(s.ref.atMs)],
    )) as Array<{ id: string }>;
    await db.query(
      `INSERT INTO lbank_futures_reference
         (futures_observation_id, kind, rules_version, contract, actionable_start, poll_id, source, endpoint,
          request_started_at, response_received_at, last_price)
       VALUES ($1, 'ENTRY', $2, $3, $4, $5, 'PUBLICATION', 'marketData', $6, $7, $8)`,
      [
        fo!.id,
        FUTURES_QUOTE_RULES_VERSION,
        f.contract,
        iso(s.start),
        poll!.id,
        iso(s.start + 100),
        iso(s.ref.atMs),
        s.ref.price,
      ],
    );
  }
  if (s.closes && f.contract) {
    const first = Math.ceil(s.start / MIN) * MIN;
    const rows = s.closes.map((c, k) => {
      const o = k ? s.closes![k - 1]! : c;
      return {
        t: iso(first + k * MIN),
        o,
        h: Math.max(o, c) * 1.001,
        l: Math.min(o, c) * 0.999,
        c,
      };
    });
    const n = (x: number) => x.toFixed(8);
    await db.query(
      `INSERT INTO lbank_futures_candle (contract, open_time, price_type, open, high, low, close, qty, amount, fetched_at)
       SELECT $1, x.t, 'MARKET', x.o, x.h, x.l, x.c, 10, 10, now()
         FROM unnest($2::timestamptz[], $3::numeric[], $4::numeric[], $5::numeric[], $6::numeric[]) AS x(t, o, h, l, c)`,
      [
        f.contract,
        rows.map((r) => r.t),
        rows.map((r) => n(r.o)),
        rows.map((r) => n(r.h)),
        rows.map((r) => n(r.l)),
        rows.map((r) => n(r.c)),
      ],
    );
    await db.query(
      `INSERT INTO lbank_futures_candle_sync (contract, from_minute, synced_until) VALUES ($1, $2, $3)`,
      [
        f.contract,
        iso(Math.floor(s.start / MIN) * MIN),
        iso(s.syncUntil ?? first + s.closes.length * MIN),
      ],
    );
  }
  return obs!.id;
}

const ramp = (from: number, to: number, n: number) =>
  Array.from({ length: n }, (_, i) => from + ((to - from) * (i + 1)) / n);
const flat = (p: number, n: number) => Array.from({ length: n }, () => p);

/**
 * Times around the freezes: A 2026-12-08 12:58, B 14:03, C 15:18, S 2026-12-10 09:44, E 2026-12-10
 * 15:38 (UTC; after NOW, so every E trade here is backtest).
 */
const E1 = t('2026-12-08T10:00:06.500Z');
const E2 = t('2026-12-08T14:30:06.500Z');
const E3 = t('2026-12-10T10:00:06.500Z');
const NOW = new Date('2026-12-10T10:45:00.000Z');

describe('Backtest Lab forward worker (README §§ 4, 6.3–6.5)', () => {
  let ctx: Awaited<ReturnType<typeof makeApp>>;
  let worker: LabForwardService;
  let view: LabViewService;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    ctx = await makeApp();
    worker = ctx.app.get(LabForwardService);
    view = ctx.app.get(LabViewService);
    worker.clock = { now: () => NOW };
    view.clock = { now: () => NOW };
  });
  afterAll(async () => ctx.app.close());

  beforeEach(async () => {
    await resetDb(ctx.db);
    const batch = await seedBase(ctx.db);
    const ref = (start: number) => ({ atMs: start + 800, price: '1.0' });
    // Before 27 Nov 2026: not part of the account.
    ids.E0 = await seedEvent(ctx.db, batch, {
      cmc: 990100,
      symbol: 'ZZZ',
      stars: 3,
      start: t('2026-11-26T12:00:06.500Z'),
      ref: ref(t('2026-11-26T12:00:06.500Z')),
      closes: flat(1, 30),
    });
    // E1: entry below the reference, then +25 % in an hour (A, C: target; B: targets, then its time exit).
    ids.E1 = await seedEvent(ctx.db, batch, {
      cmc: 990001,
      symbol: 'AAA',
      stars: 3,
      start: E1,
      ref: ref(E1),
      closes: [0.99, ...ramp(0.99, 1.2375, 60), ...flat(1.2375, 239)],
    });
    // E2: entry above the reference, then −25 % (S: all targets; B: stop; A, C: not selected).
    ids.E2 = await seedEvent(ctx.db, batch, {
      cmc: 990002,
      symbol: 'BBB',
      stars: 3,
      start: E2,
      ref: ref(E2),
      closes: [1.01, ...ramp(1.01, 0.75, 60), ...flat(0.75, 239)],
    });
    // E3: after every freeze, read through 10:40 only: A, B, C still open.
    ids.E3 = await seedEvent(ctx.db, batch, {
      cmc: 990003,
      symbol: 'CCC',
      stars: 3,
      start: E3,
      ref: ref(E3),
      closes: [0.995, ...Array.from({ length: 38 }, (_, i) => (i % 2 ? 0.995 : 0.996))],
    });
    ids.E4 = await seedEvent(ctx.db, batch, {
      cmc: 990004,
      symbol: 'DDD',
      stars: 3,
      start: E3 + 5 * MIN,
      futures: { status: 'NO_CONTRACT', mapping: 'NONE', contract: null },
    });
    ids.E5 = await seedEvent(ctx.db, batch, {
      cmc: 990005,
      symbol: 'EEE',
      stars: 3,
      start: E3 + 6 * MIN,
      ref: null,
      closes: flat(1, 10),
    });
    ids.E6 = await seedEvent(ctx.db, batch, {
      cmc: 990006,
      symbol: 'FFF',
      stars: 2,
      start: E1 + 3 * MIN,
      ref: ref(E1 + 3 * MIN),
      closes: [0.99, ...ramp(0.99, 1.1, 30)],
    });
  });

  const strategyRows = async () =>
    (await ctx.db.query(
      `SELECT strategy, rules_hash, forward_version, engine_sha256, result_sig, equity_usdt, net_usdt,
              open_positions, skips, view, events_checked, events_usable, data_through, computed_at
         FROM lab_forward_strategy ORDER BY strategy`,
    )) as Array<Record<string, unknown>>;
  const tradeRows = async () =>
    (await ctx.db.query(
      `SELECT strategy, rules_hash, observation_id, symbol, side, phase, event_start, entry_at, entry_price,
              exit_at, exit_price, mark_at, mark_price, reason, status, ret_pct, worst_case, liquidated, taken,
              skip_reason, margin_usdt, result_usdt, gap_minutes, missing_minutes, detail
         FROM lab_forward_trade ORDER BY strategy, observation_id`,
    )) as Array<Record<string, unknown> & { strategy: string; observation_id: string }>;
  const brief = (rows: Awaited<ReturnType<typeof tradeRows>>) =>
    rows.map((r) => [r.strategy, r.symbol, r.phase, r.status, r.reason, r.taken]);

  it('stores each strategy’s continuous account and every rule trade, from 27 Nov 2026', async () => {
    const r = await worker.tick({ full: true });
    expect(r).toMatchObject({
      replaced: ['A', 'B', 'C', 'S', 'E'],
      events: 6,
      usable: 4,
      full: true,
    });
    const engine = loadLabEngine();
    const s = await strategyRows();
    expect(
      s
        .map((x) => [x.strategy, x.rules_hash, x.events_checked, x.events_usable])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ).toEqual(
      engine.strategies
        .map((x) => [x.key, x.hash, 6, 4])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    );
    expect(
      s.every(
        (x) => x.engine_sha256 === engine.fingerprint && x.forward_version === 'lab-forward-1',
      ),
    ).toBe(true);
    const trades = await tradeRows();
    expect(trades.map((x) => x.symbol)).not.toContain('ZZZ');
    expect(brief(trades).sort()).toEqual(
      [
        ['A', 'AAA', 'backtest', 'CLOSED', 'TP', true],
        ['A', 'CCC', 'forward', 'OPEN', 'OPEN', true],
        ['B', 'AAA', 'backtest', 'CLOSED', 'TIME', true],
        ['B', 'BBB', 'forward', 'CLOSED', 'SL', true],
        ['B', 'CCC', 'forward', 'OPEN', 'OPEN', true],
        ['C', 'AAA', 'backtest', 'CLOSED', 'TP', true],
        ['C', 'CCC', 'forward', 'OPEN', 'OPEN', true],
        ['S', 'BBB', 'backtest', 'CLOSED', 'TP', true],
        // E: 2 stars or more and entry below the reference, so also FFF (2 stars), which no other
        // strategy selects; frozen after NOW, so all backtest. FFF's candles stop at +11 %: OPEN.
        ['E', 'AAA', 'backtest', 'CLOSED', 'TP', true],
        ['E', 'CCC', 'backtest', 'OPEN', 'OPEN', true],
        ['E', 'FFF', 'backtest', 'OPEN', 'OPEN', true],
      ].sort(),
    );
    // README § 4.4 per trade: entry and exit (or the mark while open), USDT result on its margin.
    for (const x of trades) {
      expect(x.entry_at).toBeInstanceOf(Date);
      expect(
        x.status === 'OPEN' ? [x.exit_at, x.mark_at !== null] : [x.mark_at, x.exit_at !== null],
      ).toEqual([null, true]);
      expect(Number(x.result_usdt)).toBeCloseTo(
        (Number(x.margin_usdt) * Number(x.ret_pct)) / 100,
        2,
      );
    }
    const a = s.find((x) => x.strategy === 'A')!;
    expect(a.skips).toMatchObject({
      whole: { events: { NO_FUTURES_CONTRACT: 1, NO_REFERENCE: 1 }, filtered: 2, unknown: 0 },
      forward: { events: { NO_FUTURES_CONTRACT: 1, NO_REFERENCE: 1 } },
    });
    expect(a.open_positions).toBe(1);
    expect((a.data_through as Date).toISOString()).toBe('2026-12-10T10:40:00.000Z');
  });

  it('README § 6.3: running twice in a row gives identical stored results', async () => {
    await worker.tick({ full: true });
    const s1 = await strategyRows();
    const t1 = await tradeRows();
    const again = await worker.tick({ full: true });
    expect(again).toMatchObject({ replaced: [], memoMismatches: 0 });
    expect(await strategyRows()).toEqual(s1);
    expect(await tradeRows()).toEqual(t1);
    // Without changed inputs the next scheduled run does not even recompute.
    expect(await worker.tick()).toMatchObject({ unchanged: true, replaced: [] });
    expect(await strategyRows()).toEqual(s1);
  });

  it('README § 6.4: without the last closed candle of an OPEN trade only that minute changes', async () => {
    await worker.tick({ full: true });
    const before = await tradeRows();
    await ctx.db.query(
      `DELETE FROM lbank_futures_candle WHERE contract = 'CCCUSDT' AND open_time = $1`,
      ['2026-12-10T10:39:00Z'],
    );
    expect(await worker.tick({ full: true })).toMatchObject({ replaced: ['A', 'B', 'C', 'E'] });
    const after = await tradeRows();
    expect(after.length).toBe(before.length);
    for (const [i, b] of before.entries()) {
      const a = after[i]!;
      if (b.observation_id !== ids.E3) {
        expect(a).toEqual(b);
        continue;
      }
      expect([a.status, a.entry_at, a.entry_price]).toEqual([b.status, b.entry_at, b.entry_price]);
      expect((b.mark_at as Date).toISOString()).toBe('2026-12-10T10:40:00.000Z');
      expect((a.mark_at as Date).toISOString()).toBe('2026-12-10T10:39:00.000Z');
      expect(Number(a.missing_minutes)).toBe(Number(b.missing_minutes) + 1);
    }
    // Late data: the candle back, the next from-scratch run gives the first result again.
    await ctx.db.query(
      `INSERT INTO lbank_futures_candle (contract, open_time, price_type, open, high, low, close, qty, amount, fetched_at)
       VALUES ('CCCUSDT', '2026-12-10T10:39:00Z', 'MARKET', 0.996, 0.996996, 0.994005, 0.995, 10, 10, now())`,
    );
    await worker.tick({ full: true });
    expect(await tradeRows()).toEqual(before);
  });

  it('README § 6.5: one account from 1000 USDT, forward phase shown on its own', async () => {
    await worker.tick({ full: true });
    const v = await view.forward();
    if (v.unchanged) throw new Error('expected the whole view');
    expect(v).toMatchObject({
      paperOnly: true,
      reliable: false,
      banner: LAB_BANNER,
      capitalUsdt: 1000,
    });
    const byKey = Object.fromEntries(v.strategies.map((s) => [s.key, s]));
    for (const s of v.strategies) {
      expect(s.state).toBe('OK');
      expect(s.whole!.capitalUsdt).toBe(1000);
      expect(s.curve[0]).toEqual([E1, 1000]);
      expect(s.forward!.since).toBe(s.frozenAt);
      // Everything the account took is in the whole view; the forward view only what started after the freeze.
      expect(s.whole!.positions).toBe(s.trades.filter((x) => x.taken).length);
      expect(s.forward!.positions).toBe(
        s.trades.filter((x) => x.taken && x.phase === 'forward').length,
      );
    }
    // A's E1 trade closed before its freeze: the forward phase starts from it.
    const a = byKey.A!;
    const e1 = a.trades.find((x) => x.symbol === 'AAA')!;
    expect(a.forward!.capitalUsdt).toBeCloseTo(1000 + e1.resultUsdt!, 9);
    // Open positions, live: stop, targets, time left to the time exit (README § 5.2).
    expect(a.open).toHaveLength(1);
    const o = a.open[0]!;
    expect(o).toMatchObject({
      symbol: 'CCC',
      status: 'OPEN',
      currentAt: '2026-12-10T10:40:00.000Z',
      minutesSinceMark: 5,
    });
    expect(o.stop).toMatchObject({ kind: 'SL', pct: -5 });
    expect(o.targets.map((x) => [x.n, x.pct, x.filledAt])).toEqual([[1, 20, null]]);
    expect(Date.parse(o.timeExitAt) - Date.parse(o.entryAt)).toBe(4 * H);
    expect(o.timeLeftMs).toBe(Date.parse(o.timeExitAt) - NOW.getTime());
    expect(o.dataGapNow).toBe(false);
    // E (frozen 2026-12-10 15:38, after NOW): everything is backtest, nothing since its freeze yet.
    const e = byKey.E!;
    expect([e.hashVerified, e.frozenAt]).toEqual([false, '2026-12-10T15:38:33.076Z']);
    expect(v.strategies.filter((x) => !x.hashVerified).map((x) => x.key)).toEqual(['E']);
    expect(e.trades.every((x) => x.phase === 'backtest')).toBe(true);
    expect(e.forward!.positions).toBe(0);
    const fff = e.open.find((x) => x.symbol === 'FFF')!;
    // +11 % reached: past the +9 % break-even trigger, the stop sits at entry +0.3 %; the 24 % target is open.
    expect(fff.stop).toMatchObject({ pct: 0.3 });
    expect(fff.stop!.price).toBeCloseTo(fff.entryPrice * 1.003, 12);
    expect(fff.targets.map((x) => [x.n, x.pct, x.filledAt])).toEqual([[1, 24, null]]);
    // Its candles end on 8 Dec: a data gap now, never a filled minute.
    expect(fff.dataGapNow).toBe(true);
    // A client holding the current results gets a short answer.
    expect(await view.forward(v.sig)).toMatchObject({ unchanged: true, sig: v.sig });
  });
});

describe('Backtest Lab over HTTP (README § 2, § 5.1)', () => {
  let app: NestExpressApplication;
  let base: string;
  const cookies: Record<string, string> = {};

  async function call(path: string, headers: Record<string, string> = {}) {
    const res = await fetch(base + path, { headers });
    return { status: res.status, headers: res.headers, text: await res.text() };
  }

  beforeAll(async () => {
    const cfg = testConfig({ TELEGRAM_COMMANDS_ENABLED: 'false' });
    const mod = await Test.createTestingModule({ imports: [AppModule.forRoot(cfg)] }).compile();
    app = mod.createNestApplication<NestExpressApplication>({ logger: new RedactingLogger() });
    configureHttpApp(app, cfg);
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    await resetDb(app.get(DataSource));
    const users = app.get(UsersService);
    for (const role of ['owner', 'analyzer', 'reviewer'] as const) {
      await users.create(
        { username: role, role, password: `${role}-pass-123` },
        { temporary: false },
      );
      const res = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: role, password: `${role}-pass-123` }),
      });
      expect(res.status).toBe(200);
      cookies[role] = res.headers.get('set-cookie')!.split(';')[0]!;
    }
  });
  afterAll(async () => app?.close());

  it('serves the forward results to the owner and the analyzer, never to the reviewer or a token', async () => {
    const owner = await call('/api/lab/forward', { cookie: cookies.owner! });
    expect(owner.status).toBe(200);
    const body = JSON.parse(owner.text) as {
      data: {
        paperOnly: boolean;
        banner: string;
        strategies: Array<{ key: string; state: string; hashVerified: boolean }>;
      };
    };
    expect(body.data.paperOnly).toBe(true);
    expect(body.data.strategies.filter((s) => !s.hashVerified).map((s) => s.key)).toEqual(['E']);
    expect(body.data.banner).toBe(LAB_BANNER);
    expect(body.data.strategies.map((s) => [s.key, s.state])).toEqual([
      ['A', 'NOT_COMPUTED'],
      ['B', 'NOT_COMPUTED'],
      ['C', 'NOT_COMPUTED'],
      ['S', 'NOT_COMPUTED'],
      ['E', 'NOT_COMPUTED'],
    ]);
    expect((await call('/api/lab/forward', { cookie: cookies.analyzer! })).status).toBe(200);
    expect((await call('/api/lab/forward', { cookie: cookies.reviewer! })).status).toBe(403);
    expect((await call('/api/lab/forward')).status).toBe(401);
    // Not an API-token route (README § 0: nothing of the tab outside the panel sign-in).
    const bearer = await call('/api/lab/forward', { authorization: 'Bearer cpt_any-token' });
    expect([
      bearer.status,
      (JSON.parse(bearer.text) as { errors: Array<{ code: string }> }).errors[0]!.code,
    ]).toEqual([403, 'BEARER_NOT_ALLOWED']);
    expect((await call('/api/lab/forward?unless=not-hex', { cookie: cookies.owner! })).status).toBe(
      400,
    );
  });

  it('serves the Lab page with its own CSP for the same-origin frame, and nothing else of the folder', async () => {
    const page = await call('/api/lab/backtest/Backtest_Lab.html', { cookie: cookies.owner! });
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toMatch(/^text\/html/);
    expect(page.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    const csp = page.headers.get('content-security-policy')!;
    expect(csp).toMatch(/script-src 'sha256-[^']+'( 'sha256-[^']+'){5}; /);
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).toContain("connect-src 'self'");
    expect(page.text).toContain('<html');
    expect(page.text).not.toContain('fonts.googleapis.com');
    const data = await call('/api/lab/backtest/opt_v6.json', { cookie: cookies.analyzer! });
    expect(data.status).toBe(200);
    expect(data.headers.get('x-frame-options')).toBe('DENY');
    expect(() => JSON.parse(data.text) as unknown).not.toThrow();
    expect(
      (await call('/api/lab/backtest/opt_v6.json', { cookie: cookies.reviewer! })).status,
    ).toBe(403);
    expect((await call('/api/lab/backtest/opt_v6.json')).status).toBe(401);
    // The E add-on's saved report, which the page loads next to itself.
    expect((await call('/api/lab/backtest/opt_v6e.json', { cookie: cookies.owner! })).status).toBe(
      200,
    );
    for (const bad of [
      'README_FOR_DEVELOPER_EN.txt',
      'README_STRATEGY_E_EN.txt',
      '..%2Fengine%2Fsim.js',
      'strategies_4.json',
      'strategy_E.json',
    ]) {
      const r = await call(`/api/lab/backtest/${bad}`, { cookie: cookies.owner! });
      expect(r.status, bad).toBe(404);
    }
  });
});
