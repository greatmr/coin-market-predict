/**
 * The Backtest Lab's simulator and statistics (PROMPT § 0), ported to TypeScript from the Lab's
 * `engine/sim.js` (2026-12-11 delivery; LAB_ENGINE_PORTED_FROM). Line for line, on purpose: the
 * Lab's numbers are JavaScript Numbers, so every expression, its order and every comparison are kept
 * as they were, and the golden check (PROMPT § 7.2) decides whether the port is right. Not ported:
 * the Lab page's file loading (CSV / JSON / ZIP uploads; events come from this database, see
 * lab-events.ts) and its CSV download. PAPER ONLY: nothing here places an order.
 */

export const MIN = 60000;
export const RULES_LABEL = 'bt-rules-1';

/** A price path (PROMPT § 3): bar starts ascending (UTC ms), prices as Numbers; `dur` 0 = points. */
export interface PricePath {
  n: number;
  dur: number;
  t: Float64Array;
  o: Float64Array;
  h: Float64Array;
  l: Float64Array;
  c: Float64Array;
  /** Spot only: 1 where the minute's trades are verified. */
  v?: Uint8Array;
}

export interface PricePoint {
  t: number;
  p: number;
}

/** Verified Spot trades, time ascending; `refIdx` = the reference trade (-1: none). */
export interface TradeTape {
  n: number;
  t: Float64Array;
  p: Float64Array;
  refIdx: number;
}

export interface SpotData {
  path?: PricePath | null;
  trades?: TradeTape | null;
  ref?: PricePoint | null;
  status?: string;
}

export interface FuturesData {
  candles?: PricePath | null;
  quotes?: PricePath | null;
  ref?: PricePoint | null;
  status?: string;
}

/** One signal event as the engine reads it (PROMPT § 3; times UTC ms, prices Numbers). */
export interface SimEvent {
  id: string;
  sym: string;
  cmc: string;
  stars: number;
  start: number;
  end: number;
  spot?: SpotData | null;
  fut?: FuturesData | null;
  atSignal?: { points: number | null } | null;
}

export interface TakeProfit {
  pct: number;
  frac: number;
}

export interface SimParams {
  market: 'spot' | 'futures';
  futSrc: 'candles' | 'quotes';
  direction: 'long' | 'short';
  side: 'long' | 'short';
  entry: 'ref' | 'delay';
  delayMin: number;
  sl: number;
  tps: TakeProfit[];
  stopMove: 'none' | 'be' | 'ladder';
  trailPct: number;
  trailAct: number;
  beTrig: number;
  beOff: number;
  maxHoldH: number;
  leverage: number;
  mmrPct: number;
  capital: number;
  sizeMode: 'fixed' | 'pct';
  marginAmt: number;
  marginPct: number;
  maxOpen: number;
  onePerCoin: boolean;
  dateFrom: string;
  dateTo: string;
  feePct: number;
  slipPct: number;
  fundPct8h: number;
  useTrades: boolean;
  gapFill: boolean;
  openPolicy: string;
  overlapBasis: string;
  watchSym: string;
  btcDropPct: number;
  btcVolMult: number;
  btcWin: number;
}

export type ExitReason =
  'TIME' | 'LIQ' | 'TRAIL' | 'BE' | 'SL' | 'TP' | 'PARTIAL' | 'WINDOW_END' | 'OPEN';

export interface SimLeg {
  /** Fraction of the position. */
  f: number;
  /** Price return of the leg (before costs and leverage). */
  q: number;
  t: number;
  r: ExitReason;
}

export interface TpHit {
  n: number;
  q: number;
  t: number;
}

export interface StopStep {
  t: number;
  q: number;
  kind: 'SL' | 'BE' | 'TRAIL' | 'MOVE';
}

/** One entered trade as `simulate` returns it. */
export interface SimTrade {
  id: string;
  ev: SimEvent;
  sym: string;
  cmc: string;
  stars: number;
  market: SimParams['market'];
  side: 'long' | 'short';
  lev: number;
  liqDistPct: number | null;
  liquidated: boolean;
  tE: number;
  pE: number;
  tX: number;
  reason: ExitReason;
  status: 'CLOSED' | 'WINDOW_END' | 'OPEN';
  retPct: number;
  grossPct: number;
  unlevPct: number;
  mfePct: number;
  maePct: number;
  holdH: number;
  worstCase: boolean;
  partial: boolean;
  legs: SimLeg[];
  bars: number;
  tpHits: TpHit[];
  tpCount: number;
  stopPath: StopStep[];
  riskPct: number | null;
  rMult: number | null;
}

export type SimSkipReason =
  | 'BTC_NO_DATA'
  | 'BTC_FILTER'
  | 'NO_SPOT_PATH'
  | 'NO_FUTURES'
  | 'NO_FUTURES_PATH'
  | 'NO_REFERENCE'
  | 'NO_DATA_AT_ENTRY'
  | 'LOOKAHEAD_GUARD'
  | 'ENTRY_AFTER_WINDOW';

