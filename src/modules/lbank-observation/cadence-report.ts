import type { DataSource } from 'typeorm';

import { MINUTE_MS } from './observation.constants.js';

/**
 * Read-only measurement of the Spot observation cadence (CLI `observation:cadence`, docs § 7a): the
 * Spot runs and Futures polls in a period, and — at one instant `at` — what each open window's Spot
 * data-through was, reconstructed from when its candles were stored. Writes nothing.
 */
export interface CadenceRun {
  startedAt: string;
  finishedAt: string | null;
  trigger: string;
  status: string;
  durationMs: number | null;
  pairsDue: number | null;
  candleRequests: number | null;
  candlesStored: number | null;
  tradeMinutesChecked: number | null;
  tradeRequests: number | null;
  cadence: Record<string, unknown> | null;
}

export interface PairAt {
  symbol: string;
  openWindows: number;
  /** Exclusive end of the newest candle stored at or before `at` (Spot data-through then). */
  dataThroughAt: string | null;
  /** When that candle was stored (the run's clock before 2026-12-01, the actual write since). */
  lastStoredAt: string | null;
  lagMinutesAt: number | null;
}

export interface CadenceReportData {
  from: string;
  to: string;
  spotRuns: CadenceRun[];
  spotRunsByTrigger: Record<string, number>;
  /** Longest wait between two consecutive Spot runs that stored candles. */
  longestGapBetweenFetchingRunsMs: number | null;
  futures: { polls: number; failed: number; longestGapMs: number | null; last: string | null };
  at: {
    at: string;
    pairs: PairAt[];
    oldestDataThrough: string | null;
    futuresObservedThrough: string | null;
    /** The newest Futures poll received at or before `at`. */
    lastFuturesPollAt: string | null;
  } | null;
  now: {
    openPairs: number;
    lagMinutes: { min: number | null; median: number | null; max: number | null };
  };
}

const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);

export async function cadenceReport(
  db: DataSource,
  providerId: string,
  opts: { from: Date; to: Date; at: Date | null },
): Promise<CadenceReportData> {
  const runs: Array<{
    started_at: Date;
    finished_at: Date | null;
    trigger: string;
    status: string;
    counts: Record<string, Record<string, unknown> | undefined> | null;
  }> = await db.query(
    `SELECT started_at, finished_at, trigger, status::text AS status, counts
       FROM lbank_obs_run WHERE provider_id = $1 AND started_at >= $2 AND started_at < $3
      ORDER BY started_at`,
    [providerId, opts.from, opts.to],
  );
  const num = (v: unknown) => (typeof v === 'number' ? v : null);
  const spotRuns: CadenceRun[] = runs.map((r) => ({
    startedAt: iso(r.started_at)!,
    finishedAt: iso(r.finished_at),
    trigger: r.trigger,
    status: r.status,
    durationMs: r.finished_at
      ? new Date(r.finished_at).getTime() - new Date(r.started_at).getTime()
      : null,
    pairsDue: num(r.counts?.pairs?.due),
    candleRequests: num(r.counts?.pairs?.requests),
    candlesStored: num(r.counts?.pairs?.stored),
    tradeMinutesChecked: num(r.counts?.trades?.minutesChecked),
    tradeRequests: num(r.counts?.trades?.requests),
    cadence: (r.counts?.cadence as Record<string, unknown> | undefined) ?? null,
  }));
  const byTrigger: Record<string, number> = {};
  for (const r of spotRuns) byTrigger[r.trigger] = (byTrigger[r.trigger] ?? 0) + 1;
  const fetching = spotRuns.filter((r) => (r.candlesStored ?? 0) > 0).map((r) => r.startedAt);
  let longest: number | null = null;
  for (let i = 1; i < fetching.length; i++) {
    const g = Date.parse(fetching[i]!) - Date.parse(fetching[i - 1]!);
    longest = longest === null ? g : Math.max(longest, g);
  }

  const polls: Array<{ fetched_at: Date; ok: boolean }> = await db.query(
    `SELECT fetched_at, ok FROM lbank_futures_poll WHERE fetched_at >= $1 AND fetched_at < $2
      ORDER BY fetched_at`,
    [opts.from, opts.to],
  );
  let pollGap: number | null = null;
  for (let i = 1; i < polls.length; i++) {
    const g =
      new Date(polls[i]!.fetched_at).getTime() - new Date(polls[i - 1]!.fetched_at).getTime();
    pollGap = pollGap === null ? g : Math.max(pollGap, g);
  }

  let at: CadenceReportData['at'] = null;
  if (opts.at) {
    const rows: Array<{
      symbol: string;
      windows: number;
      through: Date | null;
      stored: Date | null;
    }> = await db.query(
      `SELECT p.symbol, count(DISTINCT o.id)::int AS windows,
              (SELECT max(c.open_time) + interval '1 minute' FROM lbank_spot_candle c
                WHERE c.pair_id = p.id AND c.fetched_at <= $2) AS through,
              (SELECT max(c.fetched_at) FROM lbank_spot_candle c
                WHERE c.pair_id = p.id AND c.fetched_at <= $2) AS stored
         FROM lbank_observation o JOIN lbank_spot_pair p ON p.id = o.pair_id
        WHERE o.provider_id = $1 AND o.observation_start <= $2 AND o.observation_end > $2
        GROUP BY p.id, p.symbol ORDER BY through NULLS FIRST, p.symbol`,
      [providerId, opts.at],
    );
    const closedAt = Math.floor((opts.at.getTime() - 5_000) / MINUTE_MS) * MINUTE_MS;
    const pairs = rows.map((r) => ({
      symbol: r.symbol,
      openWindows: r.windows,
      dataThroughAt: iso(r.through),
      lastStoredAt: iso(r.stored),
      lagMinutesAt: r.through
        ? Math.max(0, Math.round((closedAt - new Date(r.through).getTime()) / MINUTE_MS))
        : null,
    }));
    const [f] = (await db.query(
      `SELECT (SELECT max(fetched_at) FROM lbank_futures_poll WHERE ok AND fetched_at <= $1) AS poll`,
      [opts.at],
    )) as Array<{ poll: Date | null }>;
    const throughs = pairs.map((p) => p.dataThroughAt).filter((x): x is string => !!x);
    at = {
      at: opts.at.toISOString(),
      pairs,
      oldestDataThrough: throughs.length ? throughs.sort()[0]! : null,
      futuresObservedThrough: iso(f?.poll),
      lastFuturesPollAt: iso(f?.poll),
    };
  }

  const lags: Array<{ lag: number | null }> = await db.query(
    `SELECT CASE WHEN p.synced_until IS NULL THEN NULL
                 ELSE floor(extract(epoch FROM (date_trunc('minute', now() - interval '5 seconds') - p.synced_until)) / 60)::int
            END AS lag
       FROM lbank_spot_pair p
      WHERE EXISTS (SELECT 1 FROM lbank_observation o WHERE o.pair_id = p.id AND o.provider_id = $1
                       AND o.finalized_at IS NULL AND o.observation_end > now())`,
    [providerId],
  );
  const vals = lags
    .map((l) => l.lag)
    .filter((x): x is number => x !== null)
    .sort((a, b) => a - b);
  return {
    from: opts.from.toISOString(),
    to: opts.to.toISOString(),
    spotRuns,
    spotRunsByTrigger: byTrigger,
    longestGapBetweenFetchingRunsMs: longest,
    futures: {
      polls: polls.length,
      failed: polls.filter((p) => !p.ok).length,
      longestGapMs: pollGap,
      last: iso(polls.at(-1)?.fetched_at),
    },
    at,
    now: {
      openPairs: lags.length,
      lagMinutes: {
        min: vals[0] ?? null,
        median: vals.length ? vals[Math.floor(vals.length / 2)]! : null,
        max: vals.at(-1) ?? null,
      },
    },
  };
}

