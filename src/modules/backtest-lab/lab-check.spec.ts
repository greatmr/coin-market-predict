import { describe, expect, it } from 'vitest';

import * as Opt from './engine/opt.js';
import type { SimTrade, StopStep } from './engine/sim.js';
import {
  type LabCheckReport,
  labCheckText,
  lookAheadProblem,
  sameAsWorker,
  tradeBrief,
} from './lab-check.js';
import { type LabStrategy, loadLabEngine } from './lab-engine.js';
import { type LabBar, type LabEvent, buildCandles, ceilMin } from './lab-events.js';
import type { LabTrade } from './lab-forward.js';
import { LAB_COSTS, MINUTE_MS } from './lab.constants.js';

const M = MINUTE_MS;
const L = Date.UTC(2026, 11, 11, 9, 0); // the removed minute's start
const { strategies } = loadLabEngine();
const strategy = (k: string): LabStrategy => strategies.find((s) => s.key === k)!;

/** A hand-made engine trade (synthetic): its event has candles from 30 minutes before the minute. */
const sim = (o: Partial<SimTrade> = {}): SimTrade =>
  ({
    id: 'e1',
    ev: { id: 'e1', fut: { candles: { n: 31, t: [L - 30 * M] } } },
    sym: 'SYN',
    cmc: '990001',
    stars: 3,
    market: 'futures',
    side: 'long',
    lev: 10,
    liqDistPct: 9.5,
    liquidated: false,
    tE: L - 30 * M,
    pE: 100,
    tX: L + M,
    reason: 'OPEN',
    status: 'OPEN',
    retPct: 1,
    grossPct: 1,
    unlevPct: 0.1,
    mfePct: 0,
    maePct: 0,
    holdH: 0.5,
    worstCase: false,
    partial: false,
    legs: [],
    bars: 31,
    tpHits: [],
    tpCount: 1,
    stopPath: [{ t: L - 30 * M, q: -0.05, kind: 'SL' }],
    riskPct: 5,
    rMult: null,
    ...o,
  }) as SimTrade;