export type SimResult = SimTrade | { skip: SimSkipReason };

/* ---------------- simulator ---------------- */
export const DEFAULTS: Readonly<SimParams> = {
  market: 'spot',
  futSrc: 'candles',
  direction: 'long',
  side: 'long',
  entry: 'ref',
  delayMin: 0,
  sl: 5,
  tps: [{ pct: 10, frac: 1 }],
  stopMove: 'none',
  trailPct: 0,
  trailAct: 0,
  beTrig: 0,
  beOff: 0,
  maxHoldH: 0,
  leverage: 1,
  mmrPct: 0.5,
  capital: 1000,
  sizeMode: 'fixed',
  marginAmt: 100,
  marginPct: 10,
  maxOpen: 0,
  onePerCoin: true,
  dateFrom: '',
  dateTo: '',
  feePct: 0.1,
  slipPct: 0.05,
  fundPct8h: 0,
  useTrades: true,
  gapFill: true,
  openPolicy: 'mtm',
  overlapBasis: 'trade',
  watchSym: 'EVAA',
  btcDropPct: 0,
  btcVolMult: 0,
  btcWin: 30,
};

/** One daily BTC row: open, close, volume, market cap. */
export interface BtcDay {
  day: string;
  o: number;
  c: number;
  v: number;
  m: number;
}

/* BTC market filter. Daily BTC rows {day:'YYYY-MM-DD', o, c, v, m}. Uses ONLY the last completed UTC day before the event day (no look-ahead). */
let BTC: Map<string, BtcDay> | null = null;
export function setBtc(rows: readonly BtcDay[] | null | undefined): void {
  BTC = rows && rows.length ? new Map(rows.map((r) => [r.day, r])) : null;
}
export function btcInfo(): { n: number; from: string | undefined; to: string | undefined } | null {
  if (!BTC) return null;
  const k = [...BTC.keys()].sort();
  return { n: k.length, from: k[0], to: k[k.length - 1] };
}
function dayShift(day: string, k: number): string {
  return new Date(Date.parse(day + 'T00:00:00Z') - k * 86400000).toISOString().slice(0, 10);
}
export function btcPrev(startMs: number, win?: number): { retPct: number; volX: number } | null {
  /* previous completed UTC day: return % and volume/marketCap as a multiple of the median of the days before it; null if unknown */
  if (!BTC) return null;
  const d = new Date(startMs).toISOString().slice(0, 10),
    p = BTC.get(dayShift(d, 1));
  if (!p) return null;
  const w = win || 30,
    base: number[] = [];
  for (let k = 2; k < 2 + w; k++) {
    const r = BTC.get(dayShift(d, k));
    if (r && r.m > 0) base.push(r.v / r.m);
  }
  base.sort((a, b) => a - b);
  const med = base.length >= w * 0.8 ? quantile(base, 0.5) : NaN;
  return { retPct: (p.c / p.o - 1) * 100, volX: p.m > 0 && med > 0 ? p.v / p.m / med : NaN };
}
function btcFlag(startMs: number, P: SimParams): boolean | null {
  /* true = skip, false = allow, null = no BTC data for this day */
  if (!BTC) return null;
  const d = new Date(startMs).toISOString().slice(0, 10),
    p = BTC.get(dayShift(d, 1));
  if (!p) return null;
  if (P.btcDropPct > 0 && p.c / p.o - 1 <= -P.btcDropPct / 100) return true;
  if (P.btcVolMult > 0) {
    const w = P.btcWin || 30,
      base: number[] = [];
    for (let k = 2; k < 2 + w; k++) {
      const r = BTC.get(dayShift(d, k));
      if (r && r.m > 0) base.push(r.v / r.m);
    }
    if (base.length < w * 0.8) return null;
    base.sort((a, b) => a - b);
    const med = quantile(base, 0.5);
    if (p.m > 0 && p.v / p.m >= P.btcVolMult * med) return true;
  }
  return false;
}
export function lowerBound(a: ArrayLike<number>, x: number, lo?: number, hi?: number): number {
  let l = lo || 0,
    h = hi === undefined ? a.length : hi;
  while (l < h) {
    const m = (l + h) >> 1;
    if (a[m]! < x) l = m + 1;
    else h = m;
  }
  return l;
}
export function upperBound(a: ArrayLike<number>, x: number, lo?: number, hi?: number): number {
  let l = lo || 0,
    h = hi === undefined ? a.length : hi;
  while (l < h) {
    const m = (l + h) >> 1;
    if (a[m]! <= x) l = m + 1;
    else h = m;
  }
  return l;
}

