// Coins Predicts Overview (Task 5): System pulse → Top observed rises after signal (one venue at a
// time) → Review queue and CMC Forward Test → Pipeline status. Every value comes from stored records
// through the existing APIs; the LBank parts refresh on the observation change tokens (Spot and
// Futures separately), the run parts with the shell's overview poll.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { SkeletonBlock } from '../../components/ui';
import { api } from '../../lib/api';
import { fmtUsd } from '../../lib/format';
import { useQueryState } from '../../lib/routes';
import { useApp, useNow } from '../../state/app';
import type { AppConfig } from '../../types/api';

import { notifyObservationChange } from '../observation/changes';
import type { ObservationRow, ObservationVersion } from '../observation/types';

import PipelineStatus from './PipelineStatus';
import { ForwardCard, QueueCard } from './SecondaryCards';
import SystemPulse from './SystemPulse';
import TopRises, { type RiseFilters, filterKey } from './TopRises';
import type {
  Attention,
  RiseSince,
  RiseStatus,
  RiseVenue,
  RiseView,
  TopRiseCoins,
  TopRises as TopRisesData,
} from './types';

/** The observation page's cadence: one small version read while the page is visible. */
const CHECK_MS = 15_000;

const VIEWS: readonly RiseView[] = ['coins', 'events'];
const VENUES: readonly RiseVenue[] = ['spot', 'futures'];
const STATUSES: readonly RiseStatus[] = ['all', 'active', 'final'];
const SINCES: readonly RiseSince[] = ['24h', '7d', '30d', 'all'];
const pick = <T extends string>(xs: readonly T[], v: string, d: T): T =>
  (xs as readonly string[]).includes(v) ? (v as T) : d;

/** What a row shows for its venue: a change in it highlights the row after an automatic reload. */
function signature(r: ObservationRow, venue: RiseVenue): string {
  if (venue === 'spot')
    return [r.status, r.highest?.pct, r.lowest?.pct, r.freshness.dataThrough, r.timeToHigh.ms].join(
      '|',
    );
  const f = r.futuresSampled;
  return [f?.status, f?.highest?.pct, f?.lowest?.pct, f?.observedThrough, f?.timeToHigh.ms].join(
    '|',
  );
}

/** A response kept with the filters (and view) it answers: never shown under other filters. */
interface Keyed<T> {
  key: string;
  data: T;
}

