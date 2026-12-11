/**
 * The Backtest Lab's rule layer (research, paper only), ported to TypeScript from the Lab's
 * `engine/opt.js` (2026-12-11 delivery; LAB_ENGINE_PORTED_FROM), line for line like sim.ts. Scope:
 * LBank Futures, 10x isolated by default; trade execution is ONLY `simulate` (sim.ts), nothing here
 * re-implements fills. Capital management is not part of the search: every result is a per-trade
 * return on that trade's margin. Not ported: `ruleToForm` / `formFor`, which filled the Lab page's
 * strategy form.
 */
import * as Sim from './sim.js';

const MIN = 60000,
  H = 3600000;
export const LEV = 10;
export const VERSION = 'opt-1';

export type FilterOp = '>=' | '<=' | '<' | '>' | '==';
export type Filter =
  | { k: 'and'; list: Filter[] }
  | { k: 'stars' | 'points' | 'prior' | 'move'; op: FilterOp; v: number };

/** Own stop per coin from the same coin's EARLIER signals (see `stopFor`). */
export interface DynStop {
  h: number;
  stat: 'median' | 'max' | 'last';
  k: number;
  min: number;
  max: number;
  fallback: number;
}

export interface TargetSpec {
  /** Distance: % of price, or R with tpMode 'r'. */
  d: number;
  /** % of the position closed there. */
  size: number;
}

/** A frozen rule as the Lab writes it (strategies, frozen files, search rows). */
export interface Rule {
  entry: number;
  sl: number;
  tpMode: 'pct' | 'r';
  tps: TargetSpec[];
  stopMove: 'none' | 'be' | 'ladder';
  trailPct: number;
  trailAct: number;
  beTrig: number;
  beOff: number;
  holdH: number;
  filter: Filter | null;
  side?: 'long' | 'short';
  lev?: number;
  margin?: number;
  marginPct?: number;
  maxOpen?: number;
  dyn?: DynStop;
}

export interface OptSpace {
  entry: number[];
  sl: number[];
  slBeyondLiq: number[];
  tp1: { pct: number[]; r: number[] };
  ladders: { pct: number[][]; r: number[][] };
  sizes: Array<'equal' | 'front' | 'back' | 'runner'>;
  stopMove: Array<Rule['stopMove']>;
  trail: Array<[number, number]>;
  be: Array<[number, number]>;
  holdH: number[];
  filters: Array<Filter | null>;
}

export interface OptConfig {
  futSrc: Sim.SimParams['futSrc'];
  horizonH: number;
  reportH: number[];
  maxGapMin: number;
  trainFrac: number;
  seed: number;
  minTrades: number;
  minCoins: number;
  dropTop: number;
  topK: number;
  randomN: number;
  shortlist: number;
  confirm: { minValTrades: number; minValCoins: number; minBlocks: number };
  space: OptSpace;
}

/** The cost assumptions a result was computed with (PROMPT § 1.2). */
export interface Assumptions {
  leverage?: number;
  mmrPct: number;
  liqDistPct?: number;
  feePct: number;
  slipPct: number;
  fundPct8h: number;
  gapFill: boolean;
}

export type BaseParams = Partial<Sim.SimParams> | null | undefined;
type FutSrcCfg = { futSrc: Sim.SimParams['futSrc'] };

export const DEFAULT_CFG: OptConfig = {
  futSrc: 'candles',
  horizonH: 24,
  reportH: [4, 24, 72],
  maxGapMin: 30,
  trainFrac: 0.6,
  seed: 20261207,
  minTrades: 100,
  minCoins: 40,
  dropTop: 3,
  topK: 6,
  randomN: 400,
  shortlist: 10,
  /* what is needed before any rule may be called confirmed (fixed BEFORE looking at results) */
  confirm: { minValTrades: 100, minValCoins: 50, minBlocks: 5 },
  space: {
    entry: [0, 1, 5, 15, 60, 240], // 0 = first tradable price, else delay in minutes
    sl: [2, 3, 4, 5, 6, 7, 8, 9], // % price; must stay inside the liquidation distance
    slBeyondLiq: [0, 10, 15], // reported separately, never ranked (0 = no stop)
    tp1: { pct: [2, 3, 5, 8, 10, 15, 20, 30, 50], r: [0.5, 1, 1.5, 2, 3, 4, 5, 8] },
    ladders: {
      pct: [
        [3, 6],
        [5, 10],
        [5, 15],
        [10, 20],
        [10, 30],
        [3, 6, 10],
        [5, 10, 20],
        [5, 15, 30],
        [3, 6, 10, 15],
        [5, 10, 15, 25],
        [10, 20, 30, 50],
        [2, 4, 6, 8, 10],
        [3, 6, 10, 15, 25],
        [5, 10, 15, 25, 40],
      ],
      r: [
        [1, 2],
        [1, 3],
        [2, 4],
        [1, 2, 3],
        [1, 2, 4],
        [2, 3, 5],
        [0.5, 1, 1.5, 2],
        [1, 2, 3, 5],
        [0.5, 1, 2, 3, 4],
        [1, 2, 3, 4, 6],
      ],
    },
    sizes: ['equal', 'front', 'back', 'runner'], // runner = targets close 75% in total, 25% keeps running
    stopMove: ['none', 'be', 'ladder'],
    trail: [
      [0, 0],
      [3, 0],
      [5, 0],
      [5, 5],
      [8, 10],
      [15, 10],
    ], // [distance %, starts after profit %]
    be: [
      [0, 0],
      [3, 0],
      [5, 0.5],
      [10, 1],
    ], // [trigger %, stop at %]
    holdH: [0, 1, 4, 12], // 0 = until the horizon
    filters: [
      null,
      { k: 'stars', op: '>=', v: 2 },
      { k: 'stars', op: '>=', v: 3 },
      { k: 'stars', op: '<=', v: 1 },
      { k: 'points', op: '>=', v: 70 },
      { k: 'points', op: '<', v: 70 },
      { k: 'prior', op: '==', v: 0 },
      { k: 'prior', op: '>=', v: 1 },
      { k: 'move', op: '>=', v: 0 },
      { k: 'move', op: '>=', v: 2 },
      { k: 'move', op: '<', v: 0 },
      { k: 'move', op: '<=', v: 3 },
    ],
  },
};

export const BASELINE: Rule = {
  entry: 0,
  sl: 5,
  tpMode: 'pct',
  tps: [{ d: 10, size: 100 }],
  stopMove: 'none',
  trailPct: 0,
  trailAct: 0,
  beTrig: 0,
  beOff: 0,
  holdH: 0,
  filter: null,
};

/* ---------- rule -> simulator parameters ---------- */
const round4 = (v: number) => Math.round(v * 10000) / 10000;
/* optional fields of a rule: side ('short'), lev (leverage), margin (USDT per trade), marginPct (% of the account balance per trade, instead of margin), maxOpen (positions at once). A rule without them is long, LEV x. */
export const levOf = (rule: Pick<Rule, 'lev'> | null | undefined): number =>
  (rule && rule.lev) || LEV;
export const liqPct = (mmrPct: number, lev?: number): number =>
  round4(Math.max(1 / (lev || LEV) - (+mmrPct || 0) / 100, 0.0005) * 100);
