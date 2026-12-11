import { describe, expect, it } from 'vitest';

import * as S from './sim.js';

/**
 * PROMPT § 7.1 on the TypeScript engine: the Lab's `engine/test_sim.js` (2026-12-11 delivery,
 * LAB_ENGINE_PORTED_FROM) ported check for check, with the same scenarios, expected values and
 * tolerance (1e-6, or exact for anything but a number). The Lab's acceptance: "passes 64 fails 0".
 */

const M = 60000;
const T0 = Date.UTC(2026, 10, 28, 10, 0, 0) + 30000; // start at 10:00:30

type Bar = [number, number, number, number];
type Path = S.PricePath & { v: Uint8Array };
interface TestEvent extends S.SimEvent {
  spot: { path: Path; ref: S.PricePoint; trades: S.TradeTape | null };
  fut: { candles: Path; ref: S.PricePoint; quotes?: S.PricePath };
}
type Result = S.SimTrade & { skip?: S.SimSkipReason };

function path(bars: Bar[], t0: number): Path {
  const n = bars.length;
  const P: Path = {
    n,
    dur: M,
    t: new Float64Array(n),
    o: new Float64Array(n),
    h: new Float64Array(n),
    l: new Float64Array(n),
    c: new Float64Array(n),
    v: new Uint8Array(n),
  };
  bars.forEach((b, i) => {
    P.t[i] = t0 + i * M;
    P.o[i] = b[0];
    P.h[i] = b[1];
    P.l[i] = b[2];
    P.c[i] = b[3];
  });
  return P;
}

function mkEv(bars: Bar[], ref?: S.PricePoint | null, end?: number): TestEvent {
  const t0 = Math.floor(T0 / M) * M;
  return {
    id: 'x',
    sym: 'T',
    cmc: '1',
    stars: 1,
    start: T0,
    end: end || T0 + 168 * 3600e3,
    spot: { path: path(bars, t0), ref: ref || { t: T0 + 2000, p: 100 }, trades: null },
    fut: { candles: path(bars, t0), ref: ref || { t: T0 + 2000, p: 100 } },
  };
}