function useObservationFeed(filters: RiseFilters) {
  const [events, setEvents] = useState<Keyed<TopRisesData> | null>(null);
  const [coins, setCoins] = useState<Keyed<TopRiseCoins> | null>(null);
  const [attention, setAttention] = useState<Attention | null>(null);
  const [version, setVersion] = useState<ObservationVersion | null>(null);
  const [checkedAt, setCheckedAt] = useState<number | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);
  const [changed, setChanged] = useState<ReadonlySet<string>>(new Set());
  const tokens = useRef({ spot: '', futures: '' });
  const sigs = useRef<{ key: string; map: Map<string, string> }>({ key: '', map: new Map() });
  /** Each load's number: a slower, older response never overwrites a newer selection. */
  const seq = useRef(0);
  const key = `${filters.view}|${filterKey(filters)}`;

  /**
   * Tokens are read BEFORE the values, so the token kept is never newer than the values shown (as on
   * the observation page): a change committed in between moves it again and is fetched next check.
   */
  const load = useCallback(
    async (auto: boolean) => {
      const q = new URLSearchParams({
        venue: filters.venue,
        status: filters.status,
        since: filters.since,
        limit: '15',
      });
      if (filters.stars) q.set('stars', filters.stars);
      const mine = ++seq.current;
      setLoading(true);
      try {
        const v = await api<ObservationVersion>('observations/version');
        const [r, a] = await Promise.all([
          filters.view === 'events'
            ? api<TopRisesData>(`observations/top-rises?${q}`)
            : api<TopRiseCoins>(`observations/top-rises/coins?${q}`),
          api<Attention>('observations/attention'),
        ]);
        if (mine !== seq.current) return;
        tokens.current = { spot: v.spotToken, futures: v.futuresToken };
        // Events by observation id; coins by CMC id, the representative included in the signature.
        const map =
          filters.view === 'events'
            ? new Map((r as TopRisesData).rows.map((x) => [x.id, signature(x, filters.venue)]))
            : new Map(
                (r as TopRiseCoins).coins.map((c) => [
                  `c${c.cmcId}`,
                  `${c.representativeId}|${c.signals}|${signature(c.representative, filters.venue)}`,
                ]),
              );
        const prev = sigs.current;
        setChanged(
          auto && prev.key === key
            ? new Set([...map].filter(([id, s]) => prev.map.get(id) !== s).map(([id]) => id))
            : new Set(),
        );
        sigs.current = { key, map };
        setVersion(v);
        if (filters.view === 'events') setEvents({ key, data: r as TopRisesData });
        else setCoins({ key, data: r as TopRiseCoins });
        setAttention(a);
        setCheckedAt(Date.now());
        setError(null);
      } catch (e) {
        if (mine === seq.current) setError(e);
      } finally {
        if (mine === seq.current) setLoading(false);
      }
    },
    [filters.view, filters.venue, filters.status, filters.since, filters.stars, key],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  useEffect(() => {
    const check = async () => {
      if (document.hidden) return;
      try {
        const v = await api<ObservationVersion>('observations/version');
        setVersion(v);
        setCheckedAt(Date.now());
        const spot = !!tokens.current.spot && v.spotToken !== tokens.current.spot;
        const futures = !!tokens.current.futures && v.futuresToken !== tokens.current.futures;
        if (spot || futures) {
          await load(true);
          // Open Details / Chart dialogs reload too, as on the observation page.
          notifyObservationChange({ spot, futures });
        } else {
          setAttention(await api<Attention>('observations/attention'));
        }
      } catch {
        /* the shell's 30 s tick reports API errors */
      }
    };
    const id = setInterval(() => void check(), CHECK_MS);
    const onVis = () => void check();
    document.addEventListener('visibilitychange', onVis);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [load]);

  return {
    events: events?.key === key ? events.data : null,
    coins: coins?.key === key ? coins.data : null,
    attention,
    version,
    checkedAt,
    error,
    loading,
    changed,
  };
}

export default function Overview() {
  const { overview: ov, cfg } = useApp();
  const now = useNow(5_000);
  // Unique coins is the default view; ?view=events selects the event-level ranking explicitly.
  const [query, setQuery] = useQueryState({
    view: 'coins',
    venue: 'spot',
    rstatus: 'all',
    since: '7d',
    stars: '',
  });
  const filters = useMemo<RiseFilters>(
    () => ({
      view: pick(VIEWS, query.view, 'coins'),
      venue: pick(VENUES, query.venue, 'spot'),
      status: pick(STATUSES, query.rstatus, 'all'),
      since: pick(SINCES, query.since, '7d'),
      stars: ['1', '2', '3'].includes(query.stars) ? query.stars : '',
    }),
    [query.view, query.venue, query.rstatus, query.since, query.stars],
  );
  const onFilters = useCallback(
    (f: Partial<RiseFilters>) =>
      setQuery({
        ...(f.view !== undefined ? { view: f.view } : {}),
        ...(f.venue !== undefined ? { venue: f.venue } : {}),
        ...(f.status !== undefined ? { rstatus: f.status } : {}),
        ...(f.since !== undefined ? { since: f.since } : {}),
        ...(f.stars !== undefined ? { stars: f.stars } : {}),
      }),
    [setQuery],
  );
  const feed = useObservationFeed(filters);

  return (
    <div className="ov-page">
      {ov ? (
        <SystemPulse
          ov={ov}
          version={feed.version}
          attention={feed.attention}
          checkedAt={feed.checkedAt}
          now={now}
        />
      ) : (
        <div className="panel">
          <SkeletonBlock height={150} label="Loading the system pulse…" />
        </div>
      )}
      <TopRises
        events={feed.events}
        coins={feed.coins}
        error={feed.error}
        loading={feed.loading}
        filters={filters}
        onFilters={onFilters}
        changed={feed.changed}
        checkedAt={feed.checkedAt}
      />
      <div className="grid-2 ov-pair">
        <QueueCard sc={ov ? ov.scan : null} />
        <ForwardCard />
      </div>
      {ov ? (
        <PipelineStatus ov={ov} now={now} />
      ) : (
        <div className="panel">
          <SkeletonBlock height={120} label="Loading the latest run…" />
        </div>
      )}
      <Rules cfg={cfg} />
    </div>
  );
}

/** The ranking constants as /api/config sends them (strategy.ranking). */
interface Ranking {
  version: string;
  points?: Partial<Record<'3' | '7' | '30', number>>;
  strengthCap?: string | number;
}

function Rules({ cfg }: { cfg: AppConfig }) {
  const st = cfg.strategy,
    r = st.rules;
  const ranking = st.ranking as Ranking | undefined;
  const overrides = st.overrides;
  const items = [
    `Rank ${String(r.rankMin)}–${String(r.rankMax)} (current CMC rank, inclusive).`,
    `Circulating market cap at least ${fmtUsd(r.minMarketCapUsd as string | number | undefined)}.`,
    "Listed at least 60 × 24 h since CMC's date added (exactly 60 days qualifies).",
    'Not a stablecoin or tokenized stock or asset (CMC tags plus versioned overrides). Fan tokens stay eligible.',
    st.lbank?.requireManualVerification
      ? 'An LBank Spot pair (any quote currency), unambiguously mapped and verified tradable by you.'
      : `An LBank Spot pair (any quote currency) in the Markets list of CMC's LBank page, unambiguously mapped. The list refreshes every ${st.lbank ? st.lbank.refreshDays : 30} days or on demand.`,
    `VMC = volume ÷ market cap. Current = the rolling-24h quote, stale after ${st.maxQuoteAgeMinutes} min.`,
    'Means of completed UTC daily ratios over exactly the last 3, 7, 14 and 30 days. A missing or invalid day makes only its windows N/A.',
    `YES when current ≥ ${String(r.passMultiple)} × the mean (3d, 7d, 30d; 14d is context only). Stars = number of YES.`,
    ranking
      ? `Queue order (${ranking.version}): stars, then weighted points (3d ${ranking.points?.['3']} · 7d ${ranking.points?.['7']} · 30d ${ranking.points?.['30']} per YES; an N/A earns none and makes the score a lower bound), complete scores first, then weighted strength (multiples capped at ${ranking.strengthCap}), then the 3-day multiple, then CMC id. Weights are a product choice, not a probability.`
      : null,
  ].filter((x): x is string => !!x);
  const overridesText =
    'version' in overrides ? overrides.version : 'error' in overrides ? overrides.error : '—';
  return (
    <details className="panel rules">
      <summary>
        <h2>How Tier 1 decides</h2>
        <span className="hint">{`${st.rulesetVersion}, overrides ${overridesText || '—'}`}</span>
      </summary>
      <div>
        <ol className="rule-list">
          {items.map((t, i) => (
            <li key={i}>{t}</li>
          ))}
        </ol>
      </div>
    </details>
  );
}
