/**
 * README § 6.2 golden check: the engine's trades for the snapshot's events against the Lab's
 * golden_trades_*.csv, row by row (event id, entry time and price, exit time, reason, return on
 * margin to 4 decimals), and its totals against golden_summary.json. Pure.
 */

export interface GoldenRow {
  eventId: string;
  symbol: string;
  side: string;
  entryAt: string;
  entryPrice: string;
  exitAt: string;
  reason: string;
  retPct: string;
  worstCase: boolean;
}

export interface GoldenTotals {
  tradesFromRule: number;
  positionsTaken: number;
  netUsdt: number;
}

/** A trade as compared: the engine's fields that the golden file carries. */
export interface ComparableTrade {
  id: string;
  sym: string;
  side: string;
  tE: number;
  pE: number;
  tX: number;
  reason: string;
  retPct: number;
  worstCase: boolean;
}

export function parseGoldenCsv(text: string): GoldenRow[] {
  const lines = text.trim().split(/\r?\n/);
  const header = lines.shift()?.split(',') ?? [];
  const want = [
    'event_id',
    'symbol',
    'side',
    'entry_time_utc',
    'entry_price',
    'exit_time_utc',
    'exit_reason',
    'ret_pct_on_margin',
    'worst_case_same_minute',
  ];
  if (header.join(',') !== want.join(','))
    throw new Error(`Unexpected golden CSV header: ${header.join(',')}`);
  return lines.map((l) => {
    const c = l.split(',');
    return {
      eventId: c[0]!,
      symbol: c[1]!,
      side: c[2]!,
      entryAt: c[3]!,
      entryPrice: c[4]!,
      exitAt: c[5]!,
      reason: c[6]!,
      retPct: c[7]!,
      worstCase: c[8] === '1',
    };
  });
}

const iso = (ms: number) => new Date(ms).toISOString();

/** The golden file's fields of one engine trade (its own formats: ISO ms times, 4-decimal return). */
export function asGolden(
  t: ComparableTrade,
): Omit<GoldenRow, 'worstCase'> & { worstCase: boolean } {
  return {
    eventId: t.id,
    symbol: t.sym,
    side: t.side,
    entryAt: iso(t.tE),
    entryPrice: String(t.pE),
    exitAt: iso(t.tX),
    reason: t.reason,
    retPct: t.retPct.toFixed(4),
    worstCase: t.worstCase,
  };
}

export interface GoldenDiff {
  eventId: string;
  symbol: string;
  fields: string[];
  golden: string;
  mine: string;
}

export interface GoldenComparison {
  compared: number;
  equal: number;
  differ: GoldenDiff[];
  /** Golden rows of events the run did not trade. */
  missing: GoldenRow[];
  /** Trades of the run that the golden file does not have. */
  extra: ComparableTrade[];
  /** Golden rows left out because their exit is after the data's end (partial check only). */
  skippedOpen: number;
  /** Rows equal in the compared fields whose worst-case flag differs (shown, not counted). */
  worstCaseDiffers: string[];
}

const fmt = (r: Pick<GoldenRow, 'entryAt' | 'entryPrice' | 'exitAt' | 'reason' | 'retPct'>) =>
  `${r.entryAt} ${r.entryPrice} → ${r.exitAt} ${r.reason} ${r.retPct}`;

/**
 * Row-by-row comparison. `exitBeforeMs` (partial check on an older copy): only golden rows whose exit
 * is at least 2 minutes before it are compared, and only such trades of the run count as extra.
 */
export function compareGolden(
  golden: readonly GoldenRow[],
  mine: readonly ComparableTrade[],
  opts: { exitBeforeMs?: number; eventIds?: ReadonlySet<string> } = {},
): GoldenComparison {
  const byId = new Map(mine.map((t) => [t.id, t]));
  const out: GoldenComparison = {
    compared: 0,
    equal: 0,
    differ: [],
    missing: [],
    extra: [],
    skippedOpen: 0,
    worstCaseDiffers: [],
  };
  const settled = (exitMs: number) =>
    opts.exitBeforeMs === undefined || exitMs + 2 * 60_000 <= opts.exitBeforeMs;
  const goldenIds = new Set<string>();
  for (const g of golden) {
    goldenIds.add(g.eventId);
    if (opts.eventIds && !opts.eventIds.has(g.eventId)) continue;
    if (!settled(Date.parse(g.exitAt))) {
      out.skippedOpen++;
      continue;
    }
    out.compared++;
    const t = byId.get(g.eventId);
    if (!t) {
      out.missing.push(g);
      continue;
    }
    const m = asGolden(t);
    const fields: string[] = [];
    if (m.entryAt !== g.entryAt) fields.push('entry time');
    if (Number(m.entryPrice) !== Number(g.entryPrice)) fields.push('entry price');
    if (m.exitAt !== g.exitAt) fields.push('exit time');
    if (m.reason !== g.reason) fields.push('reason');
    if (m.retPct !== g.retPct) fields.push('return');
    if (m.side !== g.side) fields.push('side');
    if (fields.length) {
      out.differ.push({
        eventId: g.eventId,
        symbol: g.symbol,
        fields,
        golden: fmt(g),
        mine: fmt(m),
      });
      continue;
    }
    out.equal++;
    if (m.worstCase !== g.worstCase) out.worstCaseDiffers.push(g.eventId);
  }
  for (const t of mine) {
    if (goldenIds.has(t.id)) continue;
    if (t.reason === 'OPEN' && opts.exitBeforeMs !== undefined) continue;
    if (!settled(t.tX)) continue;
    out.extra.push(t);
  }
  return out;
}

/** Totals as golden_summary.json states them (net rounded to cents). */
export function totalsMatch(
  want: GoldenTotals,
  got: { tradesFromRule: number; positionsTaken: number; netUsdt: number },
): string[] {
  const why: string[] = [];
  if (got.tradesFromRule !== want.tradesFromRule)
    why.push(`rule trades ${got.tradesFromRule} ≠ ${want.tradesFromRule}`);
  if (got.positionsTaken !== want.positionsTaken)
    why.push(`positions taken ${got.positionsTaken} ≠ ${want.positionsTaken}`);
  if (Math.round(got.netUsdt * 100) !== Math.round(want.netUsdt * 100))
    why.push(`net ${got.netUsdt.toFixed(2)} ≠ ${want.netUsdt.toFixed(2)} USDT`);
  return why;
}
