import { describe, expect, it } from 'vitest';

import { D } from '../../common/utils/decimal.js';

import { type EvidencePoint, futuresMilestones, instants, spotMilestones } from './milestones.js';
import type { Bar } from './observation-rules.js';

// Controlled, synthetic evidence (not market data). Reference 100, so a price of 104.25 is +4.25%.
const START = Date.parse('2030-01-02T00:07:05.000Z');
const MIN = 60_000;
const REF = { price: '100', atMs: START + 1_000, pollId: 'ref' };

/** One observation per minute after the reference, at these % from the reference. */
function path(pcts: number[]): EvidencePoint[] {
  return pcts.map((p, i) => ({
    id: `q${i}`,
    atMs: REF.atMs + (i + 1) * MIN,
    ord: 0,
    price: new D(100).plus(p).toFixed(),
  }));
}
const run = (pts: EvidencePoint[]) =>
  futuresMilestones({
    startMs: START,
    reference: REF,
    points: [{ id: 'ref', atMs: REF.atMs, ord: 0, price: '100' }, ...pts],
    throughMs: REF.atMs + 100 * MIN,
  });
const seq = (pts: EvidencePoint[]) =>
  run(pts).milestones.map((m) => [
    m.type,
    m.pct.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, ''),
    m.evidenceId,
  ]);

describe('acceptance examples (task 4.2 § 5)', () => {
  it('1: a pullback is not a new record low; the HIGH moves to the later, higher record', () => {
    const v = run(path([-2.5, 4.25, 1, 6]));
    expect(seq(path([-2.5, 4.25, 1, 6]))).toEqual([
      ['LOW', '-2.5', 'q0'],
      ['HIGH', '6', 'q3'],
    ]);
    // The +6% milestone carries its own time; +4.25% was its run's first record.
    expect(v.milestones[1]!.at).toBe(new Date(REF.atMs + 4 * MIN).toISOString());
    expect(v.milestones[1]!.superseded).toBe(1);
    expect(v.milestones[1]!.firstOfRun).toMatchObject({ price: '104.25', evidenceId: 'q1' });
    expect([v.latestHigh?.evidenceId, v.latestLow?.evidenceId]).toEqual(['q3', 'q0']);
  });

  it('2: an intervening record low keeps the earlier high', () => {
    expect(seq(path([-2.5, 4.5, -3, 10]))).toEqual([
      ['LOW', '-2.5', 'q0'],
      ['HIGH', '4.5', 'q1'],
      ['LOW', '-3', 'q2'],
      ['HIGH', '10', 'q3'],
    ]);
  });

  it('3: consecutive record lows (symmetric)', () => {
    expect(seq(path([3, -2, -1, -4, 5, -6]))).toEqual([
      ['HIGH', '3', 'q0'],
      ['LOW', '-4', 'q3'],
      ['HIGH', '5', 'q4'],
      ['LOW', '-6', 'q5'],
    ]);
  });

  it('4: equality, crossing back to the reference, one-sided paths', () => {
    expect(seq(path([2, 2, 1, 3, 0, -1, -1, -2]))).toEqual([
      ['HIGH', '3', 'q3'],
      ['LOW', '-2', 'q7'],
    ]);
    // The equal second +2% never moves the record's time to a later equal price.
    const eq = run(path([2, 2]));
    expect(eq.milestones.map((m) => m.evidenceId)).toEqual(['q0']);
    expect(eq.records).toBe(1);
    expect(seq(path([1, 2, 1.5, 3]))).toEqual([['HIGH', '3', 'q3']]);
    expect(seq(path([-1, -2, -1.5, -3]))).toEqual([['LOW', '-3', 'q3']]);
    expect(seq(path([0, 0, 0]))).toEqual([]);
    const flat = run(path([0, 0]));
    expect([flat.latestHigh, flat.latestLow, flat.status]).toEqual([null, null, 'DERIVED']);
  });
});

