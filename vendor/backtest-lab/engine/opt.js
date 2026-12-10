/* Coins Predicts Backtest Lab: rule optimizer (research, paper only). Pure JS, no DOM.
   Scope: LBank Futures, LONG, 10x isolated. Trade execution is ONLY Sim.simulate (sim.js); nothing here re-implements fills.
   Capital management is not part of the search: every result is a per-trade return on that trade's margin. */
(function (root) {
'use strict';
const Sim = (typeof module !== 'undefined' && module.exports) ? require('./sim.js') : root.Sim;
const MIN = 60000, H = 3600000, LEV = 10, VERSION = 'opt-1';

const DEFAULT_CFG = {
  futSrc: 'candles', horizonH: 24, reportH: [4, 24, 72], maxGapMin: 30, trainFrac: 0.6, seed: 20261207,
  minTrades: 100, minCoins: 40, dropTop: 3, topK: 6, randomN: 400, shortlist: 10,
  /* what is needed before any rule may be called confirmed (fixed BEFORE looking at results) */
  confirm: { minValTrades: 100, minValCoins: 50, minBlocks: 5 },
  space: {
    entry: [0, 1, 5, 15, 60, 240],                     // 0 = first tradable price, else delay in minutes
    sl: [2, 3, 4, 5, 6, 7, 8, 9],                      // % price; must stay inside the liquidation distance
    slBeyondLiq: [0, 10, 15],                          // reported separately, never ranked (0 = no stop)
    tp1: { pct: [2, 3, 5, 8, 10, 15, 20, 30, 50], r: [0.5, 1, 1.5, 2, 3, 4, 5, 8] },
    ladders: {
      pct: [[3, 6], [5, 10], [5, 15], [10, 20], [10, 30], [3, 6, 10], [5, 10, 20], [5, 15, 30], [3, 6, 10, 15], [5, 10, 15, 25], [10, 20, 30, 50], [2, 4, 6, 8, 10], [3, 6, 10, 15, 25], [5, 10, 15, 25, 40]],
      r: [[1, 2], [1, 3], [2, 4], [1, 2, 3], [1, 2, 4], [2, 3, 5], [0.5, 1, 1.5, 2], [1, 2, 3, 5], [0.5, 1, 2, 3, 4], [1, 2, 3, 4, 6]]
    },
    sizes: ['equal', 'front', 'back', 'runner'],       // runner = targets close 75% in total, 25% keeps running
    stopMove: ['none', 'be', 'ladder'],
    trail: [[0, 0], [3, 0], [5, 0], [5, 5], [8, 10], [15, 10]],   // [distance %, starts after profit %]
    be: [[0, 0], [3, 0], [5, 0.5], [10, 1]],                      // [trigger %, stop at %]
    holdH: [0, 1, 4, 12],                                          // 0 = until the horizon
    filters: [null, { k: 'stars', op: '>=', v: 2 }, { k: 'stars', op: '>=', v: 3 }, { k: 'stars', op: '<=', v: 1 }, { k: 'points', op: '>=', v: 70 }, { k: 'points', op: '<', v: 70 },
      { k: 'prior', op: '==', v: 0 }, { k: 'prior', op: '>=', v: 1 }, { k: 'move', op: '>=', v: 0 }, { k: 'move', op: '>=', v: 2 }, { k: 'move', op: '<', v: 0 }, { k: 'move', op: '<=', v: 3 }]
  }
};

const BASELINE = { entry: 0, sl: 5, tpMode: 'pct', tps: [{ d: 10, size: 100 }], stopMove: 'none', trailPct: 0, trailAct: 0, beTrig: 0, beOff: 0, holdH: 0, filter: null };

/* ---------- rule -> simulator parameters ---------- */
const round4 = v => Math.round(v * 10000) / 10000;
/* optional fields of a rule: side ('short'), lev (leverage), margin (USDT per trade), marginPct (% of the account balance per trade, instead of margin), maxOpen (positions at once). A rule without them is long, LEV x. */
const levOf = rule => (rule && rule.lev) || LEV;
const liqPct = (mmrPct, lev) => round4(Math.max(1 / (lev || LEV) - (+mmrPct || 0) / 100, 0.0005) * 100);
/* initial risk in % of price: the same rule as "Result in R" in sim.js and the strategy form */
function riskPct(rule, mmrPct) {
  const a = [rule.sl, !(rule.trailAct > 0) ? rule.trailPct : 0].filter(x => x > 0);
  return a.length ? Math.min(...a, Math.max(1 / levOf(rule) - (+mmrPct || 0) / 100, 0.0005) * 100) : 0;
}
function tpsOf(rule, mmrPct) {
  const risk = riskPct(rule, mmrPct);
  return rule.tps.map(x => Object.assign({ pct: rule.tpMode === 'r' ? round4(x.d * risk) : x.d, frac: Math.min(1, x.size / 100) }, rule.tpMode === 'r' ? { r: x.d } : {})).filter(x => x.pct > 0 && x.frac > 0);
}
/* true = price reaches liquidation before the stop (or there is no stop) */
const liqFirst = (rule, mmrPct) => !(rule.sl > 0) || rule.sl >= liqPct(mmrPct, levOf(rule));
/* hours after entry at which a trade is force-closed: the rule's own time exit, capped by the horizon (capH 0 = no cap) */
function effHold(rule, capH) { return capH > 0 ? (rule.holdH > 0 ? Math.min(rule.holdH, capH) : capH) : (rule.holdH || 0); }
/* base = current form parameters; only costs, maintenance margin and fill options are taken from it */
function params(rule, base, cfg, capH) {
  const b = Object.assign({}, Sim.DEFAULTS, base || {});
  return Object.assign({}, b, {
    market: 'futures', futSrc: cfg.futSrc, direction: rule.side || 'long', side: rule.side || 'long', leverage: levOf(rule),
    entry: rule.entry > 0 ? 'delay' : 'ref', delayMin: rule.entry, sl: rule.sl, tps: tpsOf(rule, b.mmrPct), stopMove: rule.stopMove,
    trailPct: rule.trailPct, trailAct: rule.trailAct, beTrig: rule.beTrig, beOff: rule.beOff, maxHoldH: effHold(rule, capH), btcDropPct: 0, btcVolMult: 0
  });
}
/* with one target that closes everything there is nothing left whose stop could move: show and freeze such a rule without that inactive setting */
const tidy = r => (r.tps.length === 1 && r.tps[0].size >= 100 && r.stopMove !== 'none') ? Object.assign({}, r, { stopMove: 'none' }) : r;
const ruleKey = r => JSON.stringify([r.entry, r.sl, r.tpMode, r.tps.map(x => [x.d, x.size]), r.stopMove, r.trailPct, r.trailAct, r.beTrig, r.beOff, r.holdH, r.filter].concat(r.dyn ? [r.dyn] : [], r.side || r.lev || r.margin ? [[r.side || 'long', levOf(r), r.margin || 0]] : [], r.marginPct || r.maxOpen ? [[r.marginPct || 0, r.maxOpen || 0]] : []));
function hash(str) { let h = 0x811c9dc5; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); } return (h >>> 0).toString(16).padStart(8, '0'); }