export function simulate(ev: SimEvent, Pin: SimParams): SimResult {
  const P = Pin;
  if (P.btcDropPct > 0 || P.btcVolMult > 0) {
    const f = btcFlag(ev.start, P);
    if (f === null) return { skip: 'BTC_NO_DATA' };
    if (f) return { skip: 'BTC_FILTER' };
  }
  const mk = P.market,
    d = mk === 'futures' && P.side === 'short' ? -1 : 1;
  let path: PricePath | null | undefined,
    trades: TradeTape | null | undefined = null,
    ref: PricePoint | null | undefined,
    isPoint = false;
  if (mk === 'spot') {
    const s = ev.spot;
    if (!s || !s.path || !s.path.n) return { skip: 'NO_SPOT_PATH' };
    path = s.path;
    ref = s.ref;
    trades = P.useTrades ? s.trades : null;
  } else {
    const f = ev.fut;
    if (!f) return { skip: 'NO_FUTURES' };
    if (P.futSrc === 'quotes') {
      path = f.quotes;
      isPoint = true;
    } else path = f.candles;
    if (!path || !path.n) return { skip: 'NO_FUTURES_PATH' };
    ref = f.ref;
  }
  const T = path.t,
    n = path.n,
    O = path.o,
    H = path.h,
    L = path.l,
    C = path.c,
    V = path.v;
  const start = ev.start,
    end = ev.end;
  let tE: number,
    pE: number,
    i0: number,
    entryBar = -1;
  if (P.entry === 'ref') {
    if (!ref || !(ref.p > 0)) return { skip: 'NO_REFERENCE' };
    tE = ref.t;
    pE = ref.p;
    if (isPoint) i0 = upperBound(T, tE);
    else {
      const j = upperBound(T, tE) - 1;
      i0 = j + 1;
      if (j >= 0 && tE < T[j]! + MIN) entryBar = j;
    }
  } else {
    const tD = start + (+P.delayMin || 0) * MIN;
    const k = lowerBound(T, tD);
    if (k >= n) return { skip: 'NO_DATA_AT_ENTRY' };
    tE = T[k]!;
    pE = isPoint ? C[k]! : O[k]!;
    i0 = isPoint ? k + 1 : k;
  }
  if (!(tE >= start)) return { skip: 'LOOKAHEAD_GUARD' };
  if (!(tE < end)) return { skip: 'ENTRY_AFTER_WINDOW' };

  const sl = (+P.sl || 0) / 100,
    trail = (+P.trailPct || 0) / 100,
    trAct = (+P.trailAct || 0) / 100;
  const beTrig = (+P.beTrig || 0) / 100,
    beOff = (+P.beOff || 0) / 100;
  const tps = (P.tps || [])
    .filter((x) => x && x.pct > 0 && x.frac > 0)
    .map((x) => ({ pct: x.pct / 100, frac: Math.min(1, x.frac) }))
    .sort((a, b) => a.pct - b.pct);
  const tExit = P.maxHoldH > 0 ? tE + P.maxHoldH * 3600000 : Infinity;
  const lev = mk === 'futures' ? Math.max(1, +P.leverage || 1) : 1,
    mmr = (+P.mmrPct || 0) / 100;
  const liqDist = lev > 1 ? Math.max(1 / lev - mmr, 0.0005) : Infinity,
    qLiq = lev > 1 ? -liqDist : -Infinity;
  const qs0 = sl > 0 ? -sl : -Infinity;
  let qsBE = -Infinity,
    qsTr = -Infinity,
    qsMv = -Infinity,
    hi = -Infinity,
    mfe = -Infinity,
    mae = Infinity,
    tpIdx = 0;
  let rem = 1,
    done = false,
    worstCase = false,
    nBars = 0,
    liquidated = false;
  const legs: SimLeg[] = [],
    tpHits: TpHit[] = [],
    stopPath: StopStep[] = qs0 > -Infinity ? [{ t: tE, q: qs0, kind: 'SL' }] : [];
  const gap = P.gapFill !== false;
  const toQ = (p: number) => (d > 0 ? p / pE - 1 : 1 - p / pE);
  const exitAll = (q: number, tEnd: number, reason: ExitReason) => {
    legs.push({ f: rem, q, t: tEnd, r: reason });
    rem = 0;
    done = true;
  };

  function step(t: number, dur: number, o: number, h: number, l: number, _c: number) {
    if (done) return;
    nBars++;
    if (t >= tExit) {
      exitAll(toQ(o), t, 'TIME');
      return;
    }
    const qo = toQ(o),
      qh = d > 0 ? toQ(h) : toQ(l),
      ql = d > 0 ? toQ(l) : toQ(h); // qh favourable, ql adverse
    if (qh > mfe) mfe = qh;
    if (ql < mae) mae = ql;
    const qsOther = Math.max(qs0, qsBE, qsTr, qsMv),
      qs = Math.max(qsOther, qLiq);
    if (ql <= qs) {
      const q = gap ? Math.min(qs, qo) : qs;
      let reason: ExitReason;
      if (qLiq >= qsOther && qLiq > -Infinity) {
        reason = 'LIQ';
        liquidated = true;
      } else if (qs === qsTr && qsTr > qs0 && qsTr >= qsBE && qsTr >= qsMv) reason = 'TRAIL';
      else if ((qs === qsBE || qs === qsMv) && qs > qs0) reason = 'BE';
      else reason = 'SL';
      if (tpIdx < tps.length && qh >= tps[tpIdx]!.pct) worstCase = true;
      exitAll(q, t + dur, reason);
      return;
    }
    while (tpIdx < tps.length && qh >= tps[tpIdx]!.pct) {
      const lv = tps[tpIdx]!,
        fr = Math.min(lv.frac, rem);
      tpHits.push({ n: tpIdx + 1, q: lv.pct, t: t + dur });
      if (fr >= rem - 1e-9) {
        exitAll(lv.pct, t + dur, 'TP');
        return;
      }
      if (fr > 1e-12) {
        legs.push({ f: fr, q: lv.pct, t: t + dur, r: 'PARTIAL' });
        rem -= fr;
      }
      if (P.stopMove === 'be') qsMv = Math.max(qsMv, 0);
      else if (P.stopMove === 'ladder') qsMv = Math.max(qsMv, tpIdx > 0 ? tps[tpIdx - 1]!.pct : 0);
      tpIdx++;
    }
    if (qh > hi) hi = qh;
    if (trail > 0 && (trAct <= 0 || hi >= trAct)) {
      const lv = d > 0 ? (1 + hi) * (1 - trail) - 1 : 1 - (1 - hi) * (1 + trail);
      if (lv > qsTr) qsTr = lv;
    }
    if (beTrig > 0 && hi >= beTrig) qsBE = Math.max(qsBE, beOff);
    /* record every move of the stop (applies from the next bar); used only for display */
    const eff = Math.max(qs0, qsBE, qsTr, qsMv),
      last = stopPath.length ? stopPath[stopPath.length - 1]!.q : -Infinity;
    if (eff > last + 1e-12)
      stopPath.push({
        t: t + dur,
        q: eff,
        kind: eff === qsTr ? 'TRAIL' : eff === qsBE ? 'BE' : eff === qsMv ? 'MOVE' : 'SL',
      });
  }

  let lastC = pE,
    lastT = tE;
  if (entryBar >= 0) {
    // entry inside a bar that also holds pre-entry prices: only prices known after the entry are used
    const bt = T[entryBar]!;
    let used = false;
    if (trades && V && V[entryBar]) {
      let a = trades.refIdx >= 0 ? trades.refIdx + 1 : upperBound(trades.t, tE);
      for (; a < trades.n && trades.t[a]! < bt + MIN; a++) {
        if (trades.t[a]! < tE) continue;
        step(trades.t[a]!, 0, trades.p[a]!, trades.p[a]!, trades.p[a]!, trades.p[a]!);
        used = true;
        if (done) break;
      }
      if (used) {
        lastC = C[entryBar]!;
        lastT = bt + MIN;
      }
    }
    if (!used && !done && bt + MIN <= end) {
      step(bt + MIN - 1, 0, C[entryBar]!, C[entryBar]!, C[entryBar]!, C[entryBar]!);
      lastC = C[entryBar]!;
      lastT = bt + MIN;
    }
  }
  if (!done) {
    for (let i = i0; i < n; i++) {
      const t0 = T[i]!;
      if (isPoint) {
        if (t0 >= end) break;
      } else if (t0 + MIN > end) break;
      if (!isPoint && trades && V && V[i]) {
        let a = lowerBound(trades.t, t0);
        const b = t0 + MIN;
        let used = false;
        for (; a < trades.n && trades.t[a]! < b; a++) {
          step(trades.t[a]!, 0, trades.p[a]!, trades.p[a]!, trades.p[a]!, trades.p[a]!);
          used = true;
          if (done) break;
        }
        if (!used) step(t0, MIN, O[i]!, H[i]!, L[i]!, C[i]!);
      } else step(t0, isPoint ? 0 : MIN, O[i]!, H[i]!, L[i]!, C[i]!);
      lastC = C[i]!;
      lastT = t0 + (isPoint ? 0 : MIN);
      if (done) break;
    }
  }
  let status: SimTrade['status'] = 'CLOSED';
  if (!done) {
    const lastBarEnd = isPoint ? lastT + 90000 : lastT;
    const complete = lastBarEnd >= (isPoint ? end : Math.floor(end / MIN) * MIN);
    exitAll(toQ(lastC), lastT, complete ? 'WINDOW_END' : 'OPEN');
    status = complete ? 'WINDOW_END' : 'OPEN';
  }
  // costs; returns are on margin (notional / leverage) and a leg can lose at most its margin
  const s = (+P.slipPct || 0) / 100,
    f = (+P.feePct || 0) / 100,
    fund = (+P.fundPct8h || 0) / 100;
  let net = 0,
    gross = 0,
    unlev = 0;
  const lastLeg = legs[legs.length - 1]!;
  for (const lg of legs) {
    const q = lg.q;
    const r =
      d > 0
        ? (1 + q) * (1 - s) * (1 - f) - (1 + s) * (1 + f)
        : (1 - s) * (1 - f) - (1 - q) * (1 + s) * (1 + f);
    const hrs = Math.max(0, (lg.t - tE) / 3600000),
      rn = r - (d * fund * hrs) / 8;
    unlev += lg.f * rn;
    net += lg.f * (lg.r === 'LIQ' ? -1 : Math.max(-1, lev * rn));
    gross += lg.f * Math.max(-1, lev * q);
  }
  /* R multiple: net price result (after costs, before leverage) divided by the price distance to the stop in force at entry. No stop at entry = no R. */
  const risks = [sl, trAct <= 0 ? trail : 0].filter((x) => x > 0),
    riskDist = risks.length ? Math.min(...risks, liqDist) : null;
  return {
    id: ev.id,
    ev,
    sym: ev.sym,
    cmc: ev.cmc,
    stars: ev.stars,
    market: mk,
    side: d > 0 ? 'long' : 'short',
    lev,
    liqDistPct: isFinite(liqDist) ? liqDist * 100 : null,
    liquidated,
    tE,
    pE,
    tX: lastLeg.t,
    reason: lastLeg.r,
    status,
    retPct: net * 100,
    grossPct: gross * 100,
    unlevPct: unlev * 100,
    mfePct: isFinite(mfe) ? mfe * 100 : 0,
    maePct: isFinite(mae) ? mae * 100 : 0,
    holdH: (lastLeg.t - tE) / 3600000,
    worstCase,
    partial: legs.length > 1,
    legs,
    bars: nBars,
    tpHits,
    tpCount: tps.length,
    stopPath,
    riskPct: riskDist === null ? null : riskDist * 100,
    rMult: riskDist === null ? null : unlev / riskDist,
  };
}

