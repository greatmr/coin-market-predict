import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import type { AddressInfo } from 'node:net';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { AppModule } from '../src/app.module.js';
import { RedactingLogger } from '../src/common/logging/redacting.logger.js';
import { D } from '../src/common/utils/decimal.js';
import { slotOf } from '../src/common/utils/time.js';
import { APP_CONFIG, type AppConfig } from '../src/config/index.js';
import { M026MarketContext1793923200026 } from '../src/database/migrations/1793923200026-M026MarketContext.js';
import { configureHttpApp } from '../src/http-app.js';
import { AppStateService } from '../src/modules/app-state/app-state.service.js';
import { UsersService } from '../src/modules/auth/users.service.js';
import { CrawlBatch } from '../src/modules/ingestion/entities/crawl-batch.entity.js';
import { IngestionService } from '../src/modules/ingestion/ingestion.service.js';
import { ObservationIntakeService } from '../src/modules/lbank-observation/observation-intake.service.js';
import { ObservationReadService } from '../src/modules/lbank-observation/observation-read.service.js';
import { PricePathService } from '../src/modules/lbank-observation/price-path.service.js';
import { ResearchService } from '../src/modules/lbank-observation/research.service.js';
import {
  CONTEXT_PAGE_ROWS,
  ContextReadService,
} from '../src/modules/market-context/context-read.service.js';
import { evaluateSeries } from '../src/modules/market-context/context-rules.js';
import {
  CONTEXT_PARAMS,
  CONTEXT_PARAMS_VERSION,
  HOUR_MS,
} from '../src/modules/market-context/market-context.constants.js';
import { MarketContextService } from '../src/modules/market-context/market-context.service.js';
import { RetentionService, prunedUntilKey } from '../src/modules/pipeline/retention.service.js';
import { fixtureContextRow } from '../src/modules/sources/fixture/fixture.adapter.js';
import type { ContextFetch } from '../src/modules/sources/source.types.js';
import { CutoverService } from '../src/modules/star-events/cutover.service.js';
import type {
  TriggerBatch,
  TriggerRow,
} from '../src/modules/star-events/published-queue.service.js';

import { makeApp, resetDb, testConfig } from './utils/helpers.js';

/**
 * BTC / ETH market context (docs/market-context.md, ADR-0020) against PostgreSQL: the job (newest
 * hour live, backfill to the series start, failures recorded and retried), insert-only rows and
 * revisions, events evaluated once from earlier rows only, signals linked to the listing snapshots
 * stored at or before them, and the existing observation routes with their additive context. A
 * programmable stub replaces CMC; every value is SYNTHETIC.
 */

const P = 'fixture';
const t = (s: string) => new Date(s);
const CUTOVER = t('2030-01-02T00:00:00.000Z');
/** hh:02 of the job, with 09:00 the newest closed hour. */
const NOW = t('2030-01-03T10:02:15.000Z');
const START = Date.parse('2029-11-20T00:00:00.000Z');
const BTC_ID = 990101;
const ETH_ID = 990102;

/** SYNTHETIC context history from START, with per-hour close overrides and an outage switch. */
class StubContext {
  start = START;
  closes = new Map<number, string>();
  down = false;
  /** Hourly periods CMC lacks, [from, to): a page ending inside answers nothing at all. */
  hole: [number, number] | null = null;
  calls: Array<{ cmcId: number; interval: string; timeEnd: string }> = [];

  async contextHistory(
    cmcId: number,
    interval: '1h' | '1d',
    timeEnd: Date,
    now: Date,
  ): Promise<ContextFetch> {
    this.calls.push({ cmcId, interval, timeEnd: timeEnd.toISOString() });
    if (this.down) throw new Error('CMC website unavailable (synthetic outage)');
    const step = interval === '1h' ? HOUR_MS : 24 * HOUR_MS;
    const last = Math.floor((Math.min(timeEnd.getTime() + 1, now.getTime()) - step) / step) * step;
    const inHole = (x: number) =>
      interval === '1h' && this.hole !== null && x >= this.hole[0] && x < this.hole[1];
    const rows = [];
    for (let x = last; x > last - 400 * step && x >= this.start && !inHole(last); x -= step) {
      if (inHole(x)) continue;
      const r = fixtureContextRow(cmcId, x, step);
      const c = interval === '1h' ? this.closes.get(x) : undefined;
      rows.unshift(c ? { ...r, close: c } : r);
    }
    return {
      rows,
      skipped: 0,
      endpoint: 'stub:context',
      params: { cmcId: String(cmcId), interval, timeEnd: timeEnd.toISOString() },
      responseSha256: null,
      retrievedAt: now,
    };
  }
}

type App = Awaited<ReturnType<typeof makeApp>>['app'];

