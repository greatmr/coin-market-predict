import { describe, expect, it } from 'vitest';

import * as Opt from './engine/opt.js';
import type { SimTrade } from './engine/sim.js';
import { lookAheadProblem } from './lab-check.js';
import { type LabStrategy, loadLabEngine } from './lab-engine.js';
import { type LabBar, type LabEvent, buildCandles, byStartThenId, ceilMin } from './lab-events.js';
import {
  type LabOutcome,
  type LabTrade,
  assembleStrategy,
  drawdown,
  exitOf,
  minutesSince,
  outcomeOf,
  phaseOf,
  priceAt,
  tradeDetail,
  tradeGap,
} from './lab-forward.js';
import { LAB_COSTS, MINUTE_MS } from './lab.constants.js';

const { strategies } = loadLabEngine();
const strategy = (k: string): LabStrategy => strategies.find((s) => s.key === k)!;
const M = MINUTE_MS;
const H = 3_600_000;
const us = (ms: number) => String(ms * 1000);

/** A hand-made engine trade (only what the account and the views read). */
const trade = (
  o: Partial<LabTrade> & Pick<LabTrade, 'id' | 'cmc' | 'tE' | 'tX' | 'retPct' | 'status'>,
): LabTrade => ({
  sym: `SYN${o.cmc}`,
  stars: 3,
  side: 'long',
  lev: 10,
  pE: 100,
  reason: o.status === 'OPEN' ? 'OPEN' : 'TP',
  grossPct: o.retPct,
  unlevPct: o.retPct / 10,
  liquidated: false,
  worstCase: false,
  partial: false,
  liqDistPct: 9.5,
  mfePct: 0,
  maePct: 0,
  holdH: (o.tX - o.tE) / H,
  legs: [],
  tpHits: [],
  tpCount: 1,
  stopPath: [],
  rMult: null,
  riskPct: null,
  stop: null,
  gap: { minutes: 0, missing: 0 },
  ...o,
});

describe('Backtest Lab phases (PROMPT § 3, § 6.5)', () => {
  it('tags an event "backtest" when it starts at or before frozenAt, to the microsecond', () => {
    const F = strategy('A').frozenAtMs;
    expect(phaseOf(String(F * 1000), F)).toBe('backtest');
    expect(phaseOf(String(F * 1000 - 1), F)).toBe('backtest');
    expect(phaseOf(String(F * 1000 + 1), F)).toBe('forward');
    expect(phaseOf(null, F)).toBe('forward');
  });
});