/* ---------- signal selection: only information that exists at the entry moment ---------- */
/* prior = number of earlier signals of the same coin in the 168 h before this signal. Uses starts of EARLIER signals only. */
function priorCounts(events) {
  const by = new Map(), out = new Map();
  for (const e of events.slice().sort((a, b) => a.start - b.start)) {
    const a = by.get(e.cmc) || by.set(e.cmc, []).get(e.cmc);
    out.set(e.id, a.filter(t => t < e.start && t >= e.start - 168 * H).length); a.push(e.start);
  }
  return out;
}
/* true = take, false = skip, null = the value was not known (also skipped, counted separately) */
function passes(filter, ev, trade, prior) {
  if (!filter) return true;
  if (filter.k === 'and') {   /* all conditions must hold */
    const a = filter.list.map(f => passes(f, ev, trade, prior));
    return a.includes(false) ? false : a.includes(null) ? null : true;
  }
  let x = null;
  if (filter.k === 'stars') x = ev.stars;
  else if (filter.k === 'points') x = ev.atSignal ? ev.atSignal.points : null;
  else if (filter.k === 'prior') x = prior && prior.has(ev.id) ? prior.get(ev.id) : null;
  else if (filter.k === 'move') {
    /* price change from the Futures reference to the entry price; the reference must be older than the decision */
    const ref = ev.fut && ev.fut.ref;
    x = ref && ref.p > 0 && trade && ref.t >= ev.start && ref.t < trade.tE ? (trade.pE / ref.p - 1) * 100 : null;
  }
  if (x === null || x === undefined || !isFinite(x)) return null;
  return filter.op === '>=' ? x >= filter.v : filter.op === '<=' ? x <= filter.v : filter.op === '<' ? x < filter.v : filter.op === '>' ? x > filter.v : x === filter.v;
}
function filterText(f) {
  if (!f) return 'all eligible signals';
  if (f.k === 'and') return f.list.map(filterText).join(' and ');
  if (f.k === 'stars') return f.op === '>=' ? `only ${f.v}★ or more` : `only ${f.v}★ or less`;
  if (f.k === 'points') return `only signal score ${f.op === '>=' ? 'at least' : 'below'} ${f.v}`;
  if (f.k === 'prior') return f.op === '==' ? 'only coins with no signal in the previous 168 h' : 'only coins that already had a signal in the previous 168 h';
  return `only if price at entry vs the first Futures quote is ${f.op === '>=' ? 'at least' : f.op === '<' ? 'below' : f.op === '>' ? 'above' : 'at most'} ${f.v}%`;
}
function ruleText(ruleIn, mmrPct) {
  const rule = tidy(ruleIn);
  const t = tpsOf(rule, mmrPct);
  const p = (rule.side || rule.lev ? [`${rule.side === 'short' ? 'SHORT' : 'LONG'} ${levOf(rule)}×` + (rule.margin ? `, margin ${rule.margin} USDT` : '') + (rule.marginPct ? `, margin ${rule.marginPct}% of the account` : '') + (rule.maxOpen ? `, at most ${rule.maxOpen} open` : '')] : []).concat([filterText(rule.filter), rule.entry > 0 ? `entry: first candle ${rule.entry} min after start` : 'entry: first Futures price', rule.sl > 0 ? `SL ${rule.sl}%` : 'no SL',
    'TP ' + t.map(x => `${x.r ? x.r + 'R=' : ''}${x.pct}% close ${round4(x.frac * 100)}%`).join(' / ')]);
  const sum = t.reduce((a, x) => a + x.frac, 0); if (sum < 0.9999) p.push(`${round4((1 - sum) * 100)}% keeps running`);
  p.push(rule.stopMove === 'be' ? 'after a target the stop goes to entry' : rule.stopMove === 'ladder' ? 'after a target the stop goes to the previous target' : 'stop not moved after targets');
  if (rule.trailPct > 0) p.push(`trailing ${rule.trailPct}%` + (rule.trailAct > 0 ? ` after +${rule.trailAct}%` : ''));
  if (rule.beTrig > 0) p.push(`break-even after +${rule.beTrig}% (stop at ${rule.beOff}%)`);
  p.push(rule.holdH > 0 ? `time exit ${rule.holdH} h` : 'no own time exit (the horizon closes it)');
  return p.join(' · ');
}