/** A trade as the account reads it. */
export interface PortfolioTrade {
  id: string;
  cmc: string;
  tE: number;
  tX: number;
  retPct: number;
  grossPct: number;
  status: string;
  liquidated: boolean;
}

export interface PortfolioOptions {
  capital: number;
  sizeMode: 'fixed' | 'pct';
  marginAmt?: number;
  marginPct?: number;
  maxOpen: number;
  onePerCoin: boolean;
}

export type PortfolioSkip = 'MAX_OPEN' | 'SAME_COIN' | 'NO_MARGIN';

export interface PortfolioPosition<Tr> {
  /** Exit time; Infinity while open. */
  x: number;
  m: number;
  pnl: number;
  coin: string;
  tr: Tr;
  unreal: boolean;
}

export interface CurvePoint<Tr> {
  t: number;
  e: number;
  /** The exit that made this point (display). */
  tr?: Tr;
  pnl?: number;
}

export interface PortfolioResult<Tr> {
  capital: number;
  endEquity: number;
  netPnl: number;
  retPct: number;
  realized: number;
  unrealized: number;
  taken: number;
  skipped: Record<PortfolioSkip, number>;
  skippedList: Array<{ tr: Tr; why: PortfolioSkip }>;
  skippedTotal: number;
  maxDD: number;
  maxDDpct: number;
  peakUsed: number;
  peakUsedPct: number;
  liq: number;
  curve: Array<CurvePoint<Tr>>;
  positions: Array<PortfolioPosition<Tr>>;
  pf: number;
  gains: number;
  losses: number;
  cost: number;
  avgMargin: number;
  nOpen: number;
}

