import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import type { AddressInfo } from 'node:net';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AppModule } from '../src/app.module.js';
import { RedactingLogger } from '../src/common/logging/redacting.logger.js';
import { configureHttpApp } from '../src/http-app.js';
import { UsersService } from '../src/modules/auth/users.service.js';
import { BackfillStoreService } from '../src/modules/lbank-backfill/backfill-store.service.js';
import { BackfillService } from '../src/modules/lbank-backfill/backfill.service.js';

import { resetDb, testConfig } from './utils/helpers.js';

/**
 * LBank backfill of the legacy signals (docs/lbank-backfill.md § 7): a backfilled observation seeded
 * straight into its own tables, read through the routes in the live shapes, with `pre` and the
 * reconstructed reference; never in the live list. All prices and symbols are synthetic.
 */

const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const START = Date.parse('2026-11-12T10:00:13.131Z');
const M0 = Math.floor(START / MIN) * MIN;
const END = START + 168 * 3_600_000;
const PAIR = 'syn_usdt';
const CONTRACT = 'SYNUSDT';

async function seed(db: DataSource): Promise<{ eventId: string; obsId: string }> {
  await db.query(
    `INSERT INTO provider (id, name, access_method, is_live)
     VALUES ('fixture', 'Synthetic fixture (test)', 'fixture', false) ON CONFLICT (id) DO NOTHING`,
  );
  const [b] = (await db.query(
    `INSERT INTO crawl_batch (provider_id, slot_time, is_live, started_at, finished_at, crawled_at,
                              status, collected, field_counts)
     VALUES ('fixture', '2026-11-12T10:00:00Z', false, now(), now(), now(), 'COMPLETE', 0, '{}')
     RETURNING id`,
  )) as Array<{ id: string }>;
  await db.query(
    `INSERT INTO forward_test_watchlist (provider_id, cmc_id, symbol, name, is_live, first_event_at, last_event_at)
     VALUES ('fixture', 990777, 'SYN', 'Synthetic', false, '2026-11-12T10:00:00Z', '2026-11-12T10:00:00Z')`,
  );
  const [ev] = (await db.query(
    `INSERT INTO forward_event
       (provider_id, cmc_id, detected_utc_date, star_count, detected_at, source_updated_at, source_batch_id,
        slot_time, is_live, snapshot_price_usd, symbol, name, pass_3d, pass_7d, pass_30d, lbank_pairs,
        ruleset_version, config_version, inputs_hash, scan_snapshot, deadline_168h, evaluation_end,
        effective_horizon_hours, rules_version, status)
     VALUES ('fixture', 990777, '2026-11-12', 2, '2026-11-12T10:00:00Z', '2026-11-12T10:00:00Z', $1,
             '2026-11-12T10:00:00Z', false, 1.5, 'SYN', 'Synthetic', 'YES', 'YES', 'NO', '[]',
             'test', 'test', 'synthetic', '{}', '2026-11-19T10:00:00Z', '2026-11-19T23:59:59.999Z',
             168, 'test', 'OPEN')
     RETURNING id`,
    [b!.id],
  )) as Array<{ id: string }>;
  const [o] = (await db.query(
    `INSERT INTO lbank_bf_observation
       (cohort, provider_id, forward_event_id, cmc_id, t0, start_method, start_uncertain, observation_start,
        observation_end, pair_symbol, quote_asset, mapping_status, spot_status, futures_status, eligibility,
        reference_status, reference_trade_id, reference_at, reference_price, reference_qty,
        highest_trade_id, highest_at, highest_price, highest_return_pct,
        lowest_trade_id, lowest_at, lowest_price, lowest_return_pct,
        extremes_order, extremes_proven, minutes_expected, minutes_present, minutes_traded, data_through,
        status, rules_version, built_at)
     VALUES ('legacy-2026-11', 'fixture', $1, 990777, '2026-11-12T10:00:00Z', 'SCAN_COMMIT', false, $2, $3,
             $4, 'usdt', 'OK', 'UNKNOWN', 'UNKNOWN', 'SPOT_UNKNOWN',
             'VERIFIED', 't1', $5, 1.0, 2, 't2', $6, 1.2, 20, 't3', $7, 0.9, -10,
             'LOW_FIRST', true, 10080, 10080, 9000, $8, 'FINAL', 'lbank-spot-obs-2-backfill', now())
     RETURNING id`,
    [
      ev!.id,
      iso(START),
      iso(END),
      PAIR,
      iso(START + 2_000),
      iso(START + 3_600_000),
      iso(START + 600_000),
      iso(Math.ceil(END / MIN) * MIN),
    ],
  )) as Array<{ id: string }>;
  await db.query(
    `INSERT INTO lbank_bf_futures_observation
       (observation_id, mapping_status, contract, status, flags, reconstructed_reference_price,
        reconstructed_reference_at, reconstructed_reference_method, highest_price, highest_minute_at,
        highest_return_pct, lowest_price, lowest_minute_at, lowest_return_pct, minute_order, range_status,
        minutes_expected, minutes_present, minutes_traded, candles_through, rules_version, built_at)
     VALUES ($1, 'OK', $2, 'CLOSED', '{FUTURES_LIST_AFTER_SIGNAL}', 0.95, $3, 'open_of_start_minute',
             1.3, $4, 36.84, 0.8, $5, -15.79, 'LOW_FIRST', 'COMPLETE', 3, 3, 3, $6,
             'lbank-futures-candle-backfill-1', now())`,
    [o!.id, CONTRACT, iso(M0), iso(M0 + 3 * MIN), iso(M0 + 2 * MIN), iso(M0 + 4 * MIN)],
  );
  // Candles: two minutes before the start minute, the start minute and three window minutes.
  for (const [pair, table, extra] of [
    [PAIR, 'lbank_bf_spot_candle', ''],
    [CONTRACT, 'lbank_bf_futures_candle', 'MARKET'],
  ] as const) {
    const minutes = [M0 - 2 * MIN, M0 - MIN, M0, M0 + MIN, M0 + 2 * MIN, M0 + 3 * MIN];
    for (const [k, m] of minutes.entries()) {
      const open = (0.95 + k * 0.01).toFixed(2);
      if (table === 'lbank_bf_spot_candle')
        await db.query(
          `INSERT INTO lbank_bf_spot_candle (pair_symbol, open_time, open, high, low, close, volume, fetched_at)
           VALUES ($1, $2, $3, 1.5, 0.5, $3, 5, now())`,
          [pair, iso(m), open],
        );
      else
        await db.query(
          `INSERT INTO lbank_bf_futures_candle (contract, open_time, price_type, open, high, low, close, qty, amount, fetched_at)
           VALUES ($1, $2, $4, $3, 1.5, 0.5, $3, 5, 5, now())`,
          [pair, iso(m), open, extra],
        );
    }
  }
  for (const table of ['lbank_bf_spot_series', 'lbank_bf_futures_series'])
    await db.query(
      `INSERT INTO ${table} (${table === 'lbank_bf_spot_series' ? 'pair_symbol' : 'contract'}, roles, from_minute,
                             until_minute, synced_until, done_at)
       VALUES ($1, '{legacy}', '2026-11-03T00:00:00Z', $2, $2, now())`,
      [table === 'lbank_bf_spot_series' ? PAIR : CONTRACT, iso(M0 + 4 * MIN)],
    );
  return { eventId: ev!.id, obsId: o!.id };
}

