// The Review Queue preview (CMC VMC candidates for human review) and the CMC Forward Test card (a
// separate daily-high methodology). Neither is an LBank price result.
import { useEffect, useState } from 'react';
import { Link } from 'react-router';

import { Logo, SkeletonBlock, Stars } from '../../components/ui';
import { api, errorMessage } from '../../lib/api';
import { QUEUE, RUN, statusText } from '../../lib/constants';
import { fmtAgo, fmtDay, fmtInt, fmtTime, fmtVmc } from '../../lib/format';
import { pathOf } from '../../lib/routes';
import { useApp } from '../../state/app';
import type { ScanSummary } from '../../types/api';

import type { ForwardSummary } from '../forward/types';

import { Badge, both } from './SystemPulse';
import type { QueueSheet, ScanCountsDetail } from './types';

const PREVIEW = 8;

export function QueueCard({ sc }: { sc: ScanSummary | null }) {
  const { openCoin } = useApp();
  const [state, setState] = useState<{
    key: string | null;
    data: QueueSheet | null;
    error: unknown;
  }>({ key: null, data: null, error: null });
  const key = sc ? `${sc.batchId}:${sc.finishedAt}` : null;
  useEffect(() => {
    if (!key || state.key === key) return undefined;
    let cancelled = false;
    api<QueueSheet>(`scan?sheet=queue&limit=${PREVIEW}`).then(
      (data) => !cancelled && setState({ key, data, error: null }),
      (error: unknown) => !cancelled && setState({ key: null, data: null, error }),
    );
    return () => {
      cancelled = true;
    };
  }, [key, state.key]);
  const c = (sc?.counts ?? {}) as ScanCountsDetail;
  return (
    <section className="panel ov-side" aria-labelledby="ov-queue-h">
      <div className="panel-head">
        <h2 id="ov-queue-h">Review queue</h2>
        <Link className="link" to={pathOf('queue')}>
          Open the full queue
        </Link>
      </div>
      <p className="muted small">
        CMC volume-to-market-cap (VMC) candidates of the latest scan, by stars and weighted points:
        coins for a human chart review, not ranked by any later price move.
      </p>
      {sc ? (
        <p
          className="small ov-queue-meta"
          title={`Batch ${sc.batchId}; scan as of ${both(String(sc.asOf))}`}
        >
          {`${fmtInt(c.queue ?? 0)} in the queue · ${statusText(QUEUE, sc.queueStatus)} · as of ${fmtTime(String(sc.asOf))}`}
          {c.assets !== undefined
            ? ` · ${fmtInt(c.assets)} listed → ${fmtInt(c.screened ?? c.assets)} ranked 1–1,200 → ${fmtInt(c.eligible ?? 0)} eligible`
            : ''}
        </p>
      ) : null}
      {!sc ? (
        <div className="empty">No scan yet.</div>
      ) : state.error ? (
        <div className="error">Could not load the queue: {errorMessage(state.error)}</div>
      ) : !state.data ? (
        <SkeletonBlock height={120} />
      ) : !state.data.rows.length ? (
        <div className="empty">No coin reached a star in the latest scan.</div>
      ) : (
        <ul className="ov-qlist">
          {state.data.rows.map((r) => (
            <li key={r.cmcId}>
              <button
                type="button"
                onClick={() => openCoin(r.cmcId, state.data!.batchId)}
                title={`${r.name} · CMC id ${r.cmcId} · current VMC ${fmtVmc(r.currentVmc)}`}
              >
                <span className="muted ov-qn">{`#${r.queueOrder ?? '—'}`}</span>
                <Logo cmcId={r.cmcId} size={20} />
                <b>{r.symbol}</b>
                <Stars n={r.stars} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function ForwardCard() {
  const { dataVersion } = useApp();
  const [s, setS] = useState<ForwardSummary | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    api<ForwardSummary>('forward').then(
      (x) => {
        setS(x);
        setFailed(false);
      },
      () => setFailed(true),
    );
  }, [dataVersion]);
  const by = s?.counts.byStatus;
  const active = by ? (by.OPEN ?? 0) + (by.TRACKING ?? 0) + (by.AWAITING_FINAL_DAY ?? 0) : 0;
  const last = s?.lastUpdate;
  return (
    <section className="panel ov-side" aria-labelledby="ov-fwd-h">
      <div className="panel-head">
        <h2 id="ov-fwd-h">CMC Forward Test — separate daily-high methodology</h2>
        <Link className="link" to={pathOf('forward')}>
          Open its results
        </Link>
      </div>
      <p className="muted small">
        Star events detected before the LBank cutover, measured with CMC USD daily Highs (not LBank
        Spot or Futures prices). A peak measurement for research, not trading performance.
      </p>
      {failed ? (
        <div className="empty">The forward-test summary could not be loaded.</div>
      ) : !s || !by ? (
        <SkeletonBlock height={90} />
      ) : (
        <dl className="ov-kv">
          <div>
            <dt>Events</dt>
            <dd>{fmtInt(s.counts.events)}</dd>
          </div>
          <div>
            <dt>Still measuring</dt>
            <dd>{fmtInt(active)}</dd>
          </div>
          <div>
            <dt>Final</dt>
            <dd>{fmtInt(by.FINAL ?? 0)}</dd>
          </div>
          <div>
            <dt>Rules</dt>
            <dd>{s.rulesVersion}</dd>
          </div>
          <div className="wide">
            <dt>Last High check</dt>
            <dd>
              {last ? (
                <>
                  <Badge
                    tone={
                      last.status === 'succeeded'
                        ? 'good'
                        : last.status === 'failed'
                          ? 'bad'
                          : 'warn'
                    }
                  >
                    {statusText(RUN, last.status)}
                  </Badge>{' '}
                  <span className="muted">{`${fmtAgo(last.startedAt)}, data through ${fmtDay(last.updateDate)} UTC`}</span>
                </>
              ) : (
                <span className="muted">none yet</span>
              )}
            </dd>
          </div>
        </dl>
      )}
    </section>
  );
}
