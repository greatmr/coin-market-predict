// System Pulse: the last published scan, Spot data through, Futures observed through and the
// attention checks, each from stored records with its own definition (no combined health score).
import type { ReactNode } from 'react';
import { Link } from 'react-router';

import { Icon } from '../../components/icons';
import { RUN, statusText } from '../../lib/constants';
import { fmtAgo, fmtExact, fmtInt, fmtMs, fmtTime, shortId, utc } from '../../lib/format';
import { pathOf } from '../../lib/routes';
import { useApp } from '../../state/app';
import type { Overview } from '../../types/api';

import type { ObservationVersion } from '../observation/types';

import type { Attention } from './types';

export type Tone = 'good' | 'warn' | 'bad' | 'info' | 'none';

/** A status with a dot, an icon-like glyph and words (never colour alone). */
export function Badge({
  tone,
  children,
  title,
}: {
  tone: Tone;
  children: ReactNode;
  title?: string;
}) {
  const glyph = tone === 'good' ? '✓' : tone === 'warn' ? '!' : tone === 'bad' ? '✕' : '•';
  return (
    <span className={`ov-badge ${tone}`} title={title}>
      <i aria-hidden="true">{glyph}</i>
      {children}
    </span>
  );
}

/** Two instants for a tooltip: the display zone (Asia/Tehran by default) and UTC. */
export const both = (iso: string | null | undefined): string =>
  iso ? `${fmtExact(iso)} (${utc(iso)})` : '—';

function Card({
  icon,
  label,
  value,
  title,
  children,
}: {
  icon: string;
  label: string;
  value: ReactNode;
  title?: string;
  children: ReactNode;
}) {
  return (
    <div className="ov-card" title={title}>
      <div className="ov-card-head">
        <span className="ov-icon" aria-hidden="true">
          <Icon name={icon} />
        </span>
        <span className="ov-label">{label}</span>
      </div>
      <div className="ov-value">{value}</div>
      <div className="ov-foot">{children}</div>
    </div>
  );
}

/** Whole closed minutes on LBank's side (5 s margin) not yet fetched for the oldest open window. */
export function spotLagMinutes(through: string | null, now: number): number | null {
  if (!through) return null;
  const closedNow = Math.floor((now - 5_000) / 60_000) * 60_000;
  return Math.max(0, Math.floor((closedNow - Date.parse(through)) / 60_000));
}

export interface AttentionItem {
  key: string;
  label: string;
  n: number;
  to: string;
  hint: string;
}

export function attentionItems(ov: Overview, att: Attention | null): AttentionItem[] | null {
  if (!att) return null;
  const spotPage = pathOf('observation');
  return [
    {
      key: 'gaps',
      label: 'Open Spot windows with coverage gaps',
      n: att.spot.activeWithGaps,
      to: `${spotPage}?status=ACTIVE&cov=partial`,
      hint: 'ACTIVE observations with at least one gap so far (candle or trade evidence); gaps are retried until the window end + 24 h.',
    },
    {
      key: 'verify',
      label: 'Spot rows waiting for trade checks',
      n: att.spot.awaitingVerification,
      to: `${spotPage}?status=ACTIVE`,
      hint: 'ACTIVE observations with the reason VERIFICATION_PENDING: some candle minutes still need their trades verified.',
    },
    {
      key: 'pairs',
      label: 'Spot pairs whose last LBank fetch failed',
      n: att.spot.pairsWithFetchErrors,
      to: pathOf('data'),
      hint: 'Pairs of open observations whose last LBank fetch ended in an error or “unsupported”.',
    },
    {
      key: 'futures',
      label: 'Last Futures request failed',
      n: att.futures.lastPoll && !att.futures.lastPoll.ok ? 1 : 0,
      to: `${spotPage}?venue=futures`,
      hint: 'The most recent once-a-minute Futures request did not return a valid response (it is retried the next minute).',
    },
    {
      key: 'pipeline',
      label: 'Pipeline notices (on Runs & health)',
      n: ov.banners.length,
      to: pathOf('batches'),
      hint: ov.banners.length
        ? ov.banners.join('\n')
        : 'Notices from the latest run: a failed batch or analysis, a failed export or a crawl older than the quote age limit.',
    },
  ];
}