describe('Backtest Lab continuous account (PROMPT § 2, § 4, § 7.5)', () => {
  const A = strategy('A');
  const F = A.frozenAtMs;
  const ev = (id: string, start: number, outcome: LabOutcome) => ({
    id,
    start,
    startUs: us(start),
    outcome,
  });
  const t1 = trade({
    id: 'e1',
    cmc: '1',
    tE: F - 11 * H + M,
    tX: F - 9 * H,
    retPct: 50,
    status: 'CLOSED',
  });
  const t2 = trade({
    id: 'e2',
    cmc: '2',
    tE: F - 2 * H + M,
    tX: F + H,
    retPct: -20,
    status: 'CLOSED',
    reason: 'SL',
  });
  const t4 = trade({
    id: 'e4',
    cmc: '3',
    tE: F + H + M,
    tX: F + 3 * H,
    retPct: 100,
    status: 'CLOSED',
  });
  const t5 = trade({
    id: 'e5',
    cmc: '4',
    tE: F + 2 * H + M,
    tX: F + 5 * H,
    retPct: -30,
    status: 'OPEN',
  });
  // Same coin as the open e5: the account skips it.
  const t6 = trade({
    id: 'e6',
    cmc: '4',
    tE: F + 2.5 * H + M,
    tX: F + 4 * H,
    retPct: 10,
    status: 'CLOSED',
  });
  const input = {
    strategy: A,
    events: [
      ev('e1', F - 11 * H, { kind: 'trade', trade: t1 }),
      ev('e2', F - 2 * H, { kind: 'trade', trade: t2 }),
      ev('e3', F, { kind: 'filtered' }),
      ev('e4', F + H, { kind: 'trade', trade: t4 }),
      ev('e5', F + 2 * H, { kind: 'trade', trade: t5 }),
      ev('e6', F + 2.5 * H, { kind: 'trade', trade: t6 }),
      ev('e7', F + 3 * H, { kind: 'skip', reason: 'NO_DATA_AT_ENTRY' }),
    ],
    unusable: [
      { reason: 'NO_FUTURES_CONTRACT' as const, startUs: us(F - 5 * H) },
      { reason: 'NO_REFERENCE' as const, startUs: us(F + H) },
    ],
  };
  const r = assembleStrategy(input);

  it('is one account from the first signal, never reset at the freeze', () => {
    expect(r.whole).toMatchObject({
      capitalUsdt: 1000,
      equityUsdt: 1010,
      netUsdt: 10,
      netPct: 1,
      realizedUsdt: 13,
      unrealizedUsdt: -3,
      ruleTrades: 5,
      positions: 4,
      closed: 3,
      open: 1,
      wins: 2,
      worstCase: 0,
      liquidated: 0,
      dataGaps: 0,
      maxDrawdownUsdt: 3,
    });
    expect(r.whole.winPct).toBeCloseTo((2 / 3) * 100, 10);
    expect(r.whole.maxDrawdownPct).toBeCloseTo((3 / 1013) * 100, 10);
    expect(r.whole.skips).toEqual({
      events: { NO_FUTURES_CONTRACT: 1, NO_REFERENCE: 1 },
      engine: { NO_DATA_AT_ENTRY: 1 },
      filtered: 1,
      unknown: 0,
      account: { MAX_OPEN: 0, SAME_COIN: 1, NO_MARGIN: 0 },
    });
    // The same numbers as PROMPT § 4's account of these trades.
    const acct = Opt.account(Opt.packTrades([t1, t2, t4, t5, t6] as unknown as SimTrade[]), {
      capital: 1000,
      marginAmt: A.rule.margin,
      maxOpen: A.rule.maxOpen,
    });
    expect([
      r.whole.equityUsdt,
      r.whole.netUsdt,
      r.whole.positions,
      r.whole.maxDrawdownUsdt,
    ]).toEqual([acct.endEquity, acct.netPnl, acct.taken, acct.maxDD]);
  });

  it("shows the forward phase alone on top of the backtest phase's equity, ending at the whole account's", () => {
    // e2 (backtest) was still open at the freeze: counted to its exit in the backtest phase's
    // equity, so since-freeze equity = equity at the freeze + forward net = whole equity (the Lab's
    // check of 2026-12-11, point 1; before, its -2 USDT was in neither and the two differed).
    expect(r.forward.capitalUsdt).toBe(r.backtest.equityUsdt);
    expect(r.forward.equityUsdt).toBeCloseTo(r.whole.equityUsdt, 9);
    expect(r.forward).toMatchObject({
      capitalUsdt: 1003,
      equityUsdt: 1010,
      netUsdt: 7,
      realizedUsdt: 10,
      unrealizedUsdt: -3,
      ruleTrades: 3,
      positions: 2,
      closed: 1,
      open: 1,
      wins: 1,
      winPct: 100,
      maxDrawdownUsdt: 3,
    });
    expect(r.forward.netPct).toBeCloseTo((7 / 1003) * 100, 10);
    expect(r.forward.maxDrawdownPct).toBeCloseTo((3 / 1013) * 100, 10);
    expect(r.forward.skips).toEqual({
      events: { NO_REFERENCE: 1 },
      engine: { NO_DATA_AT_ENTRY: 1 },
      filtered: 0, // e3 started exactly at frozenAt: backtest
      unknown: 0,
      account: { MAX_OPEN: 0, SAME_COIN: 1, NO_MARGIN: 0 },
    });
  });

  it('shows the backtest phase alone from the starting 1000 USDT, and profit by day per phase', () => {
    expect(r.backtest).toMatchObject({
      capitalUsdt: 1000,
      equityUsdt: 1003,
      netUsdt: 3,
      realizedUsdt: 3,
      unrealizedUsdt: 0,
      ruleTrades: 2,
      positions: 2,
      closed: 2,
      open: 0,
      wins: 1,
      winPct: 50,
      maxDrawdownUsdt: 2,
    });
    expect(r.backtest.skips).toEqual({
      events: { NO_FUTURES_CONTRACT: 1 },
      engine: {},
      filtered: 1, // e3 started exactly at frozenAt
      unknown: 0,
      account: { MAX_OPEN: 0, SAME_COIN: 0, NO_MARGIN: 0 },
    });
    // Each view's days hold only its own positions; together they are the whole account's days.
    const sum = (ds: typeof r.days) => ds.reduce((a, d) => a + d.pnlUsdt, 0);
    expect(sum(r.daysByPhase.backtest)).toBeCloseTo(3, 10);
    expect(sum(r.daysByPhase.forward)).toBeCloseTo(7, 10);
    expect(sum(r.days)).toBeCloseTo(10, 10);
  });

  it('labels every rule trade: phase, taken or skipped, margin and USDT result', () => {
    expect(
      r.rows.map((x) => [x.trade.id, x.phase, x.taken, x.skipReason, x.marginUsdt, x.resultUsdt]),
    ).toEqual([
      ['e1', 'backtest', true, null, 10, 5],
      ['e2', 'backtest', true, null, 10, -2],
      ['e4', 'forward', true, null, 10, 10],
      ['e5', 'forward', true, null, 10, -3],
      ['e6', 'forward', false, 'SAME_COIN', null, null],
    ]);
    expect(r.eventsChecked).toBe(9);
    expect(r.eventsUsable).toBe(7);
  });

  it('draws one equity line from the first signal, its last point with the open position', () => {
    expect(r.curve).toEqual([
      [F - 11 * H, 1000],
      [t1.tE, 1000],
      [F - 9 * H, 1005],
      [F + H, 1003],
      [F + 3 * H, 1013],
      [F + 5 * H, 1010],
    ]);
    expect(r.curveOpenTail).toBe(true);
  });

  it('groups profit by the Iran date (UTC+3:30) of the ENTRY, % of the starting capital', () => {
    expect(r.days).toEqual([
      { day: '2026-12-08', positions: 4, forward: 2, open: 1, pnlUsdt: 10, pct: 1 },
    ]);
    const D = Date.parse('2026-12-08T20:30:00.000Z'); // 00:00 on 9 Dec in Iran
    const late = trade({
      id: 'x1',
      cmc: '1',
      tE: D - 1,
      tX: D + 2 * H,
      retPct: 10,
      status: 'CLOSED',
    });
    const next = trade({ id: 'x2', cmc: '2', tE: D, tX: D + H, retPct: -10, status: 'CLOSED' });
    const days = assembleStrategy({
      strategy: A,
      events: [
        ev('x1', D - 1 - M, { kind: 'trade', trade: late }),
        ev('x2', D - M, { kind: 'trade', trade: next }),
      ],
      unusable: [],
    }).days;
    expect(days).toEqual([
      { day: '2026-12-08', positions: 1, forward: 1, open: 0, pnlUsdt: 1, pct: 0.1 },
      { day: '2026-12-09', positions: 1, forward: 1, open: 0, pnlUsdt: -1, pct: -0.1 },
    ]);
  });

  it('measures drawdown like the engine: realized exits in time order, then the open result', () => {
    const exits = [
      { x: 3, tE: 0, id: 'c', pnl: 5 },
      { x: 1, tE: 0, id: 'a', pnl: 10 },
      { x: 2, tE: 0, id: 'b', pnl: -30 },
    ];
    // 1000 → 1010 (peak) → 980 → 985, then open −20 → 965.
    expect(drawdown(1000, exits, null)).toEqual({ usdt: 30, pct: (30 / 1010) * 100 });
    expect(drawdown(1000, exits, -20)).toEqual({ usdt: 45, pct: (45 / 1010) * 100 });
    expect(drawdown(1000, [], null)).toEqual({ usdt: 0, pct: 0 });
  });
});