/* Capital-constrained portfolio over a list of simulated trades (isolated margin). */
export function portfolio<Tr extends PortfolioTrade>(
  trades: readonly Tr[],
  o: PortfolioOptions,
): PortfolioResult<Tr> {
  const T = trades.slice().sort((a, b) => a.tE - b.tE || (a.id < b.id ? -1 : 1));
  let cash = +o.capital || 0,
    used = 0,
    peak = cash,
    maxDD = 0,
    maxDDpct = 0,
    peakUsed = 0,
    realized = 0,
    liq = 0;
  const open: Array<PortfolioPosition<Tr>> = [],
    positions: Array<PortfolioPosition<Tr>> = [],
    skipped: Record<PortfolioSkip, number> = { MAX_OPEN: 0, SAME_COIN: 0, NO_MARGIN: 0 },
    skippedList: Array<{ tr: Tr; why: PortfolioSkip }> = [],
    curve: Array<CurvePoint<Tr>> = [{ t: T.length ? T[0]!.tE : 0, e: cash }];
  const upd = (t: number, p?: PortfolioPosition<Tr>) => {
    if (cash > peak) peak = cash;
    const dd = peak - cash;
    if (dd > maxDD) maxDD = dd;
    if (peak > 0 && (dd / peak) * 100 > maxDDpct) maxDDpct = (dd / peak) * 100;
    curve.push(p ? { t, e: cash, tr: p.tr, pnl: p.pnl } : { t, e: cash });
  }; /* tr/pnl: which exit made this point (display) */
  const release = (t: number) => {
    open.sort((a, b) => a.x - b.x);
    while (open.length && open[0]!.x <= t) {
      const p = open.shift()!;
      cash += p.pnl;
      used -= p.m;
      realized += p.pnl;
      upd(p.x, p);
    }
  };
  for (const tr of T) {
    release(tr.tE);
    if (o.maxOpen > 0 && open.length >= o.maxOpen) {
      skipped.MAX_OPEN++;
      skippedList.push({ tr, why: 'MAX_OPEN' });
      continue;
    }
    if (o.onePerCoin && open.some((p) => p.coin === tr.cmc)) {
      skipped.SAME_COIN++;
      skippedList.push({ tr, why: 'SAME_COIN' });
      continue;
    }
    const m = o.sizeMode === 'pct' ? (cash * (+o.marginPct! || 0)) / 100 : +o.marginAmt! || 0;
    if (!(m > 0) || m > cash - used + 1e-9) {
      skipped.NO_MARGIN++;
      skippedList.push({ tr, why: 'NO_MARGIN' });
      continue;
    }
    const p = {
      x: tr.status === 'OPEN' ? Infinity : tr.tX,
      m,
      pnl: (m * tr.retPct) / 100,
      coin: tr.cmc,
      tr,
      unreal: tr.status === 'OPEN',
    };
    used += m;
    if (used > peakUsed) peakUsed = used;
    open.push(p);
    positions.push(p);
    if (tr.liquidated) liq++;
  }
  release(1e18);
  const unreal = open.reduce((s, p) => s + p.pnl, 0),
    endEq = cash + unreal;
  const lastT = T.length
    ? Math.max(...positions.map((p) => (isFinite(p.x) ? p.x : p.tr.tX)), curve[curve.length - 1]!.t)
    : 0;
  if (open.length) {
    cash += unreal;
    upd(lastT);
    cash -= unreal;
  }
  const gains = positions.reduce((s, p) => s + (p.pnl > 0 ? p.pnl : 0), 0),
    losses = positions.reduce((s, p) => s + (p.pnl < 0 ? -p.pnl : 0), 0);
  const cost = positions.reduce((s, p) => s + (p.m * (p.tr.grossPct - p.tr.retPct)) / 100, 0),
    cap = +o.capital || 0;
  return {
    capital: cap,
    endEquity: endEq,
    netPnl: endEq - cap,
    retPct: cap ? ((endEq - cap) / cap) * 100 : NaN,
    realized,
    unrealized: unreal,
    taken: positions.length,
    skipped,
    skippedList,
    skippedTotal: skipped.MAX_OPEN + skipped.SAME_COIN + skipped.NO_MARGIN,
    maxDD,
    maxDDpct,
    peakUsed,
    peakUsedPct: cap ? (peakUsed / cap) * 100 : NaN,
    liq,
    curve,
    positions,
    pf: losses > 0 ? gains / losses : gains > 0 ? Infinity : NaN,
    gains,
    losses,
    cost,
    avgMargin: positions.length ? positions.reduce((s, p) => s + p.m, 0) / positions.length : NaN,
    nOpen: open.length,
  };
}

