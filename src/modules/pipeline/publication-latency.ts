/**
 * Crawl → Review Queue publication latency. Pure: the run records what it measured, this decides
 * whether it is unusually long and which stage is to blame. Observation only; it never changes
 * what is published or when.
 */
export const SLOW_PUBLICATION_MS = 120_000;

/** Stages that run between the crawl and the scan commit, in order. */
const PRE_PUBLICATION_STAGES = ['discover', 'collect', 'lbank', 'daily', 'scan'] as const;

export interface PublicationLatency {
  crawlStartedAt: string;
  publishedAt: string;
  totalMs: number;
  /** Duration of each pre-publication stage that has a timing (`<stage>Ms` in the run metrics). */
  stageMs: Record<string, number>;
  slowestStage: string | null;
  slow: boolean;
}

export function publicationLatency(
  crawlStartedAt: Date,
  publishedAt: Date,
  metrics: Record<string, unknown>,
  thresholdMs = SLOW_PUBLICATION_MS,
): PublicationLatency {
  const stageMs: Record<string, number> = {};
  for (const s of PRE_PUBLICATION_STAGES) {
    const v = metrics[`${s}Ms`];
    if (typeof v === 'number' && Number.isFinite(v)) stageMs[s] = v;
  }
  const slowest = Object.entries(stageMs).sort((a, b) => b[1] - a[1])[0];
  const totalMs = publishedAt.getTime() - crawlStartedAt.getTime();
  return {
    crawlStartedAt: crawlStartedAt.toISOString(),
    publishedAt: publishedAt.toISOString(),
    totalMs,
    stageMs,
    slowestStage: slowest ? slowest[0] : null,
    slow: totalMs > thresholdMs,
  };
}

export function slowPublicationWarning(l: PublicationLatency): string {
  const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
  const where =
    l.slowestStage && l.stageMs[l.slowestStage] !== undefined
      ? `; slowest stage: ${l.slowestStage} (${secs(l.stageMs[l.slowestStage]!)})`
      : '; stage timing unavailable (resumed run)';
  return `SLOW_PUBLICATION: Review Queue published ${secs(l.totalMs)} after the crawl started${where}`;
}
