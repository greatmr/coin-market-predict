// Pipeline status: the newest run and its stage records (pipeline_stage), in the pipeline's own
// order, each with its recorded times. Nothing is inferred: a stage without a record says so.
import { useState } from 'react';
import { Link } from 'react-router';

import { apiPost, errorMessage } from '../../lib/api';
import { RUN, STAGES, statusText } from '../../lib/constants';
import { toast } from '../../lib/feedback';
import { fmtInt, fmtMs, fmtTime, tz } from '../../lib/format';
import { pathOf } from '../../lib/routes';
import { useApp } from '../../state/app';
import type { OperateResult, Overview, PipelineStage } from '../../types/api';

import { Badge, type Tone, both } from './SystemPulse';

/** HH:mm:ss in the display time zone (Asia/Tehran by default). */
export const clockSec = (iso: string): string =>
  new Date(iso).toLocaleTimeString('en-GB', {
    timeZone: tz(),
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });

const STAGE_TONE: Record<string, Tone> = {
  succeeded: 'good',
  failed: 'bad',
  running: 'info',
  skipped: 'none',
};

/** Pre-publication stages (publication-latency.ts): the ones a slow publication is measured over. */
const PRE_PUBLICATION = ['discover', 'collect', 'lbank', 'daily', 'scan'];