export function runAll(
  events: readonly SimEvent[],
  P: SimParams,
): { trades: SimTrade[]; skips: Record<string, number> } {
  const trades: SimTrade[] = [],
    skips: Record<string, number> = {};
  for (const ev of events) {
    const r = simulate(ev, P);
    if ('skip' in r) skips[r.skip] = (skips[r.skip] || 0) + 1;
    else trades.push(r);
  }
  return { trades, skips };
}

/* ---------------- statistics ---------------- */
export function quantile(sorted: ArrayLike<number>, q: number): number {
  if (!sorted.length) return NaN;
  const p = (sorted.length - 1) * q,
    lo = Math.floor(p),
    hi = Math.ceil(p);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (p - lo);
}

/** A sample summary; with `n` 0 only `n` is set (the other fields are undefined). */
export interface Summary {
  n: number;
  mean: number;
  median: number;
  wr: number;
  sum: number;
  p10: number;
  p90: number;
  min: number;
  max: number;
  sd: number;
  pf: number;
}

export function summ(vals: readonly number[]): Summary {
  const n = vals.length;
  if (!n) return { n: 0 } as Summary;
  const s = vals.slice().sort((a, b) => a - b);
  let sum = 0,
    win = 0,
    gw = 0,
    gl = 0;
  for (const v of vals) {
    sum += v;
    if (v > 0) {
      win++;
      gw += v;
    } else gl += -v;
  }
  const mean = sum / n;
  let ss = 0;
  for (const v of vals) ss += (v - mean) * (v - mean);
  return {
    n,
    mean,
    median: quantile(s, 0.5),
    wr: win / n,
    sum,
    p10: quantile(s, 0.1),
    p90: quantile(s, 0.9),
    min: s[0]!,
    max: s[n - 1]!,
    sd: n > 1 ? Math.sqrt(ss / (n - 1)) : NaN,
    pf: gl > 0 ? gw / gl : gw > 0 ? Infinity : NaN,
  };
}
export const dayKey = (t: number): string => new Date(t).toISOString().slice(0, 10);