describe('LBank backfill over HTTP (docs/lbank-backfill.md § 7)', () => {
  let app: NestExpressApplication;
  let base: string;
  let cookie = '';
  let ids: { eventId: string; obsId: string };

  // Response bodies are read as loose JSON: the assertions below pin their shape.
  type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  async function get(path: string) {
    const res = await fetch(base + path, { headers: { cookie } });
    return { status: res.status, body: (await res.json()) as { data: Json; errors: unknown } };
  }

  beforeAll(async () => {
    const cfg = testConfig({ TELEGRAM_COMMANDS_ENABLED: 'false' });
    const mod = await Test.createTestingModule({ imports: [AppModule.forRoot(cfg)] }).compile();
    app = mod.createNestApplication<NestExpressApplication>({ logger: new RedactingLogger() });
    configureHttpApp(app, cfg);
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    const db = app.get(DataSource);
    await resetDb(db);
    await app
      .get(UsersService)
      .create(
        { username: 'analyzer', role: 'analyzer', password: 'analyzer-pass-123' },
        { temporary: false },
      );
    const res = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'analyzer', password: 'analyzer-pass-123' }),
    });
    expect(res.status).toBe(200);
    cookie = res.headers.get('set-cookie')!.split(';')[0]!;
    ids = await seed(db);
  });
  afterAll(async () => app?.close());

  it('lists the backfilled row in the live row shape, labelled, and never in the live list', async () => {
    const list = await get('/api/legacy-observations?limit=500');
    expect(list.status).toBe(200);
    expect(list.body.data.total).toBe(1);
    const r = list.body.data.rows[0];
    expect(r).toMatchObject({
      id: ids.obsId,
      eventId: ids.eventId,
      forwardEventId: ids.eventId,
      backfill: true,
      cohort: 'legacy-2026-11',
      label: 'LBank backfill (rebuilt after the fact)',
      status: 'FINAL',
      window: { start: iso(START), end: iso(END), source: 'SCAN_COMMIT' },
      reference: { status: 'VERIFIED', price: '1', at: iso(START + 2_000) },
      highest: { price: '1.2', pct: '20' },
      spotIndicative: null,
      publicationQuotes: null,
      rulesVersions: {
        spot: 'lbank-spot-obs-2-backfill',
        futures: 'lbank-futures-candle-backfill-1',
      },
    });
    expect(r.timeToHigh).toMatchObject({ status: 'AVAILABLE', ms: 3_600_000 });
    expect(r.futuresSampled).toMatchObject({
      method: 'CANDLE_BACKFILL',
      evidenceClass: 'CANDLE_BACKFILL',
      immediateEntry: false,
      quote: null,
      reference: null,
      status: 'CLOSED',
      contract: CONTRACT,
      flags: ['FUTURES_LIST_AFTER_SIGNAL'],
      reconstructedReference: { price: '0.95', at: iso(M0), method: 'open_of_start_minute' },
      highest: { price: '1.3', pct: '36.84', minuteAt: iso(M0 + 3 * MIN) },
    });
    expect(r.pathSig).toMatch(/^bf:/);
    expect(r.notAvailableForBackfill.fields).toContain('futuresSampled.quote');

    const live = await get('/api/observations');
    expect(live.status).toBe(200);
    expect(live.body.data.total).toBe(0);
  });

  it('finds a row by the old forward event id too, and filters by status', async () => {
    const one = await get(`/api/legacy-observations/${ids.eventId}`);
    expect(one.status).toBe(200);
    expect(one.body.data.id).toBe(ids.obsId);
    expect((await get('/api/legacy-observations?status=PARTIAL')).body.data.total).toBe(0);
    expect((await get('/api/legacy-observations?futures=CLOSED')).body.data.total).toBe(1);
    const sum = await get('/api/legacy-observations/summary');
    expect(sum.body.data).toEqual({ total: 1, spot: { FINAL: 1 }, futures: { CLOSED: 1 } });
    expect(
      (await get('/api/legacy-observations/00000000-0000-0000-0000-000000000000')).status,
    ).toBe(404);
  });

  it('serves the path shape with candles, the reconstructed reference and the 7 days before', async () => {
    const p = await get(`/api/legacy-observations/${ids.obsId}/path`);
    expect(p.status).toBe(200);
    const d = p.body.data;
    expect(d.window).toEqual({ start: iso(START), end: iso(END) });
    expect(d.reconstructedReference).toEqual({
      price: '0.95',
      at: iso(M0),
      method: 'open_of_start_minute',
    });
    expect(d.futures.method).toBe('CANDLE_BACKFILL');
    expect(d.futures.points).toEqual({ t: [], lag: [], p: [], src: '' });
    // Whole minutes after t = 0 only: the start minute's bar holds trades from before it.
    expect(d.futures.candles.m0).toBe(M0 + MIN);
    expect(d.futures.minuteRange.priceType).toBe('MARKET');
    // Extremes are minute-level (in minuteRange), never exact-time quote markers.
    expect(d.futures.highest).toBeNull();
    expect(d.spot.line.m0).toBe(M0);
    expect(d.pre.to).toBe(iso(M0));
    expect(Date.parse(d.pre.to) - Date.parse(d.pre.from)).toBe(7 * 86_400_000);
    expect(d.pre.spot.key).toBe(PAIR);
    expect(d.pre.spot.candles.kinds.endsWith('TT')).toBe(true);
    expect(d.pre.spot.candles.opens).toEqual(['0.95', '0.96']);
    expect(d.pre.spot.startMinute).toMatchObject({ at: iso(M0), open: '0.97' });
    expect(d.pre.futures.startMinute).toMatchObject({ at: iso(M0), open: '0.97' });
    expect(d.pre.spot.note).toBeNull();
  });

  it('archives finished series into immutable day archives without changing any served value', async () => {
    const db = app.get(DataSource);
    const before = await get(`/api/legacy-observations/${ids.obsId}/path`);
    const store = app.get(BackfillStoreService);
    const far = Date.now() + 60_000;
    const s = await store.archiveSeries('spot', PAIR, far, new Date());
    const f = await store.archiveSeries('futures', CONTRACT, far, new Date());
    expect(s).toMatchObject({ days: 1, deleted: 6, mismatched: [], finished: true });
    expect(f).toMatchObject({ days: 1, deleted: 6, mismatched: [], finished: true });
    const [left] = (await db.query(
      `SELECT (SELECT count(*) FROM lbank_bf_spot_candle)::int + (SELECT count(*) FROM lbank_bf_futures_candle)::int AS n`,
    )) as Array<{ n: number }>;
    expect(left!.n).toBe(0);
    const after = await get(`/api/legacy-observations/${ids.obsId}/path`);
    const strip = (d: Record<string, unknown>) => ({ ...d, now: null });
    expect(strip(after.body.data)).toEqual(strip(before.body.data));
    // Archiving again is a no-op; archives are never updated or deleted.
    expect(await store.archiveSeries('spot', PAIR, far, new Date())).toMatchObject({ days: 0 });
    await expect(db.query(`DELETE FROM lbank_bf_spot_candle_archive`)).rejects.toThrow(/immutable/);
    await expect(
      db.query(`UPDATE lbank_bf_futures_candle_archive SET bars = bars`),
    ).rejects.toThrow(/immutable/);
  });

  it('reports the run progress for the Data page: not started, then phase, pause and counts', async () => {
    const empty = await get('/api/legacy-observations/progress');
    expect(empty.status).toBe(200);
    expect(empty.body.data).toMatchObject({ started: false, phase: null, enabled: false });
    const db = app.get(DataSource);
    await db.query(
      `INSERT INTO lbank_bf_plan (cohort, from_minute, until_minute, phase, phase_at, notes, paused_reason, paused_at)
       VALUES ('legacy-2026-11', '2026-11-03T00:00:00Z', '2026-12-12T11:09:00Z', 'verify', now(),
               '{"legacyEvents": 2373}', 'lbank_spot: circuit open', now())`,
    );
    const p = (await get('/api/legacy-observations/progress')).body.data;
    expect(p).toMatchObject({
      started: true,
      phase: 'verify',
      pausedReason: 'lbank_spot: circuit open',
      spot: { total: 1, done: 1, unsupported: 0, failing: 0 },
      futures: { total: 1, done: 1, unsupported: 0, failing: 0 },
      events: { total: 2373, built: 1 },
      range: { from: '2026-11-03T00:00:00.000Z', until: '2026-12-12T11:09:00.000Z' },
    });
    // The previous test archived one day per venue.
    expect(p.archive.spot).toMatchObject({ days: 1, bars: 6 });
    expect(p.archive.futures).toMatchObject({ days: 1, bars: 6 });
    expect(p.archive.spot.compressedBytes).toBeGreaterThan(0);
    expect(p.storageBytes).toBeGreaterThan(0);
  });

  it('follows the present: archives only whole synced days, reopens a finished series when behind', async () => {
    const db = app.get(DataSource);
    const store = app.get(BackfillStoreService);
    const pair = 'flw_usdt';
    const put = async (t: string) =>
      db.query(
        `INSERT INTO lbank_bf_spot_candle (pair_symbol, open_time, open, high, low, close, volume, fetched_at)
         VALUES ($1, $2, 1, 1.5, 0.5, 1, 5, now())`,
        [pair, t],
      );
    for (const t of ['2026-12-20T23:58:00Z', '2026-12-20T23:59:00Z', '2026-12-21T00:00:00Z'])
      await put(t);
    const far = Date.now() + 60_000;
    // Synced through 21 Dec 00:01: only 20 Dec is a whole day; 21 Dec stays raw.
    expect(
      await store.archiveSeries('spot', pair, far, new Date(), Date.parse('2026-12-21T00:01:00Z')),
    ).toMatchObject({ days: 1, deleted: 2, mismatched: [] });
    // A late row of an already archived day is never re-archived (archives are immutable): it stays
    // raw, and readers merge both.
    await put('2026-12-20T23:57:00Z');
    expect(
      await store.archiveSeries('spot', pair, far, new Date(), Date.parse('2026-12-22T00:00:00Z')),
    ).toMatchObject({ days: 1, deleted: 1, mismatched: [] });
    const bars = await store.spotBars(
      pair,
      Date.parse('2026-12-20T00:00:00Z'),
      Date.parse('2026-12-22T00:00:00Z'),
    );
    expect(bars.map((b) => new Date(b.openMs).toISOString())).toEqual([
      '2026-12-20T23:57:00.000Z',
      '2026-12-20T23:58:00.000Z',
      '2026-12-20T23:59:00.000Z',
      '2026-12-21T00:00:00.000Z',
    ]);
    const [{ n }] = (await db.query(
      `SELECT count(*)::int AS n FROM lbank_bf_spot_candle WHERE pair_symbol = $1`,
      [pair],
    )) as [{ n: number }];
    expect(n).toBe(1);

    // A finished series LBANK_BACKFILL_FOLLOW_MINUTES (15) behind gets the last closed minute as
    // its new end and is downloaded again; an unsupported one is left alone.
    const svc = app.get(BackfillService) as unknown as {
      reopenForFollow(now: Date): Promise<void>;
      addCurrentSeries(now: Date): Promise<void>;
    };
    await db.query(
      `INSERT INTO lbank_bf_spot_series (pair_symbol, roles, from_minute, until_minute, synced_until, done_at, unsupported_at)
       VALUES ('gone_usdt', '{legacy}', '2026-11-03T00:00:00Z', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', now(), now())`,
    );
    const now = new Date('2026-12-12T15:00:20Z');
    await svc.reopenForFollow(now);
    const rows = (await db.query(
      `SELECT pair_symbol, until_minute, done_at FROM lbank_bf_spot_series ORDER BY pair_symbol`,
    )) as Array<{ pair_symbol: string; until_minute: Date; done_at: Date | null }>;
    const by = new Map(rows.map((r) => [r.pair_symbol, r]));
    expect(by.get(PAIR)!.done_at).toBeNull();
    // Exclusive end: at 15:00:20 the 14:59 bar is the last closed one.
    expect(by.get(PAIR)!.until_minute.toISOString()).toBe('2026-12-12T15:00:00.000Z');
    expect(by.get('gone_usdt')!.done_at).not.toBeNull();
    // Caught up within the lag: not reopened again.
    await db.query(
      `UPDATE lbank_bf_spot_series SET synced_until = until_minute, done_at = now() WHERE pair_symbol = $1`,
      [PAIR],
    );
    await svc.reopenForFollow(new Date('2026-12-12T15:10:20Z'));
    const [again] = (await db.query(
      `SELECT done_at FROM lbank_bf_spot_series WHERE pair_symbol = $1`,
      [PAIR],
    )) as Array<{ done_at: Date | null }>;
    expect(again!.done_at).not.toBeNull();
    // No current observation in this database: adding their series is a no-op (and valid SQL).
    await svc.addCurrentSeries(now);
    expect(
      (await db.query(`SELECT count(*)::int AS n FROM lbank_bf_spot_series`)) as Array<{
        n: number;
      }>,
    ).toEqual([{ n: 2 }]);
  });

  it('answers /api/observations/:id/pre only for a live observation', async () => {
    expect((await get(`/api/observations/${ids.obsId}/pre`)).status).toBe(404);
  });

  it('needs a session', async () => {
    const res = await fetch(`${base}/api/legacy-observations`);
    expect(res.status).toBe(401);
  });
});