export default function SystemPulse({
  ov,
  version,
  attention,
  checkedAt,
  now,
}: {
  ov: Overview;
  version: ObservationVersion | null;
  attention: Attention | null;
  checkedAt: number | null;
  now: number;
}) {
  const { can } = useApp();
  const run = ov.latestRun;
  const pub = ov.publication ?? null;
  const scanFailed = ov.latestScanStatus?.status === 'failed';
  const runBad = run && ['failed', 'interrupted'].includes(run.status);
  const running = run?.status === 'running';

  const spotThrough = version?.spot.oldestOpenDataThrough ?? null;
  const lag = spotLagMinutes(spotThrough, now);
  const futThrough = version?.futures.oldestOpenObservedThrough ?? null;
  const poll = attention?.futures.lastPoll ?? version?.futures.lastPoll ?? null;
  const items = attentionItems(ov, attention);
  const flagged = items ? items.filter((i) => i.n > 0) : [];

  const overall: [Tone, string] = runBad
    ? ['bad', `Latest run ${statusText(RUN, run.status).toLowerCase()}`]
    : !items
      ? ['none', 'Checking…']
      : flagged.length || (lag !== null && lag >= 2)
        ? ['warn', `${flagged.length + (lag !== null && lag >= 2 ? 1 : 0)} need attention`]
        : ['good', 'All checks clear'];

  const sch = ov.schedule;
  return (
    <section className="panel ov-pulse" aria-labelledby="ov-pulse-h">
      <div className="panel-head">
        <h2 id="ov-pulse-h">System pulse</h2>
        {overall[0] !== 'none' ? <Badge tone={overall[0]}>{overall[1]}</Badge> : null}
        <span
          className="hint"
          title={`Pipeline schedule (configuration PIPELINE_CRON, UTC): ${sch.cron}`}
        >
          {sch.enabled
            ? `Pipeline cron ${sch.cron} UTC · next run ${fmtTime(sch.nextRunAt)}`
            : 'Automatic runs off'}
          {checkedAt ? ` · checked ${fmtAgo(new Date(checkedAt).toISOString(), now)}` : ''}
        </span>
      </div>
      <div className="ov-cards">
        <Card
          icon="queue"
          label="Last published scan"
          value={pub?.committedAt ? fmtTime(pub.committedAt) : '—'}
          title={
            pub
              ? `Review Queue of batch ${pub.batchId}\nCrawl started ${both(pub.crawlStartedAt)}\nPublished (scan committed) ${both(pub.committedAt)}\nScan stage recorded ${both(pub.scanStageFinishedAt)} — the LBank observation window start\n${pub.totalMs !== null ? `Crawl start → publication: ${fmtMs(pub.totalMs)}${pub.slow ? ` (over the ${fmtMs(pub.slowThresholdMs)} slow-publication rule)` : ''}` : ''}`
              : undefined
          }
        >
          {!pub ? (
            <span className="muted">No published scan yet.</span>
          ) : (
            <>
              <Badge
                tone={
                  pub.queueStatus === 'PUBLISHED' || pub.queueStatus === 'EMPTY' ? 'good' : 'bad'
                }
              >
                {pub.queueStatus === 'PUBLISHED'
                  ? 'Published'
                  : pub.queueStatus === 'EMPTY'
                    ? 'Published (empty)'
                    : 'Withheld'}
              </Badge>
              {pub.totalMs !== null ? (
                <span className={pub.slow ? 'ov-warn-text' : 'muted'}>
                  {`${fmtMs(pub.totalMs)} after crawl${pub.slow ? ' · slow' : ''}`}
                </span>
              ) : null}
              {pub.runId ? (
                can('health:read') ? (
                  <Link to={pathOf('batches')} className="ov-id" title={`Run ${pub.runId}`}>
                    {`run ${shortId(pub.runId)}`}
                  </Link>
                ) : (
                  <code
                    className="ov-id"
                    title={`Run ${pub.runId}`}
                  >{`run ${shortId(pub.runId)}`}</code>
                )
              ) : null}
            </>
          )}
          {running ? (
            <Badge tone="info">{`Run in progress: ${run.currentStageLabel ?? run.currentStage ?? 'starting'}`}</Badge>
          ) : runBad || scanFailed ? (
            <Badge tone="bad" title={run?.error ?? ov.latestScanStatus?.error ?? undefined}>
              {scanFailed
                ? 'Latest analysis failed: earlier scan shown'
                : `Latest run ${statusText(RUN, run!.status).toLowerCase()}`}
            </Badge>
          ) : null}
        </Card>

        <Card
          icon="observation"
          label="Spot data through"
          value={spotThrough ? fmtTime(spotThrough) : '—'}
          title={
            spotThrough
              ? `Oldest open LBank Spot window: one-minute candles fetched through ${both(spotThrough)} (exclusive); its verified trades lie before it.${version?.spot.newestOpenDataThrough ? `\nNewest open window through ${both(version.spot.newestOpenDataThrough)}.` : ''}\nLag = whole closed minutes not fetched yet (normal: 0, or 1 just before the minute cycle finishes).`
              : 'No open Spot window.'
          }
        >
          {spotThrough && lag !== null ? (
            <Badge tone={lag <= 1 ? 'good' : 'warn'}>
              {lag === 0 ? 'Up to date' : `${lag} closed min behind`}
            </Badge>
          ) : (
            <span className="muted">No open Spot window</span>
          )}
          {attention ? (
            <span className="muted">{`oldest of ${fmtInt(attention.spot.openWindows)} open windows`}</span>
          ) : null}
          <Link to={`${pathOf('observation')}?venue=spot`} className="ov-id">
            Spot table
          </Link>
        </Card>

        <Card
          icon="observation"
          label="Futures observed through"
          value={futThrough ? fmtTime(futThrough) : '—'}
          title={`LBank Futures, observed-quote method (lbank-futures-quote-1), open rows: the oldest “observed through” = when our latest eligible response for that row was received (our clock). Prices are sampled about once a minute; this is coverage, not order-execution latency.${futThrough ? `\nOldest open row through ${both(futThrough)}.` : ''}${poll ? `\nLast Futures request answered ${both(poll.fetchedAt)}${poll.ok ? '' : ' — failed, retried next minute'}.` : ''}\nOlder-method rows use LBank’s snapshot time instead and are not part of this value.`}
        >
          {futThrough ? (
            <span className="muted">{`${fmtAgo(futThrough, now)} (response receipt)`}</span>
          ) : (
            <span className="muted">No open Futures row</span>
          )}
          {poll ? (
            <Badge
              tone={poll.ok ? 'info' : 'warn'}
              title="Whether the most recent once-a-minute Futures request succeeded. No stored freshness rule exists for Futures, so its age is shown, not judged."
            >
              {poll.ok
                ? `Last request answered ${fmtAgo(poll.fetchedAt, now)}`
                : `Last request failed ${fmtAgo(poll.fetchedAt, now)}`}
            </Badge>
          ) : (
            <span className="muted">No Futures request recorded</span>
          )}
          <Link to={`${pathOf('observation')}?venue=futures`} className="ov-id">
            Futures table
          </Link>
        </Card>

        <Card
          icon="batches"
          label="Gaps / attention"
          value={
            !items
              ? '—'
              : flagged.length
                ? `${flagged.length} of ${items.length} checks`
                : `0 of ${items.length} checks`
          }
          title="Each check has its own stored definition; the counts are never added into one total."
        >
          {!items ? (
            <span className="muted">Loading the checks…</span>
          ) : flagged.length ? (
            <ul className="ov-att">
              {flagged.map((i) => (
                <li key={i.key} title={i.hint}>
                  <Link to={i.to}>{`${i.label}: ${fmtInt(i.n)}`}</Link>
                </li>
              ))}
            </ul>
          ) : (
            <Badge tone="good" title={items.map((i) => `${i.label}: 0`).join('\n')}>
              No gap, fetch failure or notice
            </Badge>
          )}
        </Card>
      </div>
    </section>
  );
}