/* ---------- own stop per coin (rule.dyn), from the same coin's EARLIER signals ----------
   rule.dyn = { h, stat: 'median'|'max'|'last', k, min, max, fallback }.
   For a signal starting at time t, only earlier signals of the coin whose first h hours had already ended by t are read,
   so nothing after t is ever used. dip = how far the Futures price fell below that signal's first price in those h hours.
   stop = k x (median / max / last) of the dips, kept between min and max. No usable history: fallback % (0 = skip). */
function coinHistory(events) {
  const by = new Map();
  for (const e of events) { const p = e.fut && e.fut.candles; if (p && p.n && e.fut.ref && e.fut.ref.p > 0) (by.get(e.cmc) || by.set(e.cmc, []).get(e.cmc)).push({ id: e.id, start: e.start, ref: e.fut.ref, path: p, memo: new Map() }); }
  for (const a of by.values()) a.sort((x, y) => x.start - y.start);
  return by;
}
function dipOf(prev, h) {
  let v = prev.memo.get(h); if (v !== undefined) return v;
  const p = prev.path, end = prev.start + h * H; let low = Infinity, last = -Infinity;
  for (let i = Sim.lowerBound(p.t, prev.ref.t); i < p.n && p.t[i] + MIN <= end; i++) { if (p.l[i] < low) low = p.l[i]; last = p.t[i]; }
  v = last >= end - 30 * MIN ? Math.max(0, (1 - low / prev.ref.p) * 100) : null;   // the h hours must really be covered
  prev.memo.set(h, v); return v;
}
function priorDips(dyn, ev, hist) {
  const out = [];
  for (const prev of (hist && hist.get(ev.cmc)) || []) {
    if (prev.id === ev.id || prev.start + dyn.h * H > ev.start) continue;
    const d = dipOf(prev, dyn.h); if (d !== null) out.push(d);
  }
  return out;   // oldest first
}
function stopFor(rule, ev, hist) {
  const y = rule.dyn; if (!y) return rule.sl;
  let v = null;
  const d = priorDips(y, ev, hist);
  if (d.length) v = y.stat === 'max' ? Math.max(...d) : y.stat === 'last' ? d[d.length - 1] : Sim.quantile(d.slice().sort((a, b) => a - b), 0.5);
  if (v === null) return y.fallback > 0 ? y.fallback : null;
  return Math.round(Math.min(y.max, Math.max(y.min, y.k * v)) * 10) / 10;
}

/* ---------- data coverage and snapshot ---------- */
/* a private copy: later updates of the loaded data do not change a running search */
function takeSnapshot(events, cfg) {
  const copy = events.map(e => Object.assign({}, e, { fut: e.fut ? Object.assign({}, e.fut) : null }));
  let through = 0, withPath = 0, complete = 0, sig = '';
  for (const e of copy) {
    const p = pathOf(e, cfg.futSrc); sig += e.id + ':' + (p ? p.n + '@' + p.t[p.n - 1] : 0) + ';';
    if (!p) continue; withPath++; if (p.t[p.n - 1] > through) through = p.t[p.n - 1];
    if (windowDone(e, cfg.futSrc)) complete++;
  }
  return { events: copy, prior: priorCounts(copy), hist: coinHistory(copy), info: { takenAt: new Date().toISOString(), dataThrough: through ? new Date(through).toISOString() : null, dataVersion: hash(sig), futSrc: cfg.futSrc,
    signals: copy.length, withFuturesPath: withPath, completeWindows: complete, activeOrIncomplete: withPath - complete,
    firstSignal: copy.length ? new Date(Math.min(...copy.map(e => e.start))).toISOString() : null, lastSignal: copy.length ? new Date(Math.max(...copy.map(e => e.start))).toISOString() : null } };
}
function pathOf(e, futSrc) { const f = e.fut, p = f && (futSrc === 'quotes' ? f.quotes : f.candles); return p && p.n ? p : null; }
function windowDone(e, futSrc) { const p = pathOf(e, futSrc); if (!p) return false; return futSrc === 'quotes' ? p.t[p.n - 1] + 90000 >= e.end : p.t[p.n - 1] + MIN >= Math.floor(e.end / MIN) * MIN; }
/* data from `from` to a price at or after `to`, with no hole longer than maxGap */
function covers(p, from, to, maxGap) {
  let i = Sim.lowerBound(p.t, from), prev = from;
  for (; i < p.n; i++) { if (p.t[i] - prev > maxGap) return false; if (p.t[i] >= to) return true; prev = p.t[i]; }
  return false;
}
/* Signals comparable at horizon h: data (not trade outcomes) must reach start + longest entry delay + h inside the window.
   The same list is used for every rule, so early exits cannot be cherry-picked from open windows. */