/* initial risk in % of price: the same rule as "Result in R" in sim.js and the strategy form */
export function riskPct(rule: Rule, mmrPct: number): number {
  const a = [rule.sl, !(rule.trailAct > 0) ? rule.trailPct : 0].filter((x) => x > 0);
  return a.length
    ? Math.min(...a, Math.max(1 / levOf(rule) - (+mmrPct || 0) / 100, 0.0005) * 100)
    : 0;
}
/** A target as the simulator reads it (% of price), with its R when the rule is in R. */
export interface TargetPlan {
  pct: number;
  frac: number;
  r?: number;
}
export function tpsOf(rule: Rule, mmrPct: number): TargetPlan[] {
  const risk = riskPct(rule, mmrPct);
  return rule.tps
    .map((x): TargetPlan =>
      Object.assign(
        {
          pct: rule.tpMode === 'r' ? round4(x.d * risk) : x.d,
          frac: Math.min(1, x.size / 100),
        },
        rule.tpMode === 'r' ? { r: x.d } : {},
      ),
    )
    .filter((x) => x.pct > 0 && x.frac > 0);
}
/* true = price reaches liquidation before the stop (or there is no stop) */
export const liqFirst = (rule: Rule, mmrPct: number): boolean =>
  !(rule.sl > 0) || rule.sl >= liqPct(mmrPct, levOf(rule));
/* hours after entry at which a trade is force-closed: the rule's own time exit, capped by the horizon (capH 0 = no cap) */
function effHold(rule: Rule, capH: number): number {
  return capH > 0 ? (rule.holdH > 0 ? Math.min(rule.holdH, capH) : capH) : rule.holdH || 0;
}
/* base = current form parameters; only costs, maintenance margin and fill options are taken from it */
export function params(rule: Rule, base: BaseParams, cfg: FutSrcCfg, capH: number): Sim.SimParams {
  const b: Sim.SimParams = Object.assign({}, Sim.DEFAULTS, base || {});
  return Object.assign({}, b, {
    market: 'futures' as const,
    futSrc: cfg.futSrc,
    direction: rule.side || 'long',
    side: rule.side || 'long',
    leverage: levOf(rule),
    entry: rule.entry > 0 ? ('delay' as const) : ('ref' as const),
    delayMin: rule.entry,
    sl: rule.sl,
    tps: tpsOf(rule, b.mmrPct),
    stopMove: rule.stopMove,
    trailPct: rule.trailPct,
    trailAct: rule.trailAct,
    beTrig: rule.beTrig,
    beOff: rule.beOff,
    maxHoldH: effHold(rule, capH),
    btcDropPct: 0,
    btcVolMult: 0,
  });
}
/* with one target that closes everything there is nothing left whose stop could move: show and freeze such a rule without that inactive setting */
export const tidy = (r: Rule): Rule =>
  r.tps.length === 1 && r.tps[0]!.size >= 100 && r.stopMove !== 'none'
    ? Object.assign({}, r, { stopMove: 'none' as const })
    : r;