/** Plain-text rendering for the terminal. */
export function renderCadence(r: CadenceReportData): string {
  const lines: string[] = [];
  lines.push(`Spot runs ${r.from} → ${r.to}: ${JSON.stringify(r.spotRunsByTrigger)}`);
  if (r.longestGapBetweenFetchingRunsMs !== null)
    lines.push(
      `  longest wait between runs that stored candles: ${Math.round(r.longestGapBetweenFetchingRunsMs / 1000)} s`,
    );
  for (const x of r.spotRuns.slice(-40)) {
    const c = x.cadence as {
      closedThrough?: string;
      pairsDue?: number;
      pairsActive?: number;
      pairsDeferred?: number;
      requestsUsed?: number;
      spotThroughOldest?: string | null;
      futuresObservedThrough?: string | null;
      requests?: { queueWaitMsMax?: number; firstSentAt?: string; lastReceivedAt?: string } | null;
      allowance?: { requests?: number; limitedBy?: string } | null;
    } | null;
    lines.push(
      `  ${x.startedAt} ${x.trigger.padEnd(9)} ${x.status.padEnd(9)} ${x.durationMs === null ? '—' : `${(x.durationMs / 1000).toFixed(1)}s`.padStart(7)} due ${x.pairsDue ?? '—'} kline ${x.candleRequests ?? '—'} stored ${x.candlesStored ?? '—'} trades ${x.tradeMinutesChecked ?? '—'}min/${x.tradeRequests ?? '—'}req` +
        (c
          ? ` | closed→${c.closedThrough?.slice(11, 19)} spot→${c.spotThroughOldest?.slice(11, 19) ?? '—'} fut→${c.futuresObservedThrough?.slice(11, 19) ?? '—'} deferred ${c.pairsDeferred ?? 0}/${c.pairsActive ?? '—'} req ${c.requestsUsed ?? '—'}/${c.allowance?.requests ?? '∞'} ${c.allowance?.limitedBy ?? ''} wait≤${c.requests?.queueWaitMsMax ?? '—'}ms sent ${c.requests?.firstSentAt?.slice(11, 23) ?? '—'} recv ${c.requests?.lastReceivedAt?.slice(11, 23) ?? '—'}`
          : ''),
    );
  }
  lines.push(
    `Futures polls: ${r.futures.polls} (${r.futures.failed} failed), longest gap ${r.futures.longestGapMs === null ? '—' : `${Math.round(r.futures.longestGapMs / 1000)} s`}, last ${r.futures.last ?? '—'}`,
  );
  if (r.at) {
    lines.push(
      `At ${r.at.at}: oldest open Spot data-through ${r.at.oldestDataThrough ?? '—'}; last Futures poll ${r.at.lastFuturesPollAt ?? '—'}`,
    );
    for (const p of r.at.pairs.slice(0, 30))
      lines.push(
        `  ${p.symbol.padEnd(16)} windows ${p.openWindows}  through ${p.dataThroughAt ?? '—'}  stored ${p.lastStoredAt ?? '—'}  lag ${p.lagMinutesAt ?? '—'} min`,
      );
    if (r.at.pairs.length > 30) lines.push(`  … ${r.at.pairs.length - 30} more pairs`);
  }
  lines.push(
    `Now: ${r.now.openPairs} open pairs; closed-minute lag min ${r.now.lagMinutes.min ?? '—'} / median ${r.now.lagMinutes.median ?? '—'} / max ${r.now.lagMinutes.max ?? '—'} min`,
  );
  return lines.join('\n');
}