function universe(snap, h, cfg) {
  const pad = Math.max(0, ...cfg.space.entry) * MIN, gap = cfg.maxGapMin * MIN;
  const out = { list: [], noPath: 0, noReference: 0, windowTooShort: 0, notEnoughData: 0 };
  for (const e of snap.events) {
    const p = pathOf(e, cfg.futSrc);
    if (!p) { out.noPath++; continue; }
    if (!(e.fut.ref && e.fut.ref.p > 0)) { out.noReference++; continue; }
    const to = e.start + pad + h * H + MIN;
    if (to >= e.end) { out.windowTooShort++; continue; }
    if (!covers(p, e.start, to, gap)) { out.notEnoughData++; continue; }
    out.list.push(e);
  }
  out.list.sort((a, b) => a.start - b.start || (a.id < b.id ? -1 : 1));
  return out;
}
/* Time split with a purge: a training signal must have finished its horizon before the first validation signal starts. */
function split(list, h, cfg) {
  if (list.length < 4) return { train: list.slice(), val: [], purged: 0, cut: null, trainBlocks: 0, valBlocks: 0, valCoinsNew: 0 };
  const cut = list[Math.min(list.length - 1, Math.floor(list.length * cfg.trainFrac))].start;
  const pad = (Math.max(0, ...cfg.space.entry) + 1) * MIN + h * H;
  const train = list.filter(e => e.start + pad <= cut), val = list.filter(e => e.start >= cut);
  const blocks = a => a.length ? (a[a.length - 1].start - a[0].start + h * H) / (h * H) : 0;
  const seen = new Set(train.map(e => e.cmc));
  return { train, val, purged: list.length - train.length - val.length, cut, trainBlocks: blocks(train), valBlocks: blocks(val), valCoinsNew: new Set(val.filter(e => !seen.has(e.cmc)).map(e => e.cmc)).size };
}

/* ---------- evaluation ---------- */
function evaluate(rule, list, snap, base, cfg, capH) {
  const fixed = rule.dyn ? null : params(rule, base, cfg, capH), trades = [], skips = {}; let filtered = 0, unknown = 0, entered = 0;
  for (const ev of list) {
    let P = fixed;
    if (!P) { const sl = stopFor(rule, ev, snap.hist); if (sl === null) { skips.NO_COIN_HISTORY = (skips.NO_COIN_HISTORY || 0) + 1; continue; } P = params(Object.assign({}, rule, { sl }), base, cfg, capH); }
    const t = Sim.simulate(ev, P);
    if (t.skip) { skips[t.skip] = (skips[t.skip] || 0) + 1; continue; }
    entered++;
    const ok = passes(rule.filter, ev, t, snap.prior);
    if (ok === true) trades.push(t); else if (ok === false) filtered++; else unknown++;
  }
  return { trades, skips, filtered, unknown, entered, offered: list.length };
}
const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN;
/* short metrics used for ranking */
function core(trades, cfg) {
  if (!trades.length) return { n: 0, coins: 0, score: -Infinity, pf: NaN, dd: 0 };
  const L = Sim.layers(trades), sets = Sim.sampleSets(trades, 'trade');
  const byCoin = new Map(); for (const t of trades) byCoin.set(t.cmc, (byCoin.get(t.cmc) || 0) + t.retPct);
  const top = new Set([...byCoin.entries()].filter(x => x[1] > 0).sort((a, b) => b[1] - a[1]).slice(0, cfg.dropTop).map(x => x[0]));
  const views = { all: L.event.mean, coin: L.coin.mean, day: L.day.mean, first: mean(sets.first.map(t => t.retPct)), non: mean(sets.non.map(t => t.retPct)), noTop: mean(trades.filter(t => !top.has(t.cmc)).map(t => t.retPct)) };
  const vals = Object.values(views).filter(isFinite);
  return { n: trades.length, coins: L.nCoins, days: L.nDays, views, score: Math.min(...vals), mean: L.event.mean, median: L.event.median, wr: L.event.wr, pf: L.event.pf,
    dd: Sim.cumulative(trades).maxDD, nFirst: sets.first.length, nNon: sets.non.length };
}
/* full metrics for the rows that are shown */
function metrics(trades, cfg) {
  const m = core(trades, cfg); if (!m.n) return m;
  const R = trades.map(t => t.rMult).filter(v => typeof v === 'number');
  const rs = Sim.summ(R);
  const o = Sim.outliers(trades, 'EVAA');
  return Object.assign(m, {
    unlevMean: mean(trades.map(t => t.unlevPct)), grossPriceMean: mean(trades.map(t => t.grossPct / t.lev)), rMean: R.length ? rs.mean : NaN, rMedian: R.length ? rs.median : NaN,
    worst: trades.slice().sort((a, b) => a.retPct - b.retPct).slice(0, 5).map(t => ({ sym: t.sym, ret: t.retPct, reason: t.reason, at: new Date(t.tE).toISOString() })),
    liq: trades.filter(t => t.liquidated).length, worstCase: trades.filter(t => t.worstCase).length, open: trades.filter(t => t.status === 'OPEN').length,
    top: o.top ? o.top.sym : null, noEvaa: o.meanWithoutWatch
  });
}
function evalFull(rule, list, snap, base, cfg, capH) {
  const r = evaluate(rule, list, snap, base, cfg, capH);
  return Object.assign(metrics(r.trades, cfg), { offered: r.offered, entered: r.entered, filtered: r.filtered, unknown: r.unknown, noEntry: r.offered - r.entered,
    droppedPct: r.offered ? (r.offered - r.trades.length) / r.offered * 100 : 0 });
}
/* full 168 h view of every signal with Futures data, three labelled groups that are never added together */
function fullWindow(rule, snap, base, cfg) {
  const list = snap.events.filter(e => pathOf(e, cfg.futSrc));
  const r = evaluate(rule, list, snap, base, cfg, 0);
  const complete = [], activeClosed = [], open = [];
  for (const t of r.trades) { if (t.status === 'OPEN') open.push(t); else if (windowDone(t.ev, cfg.futSrc)) complete.push(t); else activeClosed.push(t); }
  return { offered: list.length, noEntry: list.length - r.entered, filtered: r.filtered, unknown: r.unknown,
    complete: metrics(complete, cfg), activeClosed: metrics(activeClosed, cfg), open: metrics(open, cfg) };
}
/* same-horizon comparison of one rule at several horizons */
function horizons(rule, snap, base, cfg, list) {
  return (list || cfg.reportH).map(h => { const u = universe(snap, h, cfg); return { h, universe: u.list.length, excluded: { noPath: u.noPath, noReference: u.noReference, windowTooShort: u.windowTooShort, notEnoughData: u.notEnoughData }, m: evalFull(rule, u.list, snap, base, cfg, h) }; });
}

