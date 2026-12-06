import type { DataSource } from 'typeorm';

import { D } from '../../common/utils/decimal.js';

import { BENCHMARK_IDS } from '../sources/benchmarks.js';

/**
 * Daily reference values the operator read off the public CMC page (handoff 2026-12-06), compared
 * with the stored daily rows by `context:quality`.
 */
export const DAILY_REFERENCE = [
  {
    symbol: 'BTC',
    date: '2026-12-03',
    volume: '137902486079',
    marketCap: '1064781216262',
    close: '52760.89',
  },
  {
    symbol: 'BTC',
    date: '2026-12-02',
    volume: '23911390138',
    marketCap: '1185228529959',
    close: null,
  },
] as const;

const pct = (a: string | null, b: string | null) =>
  a === null || b === null || new D(b).isZero()
    ? null
    : new D(a).minus(b).div(b).times(100).toDecimalPlaces(4).toFixed();

/**
 * The market context's data-quality report (docs/market-context.md § 8): per series the rows,
 * range, gaps, revisions and nulls; live listing snapshots against the CMC hourly row of the hour
 * that closed just before them (20 random pairs per symbol); the daily reference check; table sizes
 * and requests used. Read-only.
 */
export async function contextQuality(db: DataSource, provider: string, sample = 20) {
  const series = (await db.query(
    `SELECT symbol, granularity,
            count(*) FILTER (WHERE revision = 1)::int AS rows,
            count(*) FILTER (WHERE revision > 1)::int AS revisions,
            count(DISTINCT period_start) FILTER (WHERE revision > 1)::int AS periods_revised,
            min(period_start) AS first, max(period_start) AS last,
            count(*) FILTER (WHERE revision = 1 AND source = 'live')::int AS live,
            count(*) FILTER (WHERE revision = 1 AND source = 'backfill')::int AS backfill,
            count(*) FILTER (WHERE revision = 1 AND close IS NULL)::int AS null_close,
            count(*) FILTER (WHERE revision = 1 AND volume_24h IS NULL)::int AS null_volume,
            count(*) FILTER (WHERE revision = 1 AND volume_24h = 0)::int AS zero_volume,
            count(*) FILTER (WHERE revision = 1 AND market_cap IS NULL)::int AS null_market_cap,
            count(*) FILTER (WHERE revision = 1 AND circulating_supply IS NULL)::int AS null_supply,
            min(period_start) FILTER (WHERE revision = 1 AND volume_24h > 0) AS first_volume
       FROM market_context_row WHERE provider_id = $1 GROUP BY symbol, granularity ORDER BY symbol, granularity`,
    [provider],
  )) as Array<Record<string, unknown>>;
  const gaps = (await db.query(
    `SELECT symbol, granularity, count(*)::int AS gaps,
            coalesce(sum(extract(epoch FROM nxt - period_start) / CASE granularity WHEN '1h' THEN 3600 ELSE 86400 END - 1), 0)::bigint AS missing
       FROM (SELECT symbol, granularity, period_start,
                    lead(period_start) OVER (PARTITION BY symbol, granularity ORDER BY period_start) AS nxt
               FROM market_context_row WHERE provider_id = $1 AND revision = 1) g
      WHERE nxt - period_start > CASE granularity WHEN '1h' THEN interval '1 hour' ELSE interval '1 day' END
      GROUP BY symbol, granularity`,
    [provider],
  )) as Array<{ symbol: string; granularity: string; gaps: number; missing: string }>;
  const dup = (await db.query(
    `SELECT count(*)::int AS n FROM (
       SELECT 1 FROM market_context_row WHERE provider_id = $1
        GROUP BY symbol, granularity, period_start, revision HAVING count(*) > 1) d`,
    [provider],
  )) as Array<{ n: number }>;

  const ids = BENCHMARK_IDS[provider];
  const comparisons: Record<string, unknown[]> = {};
  for (const [symbol, pid] of ids
    ? ([
        ['BTC', ids.btc],
        ['ETH', ids.eth],
      ] as const)
    : []) {
    const rows = (await db.query(
      `SELECT s.observed_at, s.collected_at, s.volume_rolling_24h::text AS lv, s.market_cap::text AS lm,
              r.period_start, r.period_end, r.source, r.volume_24h::text AS hv, r.market_cap::text AS hm
         FROM market_snapshot s
         JOIN LATERAL (
           SELECT * FROM market_context_row r
            WHERE r.provider_id = s.provider_id AND r.symbol = $3 AND r.granularity = '1h' AND r.revision = 1
              AND r.period_end <= s.observed_at
            ORDER BY r.period_end DESC LIMIT 1) r ON r.period_end > s.observed_at - interval '1 hour'
        WHERE s.provider_id = $1 AND s.provider_asset_id = $2 AND s.observed_at IS NOT NULL
        ORDER BY random() LIMIT $4`,
      [provider, pid, symbol, sample],
    )) as Array<{
      observed_at: Date;
      collected_at: Date;
      lv: string | null;
      lm: string | null;
      period_start: Date;
      period_end: Date;
      source: string;
      hv: string | null;
      hm: string | null;
    }>;
    comparisons[symbol] = rows
      .sort((a, b) => a.observed_at.getTime() - b.observed_at.getTime())
      .map((r) => ({
        listingAt: r.observed_at.toISOString(),
        hourlyRowEnd: r.period_end.toISOString(),
        minutesApart: Math.round((r.observed_at.getTime() - r.period_end.getTime()) / 60_000),
        hourlySource: r.source,
        listingVolume24h: r.lv,
        hourlyVolume24h: r.hv,
        volumeDiffPct: pct(r.lv, r.hv),
        listingMarketCap: r.lm,
        hourlyMarketCap: r.hm,
        marketCapDiffPct: pct(r.lm, r.hm),
      }));
  }

  const reference = [];
  for (const ref of DAILY_REFERENCE) {
    const [r] = (await db.query(
      `SELECT volume_24h::text AS v, market_cap::text AS m, close::text AS c, observed_at, revision
         FROM market_context_row
        WHERE provider_id = $1 AND symbol = $2 AND granularity = '1d' AND period_start = $3::date
        ORDER BY revision DESC LIMIT 1`,
      [provider, ref.symbol, ref.date],
    )) as Array<{
      v: string | null;
      m: string | null;
      c: string | null;
      observed_at: Date;
      revision: number;
    }>;
    reference.push({
      ...ref,
      stored: r ? { volume: r.v, marketCap: r.m, close: r.c, revision: r.revision } : null,
      volumeDiffPct: r ? pct(r.v, ref.volume) : null,
      marketCapDiffPct: r ? pct(r.m, ref.marketCap) : null,
      closeDiffPct: r && ref.close ? pct(r.c, ref.close) : null,
    });
  }

  const sizes = (await db.query(
    `SELECT c.relname AS table, pg_total_relation_size(c.oid)::bigint AS bytes,
            pg_size_pretty(pg_total_relation_size(c.oid)) AS size
       FROM pg_class c WHERE c.relkind = 'r' AND c.relname LIKE 'market_context_%' ORDER BY c.relname`,
  )) as Array<{ table: string; bytes: string; size: string }>;
  const requests = (await db.query(
    `SELECT symbol, granularity, purpose, count(*)::int AS requests,
            count(*) FILTER (WHERE error IS NOT NULL)::int AS failed,
            min(requested_at) AS first, max(requested_at) AS last
       FROM market_context_fetch WHERE provider_id = $1
      GROUP BY symbol, granularity, purpose ORDER BY symbol, granularity, purpose`,
    [provider],
  )) as Array<Record<string, unknown>>;
  const events = (await db.query(
    `SELECT symbol, type, source, count(*)::int AS n FROM market_context_event
      WHERE provider_id = $1 GROUP BY symbol, type, source ORDER BY symbol, type, source`,
    [provider],
  )) as Array<Record<string, unknown>>;
  return {
    series: series.map((s) => ({
      ...s,
      gaps: gaps.find((g) => g.symbol === s.symbol && g.granularity === s.granularity)?.gaps ?? 0,
      missingPeriods: Number(
        gaps.find((g) => g.symbol === s.symbol && g.granularity === s.granularity)?.missing ?? 0,
      ),
    })),
    duplicates: dup[0]?.n ?? 0,
    listingVsHourly: comparisons,
    dailyReference: reference,
    events,
    requests,
    sizes,
  };
}