describe('Backtest Lab engine, Sim (PROMPT § 7.1)', () => {
  it("the Lab's test_sim checks pass on the port: passes 64, fails 0", () => {
    let passes = 0;
    const failures: string[] = [];
    const eq = (name: string, got: unknown, exp: unknown, tol = 1e-6) => {
      const ok = typeof exp === 'number' ? Math.abs((got as number) - exp) <= tol : got === exp;
      if (ok) passes++;
      else failures.push(`FAIL ${name} got ${String(got)} exp ${String(exp)}`);
    };
    const sim = (ev: S.SimEvent, p: S.SimParams) => S.simulate(ev, p) as Result;
    const TP = (p: number): S.TakeProfit[] => [{ pct: p, frac: 1 }];
    const base: S.SimParams = {
      ...S.DEFAULTS,
      feePct: 0,
      slipPct: 0,
      sl: 5,
      tps: TP(10),
      gapFill: true,
    };
    // bar0 = start minute (entry bar, close only). entry 100.
    // 1) TP hit
    let ev = mkEv([
      [99, 99, 99, 101],
      [101, 111, 100, 110],
    ]);
    let r = sim(ev, base);
    eq('tp reason', r.reason, 'TP');
    eq('tp ret', r.retPct, 10);
    // 2) SL hit
    ev = mkEv([
      [99, 99, 99, 100],
      [100, 101, 94, 95],
    ]);
    r = sim(ev, base);
    eq('sl reason', r.reason, 'SL');
    eq('sl ret', r.retPct, -5);
    // 3) same-bar: both touched -> stop first (worst case)
    ev = mkEv([
      [99, 99, 99, 100],
      [100, 112, 94, 100],
    ]);
    r = sim(ev, base);
    eq('same bar reason', r.reason, 'SL');
    eq('same bar flag', r.worstCase, true);
    eq('same bar ret', r.retPct, -5);
    // 4) pre-signal entry bar high must NOT be used: bar0 high 200 low 1
    ev = mkEv([
      [100, 200, 1, 100],
      [100, 101, 99, 100],
    ]);
    r = sim(ev, base);
    eq('entry bar ignored hi/lo', r.reason, 'OPEN');
    eq('open mtm 0', r.retPct, 0);
    // 5) gap through stop fills at open
    ev = mkEv([
      [99, 99, 99, 100],
      [90, 92, 88, 91],
    ]);
    r = sim(ev, base);
    eq('gap stop fill', r.retPct, -10);
    // 6) trailing: tp off, trail 5% act 0. up to 120 then down: stop at 114
    ev = mkEv([
      [100, 100, 100, 100],
      [100, 120, 100, 118],
      [118, 118, 113, 114],
    ]);
    r = sim({ ...ev }, { ...base, tps: [], sl: 0, trailPct: 5 });
    eq('trail reason', r.reason, 'TRAIL');
    eq('trail ret', r.retPct, 14);
    // 7) break-even: trig 5 -> stop to entry; later drop to 99
    ev = mkEv([
      [100, 100, 100, 100],
      [100, 106, 100, 105],
      [105, 105, 98, 99],
    ]);
    r = sim(ev, { ...base, tps: [], sl: 5, beTrig: 5, beOff: 0 });
    eq('be reason', r.reason, 'BE');
    eq('be ret', r.retPct, 0);
    // 8) be in same bar as trigger is not applied (conservative): bar hits 106 and 98 in the same bar
    // -> original stop -5? low 98 > -5% so no stop; BE only from next bar
    ev = mkEv([
      [100, 100, 100, 100],
      [100, 106, 98, 99],
      [99, 99, 98, 98],
    ]);
    r = sim(ev, { ...base, tps: [], sl: 5, beTrig: 5, beOff: 0 });
    eq('be next bar', r.reason, 'BE');
    eq('be next bar ret (gap open below BE fills at open)', r.retPct, -1);
    // 9) partial: 50% at +5, rest TP 10
    ev = mkEv([
      [100, 100, 100, 100],
      [100, 106, 100, 105],
      [105, 111, 105, 110],
    ]);
    r = sim(ev, {
      ...base,
      tps: [
        { pct: 5, frac: 0.5 },
        { pct: 10, frac: 0.5 },
      ],
    });
    eq('partial ret', r.retPct, 0.5 * 5 + 0.5 * 10);
    eq('partial flag', r.partial, true);
    // 10) time exit after 2h
    const bars: Bar[] = [[100, 100, 100, 100]];
    for (let i = 1; i < 300; i++) bars.push([100, 101, 99, 100]);
    ev = mkEv(bars);
    r = sim(ev, { ...base, sl: 0, tps: [], maxHoldH: 2 });
    eq('time reason', r.reason, 'TIME');
    eq('time hold', r.holdH > 1.9 && r.holdH < 2.1, true);
    // 11) window complete -> WINDOW_END, incomplete -> OPEN
    const shortEnd = T0 + 10 * M;
    const b2: Bar[] = [];
    for (let i = 0; i < 12; i++) b2.push([100, 101, 99, 100]);
    ev = mkEv(b2, null, shortEnd);
    r = sim(ev, { ...base, sl: 0, tps: [] });
    eq('window end', r.status, 'WINDOW_END');
    ev = mkEv(b2.slice(0, 3));
    r = sim(ev, { ...base, sl: 0, tps: [] });
    eq('open', r.status, 'OPEN');
    // 12) delay entry: first whole bar at or after start+3min, entry = that bar open, never the start bar
    ev = mkEv([
      [50, 50, 50, 50],
      [60, 60, 60, 60],
      [70, 70, 70, 70],
      [80, 80, 80, 80],
      [90, 95, 89, 92],
      [92, 93, 91, 92],
    ]);
    r = sim(ev, { ...base, entry: 'delay', delayMin: 3, sl: 0, tps: [] });
    eq('delay entry price', r.pE, 90);
    eq('delay tE>=start+3m', r.tE >= T0 + 3 * M, true);
    // 13) fees/slip long: tp 10, fee .1 slip .05
    ev = mkEv([
      [99, 99, 99, 101],
      [101, 111, 100, 110],
    ]);
    r = sim(ev, { ...base, feePct: 0.1, slipPct: 0.05 });
    const exp = (1.1 * 0.9995 * 0.999 - 1.0005 * 1.001) * 100;
    eq('costs', r.retPct, exp, 1e-9);
    // 14) short futures: price falls 10 -> TP
    ev = mkEv([
      [100, 100, 100, 100],
      [100, 101, 89, 90],
    ]);
    r = sim(ev, { ...base, market: 'futures', side: 'short' });
    eq('short tp', r.reason, 'TP');
    eq('short ret', r.retPct, 10);
    // 15) short stop: price +5
    ev = mkEv([
      [100, 100, 100, 100],
      [100, 106, 100, 105],
    ]);
    r = sim(ev, { ...base, market: 'futures', side: 'short' });
    eq('short sl', r.reason, 'SL');
    eq('short sl ret', r.retPct, -5);
    // 16) lookahead guard: reference before start
    ev = mkEv(
      [
        [100, 100, 100, 100],
        [100, 101, 99, 100],
      ],
      { t: T0 - 1000, p: 100 },
    );
    r = sim(ev, base);
    eq('lookahead guard', r.skip, 'LOOKAHEAD_GUARD');
    // 17) verified trades order inside entry minute and a later minute resolves ambiguity
    ev = mkEv([
      [100, 100, 100, 100],
      [100, 112, 94, 100],
    ]);
    const t1 = Math.floor(T0 / M) * M + M;
    ev.spot.path.v[1] = 1;
    ev.spot.trades = {
      n: 3,
      t: Float64Array.from([t1 + 1000, t1 + 2000, t1 + 3000]),
      p: Float64Array.from([100, 111, 94]),
      refIdx: -1,
    };
    r = sim(ev, base);
    eq('trade order tp first', r.reason, 'TP');
    eq('trade order ret', r.retPct, 10);
    ev.spot.trades = {
      n: 3,
      t: Float64Array.from([t1 + 1000, t1 + 2000, t1 + 3000]),
      p: Float64Array.from([100, 94, 111]),
      refIdx: -1,
    };
    r = sim(ev, base);
    eq('trade order sl first', r.reason, 'SL');
    // 18) funding long pays
    ev = mkEv([
      [100, 100, 100, 100],
      [100, 111, 100, 110],
    ]);
    r = sim(ev, { ...base, market: 'futures', fundPct8h: 0.01 });
    eq('funding', r.retPct < 10, true);
    // 19) quotes path pure points
    ev = mkEv([[100, 100, 100, 100]]);
    const q: S.PricePath = {
      n: 3,
      dur: 0,
      t: Float64Array.from([T0 + 5000, T0 + 65000, T0 + 125000]),
      o: Float64Array.from([100, 104, 111]),
      h: Float64Array.from([100, 104, 111]),
      l: Float64Array.from([100, 104, 111]),
      c: Float64Array.from([100, 104, 111]),
    };
    ev.fut.quotes = q;
    r = sim(ev, { ...base, market: 'futures', futSrc: 'quotes' });
    eq('quote tp', r.reason, 'TP');
    // sets
    const mk = (
      sym: string,
      cmc: string,
      st: number,
      en: number,
      ret: number,
      status = 'CLOSED',
      tX?: number,
    ) => ({
      id: sym + st,
      sym,
      cmc,
      ev: { start: st, end: en },
      tE: st,
      tX: tX || en,
      retPct: ret,
      status,
    });
    const tr = [
      mk('A', '1', 0, 100, 10),
      mk('A', '1', 50, 150, 20),
      mk('A', '1', 200, 300, -5),
      mk('B', '2', 10, 110, -2),
    ];
    const sets = S.sampleSets(tr, 'window');
    eq('first per coin', sets.first.length, 2);
    eq('nonoverlap window', sets.non.length, 3);
    const L = S.layers(tr);
    eq('coin layer n', L.coin.n, 2);
    eq('event mean', L.event.mean, (10 + 20 - 5 - 2) / 4);
    const o = S.outliers(tr, 'A');
    eq('outlier top', o.top?.sym, 'A');
    eq('without watch', o.meanWithoutWatch, -2);
    // multi-TP ladder: 3 targets 5/10/15 closing 30/30/40 ; price runs to 16
    ev = mkEv([
      [100, 100, 100, 100],
      [100, 116, 100, 115],
    ]);
    r = sim(ev, {
      ...base,
      tps: [
        { pct: 5, frac: 0.3 },
        { pct: 10, frac: 0.3 },
        { pct: 15, frac: 0.4 },
      ],
    });
    eq('ladder ret', r.retPct, 0.3 * 5 + 0.3 * 10 + 0.4 * 15);
    eq('ladder reason', r.reason, 'TP');
    eq('ladder legs', r.legs.length, 3);
    // ladder with stop moved to previous target: TP1 at 5 hit, then falls to 1 -> stop at entry(0)
    // since stopMove=ladder after TP1 => exit at 0 for the rest
    ev = mkEv([
      [100, 100, 100, 100],
      [100, 106, 100, 105],
      [105, 105, 99, 100],
    ]);
    r = sim(ev, {
      ...base,
      tps: [
        { pct: 5, frac: 0.5 },
        { pct: 10, frac: 0.5 },
      ],
      stopMove: 'be',
    });
    eq('stopmove be ret', r.retPct, 0.5 * 5 + 0.5 * 0);
    eq('stopmove reason', r.reason, 'BE');
    ev = mkEv([
      [100, 100, 100, 100],
      [100, 112, 100, 111],
      [111, 111, 104, 105],
    ]);
    r = sim(ev, {
      ...base,
      tps: [
        { pct: 5, frac: 0.3 },
        { pct: 10, frac: 0.3 },
        { pct: 20, frac: 0.4 },
      ],
      stopMove: 'ladder',
    });
    eq('ladder stop to TP1', r.retPct, 0.3 * 5 + 0.3 * 10 + 0.4 * 5);
    eq('ladder stop reason', r.reason, 'BE');
    // leverage 10x futures: tp 10% price -> +100% margin; costs 0
    ev = mkEv([
      [100, 100, 100, 100],
      [100, 111, 100, 110],
    ]);
    r = sim(ev, { ...base, market: 'futures', leverage: 10, tps: TP(10), sl: 0 });
    eq('lev tp ret', r.retPct, 100);
    // leverage 10x, mmr .5% => liq at -9.5% price. low 90 -> liquidated, -100% margin, even though
    // sl at 5 is OFF
    ev = mkEv([
      [100, 100, 100, 100],
      [100, 101, 90, 95],
    ]);
    r = sim(ev, { ...base, market: 'futures', leverage: 10, sl: 0, tps: TP(10) });
    eq('liq reason', r.reason, 'LIQ');
    eq('liq ret', r.retPct, -100);
    eq('liq flag', r.liquidated, true);
    // with sl 5 before liq (-9.5) -> stop first, -50% margin
    r = sim(ev, { ...base, market: 'futures', leverage: 10, sl: 5, tps: TP(10) });
    eq('lev sl reason', r.reason, 'SL');
    eq('lev sl ret', r.retPct, -50);
    // short 5x : price up 10% -> liq at -(20%-0.5%)=19.5; sl 5 => -25
    ev = mkEv([
      [100, 100, 100, 100],
      [100, 106, 100, 105],
    ]);
    r = sim(ev, { ...base, market: 'futures', side: 'short', leverage: 5, tps: TP(10) });
    eq('short lev sl', r.retPct, -25);
    // spot ignores leverage
    ev = mkEv([
      [99, 99, 99, 101],
      [101, 111, 100, 110],
    ]);
    r = sim(ev, { ...base, leverage: 10 });
    eq('spot lev ignored', r.retPct, 10);
    // portfolio: 3 trades, capital 1000, margin 100, max open 1
    const mt = (
      id: string,
      cmc: string,
      tE: number,
      tX: number,
      ret: number,
      status = 'CLOSED',
    ) => ({
      id,
      cmc,
      sym: cmc,
      tE,
      tX,
      retPct: ret,
      grossPct: ret,
      status,
      liquidated: false,
    });
    let pf = S.portfolio(
      [mt('a', '1', 0, 100, 10), mt('b', '2', 50, 120, 20), mt('c', '3', 150, 200, -10)],
      { capital: 1000, sizeMode: 'fixed', marginAmt: 100, maxOpen: 1, onePerCoin: true },
    );
    eq('pf taken', pf.taken, 2);
    eq('pf skipped max', pf.skipped.MAX_OPEN, 1);
    eq('pf end', pf.endEquity, 1000 + 10 - 10);
    eq('pf dd', pf.maxDD, 10);
    pf = S.portfolio([mt('a', '1', 0, 100, 10), mt('b', '1', 50, 120, 20)], {
      capital: 1000,
      sizeMode: 'fixed',
      marginAmt: 100,
      maxOpen: 0,
      onePerCoin: true,
    });
    eq('pf same coin', pf.skipped.SAME_COIN, 1);
    pf = S.portfolio(
      [mt('a', '1', 0, 100, 10), mt('b', '2', 10, 120, 20), mt('c', '3', 20, 130, 5)],
      { capital: 250, sizeMode: 'fixed', marginAmt: 100, maxOpen: 0, onePerCoin: true },
    );
    eq('pf no margin', pf.skipped.NO_MARGIN, 1);
    pf = S.portfolio([mt('a', '1', 0, Infinity, 10, 'OPEN')], {
      capital: 1000,
      sizeMode: 'pct',
      marginPct: 20,
      maxOpen: 0,
      onePerCoin: false,
    });
    eq('pf open unreal', pf.unrealized, 20);
    eq('pf open realized', pf.realized, 0);

    expect({ passes, fails: failures.length, failures }).toEqual({
      passes: 64,
      fails: 0,
      failures: [],
    });
  });
});