describe('Backtest Lab acceptance check 7.4, one trade (no look-ahead)', () => {
  it('accepts no trade either way, and refuses a trade that appears without the minute', () => {
    expect(lookAheadProblem(null, null, L)).toBeNull();
    expect(lookAheadProblem(null, sim(), L)).toMatch(/a trade appeared/);
  });

  it('keeps an exit decided before the minute exactly, whatever its event object', () => {
    const closed = { status: 'CLOSED' as const, reason: 'SL' as const, tX: L, retPct: -5 };
    expect(
      lookAheadProblem(sim(closed), sim({ ...closed, ev: { id: 'other' } as never }), L),
    ).toBeNull();
    expect(lookAheadProblem(sim(closed), sim({ ...closed, retPct: -4 }), L)).toMatch(
      /an exit before the minute changed/,
    );
    expect(lookAheadProblem(sim(closed), sim(), L)).toMatch(/an exit before the minute changed/);
    expect(lookAheadProblem(sim(closed), null, L)).toMatch(/an exit before the minute changed/);
  });

  it("lets a time exit stamped at the minute's start go back to OPEN: that minute's own candle made it", () => {
    const time = sim({ status: 'CLOSED', reason: 'TIME', tX: L });
    expect(lookAheadProblem(time, sim({ tX: L }), L)).toBeNull();
    // A time exit stamped before the minute is decided before it.
    const earlier = sim({ status: 'CLOSED', reason: 'TIME', tX: L - M });
    expect(lookAheadProblem(earlier, sim({ tX: L - M }), L)).toMatch(/an exit before/);
  });

  it('wants an OPEN trade still OPEN with the same entry and its mark moved back, never an earlier exit', () => {
    expect(lookAheadProblem(sim(), sim({ tX: L }), L)).toBeNull();
    expect(
      lookAheadProblem(sim(), sim({ status: 'CLOSED', reason: 'SL', tX: L - 2 * M }), L),
    ).toMatch(/an earlier exit/);
    expect(lookAheadProblem(sim(), sim({ tX: L + M }), L)).toMatch(/after the removed minute/);
    expect(lookAheadProblem(sim(), sim({ tX: L, pE: 101 }), L)).toMatch(/the entry changed/);
    expect(lookAheadProblem(sim(), null, L)).toMatch(/is gone without the minute/);
  });

  it('lets a trade go only when it entered in the minute or the minute was its only candle', () => {
    const inside = { tE: L + 2000 };
    expect(lookAheadProblem(sim(inside), null, L)).toBeNull();
    // Still there without a candle after its entry: marked at the entry, inside the minute.
    expect(lookAheadProblem(sim(inside), sim({ ...inside, tX: L + 2000 }), L)).toBeNull();
    expect(lookAheadProblem(sim(inside), sim({ ...inside, tX: L + M }), L)).toMatch(
      /after the removed minute/,
    );
    const only = { ev: { id: 'e1', fut: { candles: { n: 1, t: [L] } } } as never };
    expect(lookAheadProblem(sim(only), null, L)).toBeNull();
    const none = { ev: { id: 'e1', fut: { candles: null } } as never };
    expect(lookAheadProblem(sim(none), null, L)).toBeNull();
  });

  it('compares target hits, stop moves and part exits before the minute, not the ones it made', () => {
    const hit = { n: 1, q: 0.1, t: L };
    const late = { n: 2, q: 0.2, t: L + M };
    const move: StopStep = { t: L + M, q: 0, kind: 'BE' };
    const full = sim({
      tpHits: [hit, late],
      legs: [
        { f: 0.25, q: 0.1, t: L, r: 'PARTIAL' },
        { f: 0.25, q: 0.2, t: L + M, r: 'PARTIAL' },
        { f: 0.5, q: 0.15, t: L + M, r: 'OPEN' },
      ],
      stopPath: [{ t: L - 30 * M, q: -0.05, kind: 'SL' }, move],
    });
    const cut = sim({
      tX: L,
      tpHits: [hit],
      legs: [
        { f: 0.25, q: 0.1, t: L, r: 'PARTIAL' },
        { f: 0.75, q: 0.1, t: L, r: 'OPEN' },
      ],
    });
    expect(lookAheadProblem(full, cut, L)).toBeNull();
    expect(lookAheadProblem(full, sim({ tX: L }), L)).toMatch(/target hits/);
    expect(lookAheadProblem(full, { ...cut, stopPath: [] }, L)).toMatch(/stop moves/);
    expect(lookAheadProblem(full, { ...cut, legs: [] }, L)).toMatch(/part exits/);
  });

  describe("on the engine's own trades (strategy B: entry at the first Futures price)", () => {
    const s = strategy('B');
    const start = Date.UTC(2026, 11, 11, 8, 0, 30);
    const first = ceilMin(start);
    const event = (bars: LabBar[]): LabEvent => ({
      id: 'e1',
      sym: 'SYN',
      cmc: '990001',
      stars: 3,
      start,
      end: start + 168 * 3_600_000,
      atSignal: { points: 80 },
      fut: {
        ref: { t: start + 2000, p: 100 },
        status: 'ACTIVE',
        candles: buildCandles(bars, first, first + 40 * M).path,
        quotes: null,
      },
      spot: null,
    });
    const one = (ev: LabEvent): SimTrade | null =>
      Opt.evaluate(
        s.rule,
        [ev],
        { prior: Opt.priorCounts([ev]) },
        LAB_COSTS,
        { futSrc: 'candles' },
        0,
      ).trades[0] ?? null;
    // A slow rise; the last minute reaches TP1 (+10 %) with its high.
    const bars: LabBar[] = Array.from({ length: 40 }, (_, i) => {
      const c = 100 + i * 0.1;
      return {
        ms: first + i * M,
        h: String(i === 39 ? 111 : c + 0.05),
        l: String(c - 0.05),
        c: String(c),
        traded: true,
      };
    });

    it('without its last closed candle: still OPEN, the target that minute hit not yet hit', () => {
      const last = first + 39 * M;
      const full = one(event(bars));
      const cut = one(event(bars.filter((b) => b.ms !== last)));
      expect(full?.status).toBe('OPEN');
      expect(full?.tpHits.map((h) => h.t)).toEqual([last + M]);
      expect(cut?.status).toBe('OPEN');
      expect([cut?.tE, cut?.pE, cut?.tX, cut?.tpHits]).toEqual([full?.tE, full?.pE, last, []]);
      expect(lookAheadProblem(full, cut, last)).toBeNull();
      // A forged earlier exit is caught.
      expect(lookAheadProblem(full, { ...cut!, status: 'CLOSED', reason: 'SL' }, last)).toMatch(
        /an earlier exit/,
      );
    });

    it('with one candle only: the event has no path without it, and the trade may go', () => {
      const full = one(event(bars.slice(0, 1)));
      expect(full?.status).toBe('OPEN');
      expect(full!.tE).toBeLessThan(first);
      expect(one(event([]))).toBeNull();
      expect(lookAheadProblem(full, null, first)).toBeNull();
    });
  });
});

