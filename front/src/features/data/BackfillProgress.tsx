// Progress of the LBank backfill of the legacy signals (docs/lbank-backfill.md § 8) on the Data page:
// the job's phase, a pause and its reason, the series downloaded, the trade checks and the events
// built, and the archives. Read from GET /api/legacy-observations/progress; refreshed every minute
// while the run is not done. Data only: no result of the backfill is shown here.
import { useCallback, useEffect, useState } from 'react';

import { Kv, LoadError, SkeletonBlock } from '../../components/ui';
import { api } from '../../lib/api';
import { fmtAgo, fmtBytes, fmtInt, fmtTime } from '../../lib/format';
import { useApp } from '../../state/app';

interface Series {
  total: number;
  done: number;
  unsupported: number;
  failing: number;
  through: { oldest: string | null; newest: string | null };
}
interface Archive {
  days: number;
  bars: number;
  compressedBytes: number;
  uncompressedBytes: number;
}
export interface BackfillProgressView {
  cohort: string;
  enabled: boolean;
  followMinutes: number;
  started: boolean;
  phase: string | null;
  phaseAt: string | null;
  pausedReason: string | null;
  pausedAt: string | null;
  lastTickAt: string | null;
  createdAt: string | null;
  range: { from: string; until: string } | null;
  requests: { spot: number; futures: number };
  spot: Series;
  futures: Series;
  trades: { minutes: number; verified: number };
  events: { total: number | null; built: number };
  archive: { spot: Archive; futures: Archive };
  storageBytes: number;
}

const PHASES: Record<string, string> = {
  plan: 'Planning',
  candles: 'Step 1 of 2 · downloading 1-minute candles',
  verify: 'Step 2 of 2 · checking Spot trades and building the observations',
  build: 'Step 2 of 2 · building the observations',
  done: 'History done · keeping every pair up to date',
};

const pct = (a: number, b: number) => (b > 0 ? `${Math.floor((a / b) * 100)} %` : '—');

function Bar({
  label,
  done,
  total,
  note,
}: {
  label: string;
  done: number;
  total: number;
  note?: string;
}) {
  return (
    <div className="item-progress">
      <div className="small">
        <b>{label}</b>
        <span className="muted">{` · ${fmtInt(done)} of ${fmtInt(total)} (${pct(done, total)})${note ? ` · ${note}` : ''}`}</span>
      </div>
      <progress className="bar" max={Math.max(total, 1)} value={done} />
    </div>
  );
}

const seriesNote = (s: Series) =>
  [
    s.unsupported ? `${fmtInt(s.unsupported)} not served by LBank` : '',
    s.failing ? `${fmtInt(s.failing)} with a failed page (retried)` : '',
  ]
    .filter(Boolean)
    .join(' · ');

/** How far a venue's series reach: the least advanced one, and the most when they differ. */
const through = (s: Series) =>
  !s.through.oldest
    ? '—'
    : s.through.newest && s.through.newest !== s.through.oldest
      ? `${fmtTime(s.through.oldest)} – ${fmtTime(s.through.newest)}`
      : fmtTime(s.through.oldest);

export default function BackfillProgress() {
  const { dataVersion } = useApp();
  const [p, setP] = useState<BackfillProgressView | null>(null);
  const [error, setError] = useState<unknown>(null);

  const load = useCallback(async () => {
    try {
      setP(await api<BackfillProgressView>('legacy-observations/progress'));
      setError(null);
    } catch (e) {
      console.error(e);
      setError(e);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [dataVersion, load]);
  // Refreshed while the job runs: the history first, then following the present.
  const running = !!p && p.started && p.enabled;
  useEffect(() => {
    if (!running) return;
    const t = window.setInterval(() => void load(), 60_000);
    return () => window.clearInterval(t);
  }, [running, load]);

  const arch = p ? [p.archive.spot, p.archive.futures] : [];
  const compressed = arch.reduce((s, a) => s + a.compressedBytes, 0);
  const uncompressed = arch.reduce((s, a) => s + a.uncompressedBytes, 0);

  return (
    <div className="panel">
      <div className="panel-head">
        <h2>LBank backfill of the legacy signals</h2>
        {p?.lastTickAt ? <span className="hint">{`last step ${fmtAgo(p.lastTickAt)}`}</span> : null}
      </div>
      {error ? (
        <LoadError error={error} />
      ) : !p ? (
        <SkeletonBlock height={160} />
      ) : !p.started ? (
        <p className="muted small">
          {p.enabled
            ? 'Switched on; the first step has not run yet.'
            : 'Not started. The job is switched off (LBANK_BACKFILL_ENABLED).'}
        </p>
      ) : (
        <>
          <p className="small">
            <b>{PHASES[p.phase ?? ''] ?? p.phase}</b>
            <span className="muted">
              {p.phaseAt ? ` · since ${fmtTime(p.phaseAt)}` : ''}
              {!p.enabled && p.phase !== 'done' ? ' · the job is switched off' : ''}
            </span>
          </p>
          {p.pausedReason ? (
            <p className="small bf-banner">
              {`Paused ${p.pausedAt ? fmtAgo(p.pausedAt) : ''}: a live LBank job is under pressure (${p.pausedReason}). The backfill waits so the live jobs come first.`}
            </p>
          ) : null}
          <div className="grid-2">
            <Bar
              label="Spot pairs: history downloaded"
              done={p.spot.done}
              total={p.spot.total}
              note={seriesNote(p.spot)}
            />
            <Bar
              label="Futures contracts: history downloaded"
              done={p.futures.done}
              total={p.futures.total}
              note={seriesNote(p.futures)}
            />
          </div>
          {p.events.total ? (
            <Bar
              label="Old signals rebuilt"
              done={p.events.built}
              total={p.events.total}
              note={
                p.trades.minutes
                  ? `${fmtInt(p.trades.minutes)} trade minutes checked, ${fmtInt(p.trades.verified)} verified`
                  : 'starts after the downloads'
              }
            />
          ) : null}
          <Kv
            pairs={[
              p.range && [
                'Range',
                `${fmtTime(p.range.from, { year: true })} → ${fmtTime(p.range.until, { year: true })}${p.followMinutes ? `, then kept up to date (topped up every ${p.followMinutes} min)` : ''}`,
              ],
              ['Data through', `Spot ${through(p.spot)} · Futures ${through(p.futures)}`],
              [
                'Requests',
                `Spot ${fmtInt(p.requests.spot)} · Futures ${fmtInt(p.requests.futures)}`,
              ],
              [
                'Archived',
                `${fmtInt(p.archive.spot.bars + p.archive.futures.bars)} candles in ${fmtInt(p.archive.spot.days + p.archive.futures.days)} day archives · ${fmtBytes(compressed)} (${fmtBytes(uncompressed)} uncompressed)`,
              ],
              ['Storage', `${fmtBytes(p.storageBytes)} in the lbank_bf_* tables`],
              p.createdAt ? ['Started', fmtTime(p.createdAt, { year: true })] : null,
            ]}
          />
        </>
      )}
    </div>
  );
}