/* ---------- search ---------- */
function sizesFor(kind, n) {
  const w = Array.from({ length: n }, (_, i) => kind === 'front' ? n - i : kind === 'back' ? i + 1 : 1), tot = w.reduce((a, b) => a + b, 0), whole = kind === 'runner' ? 75 : 100;
  const s = w.map(x => Math.floor(x / tot * whole * 100) / 100); s[n - 1] = Math.round((whole - s.slice(0, -1).reduce((a, b) => a + b, 0)) * 100) / 100; return s;
}
const ladder = (dist, kind) => { const s = sizesFor(kind, dist.length); return dist.map((d, i) => ({ d, size: s[i] })); };
const copy = (r, patch) => Object.assign({}, r, patch);
function rank(a, b) { return b.score - a.score || (b.pf || 0) - (a.pf || 0) || a.dd - b.dd || (a.key < b.key ? -1 : 1); }

/* hooks: { progress(info), cancelled() }. Same data + same cfg + same costs = same result. */
async function search(events, base, cfgIn, hooks) {
  const cfg = Object.assign({}, DEFAULT_CFG, cfgIn || {}); cfg.space = Object.assign({}, DEFAULT_CFG.space, (cfgIn || {}).space || {});
  hooks = hooks || {};
  const b = Object.assign({}, Sim.DEFAULTS, base || {}), mmr = b.mmrPct, h = cfg.horizonH, S = cfg.space;
  const snap = takeSnapshot(events, cfg), uni = universe(snap, h, cfg), sp = split(uni.list, h, cfg);
  const seen = new Map(), liqRows = []; let tried = 0, stopped = false, last = Date.now();
  const perStage = {};
  const rnd = Sim.rng32(cfg.seed);
  async function tryRules(stage, rules) {
    const out = [];
    for (let i = 0; i < rules.length && !stopped; i++) {
      const rule = rules[i], key = ruleKey(rule); let row = seen.get(key);
      if (!row) {
        const r = evaluate(rule, sp.train, snap, b, cfg, h), m = core(r.trades, cfg);
        row = Object.assign({ key, rule, stage, liqFirst: liqFirst(rule, mmr), droppedPct: r.offered ? (r.offered - r.trades.length) / r.offered * 100 : 0 }, m);
        seen.set(key, row); tried++; perStage[stage] = (perStage[stage] || 0) + 1;
        if (row.liqFirst) liqRows.push(row);
      }
      row.ok = !row.liqFirst && row.n >= cfg.minTrades && row.coins >= cfg.minCoins;
      out.push(row);
      if (Date.now() - last > 60) { if (hooks.progress) hooks.progress({ stage, i: i + 1, of: rules.length, tried }); await new Promise(r => setTimeout(r, 0)); last = Date.now(); if (hooks.cancelled && hooks.cancelled()) stopped = true; }
    }
    return out;
  }
  const best = (mode, k) => [...seen.values()].filter(r => r.ok && r.rule.tpMode === mode).sort(rank).slice(0, k).map(r => r.rule);
  const baseRow = (await tryRules('baseline', [BASELINE]))[0];

  for (const mode of ['pct', 'r']) {
    /* 1: entry x stop x one target */
    const g = [];
    for (const entry of S.entry) for (const sl of S.sl) for (const d of S.tp1[mode]) g.push(copy(BASELINE, { entry, sl, tpMode: mode, tps: [{ d, size: 100 }] }));
    await tryRules('1 entry/SL/TP ' + mode, g);
    const liqG = [];
    for (const sl of S.slBeyondLiq) for (const d of S.tp1[mode]) if (!(mode === 'r' && !(sl > 0))) liqG.push(copy(BASELINE, { sl, tpMode: mode, tps: [{ d, size: 100 }] }));
    await tryRules('1b stop beyond liquidation ' + mode, liqG);
    /* 2: ladders of 2..5 targets */
    const l = [];
    for (const r of best(mode, cfg.topK)) for (const dist of S.ladders[mode]) for (const k of S.sizes) l.push(copy(r, { tps: ladder(dist, k) }));
    await tryRules('2 TP ladders ' + mode, l);
    /* 3: stop movement, trailing, break-even, time exit */
    const s = [];
    for (const r of best(mode, Math.max(2, Math.ceil(cfg.topK / 2)))) for (const stopMove of S.stopMove) for (const t of S.trail) for (const be of S.be) for (const holdH of S.holdH.filter(x => x < h))
      s.push(copy(r, { stopMove, trailPct: t[0], trailAct: t[1], beTrig: be[0], beOff: be[1], holdH }));
    await tryRules('3 stop management ' + mode, s);
    /* 4: one simple selection condition */
    const f = [];
    for (const r of best(mode, cfg.topK)) for (const filter of S.filters) f.push(copy(r, { filter }));
    await tryRules('4 signal selection ' + mode, f);
    /* 5: seeded random neighbours of the leaders */
    const lead = best(mode, cfg.topK), n = [], pick = a => a[(rnd() * a.length) | 0];
    for (let i = 0; i < cfg.randomN && lead.length; i++) {
      let r = copy(pick(lead), {});
      for (let k = 0; k < 2; k++) {
        const what = (rnd() * 7) | 0;
        if (what === 0) r.entry = pick(S.entry); else if (what === 1) r.sl = pick(S.sl); else if (what === 2) r.tps = ladder(pick(S.ladders[mode].concat(S.tp1[mode].map(d => [d]))), pick(S.sizes));
        else if (what === 3) r.stopMove = pick(S.stopMove); else if (what === 4) { const t = pick(S.trail); r.trailPct = t[0]; r.trailAct = t[1]; } else if (what === 5) { const be = pick(S.be); r.beTrig = be[0]; r.beOff = be[1]; } else r.holdH = pick(S.holdH.filter(x => x < h));
      }
      n.push(r);
    }
    await tryRules('5 random neighbours ' + mode, n);
  }

  /* ranking uses TRAINING ONLY. Validation numbers are computed afterwards for the shown rows and never re-order them. */
  const describe = row => Object.assign({}, row, { text: ruleText(row.rule, mmr), train: evalFull(row.rule, sp.train, snap, b, cfg, h), val: evalFull(row.rule, sp.val, snap, b, cfg, h) });
  const families = {};
  for (const mode of ['pct', 'r']) {
    const list = [], texts = new Set();
    for (const row of [...seen.values()].filter(r => r.ok && r.rule.tpMode === mode).sort(rank)) {
      const sig = [row.n, row.mean, row.dd].join('|'); if (texts.has(sig)) continue; texts.add(sig);   // identical outcomes (a setting that never acted) are listed once
      list.push(describe(row)); if (list.length >= cfg.shortlist) break;
    }
    families[mode] = list;
  }
  const result = {
    version: VERSION, stopped, seed: cfg.seed, tried, perStage, cfg, snapshot: snap.info,
    assumptions: { leverage: LEV, mmrPct: mmr, liqDistPct: liqPct(mmr), feePct: b.feePct, slipPct: b.slipPct, fundPct8h: b.fundPct8h, gapFill: b.gapFill !== false },
    universe: { n: uni.list.length, noPath: uni.noPath, noReference: uni.noReference, windowTooShort: uni.windowTooShort, notEnoughData: uni.notEnoughData },
    split: { cut: sp.cut ? new Date(sp.cut).toISOString() : null, train: sp.train.length, val: sp.val.length, purged: sp.purged, trainBlocks: sp.trainBlocks, valBlocks: sp.valBlocks, valCoinsNew: sp.valCoinsNew },
    baseline: describe(baseRow), families,
    liqFirst: { tried: liqRows.length, best: liqRows.filter(r => r.n >= cfg.minTrades).sort(rank).slice(0, 5).map(describe) },
    snap
  };
  result.verdict = verdict(result);
  return result;
}
/* the one rule offered for paper testing: best training score of the two families */
function chosen(result) { const c = [result.families.pct[0], result.families.r[0]].filter(Boolean).sort(rank); return c[0] || null; }
function verdict(res) {
  const c = chosen(res), k = res.cfg.confirm, why = [];
  if (res.stopped) why.push('the search was stopped before the end');
  if (!c) return { confirmed: false, reasons: why.concat('no rule had enough training trades') };
  if (res.split.valBlocks < k.minBlocks) why.push(`validation covers only ${res.split.valBlocks.toFixed(1)} independent periods of ${res.cfg.horizonH} h (needs ${k.minBlocks})`);
  if (res.split.trainBlocks < k.minBlocks) why.push(`training covers only ${res.split.trainBlocks.toFixed(1)} independent periods (needs ${k.minBlocks})`);
  if (!(c.val.n >= k.minValTrades)) why.push(`only ${c.val.n} validation trades (needs ${k.minValTrades})`);
  if (!(c.val.coins >= k.minValCoins)) why.push(`only ${c.val.coins} validation coins (needs ${k.minValCoins})`);
  if (!(c.score > 0)) why.push('the best rule is not positive in every training view');
  if (!(c.val.score > 0)) why.push('the best rule is not positive in every validation view');
  return { confirmed: why.length === 0, reasons: why };
}