describe('Backtest Lab acceptance checks, helpers and report', () => {
  it("compares the engine's trade with the worker's stored one field by field", () => {
    const t = sim({ status: 'CLOSED', reason: 'TP', tX: L, retPct: 20 });
    const w = {
      tE: t.tE,
      pE: t.pE,
      tX: t.tX,
      reason: 'TP',
      status: 'CLOSED',
      retPct: 20,
    } as LabTrade;
    expect(sameAsWorker(t, w)).toBe(true);
    expect(sameAsWorker(t, { ...w, retPct: 20.0000001 })).toBe(false);
    expect(sameAsWorker(null, null)).toBe(true);
    expect(sameAsWorker(t, null)).toBe(false);
    expect(sameAsWorker(null, w)).toBe(false);
    expect(tradeBrief(t)).toBe('TP at 2026-12-11 09:00 (20.0000 %)');
    expect(tradeBrief(sim())).toBe('OPEN, mark 2026-12-11 09:01');
    expect(tradeBrief(null)).toBe('no trade');
  });

  const report = (o: Partial<LabCheckReport> = {}): LabCheckReport => ({
    at: '2026-12-11T10:00:00.000Z',
    engine: {
      version: 'lab-engine-ts-1',
      sha256: 'f'.repeat(64),
      strategies: [{ key: 'A', hash: '1dc563ed' }],
    },
    testSim: { passes: 64, fails: 0, failures: [], expected: 64, passed: true },
    golden: {
      passed: true,
      error: null,
      report: {
        at: '2026-12-10T08:34:00.000Z',
        storedBy: '2026-12-10T08:40:00.000Z',
        partial: false,
        ids: 1667,
        found: 1667,
        usable: 1200,
        unusable: {},
        dataThrough: null,
        coverageEnd: null,
        strategies: [],
        passed: true,
      },
    },
    repeat: {
      passed: true,
      attempts: 1,
      stable: true,
      observations: 10,
      usable: 8,
      dataThrough: '2026-12-11T09:59:00.000Z',
      strategies: [
        {
          key: 'A',
          hash: '1dc563ed',
          first: 'a'.repeat(64),
          second: 'a'.repeat(64),
          ruleTrades: 3,
        },
      ],
    },
    lookAhead: {
      passed: true,
      tested: true,
      contracts: [
        {
          contract: 'SYNUSDT',
          minute: '2026-12-11T09:58:00.000Z',
          events: 1,
          trades: [
            {
              strategy: 'A',
              eventId: '0123456789',
              symbol: 'SYN',
              full: 'OPEN, mark 2026-12-11 09:59',
              cut: 'OPEN, mark 2026-12-11 09:58',
              workerEqual: true,
              problem: null,
            },
          ],
        },
      ],
      accounts: [{ key: 'A', by: '2026-12-11T09:58:00.000Z', positions: 2, problem: null }],
      problems: [],
    },
    passed: true,
    recordedId: null,
    ...o,
  });

  it('prints each check of PROMPT § 7.1–7.4 with its verdict', () => {
    const text = labCheckText(report());
    expect(text).toContain('passes 64 fails 0 (expected passes 64 fails 0)');
    expect(text).toContain('Backtest Lab golden check (PROMPT § 7.2)');
    expect(text).toContain('A 1dc563ed: first aaaaaaaaaaaaaaaa second aaaaaaaaaaaaaaaa identical');
    expect(text).toContain('SYNUSDT: minute 2026-12-11 09:58 UTC removed (1 event hold it)');
    expect(text).toContain(
      'A SYN 01234567: OPEN, mark 2026-12-11 09:59 → OPEN, mark 2026-12-11 09:58 · ok',
    );
    expect(text).toContain('A 2 unchanged');
    expect(text.match(/→ PASSED/g)).toHaveLength(4);
    expect(text.trim().split('\n').at(-1)).toBe('RESULT: PASSED (7.1, 7.2, 7.3 and 7.4)');
  });

  it('names the checks that did not pass, and an untested look-ahead check', () => {
    const text = labCheckText(
      report({
        golden: { passed: false, report: null, error: 'golden file missing' },
        lookAhead: { passed: false, tested: false, contracts: [], accounts: [], problems: [] },
        passed: false,
      }),
    );
    expect(text).toContain('could not run: golden file missing');
    expect(text).toContain('no trade was OPEN at this time: nothing to test');
    expect(text.trim().split('\n').at(-1)).toBe('RESULT: NOT PASSED (7.2, 7.4)');
  });
});
