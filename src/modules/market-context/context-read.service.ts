import { Inject, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';

import { D, type DValue, sha256 } from '../../common/utils/decimal.js';

import { APP_CONFIG, type AppConfig } from '../../config/index.js';

import { AppStateService } from '../app-state/app-state.service.js';
import { BENCHMARK_IDS } from '../sources/benchmarks.js';

import { type ContextPoint, type Episode, episodesOf, evaluateSeries } from './context-rules.js';
import {
  CONTEXT_KIND,
  CONTEXT_PARAMS,
  CONTEXT_PARAMS_VERSION,
  CONTEXT_SYMBOLS,
  type ContextId,
  type ContextInterval,
  type ContextSymbol,
  DAY_MS,
  HOUR_MS,
  contextIdOf,
  stepOf,
} from './market-context.constants.js';

/** Rows of one series a `/changes` answer carries before it says "reload the path" instead. */
export const CONTEXT_CHANGES_MAX_ROWS = 5000;
/** Lookback for episodes that started before the first event served. */
const EPISODE_LOOKBACK_MS = 30 * DAY_MS;
/**
 * Periods one path or events answer covers at most (≈ 83 days of hours; a full-depth hourly path
 * is ≈ 130 MB unpaged). The answer's `page.nextSince` continues from the next period.
 */
export const CONTEXT_PAGE_ROWS = 2000;

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const num = (v: string | null) => (v === null ? null : new D(v).toFixed());
const out = (v: DValue | null) => (v === null ? null : v.toDecimalPlaces(30).toFixed());

export interface ContextCoverage {
  firstTs: string | null;
  lastTs: string | null;
  rows: number;
  gaps: Array<{ from: string; to: string }>;
  lastSuccessAt: string | null;
  lastError: { at: string; message: string } | null;
  rowsAdded24h: number;
  /** The newest period ended more than two intervals ago (or nothing is stored). */
  stale: boolean;
  backfill: { oldestTs: string | null; depthReachedAt: string | null };
}

export interface ContextEventView {
  id: string;
  symbol: ContextSymbol;
  type: string;
  ts: string;
  firstSeenAt: string;
  source: string;
  backfilled: boolean;
  parameterVersion: string;
  price: string | null;
  volume24h: string | null;
  marketCap: string | null;
  ratio: string | null;
  priceChange1h: string | null;
  priceChange6h: string | null;
  priceChange24h: string | null;
  windows: Array<{
    baselineWindowDays: number;
    baselineMedianRatio: string | null;
    multiple: string | null;
    levels: string[];
    rows: number;
    live: number;
    backfill: number;
    missing: number;
    naReason: string | null;
  }>;
  hits: Record<string, string[]>;
}

export interface ContextEpisodeView {
  symbol: ContextSymbol;
  type: string;
  startTs: string;
  lastTs: string;
  /** Exclusive end; null while it still runs. */
  endTs: string | null;
  durationHours: number;
  peakMultiple: string | null;
  /** PRICE_DROP: the lowest change; PRICE_PUMP: the highest; VOLUME_HIGH: null (see min / max). */
  peakPriceChange: string | null;
  minPriceChange: string | null;
  maxPriceChange: string | null;
}

interface EventRow {
  id: string;
  symbol: ContextSymbol;
  type: string;
  period_start: Date;
  first_seen_at: Date;
  source: string;
  params_version: string;
  price: string | null;
  volume_24h: string | null;
  market_cap: string | null;
  ratio: string | null;
  change_1h: string | null;
  change_6h: string | null;
  change_24h: string | null;
  windows: Array<Record<string, unknown>>;
  hits: Record<string, string[]>;
}

const EVENT_COLS = `id::text AS id, symbol, type, period_start, first_seen_at, source, params_version,
  price::text AS price, volume_24h::text AS volume_24h, market_cap::text AS market_cap,
  ratio::text AS ratio, change_1h::text AS change_1h, change_6h::text AS change_6h,
  change_24h::text AS change_24h, windows, hits`;

function eventView(e: EventRow): ContextEventView {
  return {
    id: e.id,
    symbol: e.symbol,
    type: e.type,
    ts: e.period_start.toISOString(),
    firstSeenAt: e.first_seen_at.toISOString(),
    source: e.source,
    backfilled: e.source === 'backfill',
    parameterVersion: e.params_version,
    price: num(e.price),
    volume24h: num(e.volume_24h),
    marketCap: num(e.market_cap),
    ratio: num(e.ratio),
    priceChange1h: num(e.change_1h),
    priceChange6h: num(e.change_6h),
    priceChange24h: num(e.change_24h),
    windows: e.windows.map((w) => ({
      baselineWindowDays: Number(w.days),
      baselineMedianRatio: (w.medianRatio as string | null) ?? null,
      multiple: (w.multiple as string | null) ?? null,
      levels: (w.levels as string[]) ?? [],
      rows: Number(w.rows),
      live: Number(w.live),
      backfill: Number(w.backfill),
      missing: Number(w.missing),
      naReason: (w.naReason as string | null) ?? null,
    })),
    hits: e.hits,
  };
}

function episodeInputs(events: EventRow[]) {
  return events.map((e) => {
    const ms = e.windows.map((w) => w.multiple).filter((x): x is string => typeof x === 'string');
    const cs = [e.change_1h, e.change_6h, e.change_24h].filter((x): x is string => x !== null);
    const ds = cs.map((c) => new D(c));
    return {
      t: e.period_start.getTime(),
      maxMultiple: ms.length ? ms.map((m) => new D(m)).reduce((a, b) => (b.gt(a) ? b : a)) : null,
      minChange: ds.length ? ds.reduce((a, b) => (b.lt(a) ? b : a)) : null,
      maxChange: ds.length ? ds.reduce((a, b) => (b.gt(a) ? b : a)) : null,
    };
  });
}

function episodeView(symbol: ContextSymbol, type: string, ep: Episode): ContextEpisodeView {
  return {
    symbol,
    type,
    startTs: new Date(ep.startT).toISOString(),
    lastTs: new Date(ep.lastT).toISOString(),
    endTs: ep.endT === null ? null : new Date(ep.endT).toISOString(),
    durationHours: ep.hours,
    peakMultiple: out(ep.peakMultiple),
    peakPriceChange:
      type === 'PRICE_DROP'
        ? out(ep.minPriceChange)
        : type === 'PRICE_PUMP'
          ? out(ep.maxPriceChange)
          : null,
    minPriceChange: out(ep.minPriceChange),
    maxPriceChange: out(ep.maxPriceChange),
  };
}

/** Columnar series as the path serves it (prices and volumes as strings). */
export interface ContextSeries {
  t: string[];
  price: Array<string | null>;
  volume24h: Array<string | null>;
  marketCap: Array<string | null>;
  supply: Array<string | null>;
  source: string[];
  observedAt: string[];
}

interface SeriesRow {
  id: string;
  period_start: Date;
  revision: number;
  source: string;
  close: string | null;
  volume: string | null;
  cap: string | null;
  supply: string | null;
  observed_at: Date;
  revised_at: Date | null;
}

function columnar(rows: SeriesRow[]): ContextSeries {
  return {
    t: rows.map((r) => r.period_start.toISOString()),
    price: rows.map((r) => num(r.close)),
    volume24h: rows.map((r) => num(r.volume)),
    marketCap: rows.map((r) => num(r.cap)),
    supply: rows.map((r) => num(r.supply)),
    source: rows.map((r) => r.source),
    observedAt: rows.map((r) => r.observed_at.toISOString()),
  };
}

const SERIES_COLS = `id::text AS id, period_start, revision, source, close::text AS close,
  volume_24h::text AS volume, market_cap::text AS cap, circulating_supply::text AS supply,
  observed_at, revised_at`;

export interface TableOptions {
  interval: ContextInterval;
  windows: number[];
  levels: string[];
  limit: number;
  before?: Date;
}

/**
 * Reads of the BTC / ETH market context for the existing observation routes (docs/market-context.md
 * § 6): the two context rows of `?kind=market_context`, `ctx-btc` / `ctx-eth` paths, their change
 * tokens and delta, the dashboard tab's table, and each signal's BTC / ETH values as recorded at its
 * signal time. Read-only.
 */
@Injectable()
export class ContextReadService {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    private readonly state: AppStateService,
  ) {}

  private get provider() {
    return this.cfg.DATA_SOURCE;
  }

  /** Changes whenever a stored row, event, evaluated hour or fetch record of the series changes. */
  async signature(s: ContextSymbol): Promise<string> {
    const [x] = (await this.db.query(
      `SELECT (SELECT max(id)::text FROM market_context_row WHERE provider_id = $1 AND symbol = $2) AS r,
              (SELECT max(id)::text FROM market_context_event WHERE provider_id = $1 AND symbol = $2) AS e,
              (SELECT max(computed_at)::text FROM market_context_eval WHERE provider_id = $1 AND symbol = $2) AS v,
              (SELECT max(id)::text FROM market_context_fetch WHERE provider_id = $1 AND symbol = $2) AS f`,
      [this.provider, s],
    )) as Array<Record<string, string | null>>;
    return sha256(`${s}|${x?.r}|${x?.e}|${x?.v}|${x?.f}|${CONTEXT_PARAMS_VERSION}`).slice(0, 16);
  }

  async coverage(s: ContextSymbol, i: ContextInterval, now: Date): Promise<ContextCoverage> {
    const step = stepOf(i);
    const [a] = (await this.db.query(
      `SELECT min(period_start) AS first, max(period_start) AS last, count(*)::int AS n,
              count(*) FILTER (WHERE observed_at > $4)::int AS added
         FROM market_context_row WHERE provider_id = $1 AND symbol = $2 AND granularity = $3 AND revision = 1`,
      [this.provider, s, i, new Date(now.getTime() - DAY_MS)],
    )) as Array<{ first: Date | null; last: Date | null; n: number; added: number }>;
    const gaps = (await this.db.query(
      `SELECT period_start + $4 * interval '1 millisecond' AS f, nxt AS t FROM (
         SELECT period_start, lead(period_start) OVER (ORDER BY period_start) AS nxt
           FROM market_context_row WHERE provider_id = $1 AND symbol = $2 AND granularity = $3 AND revision = 1
       ) g WHERE nxt - period_start > $4 * interval '1 millisecond' ORDER BY period_start`,
      [this.provider, s, i, step],
    )) as Array<{ f: Date; t: Date }>;
    const [ok] = (await this.db.query(
      `SELECT max(requested_at) AS t FROM market_context_fetch
        WHERE provider_id = $1 AND symbol = $2 AND granularity = $3 AND error IS NULL`,
      [this.provider, s, i],
    )) as Array<{ t: Date | null }>;
    const [err] = (await this.db.query(
      `SELECT requested_at, error FROM market_context_fetch
        WHERE provider_id = $1 AND symbol = $2 AND granularity = $3 AND error IS NOT NULL
        ORDER BY requested_at DESC LIMIT 1`,
      [this.provider, s, i],
    )) as Array<{ requested_at: Date; error: string }>;
    const depth = await this.state.get<string>(
      `marketContext.depthDone.${this.provider}.${s}.${i}`,
    );
    return {
      firstTs: iso(a?.first),
      lastTs: iso(a?.last),
      rows: a?.n ?? 0,
      gaps: gaps.map((g) => ({ from: g.f.toISOString(), to: g.t.toISOString() })),
      lastSuccessAt: iso(ok?.t),
      lastError: err ? { at: err.requested_at.toISOString(), message: err.error } : null,
      rowsAdded24h: a?.added ?? 0,
      stale: !a?.last || now.getTime() - (a.last.getTime() + step) > 2 * step,
      backfill: { oldestTs: iso(a?.first), depthReachedAt: depth ? String(depth) : null },
    };
  }

  /** `GET /api/observations?kind=market_context`: the two context series as list rows. */
  async listRows(now: Date) {
    const rows = [];
    for (const s of CONTEXT_SYMBOLS) {
      const ids = BENCHMARK_IDS[this.provider];
      const c = await this.coverage(s, '1h', now);
      rows.push({
        id: contextIdOf(s),
        kind: CONTEXT_KIND,
        symbol: s,
        cmcId: ids ? Number(s === 'BTC' ? ids.btc : ids.eth) : null,
        interval: '1h',
        parameterVersion: CONTEXT_PARAMS_VERSION,
        coverage: {
          firstTs: c.firstTs,
          lastTs: c.lastTs,
          rows: c.rows,
          lastSuccessAt: c.lastSuccessAt,
          stale: c.stale,
        },
        pathSig: await this.signature(s),
      });
    }
    return { rows, total: rows.length };
  }

  /** The `context` block of `GET /api/observations/version`. */
  async version(now: Date) {
    const out: Record<string, { sig: string; lastTs: string | null; stale: boolean }> = {};
    for (const s of CONTEXT_SYMBOLS) {
      const [x] = (await this.db.query(
        `SELECT max(period_start) AS t FROM market_context_row
          WHERE provider_id = $1 AND symbol = $2 AND granularity = '1h'`,
        [this.provider, s],
      )) as Array<{ t: Date | null }>;
      out[contextIdOf(s)] = {
        sig: await this.signature(s),
        lastTs: iso(x?.t),
        stale: !x?.t || now.getTime() - (x.t.getTime() + HOUR_MS) > 2 * HOUR_MS,
      };
    }
    return out;
  }

  /**
   * The page [from, next) of a series: from `since` (or its first period) to the first period
   * after CONTEXT_PAGE_ROWS periods (null when the page reaches the newest).
   */
  private async pageRange(
    s: ContextSymbol,
    i: ContextInterval,
    since: Date | null,
  ): Promise<{ from: Date | null; next: Date | null }> {
    const [x] = (await this.db.query(
      `SELECT period_start FROM market_context_row
        WHERE provider_id = $1 AND symbol = $2 AND granularity = $3 AND revision = 1
          AND ($4::timestamptz IS NULL OR period_start >= $4)
        ORDER BY period_start OFFSET ${CONTEXT_PAGE_ROWS} LIMIT 1`,
      [this.provider, s, i, since],
    )) as Array<{ period_start: Date }>;
    return { from: since, next: x?.period_start ?? null };
  }

  private async series(
    s: ContextSymbol,
    i: ContextInterval,
    since: Date | null,
    next: Date | null,
  ) {
    const rows = (await this.db.query(
      `SELECT ${SERIES_COLS} FROM market_context_row
        WHERE provider_id = $1 AND symbol = $2 AND granularity = $3 AND ($4::timestamptz IS NULL OR period_start >= $4)
          AND ($5::timestamptz IS NULL OR period_start < $5)
        ORDER BY period_start, revision`,
      [this.provider, s, i, since, next],
    )) as SeriesRow[];
    return {
      first: rows.filter((r) => r.revision === 1),
      revisions: rows.filter((r) => r.revision > 1),
    };
  }

  private async events(
    s: ContextSymbol,
    since: Date | null,
    until: Date | null,
  ): Promise<EventRow[]> {
    return (await this.db.query(
      `SELECT ${EVENT_COLS} FROM market_context_event
        WHERE provider_id = $1 AND symbol = $2 AND params_version = $3
          AND ($4::timestamptz IS NULL OR period_start >= $4)
          AND ($5::timestamptz IS NULL OR period_start < $5)
        ORDER BY period_start, type`,
      [this.provider, s, CONTEXT_PARAMS_VERSION, since, until],
    )) as EventRow[];
  }

  private async latestEvaluated(s: ContextSymbol): Promise<number | null> {
    const [x] = (await this.db.query(
      `SELECT max(period_start) AS t FROM market_context_eval WHERE provider_id = $1 AND symbol = $2 AND params_version = $3`,
      [this.provider, s, CONTEXT_PARAMS_VERSION],
    )) as Array<{ t: Date | null }>;
    return x?.t ? x.t.getTime() : null;
  }

  private episodes(
    s: ContextSymbol,
    events: EventRow[],
    latest: number | null,
    from: number | null,
    next: number | null = null,
  ) {
    const out: ContextEpisodeView[] = [];
    for (const type of ['VOLUME_HIGH', 'PRICE_DROP', 'PRICE_PUMP'])
      for (const ep of episodesOf(
        episodeInputs(events.filter((e) => e.type === type)),
        HOUR_MS,
        latest,
      ))
        if ((from === null || ep.lastT >= from) && (next === null || ep.startT < next))
          out.push(episodeView(s, type, ep));
    return out.sort((a, b) => a.startTs.localeCompare(b.startTs));
  }

  /**
   * `GET /api/observations/ctx-btc/path` (and ctx-eth): the whole stored series (or from `since`),
   * its revisions, the hourly listing snapshots, events, episodes and coverage.
   */
  async path(
    id: ContextId,
    s: ContextSymbol,
    q: { interval: ContextInterval; since?: Date; unless?: string },
    now: Date,
  ) {
    const sig = await this.signature(s);
    if (q.unless && q.unless === sig) return { id, sig, unchanged: true as const };
    const since = q.since ?? null;
    const { next } = await this.pageRange(s, q.interval, since);
    const { first, revisions } = await this.series(s, q.interval, since, next);
    const hourly = q.interval === '1h';
    // Episodes see 30 days on either side of the page, so one crossing its edge is not cut short.
    const evRows = hourly
      ? await this.events(
          s,
          since ? new Date(since.getTime() - EPISODE_LOOKBACK_MS) : null,
          next ? new Date(next.getTime() + EPISODE_LOOKBACK_MS) : null,
        )
      : [];
    const latest = hourly ? await this.latestEvaluated(s) : null;
    const inPage = (e: EventRow) =>
      (!since || e.period_start >= since) && (!next || e.period_start < next);
    return {
      id,
      kind: CONTEXT_KIND,
      sig,
      symbol: s,
      interval: q.interval,
      now: now.toISOString(),
      since: iso(since),
      /** At most CONTEXT_PAGE_ROWS periods; ask again with `since=nextSince` while `hasMore`. */
      page: {
        rows: first.length,
        maxRows: CONTEXT_PAGE_ROWS,
        nextSince: iso(next),
        hasMore: next !== null,
      },
      /** Values are as of each period's end (`t` + interval); `t` is the period start, UTC. */
      series: columnar(first),
      revisions: revisions.map((r) => ({
        t: r.period_start.toISOString(),
        revision: r.revision,
        revisedAt: iso(r.revised_at),
        price: num(r.close),
        volume24h: num(r.volume),
        marketCap: num(r.cap),
        supply: num(r.supply),
      })),
      listing: hourly ? await this.listing(s, since, next) : null,
      parameters: { version: CONTEXT_PARAMS_VERSION, ...CONTEXT_PARAMS },
      events: evRows.filter(inPage).map(eventView),
      episodes: hourly
        ? this.episodes(
            s,
            evRows,
            latest,
            since ? since.getTime() : null,
            next ? next.getTime() : null,
          )
        : [],
      coverage: await this.coverage(s, q.interval, now),
    };
  }

  /** The tab's event list: coverage of both intervals, events and episodes (from `since`). */
  async eventsView(id: ContextId, s: ContextSymbol, since: Date | undefined, now: Date) {
    // Without `since`: the last 90 days. At most CONTEXT_PAGE_ROWS hours per answer.
    const from = since ?? new Date(now.getTime() - 90 * DAY_MS);
    const { next } = await this.pageRange(s, '1h', from);
    const evRows = await this.events(
      s,
      new Date(from.getTime() - EPISODE_LOOKBACK_MS),
      next ? new Date(next.getTime() + EPISODE_LOOKBACK_MS) : null,
    );
    return {
      id,
      kind: CONTEXT_KIND,
      symbol: s,
      view: 'events',
      now: now.toISOString(),
      since: iso(from),
      page: { maxRows: CONTEXT_PAGE_ROWS, nextSince: iso(next), hasMore: next !== null },
      parameters: { version: CONTEXT_PARAMS_VERSION, ...CONTEXT_PARAMS },
      events: evRows
        .filter((e) => e.period_start >= from && (!next || e.period_start < next))
        .map(eventView),
      episodes: this.episodes(
        s,
        evRows,
        await this.latestEvaluated(s),
        from.getTime(),
        next ? next.getTime() : null,
      ),
      coverage: await this.coverage(s, '1h', now),
      coverageDaily: await this.coverage(s, '1d', now),
    };
  }

  /** The hourly CMC listing snapshots of the benchmark (the signals' "as recorded" values). */
  private async listing(s: ContextSymbol, since: Date | null, next: Date | null) {
    const ids = BENCHMARK_IDS[this.provider];
    if (!ids) return null;
    const rows = (await this.db.query(
      `SELECT slot_time, observed_at, collected_at, price::text AS price, volume_rolling_24h::text AS volume,
              market_cap::text AS cap, circulating_supply::text AS supply
         FROM market_snapshot
        WHERE provider_id = $1 AND provider_asset_id = $2 AND quote_currency = 'USD'
          AND ($3::timestamptz IS NULL OR slot_time >= $3)
          AND ($4::timestamptz IS NULL OR slot_time < $4)
        ORDER BY slot_time`,
      [this.provider, s === 'BTC' ? ids.btc : ids.eth, since, next],
    )) as Array<{
      slot_time: Date;
      observed_at: Date | null;
      collected_at: Date;
      price: string | null;
      volume: string | null;
      cap: string | null;
      supply: string | null;
    }>;
    return {
      slot: rows.map((r) => r.slot_time.toISOString()),
      ts: rows.map((r) => iso(r.observed_at)),
      collectedAt: rows.map((r) => r.collected_at.toISOString()),
      price: rows.map((r) => num(r.price)),
      volume24h: rows.map((r) => num(r.volume)),
      marketCap: rows.map((r) => num(r.cap)),
      supply: rows.map((r) => num(r.supply)),
      source: 'live' as const,
    };
  }

  /**
   * The dashboard tab's table (display only): rows newest first with the ratio, price changes and
   * the median ratio of the previous N days per window (rows strictly before each row), computed
   * with the tab's own windows and levels. Never stored, never an event.
   */
  async table(s: ContextSymbol, o: TableOptions) {
    const step = stepOf(o.interval);
    const hourly = o.interval === '1h';
    const [top] = (await this.db.query(
      `SELECT max(period_start) AS t FROM market_context_row
        WHERE provider_id = $1 AND symbol = $2 AND granularity = $3 AND revision = 1
          AND ($4::timestamptz IS NULL OR period_start < $4)`,
      [this.provider, s, o.interval, o.before ?? null],
    )) as Array<{ t: Date | null }>;
    if (!top?.t) return { rows: [], nextBefore: null };
    const to = top.t.getTime();
    const from = to - (o.limit - 1) * step;
    const lookback = (Math.max(7, ...o.windows) + 1) * DAY_MS;
    const raw = (await this.db.query(
      `SELECT ${SERIES_COLS} FROM market_context_row
        WHERE provider_id = $1 AND symbol = $2 AND granularity = $3 AND revision = 1
          AND period_start BETWEEN $4 AND $5 ORDER BY period_start`,
      [this.provider, s, o.interval, new Date(from - lookback), new Date(to)],
    )) as SeriesRow[];
    const points: ContextPoint[] = raw.map((r) => ({
      t: r.period_start.getTime(),
      close: r.close === null ? null : new D(r.close),
      volume: r.volume === null ? null : new D(r.volume),
      marketCap: r.cap === null ? null : new D(r.cap),
      source: r.source as 'live' | 'backfill',
      rowId: Number(r.id),
    }));
    const meta = new Map(raw.map((r) => [r.period_start.getTime(), r]));
    const targets = points.filter((p) => p.t >= from).map((p) => p.t);
    const horizons = hourly ? [1, 6, 24] : [1, 7];
    const evals = evaluateSeries(points, targets, {
      step,
      windowsDays: o.windows,
      levels: o.levels,
      horizons,
    });
    const label = (h: number) => (hourly ? `${h}h` : `${h}d`);
    const rows = evals.reverse().map((e) => {
      const m = meta.get(e.t)!;
      return {
        t: new Date(e.t).toISOString(),
        price: out(e.price),
        volume24h: out(e.volume),
        marketCap: out(e.marketCap),
        supply: num(m.supply),
        ratio: out(e.ratio),
        ratioReason: e.ratioReason,
        changes: Object.fromEntries(
          horizons.map((h) => [label(h), out(e.changes[String(h)] ?? null)]),
        ),
        windows: e.windows.map((w) => ({
          days: w.days,
          medianRatio: out(w.medianRatio),
          multiple: out(w.multiple),
          levels: w.levels,
          naReason: w.naReason,
        })),
        sameHour7d: hourly
          ? { ratio: out(e.sameHour7d.ratio), multiple: out(e.sameHour7d.multiple) }
          : null,
        source: e.source,
        observedAt: m.observed_at.toISOString(),
      };
    });
    const oldest = rows.at(-1)?.t ?? null;
    return { rows, nextBefore: rows.length === o.limit ? oldest : null };
  }

  /**
   * `btcAtSignal`, `ethAtSignal` and `contextAtSignal` for observation rows: the listing snapshots
   * stored at or before each signal time (the stored link, else the same rule on read), and the
   * context episodes active at the signal time. `live` uses only hours evaluated at or before the
   * signal; an older signal gets the later (backfill) evaluation of the hours before it.
   */
  async atSignals(
    obs: Array<{ id: string; signalAt: string | null }>,
  ): Promise<
    Map<string, { btcAtSignal: unknown; ethAtSignal: unknown; contextAtSignal: unknown }>
  > {
    const result = new Map<
      string,
      { btcAtSignal: unknown; ethAtSignal: unknown; contextAtSignal: unknown }
    >();
    if (!obs.length) return result;
    const ids = BENCHMARK_IDS[this.provider];
    const snap = (await this.db.query(
      `WITH o AS (SELECT x.id, x.observation_start FROM lbank_observation x WHERE x.id = ANY($1::uuid[]))
       SELECT o.id::text AS id, sym.symbol, m.observed_at, m.collected_at, m.price::text AS price,
              m.volume_rolling_24h::text AS volume, m.market_cap::text AS cap
         FROM o
         CROSS JOIN (VALUES ('BTC', $3::text), ('ETH', $4::text)) AS sym(symbol, pid)
         LEFT JOIN market_context_signal l ON l.observation_id = o.id
         LEFT JOIN market_snapshot m ON m.id = coalesce(
           CASE sym.symbol WHEN 'BTC' THEN l.btc_snapshot_id ELSE l.eth_snapshot_id END,
           (SELECT m2.id FROM market_snapshot m2
             WHERE m2.provider_id = $2 AND m2.provider_asset_id = sym.pid AND m2.quote_currency = 'USD'
               AND m2.slot_time <= o.observation_start AND m2.collected_at <= o.observation_start
             ORDER BY m2.slot_time DESC LIMIT 1))`,
      [obs.map((o) => o.id), this.provider, ids?.btc ?? '', ids?.eth ?? ''],
    )) as Array<{
      id: string;
      symbol: ContextSymbol;
      observed_at: Date | null;
      collected_at: Date | null;
      price: string | null;
      volume: string | null;
      cap: string | null;
    }>;
    const at = new Map<string, Record<string, unknown>>();
    for (const r of snap)
      at.set(
        `${r.id}|${r.symbol}`,
        r.collected_at
          ? {
              ts: iso(r.observed_at),
              recordedAt: r.collected_at.toISOString(),
              price: num(r.price),
              volume24h: num(r.volume),
              marketCap: num(r.cap),
              source: 'live',
            }
          : (null as unknown as Record<string, unknown>),
      );
    const ctx = await this.contextAt(obs);
    for (const o of obs)
      result.set(o.id, {
        btcAtSignal: at.get(`${o.id}|BTC`) ?? null,
        ethAtSignal: at.get(`${o.id}|ETH`) ?? null,
        contextAtSignal: ctx.get(o.id) ?? null,
      });
    return result;
  }

  private async contextAt(obs: Array<{ id: string; signalAt: string | null }>) {
    const res = new Map<string, unknown>();
    const times = obs.filter((o) => o.signalAt).map((o) => Date.parse(o.signalAt!));
    if (!times.length) return res;
    const min = Math.min(...times);
    const max = Math.max(...times);
    const per = new Map<
      ContextSymbol,
      { evals: Array<{ t: number; c: number }>; events: EventRow[] }
    >();
    for (const s of CONTEXT_SYMBOLS) {
      const evals = (
        (await this.db.query(
          `SELECT period_start, computed_at FROM market_context_eval
            WHERE provider_id = $1 AND symbol = $2 AND params_version = $3
              AND period_start BETWEEN $4 AND $5 ORDER BY period_start`,
          [
            this.provider,
            s,
            CONTEXT_PARAMS_VERSION,
            new Date(min - EPISODE_LOOKBACK_MS),
            new Date(max),
          ],
        )) as Array<{ period_start: Date; computed_at: Date }>
      ).map((x) => ({ t: x.period_start.getTime(), c: x.computed_at.getTime() }));
      const events = (await this.db.query(
        `SELECT ${EVENT_COLS} FROM market_context_event
          WHERE provider_id = $1 AND symbol = $2 AND params_version = $3
            AND period_start BETWEEN $4 AND $5 ORDER BY period_start`,
        [
          this.provider,
          s,
          CONTEXT_PARAMS_VERSION,
          new Date(min - EPISODE_LOOKBACK_MS),
          new Date(max),
        ],
      )) as EventRow[];
      per.set(s, { evals, events });
    }
    for (const o of obs) {
      if (!o.signalAt) continue;
      const T = Date.parse(o.signalAt);
      const bySymbol: Record<string, unknown> = {};
      for (const s of CONTEXT_SYMBOLS) {
        const { evals, events } = per.get(s)!;
        // An hour can be known only after it closed; `live` also needs it evaluated by then.
        const closed = evals.filter((e) => e.t + HOUR_MS <= T);
        const live = closed.filter((e) => e.c <= T);
        const source = live.length ? 'live' : closed.length ? 'backfill' : null;
        const usable = source === 'live' ? live : closed;
        const asOf = usable.length ? usable.at(-1)!.t : null;
        if (asOf === null) {
          bySymbol[s] = { asOfTs: null, source: null, active: [] };
          continue;
        }
        const evs = events.filter(
          (e) =>
            e.period_start.getTime() <= asOf &&
            (source !== 'live' || e.first_seen_at.getTime() <= T),
        );
        const active = [];
        for (const type of ['VOLUME_HIGH', 'PRICE_DROP', 'PRICE_PUMP']) {
          const mine = evs.filter((e) => e.type === type);
          const ep = episodesOf(episodeInputs(mine), HOUR_MS, asOf).find((x) => x.lastT === asOf);
          if (!ep) continue;
          const lastEvent = mine.find((e) => e.period_start.getTime() === asOf)!;
          active.push({ ...episodeView(s, type, ep), event: eventView(lastEvent) });
        }
        bySymbol[s] = { asOfTs: new Date(asOf).toISOString(), source, active };
      }
      res.set(o.id, bySymbol);
    }
    return res;
  }

  /**
   * The context part of `GET /api/observations/changes?kinds=market_context`: rows and events
   * written by transactions at or after the cursor's xid (append-only; a re-sent row is identical,
   * keyed by `t` + `revision`, an event by `id`). Beyond CONTEXT_CHANGES_MAX_ROWS rows a series
   * says `reload: true` (load its path again).
   */
  async changes(fromXid: string) {
    const items = [];
    for (const s of CONTEXT_SYMBOLS) {
      const [n] = (await this.db.query(
        `SELECT count(*)::int AS n FROM market_context_row WHERE provider_id = $1 AND symbol = $2 AND xid >= $3`,
        [this.provider, s, fromXid],
      )) as Array<{ n: number }>;
      const [m] = (await this.db.query(
        `SELECT count(*)::int AS n FROM market_context_event WHERE provider_id = $1 AND symbol = $2 AND xid >= $3`,
        [this.provider, s, fromXid],
      )) as Array<{ n: number }>;
      if (!n?.n && !m?.n) continue;
      const id = contextIdOf(s);
      const sig = await this.signature(s);
      if ((n?.n ?? 0) > CONTEXT_CHANGES_MAX_ROWS || (m?.n ?? 0) > CONTEXT_CHANGES_MAX_ROWS) {
        items.push({ id, kind: CONTEXT_KIND, symbol: s, sig, reload: true });
        continue;
      }
      const rows = (await this.db.query(
        `SELECT ${SERIES_COLS}, granularity FROM market_context_row
          WHERE provider_id = $1 AND symbol = $2 AND xid >= $3 ORDER BY granularity, period_start, revision`,
        [this.provider, s, fromXid],
      )) as Array<SeriesRow & { granularity: ContextInterval }>;
      const events = (await this.db.query(
        `SELECT ${EVENT_COLS} FROM market_context_event
          WHERE provider_id = $1 AND symbol = $2 AND xid >= $3 ORDER BY period_start, type`,
        [this.provider, s, fromXid],
      )) as EventRow[];
      const byInterval = (i: ContextInterval) => {
        const r = rows.filter((x) => x.granularity === i);
        return {
          ...columnar(r),
          revision: r.map((x) => x.revision),
          revisedAt: r.map((x) => iso(x.revised_at)),
        };
      };
      items.push({
        id,
        kind: CONTEXT_KIND,
        symbol: s,
        sig,
        reload: false,
        rows: { '1h': byInterval('1h'), '1d': byInterval('1d') },
        events: events.map(eventView),
      });
    }
    return items;
  }
}