/* ---------- account view: the same trades put through Sim.portfolio. Display only; it never takes part in choosing rules ---------- */
const packTrades = trades => trades.map(t => [t.tE, t.tX, Math.round(t.retPct * 10000) / 10000, Math.round(t.grossPct * 10000) / 10000, t.cmc, t.liquidated ? 1 : 0, t.status === 'OPEN' ? 1 : 0, t.id, t.sym, t.reason, t.pE, t.stars]);
function account(rows, o) {
  const trades = rows.map(r => ({ tE: r[0], tX: r[1], retPct: r[2], grossPct: r[3], cmc: r[4], liquidated: !!r[5], status: r[6] ? 'OPEN' : 'CLOSED', id: r[7] }));
  return Sim.portfolio(trades, { capital: o.capital, sizeMode: o.marginPct > 0 ? 'pct' : 'fixed', marginAmt: o.marginAmt, marginPct: o.marginPct, maxOpen: o.maxOpen || 0, onePerCoin: o.onePerCoin !== false });
}

/* the path as it was at moment `to` (candles: minute must be finished) */
function cutPath(p, to) { let n = Sim.upperBound(p.t, p.dur > 0 ? to - p.dur : to); n = Math.min(n, p.n); const s = a => a.subarray(0, n); return { n, dur: p.dur, t: s(p.t), o: s(p.o), h: s(p.h), l: s(p.l), c: s(p.c) }; }
/* one trade of a saved report, simulated again from loaded price data cut at the same moment, to draw its chart */
function replay(ev, ruleIn, base, futSrc, capH, to, hist) {
  let rule = ruleIn;
  if (rule.dyn) { const sl = stopFor(rule, ev, hist); if (sl === null) return null; rule = Object.assign({}, rule, { sl }); }
  const path = pathOf(ev, futSrc); if (!path) return null;
  const cutEv = Object.assign({}, ev, { fut: Object.assign({}, ev.fut) }), p = cutPath(path, to);
  cutEv.fut[futSrc === 'quotes' ? 'quotes' : 'candles'] = p;
  const P = params(rule, base, { futSrc }, capH), t = Sim.simulate(cutEv, P);
  return t.skip ? null : { trade: t, P, path: p };
}