function useStub(app: App | NestExpressApplication, stub: StubContext, now: () => Date) {
  const svc = app.get(MarketContextService);
  Object.assign(svc as unknown as { source: unknown }, { source: stub });
  svc.clock = { now };
  return svc;
}

/** A BTC / ETH benchmark asset with listing snapshots collected at `hh:06` of each slot given. */
async function benchmarkSnapshots(db: DataSource, slots: string[]) {
  for (const [pid, sym, price] of [
    [String(BTC_ID), 'BTC', '50000'],
    [String(ETH_ID), 'ETH', '2500'],
  ] as const) {
    const [a] = (await db.query(
      `INSERT INTO asset (name, symbol, first_seen_at, last_seen_at, is_benchmark)
       VALUES ($1, $2, $3, $3, true) RETURNING id`,
      [`${sym} (synthetic)`, sym, t(slots[0]!)],
    )) as Array<{ id: string }>;
    for (const [k, slot] of slots.entries())
      await db.query(
        `INSERT INTO market_snapshot (asset_id, provider_id, provider_asset_id, slot_time, collected_at,
           observed_at, source_url, price, market_cap, market_cap_provenance, circulating_supply,
           supply_provenance, volume_rolling_24h, completeness, null_reasons)
         VALUES ($1, $2, $3, $4, $5, $6, 'fixture://listing', $7, $8, 'provider_reported', 1000,
           'provider_reported', $9, 1, '{}')`,
        [
          a!.id,
          P,
          pid,
          t(slot),
          new Date(t(slot).getTime() + 6 * 60_000),
          new Date(t(slot).getTime() + 5 * 60_000),
          new D(price).plus(k).toFixed(),
          new D(price).plus(k).times(1000).toFixed(),
          String(1_000_000 + k),
        ],
      );
  }
}

async function batch(db: DataSource, crawledAt: Date): Promise<TriggerBatch> {
  const repo = db.getRepository(CrawlBatch);
  const b = await repo.save(
    repo.create({
      providerId: P,
      slotTime: slotOf(crawledAt),
      isLive: false,
      startedAt: crawledAt,
      finishedAt: crawledAt,
      crawledAt,
      status: 'COMPLETE',
      statusReasons: [],
      listedTotal: 1,
      collected: 1,
      fieldCounts: {},
      missingRanks: [],
      duplicateRanks: [],
      errors: null,
      notes: [],
    }),
  );
  return {
    id: b.id,
    providerId: P,
    slotTime: b.slotTime,
    crawledAt,
    status: 'COMPLETE',
    isLive: false,
  };
}

/** Publishes one SYNTHETIC 1-star queue row crawled at `crawl` (window start = crawl + 6 min). */
async function signal(app: App | NestExpressApplication, crawl: string) {
  const db = app.get(DataSource);
  await app.get(CutoverService).set(P, CUTOVER, { now: t('2030-01-01T12:00:00Z'), setBy: 'test' });
  const at = t(crawl);
  const row: TriggerRow = {
    cmcId: 4242,
    stars: 1,
    inQueue: true,
    eligibilityStatus: 'ELIGIBLE',
    lbankStatus: 'VERIFIED',
    price: new D('1.002'),
    currentStatus: 'OK',
    sourceUpdatedAt: new Date(at.getTime() - 2 * 60_000),
    observedAt: at,
    identityUnique: true,
    symbol: 'CTXT',
    name: 'Context test (synthetic)',
    slug: 'ctxt',
    rank: 150,
    snapshotId: null,
    platformChain: null,
    platformAddress: null,
    capUsd: new D('100000000'),
    volume24hUsd: new D('20000000'),
    currentVmc: new D('0.2'),
    vmc3dAvg: new D('0.1'),
    vmc7dAvg: new D('0.1'),
    vmc14dAvg: new D('0.1'),
    vmc30dAvg: new D('0.1'),
    multiple3d: new D('2'),
    multiple7d: new D('1.2'),
    multiple30d: new D('1.2'),
    pass3d: 'YES',
    pass7d: 'NO',
    pass30d: 'NO',
    queueOrder: 1,
    weightedPassPoints: 60,
    scoreComplete: true,
    weightedStrength: new D('1.5'),
    rankingRulesetVersion: 'weighted_star_v1',
    lbankPairs: [
      {
        marketPair: 'CTXT/USDT',
        baseSymbol: 'CTXT',
        quoteSymbol: 'USDT',
        mapping: 'OK',
        trading: 'TRADING',
        tradingSource: 'listing',
        volumeUsd: '100000',
        lastUpdated: null,
        marketUrl: 'https://www.lbank.com/en-US/trade/ctxt_usdt/',
        evidence: ['synthetic'],
        decisionIds: [],
      },
    ],
    rulesetVersion: 'vmc-tier1-2',
    configVersion: 'test',
    inputsHash: 'test',
    scanSnapshot: { synthetic: true },
  };
  await app.get(ObservationIntakeService).intake(await batch(db, at), 'PUBLISHED', [row], CUTOVER, {
    now: new Date(at.getTime() + 5 * 60_000),
    pipelineRunId: null,
    clock: () => new Date(at.getTime() + 6 * 60_000),
  });
  const [o] = (await db.query(
    `SELECT id::text AS id, observation_start FROM lbank_observation ORDER BY t0 DESC LIMIT 1`,
  )) as Array<{ id: string; observation_start: Date }>;
  return o!;
}