describe('record rule details', () => {
  it('compares at stored precision, not display rounding', () => {
    const pts: EvidencePoint[] = [
      { id: 'a', atMs: REF.atMs + MIN, ord: 0, price: '100.0000001' },
      { id: 'b', atMs: REF.atMs + 2 * MIN, ord: 0, price: '100.00000010' }, // equal: no record
      { id: 'c', atMs: REF.atMs + 3 * MIN, ord: 0, price: '100.00000011' },
    ];
    const v = run(pts);
    expect(v.milestones.map((m) => [m.evidenceId, m.price])).toEqual([['c', '100.00000011']]);
    expect(v.records).toBe(2);
  });

  it('the running extremes are never reset by crossing the reference or an opposite record', () => {
    // +5, back to −1 (record low), +4 (not a record: below +5), +6 (record high).
    expect(seq(path([5, -1, 4, 6]))).toEqual([
      ['HIGH', '5', 'q0'],
      ['LOW', '-1', 'q1'],
      ['HIGH', '6', 'q3'],
    ]);
  });

  it('is the same for repeated, duplicated and out-of-order evidence', () => {
    const p = path([-2.5, 4.5, -3, 10]);
    const shuffled = [p[3]!, p[0]!, p[2]!, p[1]!, p[1]!, p[0]!];
    expect(run(shuffled)).toEqual(run(p));
    expect(run(p)).toEqual(run(p));
  });

  it('one instant: a same-type tie keeps the first by order; a new high AND low is ambiguous', () => {
    const t = REF.atMs + MIN;
    const same = run([
      { id: 'x2', atMs: t, ord: 2, price: '103' },
      { id: 'x1', atMs: t, ord: 1, price: '103' },
      { id: 'x0', atMs: t, ord: 0, price: '102' },
    ]);
    expect(same.milestones).toMatchObject([{ type: 'HIGH', evidenceId: 'x1', sameInstant: true }]);
    const amb = run([
      { id: 'n', atMs: REF.atMs + MIN, ord: 0, price: '101' },
      { id: 'h', atMs: REF.atMs + 2 * MIN, ord: 0, price: '104' },
      { id: 'l', atMs: REF.atMs + 2 * MIN, ord: 1, price: '97' },
      { id: 'z', atMs: REF.atMs + 3 * MIN, ord: 0, price: '110' },
    ]);
    expect(amb.status).toBe('AMBIGUOUS');
    expect(amb.stop).toMatchObject({ reason: 'SAME_INSTANT_HIGH_AND_LOW' });
    expect(amb.knownThrough).toBe(new Date(REF.atMs + 2 * MIN).toISOString());
    expect(amb.milestones.map((m) => m.evidenceId)).toEqual(['n']);
  });

  it('a record passed without the rest of its instant still says it shared that instant', () => {
    const v = run([{ id: 'a', atMs: REF.atMs + MIN, ord: 3, price: '105', instantSize: 4 }]);
    expect(v.milestones[0]).toMatchObject({ evidenceId: 'a', sameInstant: true });
    expect(run(path([5])).milestones[0]!.sameInstant).toBe(false);
  });

  it('percentages use the venue’s own reference, rounded like the stored returns', () => {
    const v = futuresMilestones({
      startMs: START,
      reference: { price: '0.0445', atMs: REF.atMs, pollId: 'r' },
      points: [{ id: 'a', atMs: REF.atMs + MIN, ord: 0, price: '0.0487' }],
      throughMs: REF.atMs + MIN,
    });
    expect(v.milestones[0]!.pct).toBe('9.438202247191011235955056179775');
    expect(v.milestones[0]!.fromStartMs).toBe(MIN + 1_000);
  });

  it('instants groups by time and drops repeated ids', () => {
    const p = path([1, 2]);
    expect(instants([p[1]!, p[0]!, p[0]!]).map((g) => g.map((x) => x.id))).toEqual([
      ['q0'],
      ['q1'],
    ]);
  });
});

// ── Spot: verified trades, minute by minute ───────────────────────────────────────────────────

const M0 = Math.floor(START / MIN) * MIN; // the reference minute
const bar = (m: number, low: string, high: string, volume = '1'): [number, Bar] => [
  M0 + m * MIN,
  {
    openMs: M0 + m * MIN,
    open: new D(low),
    high: new D(high),
    low: new D(low),
    close: new D(high),
    volume: new D(volume),
  },
];
const trade = (m: number, sec: number, price: string, ord = 0): EvidencePoint => ({
  id: `t${m}-${sec}-${ord}`,
  atMs: M0 + m * MIN + sec * 1000,
  ord,
  price,
});
const SREF = { price: '100', atMs: M0 + 10_000, ord: 0, id: 'ref' };