/* ---------- dashboard report: one compact, token-free object, built the same way for a live search and a saved run ---------- */
function report(res, base, snapIn) {
  const snap = snapIn || res.snap, cfg = res.cfg, h = cfg.horizonH;
  const uni = universe(snap, h, cfg).list, sp = split(uni, h, cfg);
  const pack = (rule, list) => packTrades(evaluate(rule, list, snap, base, cfg, h).trades);
  const curve = (rule, list) => evaluate(rule, list, snap, base, cfg, h).trades.map(t => [t.tE, Math.round(t.retPct * 100) / 100]).sort((a, b) => a[0] - b[0]);
  const rules = [['r', 'Best with R targets', res.families.r[0]], ['pct', 'Best with % targets', res.families.pct[0]], ['base', 'Baseline', res.baseline]].filter(x => x[2]).map(([key, name, row]) => ({
    key, name, text: row.text, rule: row.rule, train: evalFull(row.rule, sp.train, snap, base, cfg, h), val: evalFull(row.rule, sp.val, snap, base, cfg, h),
    trades: { val: pack(row.rule, sp.val), train: pack(row.rule, sp.train), all: pack(row.rule, uni) },
    curveTrain: curve(row.rule, sp.train), curveVal: curve(row.rule, sp.val), horizons: horizons(row.rule, snap, base, cfg, [4, 24, 72]), full: fullWindow(row.rule, snap, base, cfg) }));
  const best = chosen(res);
  return { kind: 'opt-report', horizonH: h, futSrc: cfg.futSrc, seed: res.seed, tried: res.tried, stopped: !!res.stopped, verdict: res.verdict, snapshot: res.snapshot, split: res.split, universe: res.universe,
    assumptions: res.assumptions, chosen: best ? best.rule.tpMode : 'base', rules };
}

/* ---------- shared display figures (every version and the Overview use these) ---------- */
/* R of one trade: result after costs (on margin) / the stop distance of that trade, leverage taken out. Same as rMult unless liquidated. null = no stop. */
const rOfTrade = (retPct, lev, risk) => risk > 0 ? retPct / (lev * risk) : null;
/* planned reward in R per target; with a stop that differs from trade to trade, the range over `stops` */
function plannedRR(rule, mmrPct, stops) {
  const list = rule.dyn ? [...new Set(stops || [])].filter(x => x > 0).sort((a, b) => a - b) : [rule.sl];
  const f = v => '1:' + Math.round(v * 100) / 100, of = sl => { const r = Object.assign({}, rule, { sl }), risk = riskPct(r, mmrPct); return risk > 0 ? tpsOf(r, mmrPct).map(t => t.pct / risk) : []; };
  if (!list.length) return rule.dyn ? 'varies' : null;
  const a = of(list[0]), b = of(list[list.length - 1]); if (!a.length) return null;
  return a.map((v, i) => f(v) === f(b[i]) ? f(v) : f(Math.min(v, b[i])) + ' to ' + f(Math.max(v, b[i]))).join(' / ');
}
/* how a result is spread: items = [{t: exit time (open: last price time), pnl, open}], hours and days by the clock `offsetMs` ahead of UTC */
/* capital (optional): each day also gets pct = day result / starting capital x 100. items: { t: exit time (hours), td: optional time that decides the day (the entry), pnl, open }; without td the day follows t */
function spread(items, offsetMs, capital) {
  const group = (len, dayKey) => { const m = new Map(); for (const x of items) { const k = Math.floor(((dayKey && x.td !== undefined ? x.td : x.t) + offsetMs) / len), v = m.get(k) || m.set(k, { k, start: k * len - offsetMs, local: k * len, n: 0, pnl: 0, open: 0 }).get(k); v.n++; v.pnl += x.pnl; if (x.open) v.open++; } return [...m.values()]; };
  const days = group(86400000, true).sort((a, b) => a.k - b.k).map(d => Object.assign(d, { pct: capital > 0 ? d.pnl / capital * 100 : null })), best2 = group(3600000).sort((a, b) => b.pnl - a.pnl || a.k - b.k).slice(0, 2);
  const net = items.reduce((s, x) => s + x.pnl, 0), best2Pnl = best2.reduce((s, x) => s + x.pnl, 0);
  return { days, net, n: items.length, positive: days.filter(d => d.pnl > 0).length, best2, best2Pnl, without2: net - best2Pnl, bestDay: days.length ? Math.max(...days.map(d => d.pnl)) : 0 };
}