// ── The engine on synthetic events (PROMPT § 4, § 6.4) ──────────────────────────────────

/** Deterministic pseudo-random numbers (mulberry32). */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const T0 = Date.parse('2026-12-01T00:00:06.250Z');

/** Synthetic events: random walks with jumps, some coins repeated, some windows cut short. */
function syntheticEvents(
  n: number,
  seed: number,
): Array<LabEvent & { bars: LabBar[]; firstMs: number }> {
  const r = rng(seed);
  return Array.from({ length: n }, (_, i) => {
    const start = T0 + i * 41 * M + Math.floor(r() * 50_000);
    const firstMs = ceilMin(start);
    const minutes = i % 9 === 4 ? 0 : 30 + Math.floor(r() * 900);
    const bars: LabBar[] = [];
    let p = 100 * (1 + (r() - 0.5) * 0.02);
    for (let k = 0; k < minutes; k++) {
      const jump = r() < 0.01 ? (r() - 0.5) * 0.3 : 0;
      const prev = p;
      p = Math.max(1, p * (1 + (r() - 0.5) * 0.012 + jump));
      const hi = Math.max(p, prev) * (1 + r() * 0.004);
      const lo = Math.min(p, prev) * (1 - r() * 0.004);
      if (r() < 0.05) continue; // a minute without a stored candle
      bars.push({
        ms: firstMs + k * M,
        h: hi.toFixed(6),
        l: lo.toFixed(6),
        c: p.toFixed(6),
        traded: r() > 0.1,
      });
    }
    const path = buildCandles(bars, firstMs, firstMs + minutes * M).path;
    return {
      id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      sym: `SYN${i % 6}`,
      cmc: String(990001 + (i % 6)),
      stars: 1 + (i % 4),
      start,
      end: start + 168 * H,
      atSignal: { points: 50 + (i % 50) },
      fut: {
        ref: { t: start + 400 + Math.floor(r() * 2000), p: 100 },
        status: 'ACTIVE',
        candles: path,
        quotes: null,
      },
      spot: null,
      bars,
      firstMs,
    };
  });
}