export default function PipelineStatus({ ov, now }: { ov: Overview; now: number }) {
  const { can } = useApp();
  const run = ov.latestRun;
  const pub = ov.publication ?? null;
  if (!run)
    return (
      <section className="panel ov-pipe" aria-labelledby="ov-pipe-h">
        <div className="panel-head">
          <h2 id="ov-pipe-h">Pipeline status</h2>
        </div>
        <div className="empty">No pipeline run recorded yet.</div>
      </section>
    );
  const running = run.status === 'running';
  const byStage = new Map<string, PipelineStage>((run.stages ?? []).map((s) => [s.stage, s]));
  const runBatch = typeof run.metrics?.batchId === 'string' ? run.metrics.batchId : null;
  // The slow-publication rule applies to this run only when it published the batch shown.
  const thisPub = pub && pub.runId === run.id && pub.batchId === runBatch ? pub : null;
  const dur = (s: PipelineStage) =>
    s.startedAt && s.finishedAt ? Date.parse(s.finishedAt) - Date.parse(s.startedAt) : null;
  const slowest = thisPub?.slow
    ? PRE_PUBLICATION.map((k) => byStage.get(k))
        .filter((s): s is PipelineStage => !!s && dur(s) !== null)
        .sort((a, b) => dur(b)! - dur(a)!)[0]?.stage
    : undefined;
  const total =
    run.startedAt && run.finishedAt
      ? Date.parse(run.finishedAt) - Date.parse(run.startedAt)
      : run.startedAt && running
        ? now - Date.parse(run.startedAt)
        : null;
  const degraded = Array.isArray(run.metrics?.degraded) ? run.metrics.degraded : [];
  const runTone: Tone =
    run.status === 'succeeded'
      ? 'good'
      : run.status === 'running'
        ? 'info'
        : run.status === 'partial'
          ? 'warn'
          : run.status === 'failed' || run.status === 'interrupted'
            ? 'bad'
            : 'none';

  return (
    <section className="panel ov-pipe" aria-labelledby="ov-pipe-h">
      <div className="panel-head">
        <h2 id="ov-pipe-h">Pipeline status</h2>
        <Badge tone={runTone}>{statusText(RUN, run.status)}</Badge>
        <code className="ov-id" title={`Pipeline run ${run.id}`}>
          {run.id}
        </code>
        <span className="hint">
          {`slot ${fmtTime(run.slotTime)} · ${run.kind}`}
          {total !== null
            ? running
              ? ` · running for ${fmtMs(total)}`
              : ` · run took ${fmtMs(total)}`
            : ' · total time unavailable'}
        </span>
        {can('health:read') ? (
          <Link className="link" to={pathOf('batches')}>
            Runs &amp; health
          </Link>
        ) : null}
      </div>
      {thisPub && thisPub.totalMs !== null ? (
        <p className={`small ${thisPub.slow ? 'ov-warn-text' : 'muted'}`}>
          {`Review Queue published ${fmtMs(thisPub.totalMs)} after the crawl started`}
          {thisPub.slow
            ? ` — slow (over ${fmtMs(thisPub.slowThresholdMs)})${slowest ? `; longest stage before publication: ${STAGES.find(([k]) => k === slowest)?.[1] ?? slowest}` : ''}.`
            : '.'}
        </p>
      ) : null}
      <ol className="ov-stages" aria-label="Pipeline stages in order">
        {STAGES.map(([k, label], i) => {
          const s = byStage.get(k);
          const d = s ? dur(s) : null;
          const attempts = typeof s?.attempts === 'number' ? s.attempts : 1;
          const state = s ? statusText(RUN, s.status) : running ? 'Not reached' : 'No record';
          return (
            <li
              key={k}
              className={`ov-stage ${s?.status ?? 'none'}${k === slowest ? ' slow' : ''}${run.currentStage === k && running ? ' current' : ''}`}
              title={
                s
                  ? `${label}: ${state}\nStarted ${both(s.startedAt)}\nFinished ${both(s.finishedAt)}${attempts > 1 ? `\nAttempts: ${attempts}` : ''}${s.error ? `\n${s.error}` : ''}`
                  : `${label}: no stage record for this run`
              }
            >
              {i > 0 ? (
                <span className="ov-arrow" aria-hidden="true">
                  →
                </span>
              ) : null}
              <span className="ov-stage-name">{label}</span>
              <span className={`ov-stage-status ${s ? (STAGE_TONE[s.status] ?? 'none') : 'none'}`}>
                <i aria-hidden="true">
                  {!s
                    ? '–'
                    : s.status === 'succeeded'
                      ? '✓'
                      : s.status === 'failed'
                        ? '✕'
                        : s.status === 'running'
                          ? '…'
                          : '•'}
                </i>
                {state}
              </span>
              <span className="ov-stage-time">
                {s?.finishedAt && d !== null
                  ? `took ${fmtMs(d)}`
                  : s?.startedAt && s.status === 'running'
                    ? `running ${fmtMs(now - Date.parse(s.startedAt))}`
                    : s
                      ? 'Time unavailable'
                      : ''}
              </span>
              <span className="ov-stage-at muted">
                {s?.finishedAt
                  ? `finished ${clockSec(s.finishedAt)}`
                  : s?.startedAt
                    ? `started ${clockSec(s.startedAt)}`
                    : ''}
              </span>
              {attempts > 1 ? (
                <span className="ov-warn-text small">{`${fmtInt(attempts)} attempts`}</span>
              ) : null}
              {k === slowest ? (
                <span className="ov-warn-text small">longest before publication</span>
              ) : null}
            </li>
          );
        })}
      </ol>
      {degraded.length ? (
        <ul className="notes small">
          {degraded.map((d, i) => (
            <li key={i}>{String(d)}</li>
          ))}
        </ul>
      ) : null}
      {run.error ? <div className="error small">{run.error}</div> : null}
      <div className="ov-pipe-foot small muted">
        <span>{`Times in ${tz()}; hover a stage for exact start and finish (with UTC).`}</span>
        {can('scan:operate') ? <RescanButton /> : null}
      </div>
    </section>
  );
}

function RescanButton() {
  const { refresh } = useApp();
  const [busy, setBusy] = useState(false);
  const rescan = async () => {
    setBusy(true);
    try {
      const r = await apiPost<OperateResult>('scan/rescan', {});
      if (r.ok)
        toast(`Reprocessed. The queue now has ${r.counts ? fmtInt(r.counts.queue) : '?'} coins.`);
      else toast(`Not reprocessed: ${r.reason}`, 'warning');
      await refresh(true);
    } catch (err) {
      toast(`Reprocess failed: ${errorMessage(err)}`, 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <button
      type="button"
      className="btn small"
      disabled={busy}
      title="Recompute the latest stored batch from saved data (no crawling) and export it again"
      onClick={rescan}
    >
      {busy ? 'Reprocessing…' : 'Reprocess latest batch'}
    </button>
  );
}