const hoursBetween = (a: number, b: number) => (b - a) / HOUR_MS + 1;

describe('market context job and storage', () => {
  let app: App;
  let db: DataSource;
  let svc: MarketContextService;
  let now = NOW;
  const stub = new StubContext();

  beforeAll(async () => {
    ({ app, db } = await makeApp());
    svc = useStub(app, stub, () => now);
  });
  afterAll(async () => app.close());
  beforeEach(async () => {
    await resetDb(db);
    await app.get(IngestionService).ensureProvider();
    now = NOW;
    Object.assign(stub, { start: START, closes: new Map(), down: false, hole: null, calls: [] });
  });

  const count = async (sql: string, p: unknown[] = []) =>
    ((await db.query(sql, p)) as Array<{ n: number }>)[0]!.n;

  it('stores the newest closed hour as live, backfills to the series start, then stops asking', async () => {
    const r = await svc.tick({ backfill: 50 });
    if ('skipped' in r) throw new Error(r.skipped);
    const newest = Date.parse('2030-01-03T09:00:00Z');
    for (const s of ['BTC', 'ETH']) {
      expect(
        await count(
          `SELECT count(*)::int AS n FROM market_context_row WHERE symbol = $1 AND granularity = '1h' AND revision = 1`,
          [s],
        ),
      ).toBe(hoursBetween(START, newest));
      const live = (await db.query(
        `SELECT period_start FROM market_context_row WHERE symbol = $1 AND granularity = '1h' AND source = 'live'`,
        [s],
      )) as Array<{ period_start: Date }>;
      expect(live.map((x) => x.period_start.toISOString())).toEqual(['2030-01-03T09:00:00.000Z']);
      // The newest closed UTC day is live too (stored within a day of its close).
      const days = (await db.query(
        `SELECT period_start, source FROM market_context_row WHERE symbol = $1 AND granularity = '1d' ORDER BY period_start DESC LIMIT 2`,
        [s],
      )) as Array<{ period_start: Date; source: string }>;
      expect(days.map((d) => [d.period_start.toISOString().slice(0, 10), d.source])).toEqual([
        ['2030-01-02', 'live'],
        ['2030-01-01', 'backfill'],
      ]);
      expect(await svc.depthDone(s as 'BTC', '1h')).toBe(NOW.toISOString());
      expect(await svc.depthDone(s as 'BTC', '1d')).toBe(NOW.toISOString());
    }
    // Every request is recorded with its purpose; nothing failed.
    expect(
      await count(`SELECT count(*)::int AS n FROM market_context_fetch WHERE error IS NOT NULL`),
    ).toBe(0);
    expect(await count(`SELECT count(*)::int AS n FROM market_context_fetch`)).toBe(r.requests);
    // Up to date and backfilled: the hh:32 run sends nothing.
    stub.calls = [];
    now = new Date(NOW.getTime() + 30 * 60_000);
    const again = await svc.tick();
    expect(stub.calls).toEqual([]);
    expect(again).toMatchObject({ requests: 0, hoursEvaluated: 0, eventsStored: 0 });
  });

  it('steps over a hole in CMC history and stores exactly the rows around it', async () => {
    // CMC answers nothing for a page ending inside the hole, even when older hours exist.
    const from = Date.parse('2029-12-10T05:00:00Z');
    const to = Date.parse('2029-12-17T11:00:00Z');
    stub.hole = [from, to];
    const r = await svc.tick({ backfill: 60 });
    if ('skipped' in r) throw new Error(r.skipped);
    expect(r.failed).toBe(0);
    expect(r.emptyPages).toBeGreaterThan(0);
    const newest = Date.parse('2030-01-03T09:00:00Z');
    for (const s of ['BTC', 'ETH']) {
      const rows = (await db.query(
        `SELECT period_start FROM market_context_row WHERE symbol = $1 AND granularity = '1h' AND revision = 1 ORDER BY period_start`,
        [s],
      )) as Array<{ period_start: Date }>;
      const got = rows.map((x) => x.period_start.getTime());
      const want: number[] = [];
      for (let x = START; x <= newest; x += HOUR_MS) if (x < from || x >= to) want.push(x);
      expect(got).toEqual(want);
      expect(await svc.depthDone(s as 'BTC', '1h')).toBe(NOW.toISOString());
    }
    // The hole stays visible as a gap; nothing is asked again once depth is reached.
    const cov = await app.get(ContextReadService).coverage('BTC', '1h', NOW);
    expect(cov.gaps).toEqual([
      { from: new Date(from).toISOString(), to: new Date(to).toISOString() },
    ]);
    stub.calls = [];
    now = new Date(NOW.getTime() + 30 * 60_000);
    await svc.tick();
    expect(stub.calls).toEqual([]);
  });

  it('evaluates each hour once from earlier rows only; later data never recomputes an event', async () => {
    await svc.tick({ backfill: 50 });
    const rows = await count(
      `SELECT count(*)::int AS n FROM market_context_row WHERE symbol = 'BTC' AND granularity = '1h' AND revision = 1`,
    );
    expect(
      await count(
        `SELECT count(*)::int AS n FROM market_context_eval WHERE symbol = 'BTC' AND params_version = $1`,
        [CONTEXT_PARAMS_VERSION],
      ),
    ).toBe(rows);
    const events = (await db.query(
      `SELECT id, period_start, ratio::text AS ratio, windows, first_seen_at, source FROM market_context_event
        WHERE symbol = 'BTC' AND type = 'VOLUME_HIGH' ORDER BY period_start DESC LIMIT 1`,
    )) as Array<{
      id: string;
      period_start: Date;
      ratio: string;
      windows: Array<{ days: number; medianRatio: string | null }>;
      first_seen_at: Date;
      source: string;
    }>;
    const ev = events[0]!;
    expect(ev.first_seen_at.toISOString()).toBe(NOW.toISOString());
    // Recompute that hour from the rows strictly before it (and the row itself): same medians.
    const h = ev.period_start.getTime();
    const pts = await svc.points('BTC', '1h', new Date(h - 31 * 24 * HOUR_MS), new Date(h));
    const [e] = evaluateSeries(pts, [h], {
      step: HOUR_MS,
      windowsDays: CONTEXT_PARAMS.windowsDays,
      levels: CONTEXT_PARAMS.volumeLevels,
      horizons: CONTEXT_PARAMS.priceHorizonsHours,
    });
    for (const [k, w] of e!.windows.entries())
      expect(w.medianRatio?.toDecimalPlaces(30).toFixed() ?? null).toBe(ev.windows[k]!.medianRatio);
    // A later revision of an earlier hour changes no stored event or evaluation.
    const before = await db.query(`SELECT * FROM market_context_event ORDER BY id`);
    stub.closes.set(h - 2 * HOUR_MS, '1');
    now = new Date(NOW.getTime() + HOUR_MS);
    const r = await svc.tick({ revisions: true });
    expect('skipped' in r ? 0 : r.revisions).toBeGreaterThan(0);
    const after = (await db.query(`SELECT * FROM market_context_event ORDER BY id`)) as unknown[];
    expect(after.slice(0, before.length)).toEqual(before);
  });

  it('keeps a changed value as a new backfill revision; rows are insert-only', async () => {
    await svc.tick({ backfill: 50 });
    const h = Date.parse('2030-01-02T05:00:00Z');
    const [orig] = (await db.query(
      `SELECT id, close::text AS close FROM market_context_row WHERE symbol = 'BTC' AND granularity = '1h' AND period_start = $1`,
      [new Date(h)],
    )) as Array<{ id: string; close: string }>;
    stub.closes.set(h, '12345.6789');
    now = new Date(NOW.getTime() + HOUR_MS);
    await svc.tick({ revisions: true });
    const revs = (await db.query(
      `SELECT revision, source, close::text AS close, revised_at FROM market_context_row
        WHERE symbol = 'BTC' AND granularity = '1h' AND period_start = $1 ORDER BY revision`,
      [new Date(h)],
    )) as Array<{ revision: number; source: string; close: string; revised_at: Date | null }>;
    expect(revs.map((r) => [r.revision, r.source, r.close])).toEqual([
      [1, 'backfill', orig!.close],
      [2, 'backfill', '12345.6789'],
    ]);
    expect(revs[1]!.revised_at!.toISOString()).toBe(now.toISOString());
    // The same value again is no new revision.
    now = new Date(now.getTime() + HOUR_MS);
    await svc.tick({ revisions: true });
    expect(
      await count(
        `SELECT count(*)::int AS n FROM market_context_row WHERE symbol = 'BTC' AND granularity = '1h' AND period_start = $1`,
        [new Date(h)],
      ),
    ).toBe(2);
    // The path serves the first stored values, the revision on the side.
    const path = (await app
      .get(ContextReadService)
      .path('ctx-btc', 'BTC', { interval: '1h', since: new Date(h) }, now)) as {
      series: { t: string[]; price: string[] };
      revisions: Array<{ t: string; revision: number; price: string }>;
    };
    expect(path.series.t[0]).toBe('2030-01-02T05:00:00.000Z');
    expect(path.series.price[0]).toBe(new D(orig!.close).toFixed());
    expect(path.revisions).toMatchObject([
      { t: '2030-01-02T05:00:00.000Z', revision: 2, price: '12345.6789' },
    ]);
    // Insert-only, and a revision can never be live.
    await expect(
      db.query(`UPDATE market_context_row SET close = 1 WHERE id = $1`, [orig!.id]),
    ).rejects.toThrow(/insert-only/);
    await expect(
      db.query(`DELETE FROM market_context_row WHERE id = $1`, [orig!.id]),
    ).rejects.toThrow(/insert-only/);
    await expect(db.query(`DELETE FROM market_context_event`)).rejects.toThrow(/insert-only/);
    await expect(
      db.query(
        `INSERT INTO market_context_row (provider_id, symbol, granularity, period_start, period_end, revision, source,
           observed_at, revised_at, fetch_id, xid)
         SELECT provider_id, symbol, granularity, period_start, period_end, 3, 'live', observed_at, now(), fetch_id, 0
           FROM market_context_row WHERE id = $1`,
        [orig!.id],
      ),
    ).rejects.toThrow(/market_context_row_revision/);
  });

  it('records a failed request, shows it in coverage, and the next run retries it', async () => {
    await svc.tick({ backfill: 50 });
    stub.down = true;
    now = new Date(NOW.getTime() + HOUR_MS); // 11:02: hour 10:00 closed
    const r = await svc.tick();
    // BTC and ETH hourly; the 2030-01-02 day is still up to date, so no daily request.
    expect(r).toMatchObject({ requests: 2, failed: 2 });
    const read = app.get(ContextReadService);
    const cov = await read.coverage('BTC', '1h', now);
    expect(cov.lastError?.message).toMatch(/synthetic outage/);
    expect(cov.lastTs).toBe('2030-01-03T09:00:00.000Z');
    expect(cov.stale).toBe(false);
    // Two intervals without a new hour: stale.
    expect((await read.coverage('BTC', '1h', new Date(NOW.getTime() + 2 * HOUR_MS))).stale).toBe(
      true,
    );
    stub.down = false;
    now = new Date(NOW.getTime() + HOUR_MS + 30 * 60_000); // the hh:32 retry
    await svc.tick();
    const [x] = (await db.query(
      `SELECT source FROM market_context_row WHERE symbol = 'BTC' AND granularity = '1h' AND period_start = '2030-01-03T10:00:00Z'`,
    )) as Array<{ source: string }>;
    expect(x?.source).toBe('live');
    expect((await read.coverage('BTC', '1h', now)).lastSuccessAt).toBe(now.toISOString());
  });

  it('links a signal to the listing snapshots stored at or before it, never a later one', async () => {
    await benchmarkSnapshots(db, [
      '2030-01-03T09:00:00Z',
      '2030-01-03T10:00:00Z',
      '2030-01-03T11:00:00Z',
    ]);
    await svc.tick({ backfill: 50 });
    const o = await signal(app, '2030-01-03T10:07:00Z');
    expect(o.observation_start.toISOString()).toBe('2030-01-03T10:13:00.000Z');
    // Linked only once the signal time has passed.
    expect(await svc.linkSignals(new Date('2030-01-03T10:12:00Z'))).toBe(0);
    expect(await svc.linkSignals(new Date('2030-01-03T10:40:00Z'))).toBe(1);
    expect(await svc.linkSignals(new Date('2030-01-03T11:40:00Z'))).toBe(0);
    const at = (
      await app
        .get(ContextReadService)
        .atSignals([{ id: o.id, signalAt: o.observation_start.toISOString() }])
    ).get(o.id)!;
    // 10:00 slot, collected 10:06 ≤ 10:13; the 11:00 slot (collected 11:06) is never used.
    expect(at.btcAtSignal).toMatchObject({
      recordedAt: '2030-01-03T10:06:00.000Z',
      price: '50001',
      source: 'live',
    });
    expect(at.ethAtSignal).toMatchObject({ recordedAt: '2030-01-03T10:06:00.000Z', price: '2501' });
    // Context active then: hours evaluated by 10:02 (≤ 10:13), the newest being 09:00.
    const ctx = at.contextAtSignal as Record<string, { asOfTs: string; source: string }>;
    expect(ctx.BTC).toMatchObject({ asOfTs: '2030-01-03T09:00:00.000Z', source: 'live' });
    // An observation older than every evaluation sees only backfill context.
    const early = (
      await app
        .get(ContextReadService)
        .atSignals([{ id: o.id, signalAt: '2030-01-02T03:30:00.000Z' }])
    ).get(o.id)!;
    expect(
      (early.contextAtSignal as Record<string, { source: string; asOfTs: string }>).ETH,
    ).toMatchObject({
      source: 'backfill',
      asOfTs: '2030-01-02T02:00:00.000Z',
    });
    // BTC / ETH listing snapshots are kept forever.
    await expect(
      db.query(`DELETE FROM market_snapshot WHERE provider_asset_id = $1`, [String(BTC_ID)]),
    ).rejects.toThrow(/kept forever/);
  });

  it('keeps BTC / ETH listing snapshots forever: retention skips them, a direct delete is refused', async () => {
    await benchmarkSnapshots(db, ['2029-12-01T10:00:00Z', '2029-12-01T11:00:00Z']);
    const cfg = app.get<AppConfig>(APP_CONFIG);
    const before = cfg.RETENTION_SNAPSHOT_DAYS;
    await app.get(AppStateService).set(prunedUntilKey(P), NOW.toISOString());
    Object.assign(cfg, { RETENTION_SNAPSHOT_DAYS: 1 });
    try {
      const rep = await app.get(RetentionService).apply(P, NOW);
      expect(rep.deletedSnapshots).toBe(0);
    } finally {
      Object.assign(cfg, { RETENTION_SNAPSHOT_DAYS: before });
    }
    expect(await count(`SELECT count(*)::int AS n FROM market_snapshot`)).toBe(4);
    await expect(db.query(`DELETE FROM market_snapshot`)).rejects.toThrow(/kept forever/);
  });

  it('pages a long path: at most CONTEXT_PAGE_ROWS periods, nextSince continues without overlap', async () => {
    stub.start = Date.parse('2029-05-01T00:00:00Z'); // ≈ 5,900 hours: several pages
    const r = await svc.tick({ backfill: 100 });
    if ('skipped' in r) throw new Error(r.skipped);
    const read = app.get(ContextReadService);
    const total = await count(
      `SELECT count(*)::int AS n FROM market_context_row WHERE symbol = 'BTC' AND granularity = '1h' AND revision = 1`,
    );
    expect(total).toBeGreaterThan(CONTEXT_PAGE_ROWS);
    const pages = [];
    let since: Date | undefined;
    for (;;) {
      const p = await read.path('ctx-btc', 'BTC', { interval: '1h', since }, NOW);
      if ('unchanged' in p) throw new Error('unexpected');
      pages.push(p);
      expect(p.series.t.length).toBeLessThanOrEqual(CONTEXT_PAGE_ROWS);
      if (!p.page.hasMore) break;
      expect(p.series.t).toHaveLength(CONTEXT_PAGE_ROWS);
      since = new Date(p.page.nextSince!);
      expect(since.getTime()).toBe(Date.parse(p.series.t.at(-1)!) + HOUR_MS);
    }
    expect(pages.length).toBe(Math.ceil(total / CONTEXT_PAGE_ROWS));
    const all = pages.flatMap((p) => p.series.t);
    expect(all.length).toBe(total);
    expect(new Set(all).size).toBe(total);
    // Events stay inside their page; together they are every stored event once.
    for (const p of pages)
      for (const e of p.events) {
        expect(e.ts >= p.series.t[0]!).toBe(true);
        if (p.page.nextSince) expect(e.ts < p.page.nextSince).toBe(true);
      }
    const evTotal = await count(
      `SELECT count(*)::int AS n FROM market_context_event WHERE symbol = 'BTC'`,
    );
    expect(pages.reduce((n, p) => n + p.events.length, 0)).toBe(evTotal);
  });

  it('refuses parameters changed without a new version', async () => {
    await svc.ensureParams(NOW);
    await expect(db.query(`UPDATE market_context_params SET params = '{}'`)).rejects.toThrow(
      /insert-only/,
    );
  });

  it('migrates M026 down and up again (inside a rolled-back transaction)', async () => {
    const qr = db.createQueryRunner();
    await qr.startTransaction();
    try {
      const m = new M026MarketContext1793923200026();
      await m.down(qr);
      expect(
        (
          (await qr.query(`SELECT to_regclass('market_context_row') AS r`)) as Array<{
            r: string | null;
          }>
        )[0]!.r,
      ).toBeNull();
      await m.up(qr);
      expect(
        (
          (await qr.query(`SELECT to_regclass('market_context_row') AS r`)) as Array<{
            r: string | null;
          }>
        )[0]!.r,
      ).toBe('market_context_row');
    } finally {
      await qr.rollbackTransaction();
      await qr.release();
    }
  });
});