/* ---------- freeze and forward paper test ---------- */
function freeze(result, row, atMs) {
  const h = result.cfg.horizonH, rule = copy(tidy(row.rule), { holdH: row.rule.holdH > 0 ? row.rule.holdH : h });
  const a = result.assumptions;
  const body = { rule, futSrc: result.cfg.futSrc, assumptions: a, selectionHorizonH: h };
  return Object.assign({ kind: 'paper-rule', id: VERSION + '-' + hash(JSON.stringify(body)), frozenAt: new Date(atMs === undefined ? Date.now() : atMs).toISOString(),
    status: result.verdict.confirmed ? 'validated on past data' : 'EXPLORATORY: no confirmed winner', note: 'Paper test only. No real order. Count only signals whose observation starts after frozenAt.',
    text: ruleText(rule, a.mmrPct), search: { seed: result.seed, tried: result.tried, dataVersion: result.snapshot.dataVersion, dataThrough: result.snapshot.dataThrough } }, body);
}
function forward(frozen, events) {
  const cfg = Object.assign({}, DEFAULT_CFG, { futSrc: frozen.futSrc }), at = Date.parse(frozen.frozenAt);
  const snap = takeSnapshot(events, cfg), list = snap.events.filter(e => e.start > at && pathOf(e, cfg.futSrc));
  const a = frozen.assumptions, base = { mmrPct: a.mmrPct, feePct: a.feePct, slipPct: a.slipPct, fundPct8h: a.fundPct8h, gapFill: a.gapFill };
  const r = evaluate(frozen.rule, list, snap, base, cfg, 0);
  return { newSignals: list.length, filtered: r.filtered, unknown: r.unknown, closed: metrics(r.trades.filter(t => t.status !== 'OPEN'), cfg), open: metrics(r.trades.filter(t => t.status === 'OPEN'), cfg) };
}
/* strategy-form fields for a rule. Capital, margin, size, limits, fees and maintenance margin are NOT touched. */
function ruleToForm(rule, futSrc) {
  const U = { market: 'futures', futSrc, direction: rule.side || 'long', leverage: levOf(rule), entry: rule.entry > 0 ? 'delay' : 'ref', slOn: rule.sl > 0, stopMove: rule.stopMove,
    trailOn: rule.trailPct > 0, beOn: rule.beTrig > 0, holdOn: rule.holdH > 0, tpUnit: rule.tpMode, btcDropOn: false, btcVolOn: false, optFilter: rule.filter || null };
  if (rule.entry > 0) U.delayMin = rule.entry;
  if (rule.sl > 0) U.sl = rule.sl;
  if (rule.trailPct > 0) { U.trailPct = rule.trailPct; U.trailAct = rule.trailAct; }
  if (rule.beTrig > 0) { U.beTrig = rule.beTrig; U.beOff = rule.beOff; }
  if (rule.holdH > 0) U.maxHoldH = rule.holdH;
  for (let i = 1; i <= 5; i++) { const t = rule.tps[i - 1]; U['tp' + i + 'On'] = !!t; if (t) { U['tp' + i + (rule.tpMode === 'r' ? 'R' : '')] = t.d; U['tp' + i + 'Size'] = t.size; } }
  return U;
}

/* the whole Strategy form for one result: fresh defaults, the costs the result was computed with, the account shown
   beside it, then the rule itself (its own time exit, or the selection horizon). Nothing of the previous form survives. */
function formFor(defaults, assumptions, acct, ruleIn, futSrc, horizonH) {
  const a = assumptions, rule = Object.assign({}, tidy(ruleIn), { holdH: ruleIn.holdH > 0 ? ruleIn.holdH : horizonH || 0 });
  const size = ruleIn.marginPct > 0 ? { sizeMode: 'pct', marginPct: ruleIn.marginPct } : { sizeMode: 'fixed', marginAmt: ruleIn.margin > 0 ? ruleIn.margin : acct.marginAmt };
  return Object.assign({}, defaults, { mmrPct: a.mmrPct, feePct: a.feePct, slipPct: a.slipPct, fundPct8h: a.fundPct8h, gapFill: a.gapFill !== false,
    capital: acct.capital, maxOpen: ruleIn.maxOpen || 0 }, size, ruleToForm(rule, futSrc));
}

const api = { VERSION, LEV, levOf, DEFAULT_CFG, BASELINE, tidy, riskPct, liqPct, tpsOf, liqFirst, params, ruleKey, ruleText, filterText, coinHistory, priorDips, stopFor, priorCounts, passes, takeSnapshot, universe, split, windowDone, evaluate, core, metrics, evalFull, fullWindow, horizons, search, chosen, verdict, freeze, forward, report, account, packTrades, cutPath, replay, ruleToForm, formFor, sizesFor, rank, hash, rOfTrade, plannedRR, spread };
if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Opt = api;
})(typeof self !== 'undefined' ? self : globalThis);
