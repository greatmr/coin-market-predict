// The Excel export dialog's filters as the API query (count and file use the same one) and as text.

export interface ExportCoin {
  cmcId: number;
  symbol: string;
  name: string;
  events: number;
}

export interface ExportFilters {
  /** One asset, by CMC id; null = every coin. */
  coin: ExportCoin | null;
  /** Asia/Tehran calendar dates (YYYY-MM-DD), inclusive; '' = open. */
  from: string;
  to: string;
  market: 'all' | 'spot' | 'futures';
  stars: '' | '1' | '2' | '3';
  group: 'all' | 'in_progress' | 'completed' | 'unavailable';
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** The query string of `observations/export/count` and `observations/export.xlsx`. */
export function exportQuery(f: ExportFilters): string {
  const q = new URLSearchParams();
  if (f.coin) q.set('cmcId', String(f.coin.cmcId));
  if (DATE.test(f.from)) q.set('from', f.from);
  if (DATE.test(f.to)) q.set('to', f.to);
  q.set('market', f.market);
  if (f.stars) q.set('stars', f.stars);
  q.set('group', f.group);
  return q.toString();
}

const MARKET = { all: 'All', spot: 'Spot only', futures: 'Futures only' } as const;
const GROUP = {
  all: 'All',
  in_progress: 'In progress',
  completed: 'Completed',
  unavailable: 'Unavailable',
} as const;

/** The selected filters in one line. */
export function filterSummary(f: ExportFilters): string {
  const dates =
    f.from && f.to
      ? `${f.from} to ${f.to}`
      : f.from
        ? `from ${f.from}`
        : f.to
          ? `to ${f.to}`
          : 'all dates';
  return [
    `Coin: ${f.coin ? `${f.coin.symbol} (CMC id ${f.coin.cmcId})` : 'All'}`,
    `Signal start: ${dates} (Asia/Tehran)`,
    `Market: ${MARKET[f.market]}`,
    `Stars: ${f.stars || 'All'}`,
    `Status: ${GROUP[f.group]}`,
  ].join(' · ');
}