const key = (t: SimTrade) => JSON.stringify(Opt.packTrades([t])[0]);

describe('Backtest Lab worker on the engine (PROMPT § 4, § 6.4)', () => {
  const events = syntheticEvents(120, 7).sort(byStartThenId);

  it('evaluating one event at a time gives exactly PROMPT § 4 over all events, for every rule', () => {
    const prior = Opt.priorCounts(events);
    for (const s of strategies) {
      const all = Opt.evaluate(s.rule, events, { prior }, LAB_COSTS, { futSrc: 'candles' }, 0);
      const outcomes = events.map((ev) =>
        outcomeOf(
          Opt.evaluate(s.rule, [ev], { prior }, LAB_COSTS, { futSrc: 'candles' }, 0),
          () => ({
            minutes: 0,
            missing: 0,
          }),
        ),
      );
      const one = events.flatMap(
        (ev) => Opt.evaluate(s.rule, [ev], { prior }, LAB_COSTS, { futSrc: 'candles' }, 0).trades,
      );
      expect(all.trades.length).toBeGreaterThan(3);
      expect(one.map(key)).toEqual(all.trades.map(key));
      // The account from the per-event outcomes is PROMPT § 4's account.
      const acct = Opt.account(Opt.packTrades(all.trades), {
        capital: 1000,
        marginAmt: s.rule.margin,
        maxOpen: s.rule.maxOpen,
      });
      const res = assembleStrategy({
        strategy: s,
        events: events.map((ev, i) => ({
          id: ev.id,
          start: ev.start,
          startUs: us(ev.start),
          outcome: outcomes[i]!,
        })),
        unusable: [],
      });
      expect([
        res.whole.equityUsdt,
        res.whole.positions,
        res.whole.maxDrawdownUsdt,
        res.whole.skips.account,
      ]).toEqual([acct.endEquity, acct.taken, acct.maxDD, acct.skipped]);
      expect(res.whole.skips.engine).toEqual(all.skips);
      expect(res.whole.skips.filtered).toBe(all.filtered);
      expect(res.whole.skips.unknown).toBe(all.unknown);
    }
  });

  it('PROMPT § 7.4: without the last closed candle of an OPEN trade only that minute changes', () => {
    const prior = Opt.priorCounts(events);
    let checked = 0;
    for (const s of strategies) {
      const all = Opt.evaluate(s.rule, events, { prior }, LAB_COSTS, { futSrc: 'candles' }, 0);
      for (const t of all.trades.filter((x) => x.status === 'OPEN')) {
        const ev = events.find((e) => e.id === t.id)!;
        const c = ev.fut!.candles!;
        const cut = buildCandles(ev.bars, ev.firstMs, c.t[c.n - 1]!).path!;
        const again = Opt.evaluate(
          s.rule,
          [{ ...ev, fut: { ...ev.fut!, candles: cut } }],
          { prior },
          LAB_COSTS,
          { futSrc: 'candles' },
          0,
        ).trades[0];
        // The rule lab:check applies to every OPEN trade (PROMPT § 7.4).
        expect(lookAheadProblem(t, again ?? null, c.t[c.n - 1]!)).toBeNull();
        if (!again) continue; // the only post-entry minute was removed
        expect(again.status).toBe('OPEN');
        expect([again.tE, again.pE]).toEqual([t.tE, t.pE]);
        // Fills before the mark (targets, partial exits, stop moves) are the same; only the mark moves back.
        expect(again.legs.slice(0, -1)).toEqual(
          t.legs.filter((l) => l.t <= again.tX).slice(0, again.legs.length - 1),
        );
        expect(again.tpHits).toEqual(t.tpHits.filter((h) => h.t <= again.tX));
        expect(again.tX).toBe(cut.t[cut.n - 1]! + M);
        expect(t.tX).toBe(c.t[c.n - 1]! + M);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(0);
  });

  it('never enters before the observation start, never on a minute that has not closed', () => {
    const prior = Opt.priorCounts(events);
    for (const s of strategies) {
      for (const t of Opt.evaluate(s.rule, events, { prior }, LAB_COSTS, { futSrc: 'candles' }, 0)
        .trades) {
        const ev = events.find((e) => e.id === t.id)!;
        expect(t.tE).toBeGreaterThanOrEqual(ev.start);
        const c = ev.fut!.candles!;
        // An exit or mark at a minute END the candles really had.
        expect(t.tX).toBeLessThanOrEqual(c.t[c.n - 1]! + M);
      }
    }
  });
});

describe('Backtest Lab trade detail (PROMPT § 5.7 open positions)', () => {
  const Sx = strategy('S');
  const tE = Date.parse('2026-12-10T10:00:00.000Z');
  const t = trade({
    id: 's1',
    cmc: '7',
    side: 'short',
    pE: 100,
    tE,
    tX: tE + 3 * H,
    retPct: 50,
    status: 'OPEN',
    legs: [
      { f: 0.4, q: 0.12, t: tE + H, r: 'PARTIAL' },
      { f: 0.6, q: 0.1, t: tE + 3 * H, r: 'OPEN' },
    ],
    tpHits: [{ n: 1, q: 0.12, t: tE + H }],
    tpCount: 3,
    stopPath: [
      { t: tE, q: -0.06, kind: 'SL' },
      { t: tE + 30 * M, q: 0.003, kind: 'BE' },
    ],
    rMult: 1.6,
    riskPct: 6.3,
    stop: { q: 0.003, t: tE + 30 * M, kind: 'BE' },
  });

  it('gives the prices of targets, stop and liquidation for a short', () => {
    const d = tradeDetail(Sx, t);
    expect(
      d.targets.map((x) => [x.n, x.pct, x.fraction, Number(x.price.toFixed(8)), x.filledAt]),
    ).toEqual([
      [1, 12, 0.4, 88, new Date(tE + H).toISOString()],
      [2, 18, 0.3, 82, null],
      [3, 24, 0.3, 76, null],
    ]);
    expect(d.stop).toMatchObject({
      kind: 'BE',
      pct: 0.3,
      since: new Date(tE + 30 * M).toISOString(),
    });
    expect(d.stop!.price).toBeCloseTo(99.7, 10);
    expect(d.liquidationPrice).toBeCloseTo(109.5, 10);
    // PROMPT § 5.8 d): where the stop was over time, priced entry × (1 + d × q), d = −1 for a short.
    expect(d.stopPath.map((x) => [x.at, x.kind, Number(x.price.toFixed(8))])).toEqual([
      [new Date(tE).toISOString(), 'SL', 106],
      [new Date(tE + 30 * M).toISOString(), 'BE', 99.7],
    ]);
    expect([d.tpCount, d.tpHits.map((h) => [h.n, h.at, Number(h.price.toFixed(8))])]).toEqual([
      3,
      [[1, new Date(tE + H).toISOString(), 88]],
    ]);
    expect([d.rMult, d.riskPct]).toEqual([1.6, 6.3]);
    expect(d.timeExitAt).toBe(new Date(tE + 12 * H).toISOString());
    expect(exitOf(t)).toEqual({ at: tE + 3 * H, price: priceAt('short', 100, 0.1) });
  });

  it('prices a return on either side and counts whole closed minutes since the mark', () => {
    expect(priceAt('long', 200, 0.1)).toBeCloseTo(220, 10);
    expect(priceAt('short', 200, 0.1)).toBeCloseTo(180, 10);
    const mark = Date.parse('2026-12-10T10:05:00.000Z');
    expect(minutesSince(mark, Date.parse('2026-12-10T10:07:59.999Z'))).toBe(2);
    expect(minutesSince(mark, mark - 1)).toBe(0);
  });

  it('measures an OPEN trade to the candle read-through and a closed one to its exit', () => {
    const t0 = Date.parse('2026-12-10T10:00:00.000Z');
    const candleMinutes = [t0, t0 + M, t0 + 2 * M];
    expect(
      tradeGap({ tE: t0, tX: t0 + 3 * M, status: 'OPEN' }, candleMinutes, [], t0 + 40 * M),
    ).toEqual({
      minutes: 37,
      missing: 0,
    });
    expect(
      tradeGap({ tE: t0, tX: t0 + 3 * M, status: 'CLOSED' }, candleMinutes, [], t0 + 40 * M),
    ).toEqual({
      minutes: 0,
      missing: 0,
    });
  });

  it('turns the engine result of one event into one outcome', () => {
    const none = () => ({ minutes: 0, missing: 0 });
    expect(
      outcomeOf({ trades: [], skips: { NO_FUTURES_PATH: 1 }, filtered: 0, unknown: 0 }, none),
    ).toEqual({
      kind: 'skip',
      reason: 'NO_FUTURES_PATH',
    });
    expect(outcomeOf({ trades: [], skips: {}, filtered: 1, unknown: 0 }, none)).toEqual({
      kind: 'filtered',
    });
    expect(outcomeOf({ trades: [], skips: {}, filtered: 0, unknown: 1 }, none)).toEqual({
      kind: 'unknown',
    });
    expect(() => outcomeOf({ trades: [], skips: {}, filtered: 0, unknown: 0 }, none)).toThrow(
      /no result/,
    );
  });
});