type Scored = { retPct: number; cmc: string };

export function layers(trades: ReadonlyArray<Scored & { tE: number }>): {
  event: Summary;
  coin: Summary;
  day: Summary;
  nCoins: number;
  nDays: number;
} {
  const ev = trades.map((t) => t.retPct);
  const byCoin = new Map<string, number[]>(),
    byDay = new Map<string, number[]>();
  for (const t of trades) {
    (byCoin.get(t.cmc) || byCoin.set(t.cmc, []).get(t.cmc)!).push(t.retPct);
    const k = dayKey(t.tE);
    (byDay.get(k) || byDay.set(k, []).get(k)!).push(t.retPct);
  }
  const avg = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
  return {
    event: summ(ev),
    coin: summ([...byCoin.values()].map(avg)),
    day: summ([...byDay.values()].map(avg)),
    nCoins: byCoin.size,
    nDays: byDay.size,
  };
}

type Windowed = {
  id: string;
  cmc: string;
  tX: number;
  status: string;
  ev: { start: number; end: number };
};

export function sampleSets<Tr extends Windowed>(
  trades: readonly Tr[],
  basis: string,
): { all: readonly Tr[]; first: Tr[]; non: Tr[] } {
  const sorted = trades.slice().sort((a, b) => a.ev.start - b.ev.start || (a.id < b.id ? -1 : 1));
  const first: Tr[] = [],
    non: Tr[] = [];
  const seen = new Set<string>();
  const block = new Map<string, number>();
  for (const t of sorted) {
    if (!seen.has(t.cmc)) {
      seen.add(t.cmc);
      first.push(t);
    }
    const until = block.get(t.cmc);
    if (until === undefined || t.ev.start >= until) {
      non.push(t);
      block.set(t.cmc, basis === 'window' || t.status === 'OPEN' ? t.ev.end : t.tX);
    }
  }
  return { all: trades, first, non };
}
export function overlapInfo(
  events: ReadonlyArray<Pick<SimEvent, 'cmc' | 'start' | 'end' | 'sym'>>,
): { coins: number; inGroup: number; groups: number; maxLen: number; maxSym: string } {
  const by = new Map<string, Array<Pick<SimEvent, 'cmc' | 'start' | 'end' | 'sym'>>>();
  for (const e of events) (by.get(e.cmc) || by.set(e.cmc, []).get(e.cmc)!).push(e);
  let inGroup = 0,
    groups = 0,
    maxLen = 0,
    maxSym = '';
  for (const arr of by.values()) {
    arr.sort((a, b) => a.start - b.start);
    let hit = false,
      run = 1;
    for (let i = 1; i < arr.length; i++) {
      if (arr[i]!.start < arr[i - 1]!.end) {
        run++;
        if (!hit) {
          hit = true;
          groups++;
          inGroup += 2;
        } else inGroup++;
      } else {
        if (run > maxLen) {
          maxLen = run;
          maxSym = arr[i - 1]!.sym;
        }
        run = 1;
        hit = false;
      }
    }
    if (run > maxLen) {
      maxLen = run;
      maxSym = arr[arr.length - 1]!.sym;
    }
  }
  return { coins: by.size, inGroup, groups, maxLen, maxSym };
}

export interface CoinSum {
  sym: string;
  sum: number;
  n: number;
}