describe('market context on the existing observation routes', () => {
  let app: NestExpressApplication;
  let db: DataSource;
  let base: string;
  let cookie: string;
  let token: string;
  let obsId: string;
  let now = NOW;
  const stub = new StubContext();
  const LAB = 'http://localhost:8765';
  const bearer = () => ({
    authorization: `Bearer ${token}`,
    origin: LAB,
    'x-forwarded-for': '203.0.113.90',
    'x-forwarded-proto': 'https',
  });

  async function call(path: string, headers: Record<string, string> = { cookie }) {
    const res = await fetch(base + path, { headers });
    const text = await res.text();
    return {
      status: res.status,
      headers: res.headers,
      // Response bodies are checked field by field; a loose type keeps the assertions short.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      json: text ? (JSON.parse(text) as Record<string, any>) : null,
    };
  }

  beforeAll(async () => {
    const cfg = testConfig({
      TRUST_PROXY: 'loopback, uniquelocal',
      API_TOKEN_CORS_ORIGINS: LAB,
      TELEGRAM_COMMANDS_ENABLED: 'false',
    });
    const mod = await Test.createTestingModule({ imports: [AppModule.forRoot(cfg)] }).compile();
    app = mod.createNestApplication<NestExpressApplication>({ logger: new RedactingLogger() });
    configureHttpApp(app, cfg);
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    db = app.get(DataSource);
    await resetDb(db);
    await app.get(IngestionService).ensureProvider();
    await app
      .get(UsersService)
      .create(
        { username: 'boss', role: 'owner', password: 'owner-pass-123' },
        { temporary: false },
      );
    const login = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'boss', password: 'owner-pass-123' }),
    });
    cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const tok = await fetch(`${base}/api/auth/tokens`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ name: 'lab' }),
    });
    token = ((await tok.json()) as { data: { token: string } }).data.token;
    const svc = useStub(app, stub, () => now);
    await benchmarkSnapshots(db, ['2030-01-03T09:00:00Z', '2030-01-03T10:00:00Z']);
    await svc.tick({ backfill: 50 });
    obsId = (await signal(app, '2030-01-03T10:07:00Z')).id;
  });
  afterAll(async () => app?.close());

  it('keeps the default list as before, adding only the signal-time fields', async () => {
    const r = await call('/api/observations?limit=10');
    expect(r.status).toBe(200);
    const rows = r.json!.data.rows as Array<Record<string, unknown>>;
    expect(rows.map((x) => x.id)).toEqual([obsId]);
    const plain = await app.get(ObservationReadService).list({ limit: 10 });
    const sigs = await app.get(PricePathService).signatures([obsId]);
    const { btcAtSignal, ethAtSignal, contextAtSignal, ...rest } = rows[0]!;
    expect(rest).toEqual(
      JSON.parse(JSON.stringify({ ...plain.rows[0], pathSig: sigs.get(obsId) })),
    );
    expect(r.json!.data.total).toBe(1);
    expect(btcAtSignal).toMatchObject({ recordedAt: '2030-01-03T10:06:00.000Z', source: 'live' });
    expect(ethAtSignal).toMatchObject({ source: 'live' });
    expect(contextAtSignal).toHaveProperty('BTC.source', 'live');
  });

  it('lists the two context series only with ?kind=market_context', async () => {
    const r = await call('/api/observations?kind=market_context', bearer());
    expect(r.status).toBe(200);
    expect(r.json!.data.total).toBe(2);
    expect(r.json!.data.rows.map((x: { id: string; kind: string }) => [x.id, x.kind])).toEqual([
      ['ctx-btc', 'market_context'],
      ['ctx-eth', 'market_context'],
    ]);
    expect(r.headers.get('x-ratelimit-limit')).not.toBeNull();
    expect((await call('/api/observations?kind=other')).status).toBe(400);
  });

  it('serves ctx paths with strings, coverage, unless, since and the table view', async () => {
    const r = await call('/api/observations/ctx-btc/path', bearer());
    expect(r.status).toBe(200);
    const p = r.json!.data;
    expect(p).toMatchObject({
      id: 'ctx-btc',
      kind: 'market_context',
      symbol: 'BTC',
      interval: '1h',
    });
    const n = hoursBetween(START, Date.parse('2030-01-03T09:00:00Z'));
    for (const k of ['t', 'price', 'volume24h', 'marketCap', 'supply', 'source', 'observedAt'])
      expect(p.series[k]).toHaveLength(n);
    expect(typeof p.series.price[0]).toBe('string');
    expect(p.series.source.at(-1)).toBe('live');
    expect(p.coverage).toMatchObject({ rows: n, gaps: [], lastTs: '2030-01-03T09:00:00.000Z' });
    expect(p.events.length).toBeGreaterThan(0);
    expect(p.events[0]).toHaveProperty('parameterVersion', CONTEXT_PARAMS_VERSION);
    expect(p.listing.price).toEqual(['50000', '50001']);
    const same = await call(`/api/observations/ctx-btc/path?unless=${p.sig}`, bearer());
    expect(same.json!.data).toEqual({ id: 'ctx-btc', sig: p.sig, unchanged: true });
    const tail = await call('/api/observations/ctx-btc/path?since=2030-01-03T00:00:00Z', bearer());
    expect(tail.json!.data.series.t).toHaveLength(10);
    const ms = await call(
      `/api/observations/ctx-btc/path?since=${Date.parse('2030-01-03T00:00:00Z')}`,
      bearer(),
    );
    expect(ms.json!.data.series.t).toHaveLength(10);
    const daily = await call('/api/observations/ctx-eth/path?interval=1d', bearer());
    expect(daily.json!.data.series.t.at(-1)).toBe('2030-01-02T00:00:00.000Z');
    const table = await call(
      '/api/observations/ctx-btc/path?view=table&windows=3,7&levels=1.1,3&limit=5',
    );
    expect(table.json!.data.rows).toHaveLength(5);
    expect(table.json!.data.rows[0]).toMatchObject({ t: '2030-01-03T09:00:00.000Z' });
    expect(table.json!.data.rows[0].windows.map((w: { days: number }) => w.days)).toEqual([3, 7]);
    expect((await call('/api/observations/ctx-xyz/path')).status).toBe(400);
  });

  it('leaves an observation path exactly as before', async () => {
    const r = await call(`/api/observations/${obsId}/path`);
    const direct = await app.get(PricePathService).path(obsId, new Date());
    const { now: a, ...ra } = r.json!.data;
    const { now: b, ...rb } = JSON.parse(JSON.stringify(direct)) as Record<string, unknown>;
    expect(a && b).toBeTruthy();
    expect(ra).toEqual(rb);
  });

  it('adds a context block to /version, keeping every existing field', async () => {
    const r = await call('/api/observations/version', bearer());
    const plain = JSON.parse(JSON.stringify(await app.get(ObservationReadService).version()));
    const { context, signals, ...rest } = r.json!.data;
    expect(Object.keys(rest).sort()).toEqual(Object.keys(plain).sort());
    // the open-signal token (ADR-0021) is the other addition
    expect(signals).toHaveProperty('token');
    expect(context['ctx-btc']).toMatchObject({ lastTs: '2030-01-03T09:00:00.000Z' });
  });

  it('/changes: unchanged without kinds; with kinds, each new context row once, no gaps', async () => {
    const start = await call('/api/observations/changes', bearer());
    const plain = await call(
      `/api/observations/changes?since=${start.json!.data.nextCursor}`,
      bearer(),
    );
    expect(plain.json!.data).not.toHaveProperty('context');
    expect(plain.json!.data).toEqual(
      JSON.parse(
        JSON.stringify(await app.get(ResearchService).changes(start.json!.data.nextCursor, 500)),
      ),
    );
    let cursor = start.json!.data.nextCursor as string;
    const seen: string[] = [];
    for (const hour of [1, 2]) {
      now = new Date(NOW.getTime() + hour * HOUR_MS);
      await app.get(MarketContextService).tick();
      const r = await call(
        `/api/observations/changes?since=${cursor}&kinds=market_context`,
        bearer(),
      );
      expect(r.status).toBe(200);
      for (const item of r.json!.data.context as Array<{
        id: string;
        reload: boolean;
        rows: Record<string, { t: string[]; revision: number[] }>;
      }>) {
        expect(item.reload).toBe(false);
        for (const [i, rows] of Object.entries(item.rows))
          rows.t.forEach((x, k) => seen.push(`${item.id}|${i}|${x}|${rows.revision[k]}`));
      }
      cursor = r.json!.data.nextCursor;
    }
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.sort()).toEqual(
      [
        'ctx-btc|1h|2030-01-03T10:00:00.000Z|1',
        'ctx-btc|1h|2030-01-03T11:00:00.000Z|1',
        'ctx-eth|1h|2030-01-03T10:00:00.000Z|1',
        'ctx-eth|1h|2030-01-03T11:00:00.000Z|1',
      ].sort(),
    );
    const quiet = await call(
      `/api/observations/changes?since=${cursor}&kinds=market_context`,
      bearer(),
    );
    expect(quiet.json!.data.context).toEqual([]);
  });

  it('refuses writes on the context like on every Bearer route', async () => {
    const r = await fetch(`${base}/api/observations/ctx-btc/path`, {
      method: 'POST',
      headers: bearer(),
    });
    expect([403, 404]).toContain(r.status);
  });
});