function spot(
  bars: Array<[number, Bar]>,
  verified: number[],
  trades: EvidencePoint[],
  minutes = bars.length,
) {
  return spotMilestones({
    startMs: START,
    endMs: START + 168 * 3_600_000,
    throughMs: M0 + minutes * MIN,
    reference: SREF,
    bars: new Map(bars),
    checks: new Map(verified.map((m) => [M0 + m * MIN, 'VERIFIED'])),
    trades,
    gapState: () => 'NOT_FETCHED',
  });
}

describe('spotMilestones: only verified trades; candles only rule minutes out', () => {
  it('derives through all minutes when every minute that could hold a record is verified', () => {
    const v = spot(
      [bar(0, '99', '101'), bar(1, '99.5', '100.5'), bar(2, '100', '106'), bar(3, '97', '100')],
      [0, 2, 3],
      [
        trade(0, 5, '101'), // before the reference: never counted
        trade(0, 20, '101'),
        trade(0, 40, '99'),
        trade(2, 10, '106'),
        trade(3, 30, '97'),
      ],
    );
    expect(v.status).toBe('DERIVED');
    expect(v.milestones.map((m) => [m.type, m.price, m.evidenceId])).toEqual([
      ['HIGH', '101', 't0-20-0'],
      ['LOW', '99', 't0-40-0'],
      ['HIGH', '106', 't2-10-0'],
      ['LOW', '97', 't3-30-0'],
    ]);
    // Minute 1 was not verified but its candle (99.5–100.5) stays inside the running range 99–101.
    expect(v.knownThrough).toBe(new Date(M0 + 4 * MIN).toISOString());
  });

  it('stops where an unverified minute’s candle could hold a record (no candle value is used)', () => {
    const v = spot(
      [bar(0, '100', '101'), bar(1, '100', '108'), bar(2, '90', '100')],
      [0, 2],
      [trade(0, 30, '101'), trade(2, 10, '90')],
    );
    expect(v.status).toBe('INCOMPLETE');
    expect(v.stop).toMatchObject({
      at: new Date(M0 + MIN).toISOString(),
      reason: 'TRADES_NOT_VERIFIED',
    });
    expect(v.milestones.map((m) => m.price)).toEqual(['101']);
    expect(v.milestones.some((m) => m.price === '108' || m.price === '90')).toBe(false);
  });

  it('a zero-volume candle is a confirmed minute without trades; a missing candle stops', () => {
    const quiet = spot(
      [bar(0, '100', '101'), bar(1, '50', '150', '0'), bar(2, '100', '102')],
      [0, 2],
      [trade(0, 30, '101'), trade(2, 5, '102')],
    );
    expect(quiet.status).toBe('DERIVED');
    expect(quiet.milestones.map((m) => m.price)).toEqual(['102']);
    const gap = spot([bar(0, '100', '101'), bar(2, '100', '102')], [0, 2], [trade(2, 5, '102')], 3);
    expect(gap.status).toBe('INCOMPLETE');
    expect(gap.stop).toMatchObject({ reason: 'NO_CANDLE', detail: 'NOT_FETCHED' });
  });

  it('end boundary is exclusive; nothing past the data-through', () => {
    const endMs = M0 + 2 * MIN + 30_000;
    const v = spotMilestones({
      startMs: START,
      endMs,
      throughMs: M0 + 3 * MIN,
      reference: SREF,
      bars: new Map([bar(0, '100', '100'), bar(1, '100', '100'), bar(2, '100', '110')]),
      checks: new Map([[M0 + 2 * MIN, 'VERIFIED']]),
      trades: [trade(2, 29, '105'), trade(2, 30, '110')],
    });
    expect(v.milestones.map((m) => m.price)).toEqual(['105']);
    expect(v.knownThrough).toBe(new Date(endMs).toISOString());
  });

  it('a new high and a new low in one millisecond: ambiguous from there', () => {
    const v = spot(
      [bar(0, '100', '100'), bar(1, '95', '105')],
      [0, 1],
      [trade(1, 7, '105', 0), trade(1, 7, '95', 1)],
    );
    expect(v.status).toBe('AMBIGUOUS');
    expect(v.milestones).toEqual([]);
  });
});