export function outliers(
  trades: ReadonlyArray<Scored & { sym: string }>,
  watchSym: string | null | undefined,
): {
  N: number;
  mean: number;
  top: CoinSum | null;
  meanWithoutTop: number;
  meanWithoutWatch: number | null;
  watch: CoinSum | null;
  trimmed: number;
  looMin: number;
  looMax: number;
  share1: number;
  share3: number;
  share5: number;
  coins: CoinSum[];
} {
  const byCoin = new Map<string, CoinSum>();
  for (const t of trades) {
    const o = byCoin.get(t.cmc) || byCoin.set(t.cmc, { sym: t.sym, sum: 0, n: 0 }).get(t.cmc)!;
    o.sum += t.retPct;
    o.n++;
  }
  const coins = [...byCoin.values()].sort((a, b) => b.sum - a.sum);
  const total = trades.reduce((s, t) => s + t.retPct, 0),
    N = trades.length;
  const posSum = coins.filter((c) => c.sum > 0).reduce((s, c) => s + c.sum, 0);
  const without = (pred: (t: Scored & { sym: string }) => boolean) => {
    const r = trades.filter((t) => !pred(t));
    return r.length ? r.reduce((s, t) => s + t.retPct, 0) / r.length : NaN;
  };
  const top = coins[0];
  const sortedV = trades.map((t) => t.retPct).sort((a, b) => a - b),
    k = Math.floor(N * 0.1);
  const trimmed =
    N > 2 * k + 0 && N
      ? sortedV.slice(k, N - k).reduce((s, v) => s + v, 0) / Math.max(1, N - 2 * k)
      : NaN;
  let looMin = Infinity,
    looMax = -Infinity;
  for (const c of coins) {
    const m = N - c.n > 0 ? (total - c.sum) / (N - c.n) : NaN;
    if (m < looMin) looMin = m;
    if (m > looMax) looMax = m;
  }
  const share = (m: number) =>
    posSum > 0
      ? coins
          .slice(0, m)
          .filter((c) => c.sum > 0)
          .reduce((s, c) => s + c.sum, 0) / posSum
      : NaN;
  const watch = watchSym ? coins.find((c) => c.sym === watchSym) : null;
  return {
    N,
    mean: N ? total / N : NaN,
    top: top ? { sym: top.sym, n: top.n, sum: top.sum } : null,
    meanWithoutTop: top ? without((t) => t.sym === top.sym) : NaN,
    meanWithoutWatch: watch ? without((t) => t.sym === watchSym) : null,
    watch: watch ? { sym: watch.sym, n: watch.n, sum: watch.sum } : null,
    trimmed,
    looMin,
    looMax,
    share1: share(1),
    share3: share(3),
    share5: share(5),
    coins: coins.slice(0, 8),
  };
}
export function rng32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function bootstrapByCoin(
  trades: readonly Scored[],
  B: number,
  seed?: number,
): { lo: number; hi: number; med: number; pPos: number; coins: number; B: number } | null {
  const by = new Map<string, number[]>();
  for (const t of trades) (by.get(t.cmc) || by.set(t.cmc, []).get(t.cmc)!).push(t.retPct);
  const arr = [...by.values()].map((a) => ({ s: a.reduce((x, y) => x + y, 0), n: a.length }));
  const m = arr.length;
  if (m < 3) return null;
  const rnd = rng32(seed || 12345),
    res = new Float64Array(B);
  for (let b = 0; b < B; b++) {
    let s = 0,
      n = 0;
    for (let i = 0; i < m; i++) {
      const c = arr[(rnd() * m) | 0]!;
      s += c.s;
      n += c.n;
    }
    res[b] = s / n;
  }
  const sorted = Array.from(res).sort((a, b) => a - b);
  return {
    lo: quantile(sorted, 0.025),
    hi: quantile(sorted, 0.975),
    med: quantile(sorted, 0.5),
    pPos: sorted.filter((v) => v > 0).length / B,
    coins: m,
    B,
  };
}
export function temporalSplit(trades: ReadonlyArray<Scored & { ev: { start: number } }>): {
  cut: number;
  a: Summary;
  b: Summary;
  aCoins: number;
  bCoins: number;
} | null {
  if (trades.length < 4) return null;
  const s = trades.slice().sort((a, b) => a.ev.start - b.ev.start);
  const mid = Math.floor(s.length / 2);
  const A = s.slice(0, mid),
    Bq = s.slice(mid);
  return {
    cut: Bq[0]!.ev.start,
    a: summ(A.map((t) => t.retPct)),
    b: summ(Bq.map((t) => t.retPct)),
    aCoins: new Set(A.map((t) => t.cmc)).size,
    bCoins: new Set(Bq.map((t) => t.cmc)).size,
  };
}
export function cumulative(trades: ReadonlyArray<{ retPct: number; tE: number; sym: string }>): {
  pts: Array<{ t: number; c: number; sym: string }>;
  maxDD: number;
  total: number;
} {
  const s = trades.slice().sort((a, b) => a.tE - b.tE);
  let c = 0,
    peak = 0,
    dd = 0;
  const pts: Array<{ t: number; c: number; sym: string }> = [];
  for (const t of s) {
    c += t.retPct;
    if (c > peak) peak = c;
    if (peak - c > dd) dd = peak - c;
    pts.push({ t: t.tE, c, sym: t.sym });
  }
  return { pts, maxDD: dd, total: c };
}
export function byKey<Tr extends { retPct: number }>(
  trades: readonly Tr[],
  keyFn: (t: Tr) => string,
): Array<Summary & { k: string }> {
  const m = new Map<string, number[]>();
  for (const t of trades) {
    const k = keyFn(t);
    (m.get(k) || m.set(k, []).get(k)!).push(t.retPct);
  }
  return [...m.entries()].map(([k, v]) => ({ k, ...summ(v) })).sort((a, b) => (a.k < b.k ? -1 : 1));
}
function hash32(str: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}
export function paramsVersion(P: SimParams): string {
  const keys = Object.keys(DEFAULTS).sort();
  const o: Record<string, unknown> = {};
  keys.forEach((k) => {
    o[k] = (P as unknown as Record<string, unknown>)[k];
  });
  return RULES_LABEL + '-' + hash32(JSON.stringify(o));
}