export const ruleKey = (r: Rule): string => {
  const head: unknown[] = [
    r.entry,
    r.sl,
    r.tpMode,
    r.tps.map((x) => [x.d, x.size]),
    r.stopMove,
    r.trailPct,
    r.trailAct,
    r.beTrig,
    r.beOff,
    r.holdH,
    r.filter,
  ];
  return JSON.stringify(
    head.concat(
      r.dyn ? [r.dyn] : [],
      r.side || r.lev || r.margin ? [[r.side || 'long', levOf(r), r.margin || 0]] : [],
      r.marginPct || r.maxOpen ? [[r.marginPct || 0, r.maxOpen || 0]] : [],
    ),
  );
};
export function hash(str: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/* ---------- signal selection: only information that exists at the entry moment ---------- */
/* prior = number of earlier signals of the same coin in the 168 h before this signal. Uses starts of EARLIER signals only. */
export function priorCounts(
  events: ReadonlyArray<Pick<Sim.SimEvent, 'id' | 'start' | 'cmc'>>,
): Map<string, number> {
  const by = new Map<string, number[]>(),
    out = new Map<string, number>();
  for (const e of events.slice().sort((a, b) => a.start - b.start)) {
    const a = by.get(e.cmc) || by.set(e.cmc, []).get(e.cmc)!;
    out.set(e.id, a.filter((t) => t < e.start && t >= e.start - 168 * H).length);
    a.push(e.start);
  }
  return out;
}
/* true = take, false = skip, null = the value was not known (also skipped, counted separately) */
export function passes(
  filter: Filter | null | undefined,
  ev: Sim.SimEvent,
  trade: Pick<Sim.SimTrade, 'tE' | 'pE'> | null | undefined,
  prior: Map<string, number> | null | undefined,
): boolean | null {
  if (!filter) return true;
  if (filter.k === 'and') {
    /* all conditions must hold */
    const a = filter.list.map((f) => passes(f, ev, trade, prior));
    return a.includes(false) ? false : a.includes(null) ? null : true;
  }
  let x: number | null | undefined = null;
  if (filter.k === 'stars') x = ev.stars;
  else if (filter.k === 'points') x = ev.atSignal ? ev.atSignal.points : null;
  else if (filter.k === 'prior') x = prior && prior.has(ev.id) ? prior.get(ev.id) : null;
  else if (filter.k === 'move') {
    /* price change from the Futures reference to the entry price; the reference must be older than the decision */
    const ref = ev.fut && ev.fut.ref;
    x =
      ref && ref.p > 0 && trade && ref.t >= ev.start && ref.t < trade.tE
        ? (trade.pE / ref.p - 1) * 100
        : null;
  }
  if (x === null || x === undefined || !isFinite(x)) return null;
  return filter.op === '>='
    ? x >= filter.v
    : filter.op === '<='
      ? x <= filter.v
      : filter.op === '<'
        ? x < filter.v
        : filter.op === '>'
          ? x > filter.v
          : x === filter.v;
}
export function filterText(f: Filter | null | undefined): string {
  if (!f) return 'all eligible signals';
  if (f.k === 'and') return f.list.map(filterText).join(' and ');
  if (f.k === 'stars') return f.op === '>=' ? `only ${f.v}★ or more` : `only ${f.v}★ or less`;
  if (f.k === 'points') return `only signal score ${f.op === '>=' ? 'at least' : 'below'} ${f.v}`;
  if (f.k === 'prior')
    return f.op === '=='
      ? 'only coins with no signal in the previous 168 h'
      : 'only coins that already had a signal in the previous 168 h';
  return `only if price at entry vs the first Futures quote is ${f.op === '>=' ? 'at least' : f.op === '<' ? 'below' : f.op === '>' ? 'above' : 'at most'} ${f.v}%`;
}
export function ruleText(ruleIn: Rule, mmrPct: number): string {
  const rule = tidy(ruleIn);
  const t = tpsOf(rule, mmrPct);
  const p = (
    rule.side || rule.lev
      ? [
          `${rule.side === 'short' ? 'SHORT' : 'LONG'} ${levOf(rule)}×` +
            (rule.margin ? `, margin ${rule.margin} USDT` : '') +
            (rule.marginPct ? `, margin ${rule.marginPct}% of the account` : '') +
            (rule.maxOpen ? `, at most ${rule.maxOpen} open` : ''),
        ]
      : []
  ).concat([
    filterText(rule.filter),
    rule.entry > 0
      ? `entry: first candle ${rule.entry} min after start`
      : 'entry: first Futures price',
    rule.sl > 0 ? `SL ${rule.sl}%` : 'no SL',
    'TP ' +
      t.map((x) => `${x.r ? x.r + 'R=' : ''}${x.pct}% close ${round4(x.frac * 100)}%`).join(' / '),
  ]);
  const sum = t.reduce((a, x) => a + x.frac, 0);
  if (sum < 0.9999) p.push(`${round4((1 - sum) * 100)}% keeps running`);
  p.push(
    rule.stopMove === 'be'
      ? 'after a target the stop goes to entry'
      : rule.stopMove === 'ladder'
        ? 'after a target the stop goes to the previous target'
        : 'stop not moved after targets',
  );
  if (rule.trailPct > 0)
    p.push(`trailing ${rule.trailPct}%` + (rule.trailAct > 0 ? ` after +${rule.trailAct}%` : ''));
  if (rule.beTrig > 0) p.push(`break-even after +${rule.beTrig}% (stop at ${rule.beOff}%)`);
  p.push(rule.holdH > 0 ? `time exit ${rule.holdH} h` : 'no own time exit (the horizon closes it)');
  return p.join(' · ');
}

/* ---------- own stop per coin (rule.dyn), from the same coin's EARLIER signals ----------
   rule.dyn = { h, stat: 'median'|'max'|'last', k, min, max, fallback }.
   For a signal starting at time t, only earlier signals of the coin whose first h hours had already ended by t are read,
   so nothing after t is ever used. dip = how far the Futures price fell below that signal's first price in those h hours.
   stop = k x (median / max / last) of the dips, kept between min and max. No usable history: fallback % (0 = skip). */
interface HistEntry {
  id: string;
  start: number;
  ref: Sim.PricePoint;
  path: Sim.PricePath;
  memo: Map<number, number | null>;
}
export type CoinHistory = Map<string, HistEntry[]>;

export function coinHistory(events: readonly Sim.SimEvent[]): CoinHistory {
  const by: CoinHistory = new Map();
  for (const e of events) {
    const p = e.fut && e.fut.candles;
    if (p && p.n && e.fut!.ref && e.fut!.ref.p > 0)
      (by.get(e.cmc) || by.set(e.cmc, []).get(e.cmc)!).push({
        id: e.id,
        start: e.start,
        ref: e.fut!.ref,
        path: p,
        memo: new Map(),
      });
  }
  for (const a of by.values()) a.sort((x, y) => x.start - y.start);
  return by;
}
function dipOf(prev: HistEntry, h: number): number | null {
  let v = prev.memo.get(h);
  if (v !== undefined) return v;
  const p = prev.path,
    end = prev.start + h * H;
  let low = Infinity,
    last = -Infinity;
  for (let i = Sim.lowerBound(p.t, prev.ref.t); i < p.n && p.t[i]! + MIN <= end; i++) {
    if (p.l[i]! < low) low = p.l[i]!;
    last = p.t[i]!;
  }
  v = last >= end - 30 * MIN ? Math.max(0, (1 - low / prev.ref.p) * 100) : null; // the h hours must really be covered
  prev.memo.set(h, v);
  return v;
}
export function priorDips(
  dyn: DynStop,
  ev: Sim.SimEvent,
  hist: CoinHistory | null | undefined,
): number[] {
  const out: number[] = [];
  for (const prev of (hist && hist.get(ev.cmc)) || []) {
    if (prev.id === ev.id || prev.start + dyn.h * H > ev.start) continue;
    const d = dipOf(prev, dyn.h);
    if (d !== null) out.push(d);
  }
  return out; // oldest first
}
export function stopFor(
  rule: Rule,
  ev: Sim.SimEvent,
  hist: CoinHistory | null | undefined,
): number | null {
  const y = rule.dyn;
  if (!y) return rule.sl;
  let v: number | null = null;
  const d = priorDips(y, ev, hist);
  if (d.length)
    v =
      y.stat === 'max'
        ? Math.max(...d)
        : y.stat === 'last'
          ? d[d.length - 1]!
          : Sim.quantile(
              d.slice().sort((a, b) => a - b),
              0.5,
            );
  if (v === null) return y.fallback > 0 ? y.fallback : null;
  return Math.round(Math.min(y.max, Math.max(y.min, y.k * v)) * 10) / 10;
}

/* ---------- data coverage and snapshot ---------- */
export interface SnapshotInfo {
  takenAt: string;
  dataThrough: string | null;
  dataVersion: string;
  futSrc: Sim.SimParams['futSrc'];
  signals: number;
  withFuturesPath: number;
  completeWindows: number;
  activeOrIncomplete: number;
  firstSignal: string | null;
  lastSignal: string | null;
}
export interface Snapshot {
  events: Sim.SimEvent[];
  prior: Map<string, number>;
  hist: CoinHistory;
  info: SnapshotInfo;
}
/** What `evaluate` reads of a snapshot. */
export interface SnapshotLike {
  prior?: Map<string, number> | null;
  hist?: CoinHistory | null;
}

/* a private copy: later updates of the loaded data do not change a running search */
export function takeSnapshot(events: readonly Sim.SimEvent[], cfg: FutSrcCfg): Snapshot {
  const copy = events.map((e) =>
    Object.assign({}, e, { fut: e.fut ? Object.assign({}, e.fut) : null }),
  );
  let through = 0,
    withPath = 0,
    complete = 0,
    sig = '';
  for (const e of copy) {
    const p = pathOf(e, cfg.futSrc);
    sig += e.id + ':' + (p ? p.n + '@' + p.t[p.n - 1] : 0) + ';';
    if (!p) continue;
    withPath++;
    if (p.t[p.n - 1]! > through) through = p.t[p.n - 1]!;
    if (windowDone(e, cfg.futSrc)) complete++;
  }
  return {
    events: copy,
    prior: priorCounts(copy),
    hist: coinHistory(copy),
    info: {
      takenAt: new Date().toISOString(),
      dataThrough: through ? new Date(through).toISOString() : null,
      dataVersion: hash(sig),
      futSrc: cfg.futSrc,
      signals: copy.length,
      withFuturesPath: withPath,
      completeWindows: complete,
      activeOrIncomplete: withPath - complete,
      firstSignal: copy.length
        ? new Date(Math.min(...copy.map((e) => e.start))).toISOString()
        : null,
      lastSignal: copy.length
        ? new Date(Math.max(...copy.map((e) => e.start))).toISOString()
        : null,
    },
  };
}
function pathOf(e: Sim.SimEvent, futSrc: Sim.SimParams['futSrc']): Sim.PricePath | null {
  const f = e.fut,
    p = f && (futSrc === 'quotes' ? f.quotes : f.candles);
  return p && p.n ? p : null;
}
export function windowDone(e: Sim.SimEvent, futSrc: Sim.SimParams['futSrc']): boolean {
  const p = pathOf(e, futSrc);
  if (!p) return false;
  return futSrc === 'quotes'
    ? p.t[p.n - 1]! + 90000 >= e.end
    : p.t[p.n - 1]! + MIN >= Math.floor(e.end / MIN) * MIN;
}
/* data from `from` to a price at or after `to`, with no hole longer than maxGap */
function covers(p: Sim.PricePath, from: number, to: number, maxGap: number): boolean {
  let i = Sim.lowerBound(p.t, from),
    prev = from;
  for (; i < p.n; i++) {
    if (p.t[i]! - prev > maxGap) return false;
    if (p.t[i]! >= to) return true;
    prev = p.t[i]!;
  }
  return false;
}
export interface Universe {
  list: Sim.SimEvent[];
  noPath: number;
  noReference: number;
  windowTooShort: number;
  notEnoughData: number;
}
/* Signals comparable at horizon h: data (not trade outcomes) must reach start + longest entry delay + h inside the window.
   The same list is used for every rule, so early exits cannot be cherry-picked from open windows. */
export function universe(
  snap: Pick<Snapshot, 'events'>,
  h: number,
  cfg: Pick<OptConfig, 'futSrc' | 'maxGapMin' | 'space'>,
): Universe {
  const pad = Math.max(0, ...cfg.space.entry) * MIN,
    gap = cfg.maxGapMin * MIN;
  const out: Universe = {
    list: [],
    noPath: 0,
    noReference: 0,
    windowTooShort: 0,
    notEnoughData: 0,
  };
  for (const e of snap.events) {
    const p = pathOf(e, cfg.futSrc);
    if (!p) {
      out.noPath++;
      continue;
    }
    if (!(e.fut!.ref && e.fut!.ref.p > 0)) {
      out.noReference++;
      continue;
    }
    const to = e.start + pad + h * H + MIN;
    if (to >= e.end) {
      out.windowTooShort++;
      continue;
    }
    if (!covers(p, e.start, to, gap)) {
      out.notEnoughData++;
      continue;
    }
    out.list.push(e);
  }
  out.list.sort((a, b) => a.start - b.start || (a.id < b.id ? -1 : 1));
  return out;
}
export interface Split {
  train: Sim.SimEvent[];
  val: Sim.SimEvent[];
  purged: number;
  cut: number | null;
  trainBlocks: number;
  valBlocks: number;
  valCoinsNew: number;
}
/* Time split with a purge: a training signal must have finished its horizon before the first validation signal starts. */
export function split(
  list: readonly Sim.SimEvent[],
  h: number,
  cfg: Pick<OptConfig, 'trainFrac' | 'space'>,
): Split {
  if (list.length < 4)
    return {
      train: list.slice(),
      val: [],
      purged: 0,
      cut: null,
      trainBlocks: 0,
      valBlocks: 0,
      valCoinsNew: 0,
    };
  const cut = list[Math.min(list.length - 1, Math.floor(list.length * cfg.trainFrac))]!.start;
  const pad = (Math.max(0, ...cfg.space.entry) + 1) * MIN + h * H;
  const train = list.filter((e) => e.start + pad <= cut),
    val = list.filter((e) => e.start >= cut);
  const blocks = (a: Sim.SimEvent[]) =>
    a.length ? (a[a.length - 1]!.start - a[0]!.start + h * H) / (h * H) : 0;
  const seen = new Set(train.map((e) => e.cmc));
  return {
    train,
    val,
    purged: list.length - train.length - val.length,
    cut,
    trainBlocks: blocks(train),
    valBlocks: blocks(val),
    valCoinsNew: new Set(val.filter((e) => !seen.has(e.cmc)).map((e) => e.cmc)).size,
  };
}

/* ---------- evaluation ---------- */
export interface EvaluateResult {
  trades: Sim.SimTrade[];
  skips: Record<string, number>;
  filtered: number;
  unknown: number;
  entered: number;
  offered: number;
}
export function evaluate(
  rule: Rule,
  list: readonly Sim.SimEvent[],
  snap: SnapshotLike,
  base: BaseParams,
  cfg: FutSrcCfg,
  capH: number,
): EvaluateResult {
  const fixed = rule.dyn ? null : params(rule, base, cfg, capH),
    trades: Sim.SimTrade[] = [],
    skips: Record<string, number> = {};
  let filtered = 0,
    unknown = 0,
    entered = 0;
  for (const ev of list) {
    let P = fixed;
    if (!P) {
      const sl = stopFor(rule, ev, snap.hist);
      if (sl === null) {
        skips.NO_COIN_HISTORY = (skips.NO_COIN_HISTORY || 0) + 1;
        continue;
      }
      P = params(Object.assign({}, rule, { sl }), base, cfg, capH);
    }
    const t = Sim.simulate(ev, P);
    if ('skip' in t) {
      skips[t.skip] = (skips[t.skip] || 0) + 1;
      continue;
    }
    entered++;
    const ok = passes(rule.filter, ev, t, snap.prior);
    if (ok === true) trades.push(t);
    else if (ok === false) filtered++;
    else unknown++;
  }
  return { trades, skips, filtered, unknown, entered, offered: list.length };
}
const mean = (a: readonly number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);

/** The ranking metrics; with no trades only n, coins, score, pf and dd are set. */
export interface CoreMetrics {
  n: number;
  coins: number;
  days: number;
  views: {
    all: number;
    coin: number;
    day: number;
    first: number;
    non: number;
    noTop: number;
  };
  score: number;
  mean: number;
  median: number;
  wr: number;
  pf: number;
  dd: number;
  nFirst: number;
  nNon: number;
}
/** CoreMetrics plus the figures of the rows that are shown (set only when there are trades). */
export interface Metrics extends CoreMetrics {
  unlevMean: number;
  grossPriceMean: number;
  rMean: number;
  rMedian: number;
  worst: Array<{ sym: string; ret: number; reason: string; at: string }>;
  liq: number;
  worstCase: number;
  open: number;
  top: string | null;
  noEvaa: number | null;
}
export interface FullMetrics extends Metrics {
  offered: number;
  entered: number;
  filtered: number;
  unknown: number;
  noEntry: number;
  droppedPct: number;
}

/* short metrics used for ranking */
export function core(
  trades: readonly Sim.SimTrade[],
  cfg: Pick<OptConfig, 'dropTop'>,
): CoreMetrics {
  if (!trades.length) return { n: 0, coins: 0, score: -Infinity, pf: NaN, dd: 0 } as CoreMetrics;
  const L = Sim.layers(trades),
    sets = Sim.sampleSets(trades, 'trade');
  const byCoin = new Map<string, number>();
  for (const t of trades) byCoin.set(t.cmc, (byCoin.get(t.cmc) || 0) + t.retPct);
  const top = new Set(
    [...byCoin.entries()]
      .filter((x) => x[1] > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, cfg.dropTop)
      .map((x) => x[0]),
  );
  const views = {
    all: L.event.mean,
    coin: L.coin.mean,
    day: L.day.mean,
    first: mean(sets.first.map((t) => t.retPct)),
    non: mean(sets.non.map((t) => t.retPct)),
    noTop: mean(trades.filter((t) => !top.has(t.cmc)).map((t) => t.retPct)),
  };
  const vals = Object.values(views).filter(isFinite);
  return {
    n: trades.length,
    coins: L.nCoins,
    days: L.nDays,
    views,
    score: Math.min(...vals),
    mean: L.event.mean,
    median: L.event.median,
    wr: L.event.wr,
    pf: L.event.pf,
    dd: Sim.cumulative(trades).maxDD,
    nFirst: sets.first.length,
    nNon: sets.non.length,
  };
}
/* full metrics for the rows that are shown */
export function metrics(trades: readonly Sim.SimTrade[], cfg: Pick<OptConfig, 'dropTop'>): Metrics {
  const m = core(trades, cfg);
  if (!m.n) return m as Metrics;
  const R = trades.map((t) => t.rMult).filter((v): v is number => typeof v === 'number');
  const rs = Sim.summ(R);
  const o = Sim.outliers(trades, 'EVAA');
  return Object.assign(m, {
    unlevMean: mean(trades.map((t) => t.unlevPct)),
    grossPriceMean: mean(trades.map((t) => t.grossPct / t.lev)),
    rMean: R.length ? rs.mean : NaN,
    rMedian: R.length ? rs.median : NaN,
    worst: trades
      .slice()
      .sort((a, b) => a.retPct - b.retPct)
      .slice(0, 5)
      .map((t) => ({
        sym: t.sym,
        ret: t.retPct,
        reason: t.reason,
        at: new Date(t.tE).toISOString(),
      })),
    liq: trades.filter((t) => t.liquidated).length,
    worstCase: trades.filter((t) => t.worstCase).length,
    open: trades.filter((t) => t.status === 'OPEN').length,
    top: o.top ? o.top.sym : null,
    noEvaa: o.meanWithoutWatch,
  });
}
export function evalFull(
  rule: Rule,
  list: readonly Sim.SimEvent[],
  snap: SnapshotLike,
  base: BaseParams,
  cfg: FutSrcCfg & Pick<OptConfig, 'dropTop'>,
  capH: number,
): FullMetrics {
  const r = evaluate(rule, list, snap, base, cfg, capH);
  return Object.assign(metrics(r.trades, cfg), {
    offered: r.offered,
    entered: r.entered,
    filtered: r.filtered,
    unknown: r.unknown,
    noEntry: r.offered - r.entered,
    droppedPct: r.offered ? ((r.offered - r.trades.length) / r.offered) * 100 : 0,
  });
}
/* full 168 h view of every signal with Futures data, three labelled groups that are never added together */
export function fullWindow(
  rule: Rule,
  snap: Pick<Snapshot, 'events'> & SnapshotLike,
  base: BaseParams,
  cfg: FutSrcCfg & Pick<OptConfig, 'dropTop'>,
): {
  offered: number;
  noEntry: number;
  filtered: number;
  unknown: number;
  complete: Metrics;
  activeClosed: Metrics;
  open: Metrics;
} {
  const list = snap.events.filter((e) => pathOf(e, cfg.futSrc));
  const r = evaluate(rule, list, snap, base, cfg, 0);
  const complete: Sim.SimTrade[] = [],
    activeClosed: Sim.SimTrade[] = [],
    open: Sim.SimTrade[] = [];
  for (const t of r.trades) {
    if (t.status === 'OPEN') open.push(t);
    else if (windowDone(t.ev, cfg.futSrc)) complete.push(t);
    else activeClosed.push(t);
  }
  return {
    offered: list.length,
    noEntry: list.length - r.entered,
    filtered: r.filtered,
    unknown: r.unknown,
    complete: metrics(complete, cfg),
    activeClosed: metrics(activeClosed, cfg),
    open: metrics(open, cfg),
  };
}
export interface HorizonRow {
  h: number;
  universe: number;
  excluded: { noPath: number; noReference: number; windowTooShort: number; notEnoughData: number };
  m: FullMetrics;
}
/* same-horizon comparison of one rule at several horizons */
export function horizons(
  rule: Rule,
  snap: Pick<Snapshot, 'events'> & SnapshotLike,
  base: BaseParams,
  cfg: OptConfig,
  list?: readonly number[],
): HorizonRow[] {
  return (list || cfg.reportH).map((h) => {
    const u = universe(snap, h, cfg);
    return {
      h,
      universe: u.list.length,
      excluded: {
        noPath: u.noPath,
        noReference: u.noReference,
        windowTooShort: u.windowTooShort,
        notEnoughData: u.notEnoughData,
      },
      m: evalFull(rule, u.list, snap, base, cfg, h),
    };
  });
}

/* ---------- search ---------- */
export function sizesFor(kind: string, n: number): number[] {
  const w = Array.from({ length: n }, (_, i) =>
      kind === 'front' ? n - i : kind === 'back' ? i + 1 : 1,
    ),
    tot = w.reduce((a, b) => a + b, 0),
    whole = kind === 'runner' ? 75 : 100;
  const s = w.map((x) => Math.floor((x / tot) * whole * 100) / 100);
  s[n - 1] = Math.round((whole - s.slice(0, -1).reduce((a, b) => a + b, 0)) * 100) / 100;
  return s;
}
const ladder = (dist: readonly number[], kind: string): TargetSpec[] => {
  const s = sizesFor(kind, dist.length);
  return dist.map((d, i) => ({ d, size: s[i]! }));
};
const copy = (r: Rule, patch: Partial<Rule>): Rule => Object.assign({}, r, patch);

/** One tried rule of a search with its training metrics. */
export interface SearchRow extends CoreMetrics {
  key: string;
  rule: Rule;
  stage: string;
  liqFirst: boolean;
  droppedPct: number;
  ok?: boolean;
}
/** A shown row: its rule text and its training and validation figures. */
export interface DescribedRow extends SearchRow {
  text: string;
  train: FullMetrics;
  val: FullMetrics;
}
export function rank(
  a: Pick<SearchRow, 'score' | 'pf' | 'dd' | 'key'>,
  b: Pick<SearchRow, 'score' | 'pf' | 'dd' | 'key'>,
): number {
  return b.score - a.score || (b.pf || 0) - (a.pf || 0) || a.dd - b.dd || (a.key < b.key ? -1 : 1);
}

export interface SearchHooks {
  progress?(info: { stage: string; i: number; of: number; tried: number }): void;
  cancelled?(): boolean;
}
export type SearchConfigInput = Partial<Omit<OptConfig, 'space'>> & { space?: Partial<OptSpace> };
export interface SearchResult {
  version: string;
  stopped: boolean;
  seed: number;
  tried: number;
  perStage: Record<string, number>;
  cfg: OptConfig;
  snapshot: SnapshotInfo;
  assumptions: Required<Assumptions>;
  universe: Omit<Universe, 'list'> & { n: number };
  split: Omit<Split, 'train' | 'val' | 'cut'> & { cut: string | null; train: number; val: number };
  baseline: DescribedRow;
  families: Record<'pct' | 'r', DescribedRow[]>;
  liqFirst: { tried: number; best: DescribedRow[] };
  snap: Snapshot;
  verdict: { confirmed: boolean; reasons: string[] };
}

/* hooks: { progress(info), cancelled() }. Same data + same cfg + same costs = same result. */
export async function search(
  events: readonly Sim.SimEvent[],
  base: BaseParams,
  cfgIn?: SearchConfigInput | null,
  hooks?: SearchHooks | null,
): Promise<SearchResult> {
  const cfg: OptConfig = Object.assign({}, DEFAULT_CFG, cfgIn || {}) as OptConfig;
  cfg.space = Object.assign({}, DEFAULT_CFG.space, (cfgIn || {}).space || {});
  const hk: SearchHooks = hooks || {};
  const b: Sim.SimParams = Object.assign({}, Sim.DEFAULTS, base || {}),
    mmr = b.mmrPct,
    h = cfg.horizonH,
    S = cfg.space;
  const snap = takeSnapshot(events, cfg),
    uni = universe(snap, h, cfg),
    sp = split(uni.list, h, cfg);
  const seen = new Map<string, SearchRow>(),
    liqRows: SearchRow[] = [];
  let tried = 0,
    stopped = false,
    last = Date.now();
  const perStage: Record<string, number> = {};
  const rnd = Sim.rng32(cfg.seed);
  async function tryRules(stage: string, rules: readonly Rule[]): Promise<SearchRow[]> {
    const out: SearchRow[] = [];
    for (let i = 0; i < rules.length && !stopped; i++) {
      const rule = rules[i]!,
        key = ruleKey(rule);
      let row = seen.get(key);
      if (!row) {
        const r = evaluate(rule, sp.train, snap, b, cfg, h),
          m = core(r.trades, cfg);
        row = Object.assign(
          {
            key,
            rule,
            stage,
            liqFirst: liqFirst(rule, mmr),
            droppedPct: r.offered ? ((r.offered - r.trades.length) / r.offered) * 100 : 0,
          },
          m,
        );
        seen.set(key, row);
        tried++;
        perStage[stage] = (perStage[stage] || 0) + 1;
        if (row.liqFirst) liqRows.push(row);
      }
      row.ok = !row.liqFirst && row.n >= cfg.minTrades && row.coins >= cfg.minCoins;
      out.push(row);
      if (Date.now() - last > 60) {
        if (hk.progress) hk.progress({ stage, i: i + 1, of: rules.length, tried });
        await new Promise((r) => setTimeout(r, 0));
        last = Date.now();
        if (hk.cancelled && hk.cancelled()) stopped = true;
      }
    }
    return out;
  }
  const best = (mode: Rule['tpMode'], k: number) =>
    [...seen.values()]
      .filter((r) => r.ok && r.rule.tpMode === mode)
      .sort(rank)
      .slice(0, k)
      .map((r) => r.rule);
  const baseRow = (await tryRules('baseline', [BASELINE]))[0]!;

  for (const mode of ['pct', 'r'] as const) {
    /* 1: entry x stop x one target */
    const g: Rule[] = [];
    for (const entry of S.entry)
      for (const sl of S.sl)
        for (const d of S.tp1[mode])
          g.push(copy(BASELINE, { entry, sl, tpMode: mode, tps: [{ d, size: 100 }] }));
    await tryRules('1 entry/SL/TP ' + mode, g);
    const liqG: Rule[] = [];
    for (const sl of S.slBeyondLiq)
      for (const d of S.tp1[mode])
        if (!(mode === 'r' && !(sl > 0)))
          liqG.push(copy(BASELINE, { sl, tpMode: mode, tps: [{ d, size: 100 }] }));
    await tryRules('1b stop beyond liquidation ' + mode, liqG);
    /* 2: ladders of 2..5 targets */
    const l: Rule[] = [];
    for (const r of best(mode, cfg.topK))
      for (const dist of S.ladders[mode])
        for (const k of S.sizes) l.push(copy(r, { tps: ladder(dist, k) }));
    await tryRules('2 TP ladders ' + mode, l);
    /* 3: stop movement, trailing, break-even, time exit */
    const s: Rule[] = [];
    for (const r of best(mode, Math.max(2, Math.ceil(cfg.topK / 2))))
      for (const stopMove of S.stopMove)
        for (const t of S.trail)
          for (const be of S.be)
            for (const holdH of S.holdH.filter((x) => x < h))
              s.push(
                copy(r, {
                  stopMove,
                  trailPct: t[0],
                  trailAct: t[1],
                  beTrig: be[0],
                  beOff: be[1],
                  holdH,
                }),
              );
    await tryRules('3 stop management ' + mode, s);
    /* 4: one simple selection condition */
    const f: Rule[] = [];
    for (const r of best(mode, cfg.topK))
      for (const filter of S.filters) f.push(copy(r, { filter }));
    await tryRules('4 signal selection ' + mode, f);
    /* 5: seeded random neighbours of the leaders */
    const lead = best(mode, cfg.topK),
      n: Rule[] = [],
      pick = <X>(a: readonly X[]): X => a[(rnd() * a.length) | 0]!;
    for (let i = 0; i < cfg.randomN && lead.length; i++) {
      const r = copy(pick(lead), {});
      for (let k = 0; k < 2; k++) {
        const what = (rnd() * 7) | 0;
        if (what === 0) r.entry = pick(S.entry);
        else if (what === 1) r.sl = pick(S.sl);
        else if (what === 2)
          r.tps = ladder(pick(S.ladders[mode].concat(S.tp1[mode].map((d) => [d]))), pick(S.sizes));
        else if (what === 3) r.stopMove = pick(S.stopMove);
        else if (what === 4) {
          const t = pick(S.trail);
          r.trailPct = t[0];
          r.trailAct = t[1];
        } else if (what === 5) {
          const be = pick(S.be);
          r.beTrig = be[0];
          r.beOff = be[1];
        } else r.holdH = pick(S.holdH.filter((x) => x < h));
      }
      n.push(r);
    }
    await tryRules('5 random neighbours ' + mode, n);
  }

  /* ranking uses TRAINING ONLY. Validation numbers are computed afterwards for the shown rows and never re-order them. */
  const describe = (row: SearchRow): DescribedRow =>
    Object.assign({}, row, {
      text: ruleText(row.rule, mmr),
      train: evalFull(row.rule, sp.train, snap, b, cfg, h),
      val: evalFull(row.rule, sp.val, snap, b, cfg, h),
    });
  const families = {} as Record<'pct' | 'r', DescribedRow[]>;
  for (const mode of ['pct', 'r'] as const) {
    const list: DescribedRow[] = [],
      texts = new Set<string>();
    for (const row of [...seen.values()].filter((r) => r.ok && r.rule.tpMode === mode).sort(rank)) {
      const sig = [row.n, row.mean, row.dd].join('|');
      if (texts.has(sig)) continue;
      texts.add(sig); // identical outcomes (a setting that never acted) are listed once
      list.push(describe(row));
      if (list.length >= cfg.shortlist) break;
    }
    families[mode] = list;
  }
  const result = {
    version: VERSION,
    stopped,
    seed: cfg.seed,
    tried,
    perStage,
    cfg,
    snapshot: snap.info,
    assumptions: {
      leverage: LEV,
      mmrPct: mmr,
      liqDistPct: liqPct(mmr),
      feePct: b.feePct,
      slipPct: b.slipPct,
      fundPct8h: b.fundPct8h,
      gapFill: b.gapFill !== false,
    },
    universe: {
      n: uni.list.length,
      noPath: uni.noPath,
      noReference: uni.noReference,
      windowTooShort: uni.windowTooShort,
      notEnoughData: uni.notEnoughData,
    },
    split: {
      cut: sp.cut ? new Date(sp.cut).toISOString() : null,
      train: sp.train.length,
      val: sp.val.length,
      purged: sp.purged,
      trainBlocks: sp.trainBlocks,
      valBlocks: sp.valBlocks,
      valCoinsNew: sp.valCoinsNew,
    },
    baseline: describe(baseRow),
    families,
    liqFirst: {
      tried: liqRows.length,
      best: liqRows
        .filter((r) => r.n >= cfg.minTrades)
        .sort(rank)
        .slice(0, 5)
        .map(describe),
    },
    snap,
  } as SearchResult;
  result.verdict = verdict(result);
  return result;
}
/* the one rule offered for paper testing: best training score of the two families */
export function chosen(result: Pick<SearchResult, 'families'>): DescribedRow | null {
  const c = [result.families.pct[0], result.families.r[0]]
    .filter((x): x is DescribedRow => Boolean(x))
    .sort(rank);
  return c[0] || null;
}
export function verdict(res: Pick<SearchResult, 'families' | 'cfg' | 'stopped' | 'split'>): {
  confirmed: boolean;
  reasons: string[];
} {
  const c = chosen(res),
    k = res.cfg.confirm,
    why: string[] = [];
  if (res.stopped) why.push('the search was stopped before the end');
  if (!c) return { confirmed: false, reasons: why.concat('no rule had enough training trades') };
  if (res.split.valBlocks < k.minBlocks)
    why.push(
      `validation covers only ${res.split.valBlocks.toFixed(1)} independent periods of ${res.cfg.horizonH} h (needs ${k.minBlocks})`,
    );
  if (res.split.trainBlocks < k.minBlocks)
    why.push(
      `training covers only ${res.split.trainBlocks.toFixed(1)} independent periods (needs ${k.minBlocks})`,
    );
  if (!(c.val.n >= k.minValTrades))
    why.push(`only ${c.val.n} validation trades (needs ${k.minValTrades})`);
  if (!(c.val.coins >= k.minValCoins))
    why.push(`only ${c.val.coins} validation coins (needs ${k.minValCoins})`);
  if (!(c.score > 0)) why.push('the best rule is not positive in every training view');
  if (!(c.val.score > 0)) why.push('the best rule is not positive in every validation view');
  return { confirmed: why.length === 0, reasons: why };
}

/* ---------- account view: the same trades put through Sim.portfolio. Display only; it never takes part in choosing rules ---------- */
/** [tE, tX, retPct (4 dp), grossPct (4 dp), cmc, liquidated, open, id, sym, reason, pE, stars] */
export type PackedTrade = [
  number,
  number,
  number,
  number,
  string,
  0 | 1,
  0 | 1,
  string,
  string,
  string,
  number,
  number,
];
export const packTrades = (trades: readonly Sim.SimTrade[]): PackedTrade[] =>
  trades.map((t) => [
    t.tE,
    t.tX,
    Math.round(t.retPct * 10000) / 10000,
    Math.round(t.grossPct * 10000) / 10000,
    t.cmc,
    t.liquidated ? 1 : 0,
    t.status === 'OPEN' ? 1 : 0,
    t.id,
    t.sym,
    t.reason,
    t.pE,
    t.stars,
  ]);
/** A trade as `account` rebuilds it from a packed row. */
export interface AccountTrade {
  tE: number;
  tX: number;
  retPct: number;
  grossPct: number;
  cmc: string;
  liquidated: boolean;
  status: 'OPEN' | 'CLOSED';
  id: string;
}
export interface AccountOptions {
  capital: number;
  marginAmt?: number;
  marginPct?: number;
  maxOpen?: number;
  onePerCoin?: boolean;
}
export function account(
  rows: readonly PackedTrade[],
  o: AccountOptions,
): Sim.PortfolioResult<AccountTrade> {
  const trades = rows.map((r): AccountTrade => ({
    tE: r[0],
    tX: r[1],
    retPct: r[2],
    grossPct: r[3],
    cmc: r[4],
    liquidated: !!r[5],
    status: r[6] ? 'OPEN' : 'CLOSED',
    id: r[7],
  }));
  return Sim.portfolio(trades, {
    capital: o.capital,
    sizeMode: o.marginPct! > 0 ? 'pct' : 'fixed',
    marginAmt: o.marginAmt,
    marginPct: o.marginPct,
    maxOpen: o.maxOpen || 0,
    onePerCoin: o.onePerCoin !== false,
  });
}

/* the path as it was at moment `to` (candles: minute must be finished) */
export function cutPath(p: Sim.PricePath, to: number): Sim.PricePath {
  let n = Sim.upperBound(p.t, p.dur > 0 ? to - p.dur : to);
  n = Math.min(n, p.n);
  const s = (a: Float64Array) => a.subarray(0, n);
  return { n, dur: p.dur, t: s(p.t), o: s(p.o), h: s(p.h), l: s(p.l), c: s(p.c) };
}
/* one trade of a saved report, simulated again from loaded price data cut at the same moment, to draw its chart */
export function replay(
  ev: Sim.SimEvent,
  ruleIn: Rule,
  base: BaseParams,
  futSrc: Sim.SimParams['futSrc'],
  capH: number,
  to: number,
  hist?: CoinHistory | null,
): { trade: Sim.SimTrade; P: Sim.SimParams; path: Sim.PricePath } | null {
  let rule = ruleIn;
  if (rule.dyn) {
    const sl = stopFor(rule, ev, hist);
    if (sl === null) return null;
    rule = Object.assign({}, rule, { sl });
  }
  const path = pathOf(ev, futSrc);
  if (!path) return null;
  const cutEv = Object.assign({}, ev, { fut: Object.assign({}, ev.fut) }),
    p = cutPath(path, to);
  cutEv.fut[futSrc === 'quotes' ? 'quotes' : 'candles'] = p;
  const P = params(rule, base, { futSrc }, capH),
    t = Sim.simulate(cutEv, P);
  return 'skip' in t ? null : { trade: t, P, path: p };
}

/* ---------- dashboard report: one compact, token-free object, built the same way for a live search and a saved run ---------- */
export function report(
  res: SearchResult,
  base: BaseParams,
  snapIn?: Snapshot,
): {
  kind: 'opt-report';
  horizonH: number;
  futSrc: Sim.SimParams['futSrc'];
  seed: number;
  tried: number;
  stopped: boolean;
  verdict: SearchResult['verdict'];
  snapshot: SnapshotInfo;
  split: SearchResult['split'];
  universe: SearchResult['universe'];
  assumptions: SearchResult['assumptions'];
  chosen: string;
  rules: Array<{
    key: string;
    name: string;
    text: string;
    rule: Rule;
    train: FullMetrics;
    val: FullMetrics;
    trades: { val: PackedTrade[]; train: PackedTrade[]; all: PackedTrade[] };
    curveTrain: Array<[number, number]>;
    curveVal: Array<[number, number]>;
    horizons: HorizonRow[];
    full: ReturnType<typeof fullWindow>;
  }>;
} {
  const snap = snapIn || res.snap,
    cfg = res.cfg,
    h = cfg.horizonH;
  const uni = universe(snap, h, cfg).list,
    sp = split(uni, h, cfg);
  const pack = (rule: Rule, list: readonly Sim.SimEvent[]) =>
    packTrades(evaluate(rule, list, snap, base, cfg, h).trades);
  const curve = (rule: Rule, list: readonly Sim.SimEvent[]) =>
    evaluate(rule, list, snap, base, cfg, h)
      .trades.map((t): [number, number] => [t.tE, Math.round(t.retPct * 100) / 100])
      .sort((a, b) => a[0] - b[0]);
  const entries: Array<[string, string, DescribedRow | undefined]> = [
    ['r', 'Best with R targets', res.families.r[0]],
    ['pct', 'Best with % targets', res.families.pct[0]],
    ['base', 'Baseline', res.baseline],
  ];
  const rules = entries
    .filter((x) => x[2])
    .map(([key, name, row]) => ({
      key,
      name,
      text: row!.text,
      rule: row!.rule,
      train: evalFull(row!.rule, sp.train, snap, base, cfg, h),
      val: evalFull(row!.rule, sp.val, snap, base, cfg, h),
      trades: {
        val: pack(row!.rule, sp.val),
        train: pack(row!.rule, sp.train),
        all: pack(row!.rule, uni),
      },
      curveTrain: curve(row!.rule, sp.train),
      curveVal: curve(row!.rule, sp.val),
      horizons: horizons(row!.rule, snap, base, cfg, [4, 24, 72]),
      full: fullWindow(row!.rule, snap, base, cfg),
    }));
  const best = chosen(res);
  return {
    kind: 'opt-report',
    horizonH: h,
    futSrc: cfg.futSrc,
    seed: res.seed,
    tried: res.tried,
    stopped: !!res.stopped,
    verdict: res.verdict,
    snapshot: res.snapshot,
    split: res.split,
    universe: res.universe,
    assumptions: res.assumptions,
    chosen: best ? best.rule.tpMode : 'base',
    rules,
  };
}

/* ---------- shared display figures (every version and the Overview use these) ---------- */
/* R of one trade: result after costs (on margin) / the stop distance of that trade, leverage taken out. Same as rMult unless liquidated. null = no stop. */
export const rOfTrade = (retPct: number, lev: number, risk: number): number | null =>
  risk > 0 ? retPct / (lev * risk) : null;
/* planned reward in R per target; with a stop that differs from trade to trade, the range over `stops` */
export function plannedRR(
  rule: Rule,
  mmrPct: number,
  stops?: readonly number[] | null,
): string | null {
  const list = rule.dyn
    ? [...new Set(stops || [])].filter((x) => x > 0).sort((a, b) => a - b)
    : [rule.sl];
  const f = (v: number) => '1:' + Math.round(v * 100) / 100,
    of = (sl: number) => {
      const r = Object.assign({}, rule, { sl }),
        risk = riskPct(r, mmrPct);
      return risk > 0 ? tpsOf(r, mmrPct).map((t) => t.pct / risk) : [];
    };
  if (!list.length) return rule.dyn ? 'varies' : null;
  const a = of(list[0]!),
    b = of(list[list.length - 1]!);
  if (!a.length) return null;
  return a
    .map((v, i) =>
      f(v) === f(b[i]!) ? f(v) : f(Math.min(v, b[i]!)) + ' to ' + f(Math.max(v, b[i]!)),
    )
    .join(' / ');
}
/** One item of `spread`: exit time (open: last price time), optional `td` that decides the day, result. */
export interface SpreadItem {
  t: number;
  td?: number;
  pnl: number;
  open?: boolean;
}
export interface SpreadGroup {
  k: number;
  /** UTC ms of the group's start. */
  start: number;
  /** The same start on the display clock. */
  local: number;
  n: number;
  pnl: number;
  open: number;
}
export interface SpreadDay extends SpreadGroup {
  pct: number | null;
}
/* how a result is spread: items = [{t: exit time (open: last price time), pnl, open}], hours and days by the clock `offsetMs` ahead of UTC */
/* capital (optional): each day also gets pct = day result / starting capital x 100. items: { t: exit time (hours), td: optional time that decides the day (the entry), pnl, open }; without td the day follows t */
export function spread(
  items: readonly SpreadItem[],
  offsetMs: number,
  capital?: number,
): {
  days: SpreadDay[];
  net: number;
  n: number;
  positive: number;
  best2: SpreadGroup[];
  best2Pnl: number;
  without2: number;
  bestDay: number;
} {
  const group = (len: number, dayKey?: boolean) => {
    const m = new Map<number, SpreadGroup>();
    for (const x of items) {
      const k = Math.floor(((dayKey && x.td !== undefined ? x.td : x.t) + offsetMs) / len),
        v =
          m.get(k) ||
          m.set(k, { k, start: k * len - offsetMs, local: k * len, n: 0, pnl: 0, open: 0 }).get(k)!;
      v.n++;
      v.pnl += x.pnl;
      if (x.open) v.open++;
    }
    return [...m.values()];
  };
  const days = group(86400000, true)
      .sort((a, b) => a.k - b.k)
      .map((d) => Object.assign(d, { pct: capital! > 0 ? (d.pnl / capital!) * 100 : null })),
    best2 = group(3600000)
      .sort((a, b) => b.pnl - a.pnl || a.k - b.k)
      .slice(0, 2);
  const net = items.reduce((s, x) => s + x.pnl, 0),
    best2Pnl = best2.reduce((s, x) => s + x.pnl, 0);
  return {
    days,
    net,
    n: items.length,
    positive: days.filter((d) => d.pnl > 0).length,
    best2,
    best2Pnl,
    without2: net - best2Pnl,
    bestDay: days.length ? Math.max(...days.map((d) => d.pnl)) : 0,
  };
}

/* ---------- freeze and forward paper test ---------- */
export interface FrozenRule {
  kind: 'paper-rule';
  id: string;
  frozenAt: string;
  status: string;
  note: string;
  text: string;
  search: { seed: number; tried: number; dataVersion: string; dataThrough: string | null };
  rule: Rule;
  futSrc: Sim.SimParams['futSrc'];
  assumptions: Assumptions;
  selectionHorizonH: number;
}
export function freeze(
  result: Pick<SearchResult, 'cfg' | 'assumptions' | 'verdict' | 'seed' | 'tried' | 'snapshot'>,
  row: { rule: Rule },
  atMs?: number,
): FrozenRule {
  const h = result.cfg.horizonH,
    rule = copy(tidy(row.rule), { holdH: row.rule.holdH > 0 ? row.rule.holdH : h });
  const a = result.assumptions;
  const body = { rule, futSrc: result.cfg.futSrc, assumptions: a, selectionHorizonH: h };
  return Object.assign(
    {
      kind: 'paper-rule' as const,
      id: VERSION + '-' + hash(JSON.stringify(body)),
      frozenAt: new Date(atMs === undefined ? Date.now() : atMs).toISOString(),
      status: result.verdict.confirmed
        ? 'validated on past data'
        : 'EXPLORATORY: no confirmed winner',
      note: 'Paper test only. No real order. Count only signals whose observation starts after frozenAt.',
      text: ruleText(rule, a.mmrPct),
      search: {
        seed: result.seed,
        tried: result.tried,
        dataVersion: result.snapshot.dataVersion,
        dataThrough: result.snapshot.dataThrough,
      },
    },
    body,
  );
}
export function forward(
  frozen: Pick<FrozenRule, 'futSrc' | 'frozenAt' | 'assumptions' | 'rule'>,
  events: readonly Sim.SimEvent[],
): { newSignals: number; filtered: number; unknown: number; closed: Metrics; open: Metrics } {
  const cfg: OptConfig = Object.assign({}, DEFAULT_CFG, { futSrc: frozen.futSrc }),
    at = Date.parse(frozen.frozenAt);
  const snap = takeSnapshot(events, cfg),
    list = snap.events.filter((e) => e.start > at && pathOf(e, cfg.futSrc));
  const a = frozen.assumptions,
    base = {
      mmrPct: a.mmrPct,
      feePct: a.feePct,
      slipPct: a.slipPct,
      fundPct8h: a.fundPct8h,
      gapFill: a.gapFill,
    };
  const r = evaluate(frozen.rule, list, snap, base, cfg, 0);
  return {
    newSignals: list.length,
    filtered: r.filtered,
    unknown: r.unknown,
    closed: metrics(
      r.trades.filter((t) => t.status !== 'OPEN'),
      cfg,
    ),
    open: metrics(
      r.trades.filter((t) => t.status === 'OPEN'),
      cfg,
    ),
  };
}
