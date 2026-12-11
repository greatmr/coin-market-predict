import { describe, expect, it } from 'vitest';

import { LAB_STRATEGY_SEED } from '../strategies.js';

import * as Opt from './opt.js';
import * as Sim from './sim.js';

/**
 * The Lab's optimizer and account functions as the app uses them (PROMPT § 1.1, § 4, § 7.3), on the
 * TypeScript engine. Its line-for-line equality with the Lab's opt.js was checked differentially
 * (docs/backtest-lab.md § 12); these pin the values the app depends on.
 */

const seed = (id: string) => LAB_STRATEGY_SEED.find((s) => s.id === id)!;

describe('Backtest Lab engine, Opt', () => {
  it('hash is 32-bit FNV-1a as 8 hex digits (the strategy hashes of PROMPT § 1.1)', () => {
    expect(Opt.hash('')).toBe('811c9dc5');
    expect(Opt.hash('a')).toBe('e40c292c');
    expect(Opt.hash('foobar')).toBe('bf9cf968');
  });

  it("writes A, B, C and S's rule text exactly as the Lab froze it", () => {
    for (const id of ['A', 'B', 'C', 'S']) {
      const s = seed(id);
      expect(Opt.ruleText(s.rule, s.assumptions.mmrPct), id).toBe(s.text);
    }
  });

  it('turns each strategy’s R targets into % of price from its stop (Sim reads % targets)', () => {
    const tps = (id: string) => Opt.tpsOf(seed(id).rule, 0.5);
    expect(tps('A')).toEqual([{ pct: 20, frac: 1, r: 4 }]);
    expect(tps('B')).toEqual([
      { pct: 10, frac: 0.25, r: 1 },
      { pct: 20, frac: 0.25, r: 2 },
      { pct: 30, frac: 0.25, r: 3 },
      { pct: 40, frac: 0.25, r: 4 },
    ]);
    expect(tps('C')).toEqual([{ pct: 15, frac: 1, r: 3 }]);
    expect(tps('S')).toEqual([
      { pct: 12, frac: 0.4, r: 2 },
      { pct: 18, frac: 0.3, r: 3 },
      { pct: 24, frac: 0.3, r: 4 },
    ]);
    expect(tps('E')).toEqual([{ pct: 24, frac: 1, r: 4 }]);
  });

  it('liquidation distance: 1 / leverage minus the maintenance margin', () => {
    expect(Opt.liqPct(0.5, 10)).toBeCloseTo(9.5, 12);
    expect(Opt.liqPct(0.5, 5)).toBeCloseTo(19.5, 12);
    expect(Opt.riskPct(seed('A').rule, 0.5)).toBe(5);
    expect(Opt.riskPct(seed('B').rule, 0.5)).toBe(10);
  });

  it('a "move" selection is unknown unless the Futures reference lies between the start and the entry', () => {
    const f: Opt.Filter = { k: 'move', op: '<', v: 0 };
    const ev = (refT: number): Sim.SimEvent => ({
      id: 'e',
      sym: 'SYN',
      cmc: '990001',
      stars: 3,
      start: 1000,
      end: 10_000_000,
      fut: { ref: { t: refT, p: 100 } },
    });
    const trade = { tE: 61_000, pE: 99 };
    expect(Opt.passes(f, ev(3000), trade, null)).toBe(true);
    expect(Opt.passes(f, ev(3000), { tE: 61_000, pE: 101 }, null)).toBe(false);
    expect(Opt.passes(f, ev(500), trade, null)).toBeNull();
    expect(Opt.passes(f, ev(61_000), trade, null)).toBeNull();
    expect(Opt.passes(f, ev(3000), null, null)).toBeNull();
  });

  it('PROMPT § 7.3: the same events and settings give the same search result twice', async () => {
    const rnd = Sim.rng32(20261211);
    const M = 60_000;
    const events: Sim.SimEvent[] = [];
    for (let i = 0; i < 60; i++) {
      const start = Date.UTC(2026, 10, 27) + i * 3 * 3_600_000 + 30_000;
      const t0 = Math.floor(start / M) * M;
      const n = 400;
      const path: Sim.PricePath = {
        n,
        dur: M,
        t: new Float64Array(n),
        o: new Float64Array(n),
        h: new Float64Array(n),
        l: new Float64Array(n),
        c: new Float64Array(n),
      };
      let p = 1;
      for (let k = 0; k < n; k++) {
        const o = p;
        p = Math.max(0.01, p * (1 + (rnd() - 0.5) * 0.02));
        path.t[k] = t0 + k * M;
        path.o[k] = o;
        path.c[k] = p;
        path.h[k] = Math.max(o, p) * (1 + rnd() * 0.005);
        path.l[k] = Math.min(o, p) * (1 - rnd() * 0.005);
      }
      events.push({
        id: `syn-${i}`,
        sym: `SYN${i % 20}`,
        cmc: String(990001 + (i % 20)),
        stars: 1 + (i % 3),
        start,
        end: start + 168 * 3_600_000,
        atSignal: { points: 40 + (i % 5) * 10 },
        fut: { ref: { t: start + 2000, p: 1 }, status: 'OK', candles: path },
      });
    }
    const base = { mmrPct: 0.5, feePct: 0.1, slipPct: 0.05, fundPct8h: 0, gapFill: true };
    const cfg: Opt.SearchConfigInput = {
      horizonH: 4,
      randomN: 20,
      minTrades: 5,
      minCoins: 3,
      space: { entry: [0, 1], sl: [3, 5], holdH: [2, 4] },
    };
    const run = async () => {
      const { snap: _snap, snapshot, ...rest } = await Opt.search(events, base, cfg);
      // `takenAt` is the wall-clock time the snapshot was taken, not a result.
      return JSON.stringify({ ...rest, snapshot: { ...snapshot, takenAt: null } });
    };
    const first = await run();
    expect(JSON.parse(first)).toMatchObject({ version: 'opt-1', stopped: false });
    expect(await run()).toBe(first);
  });
});
