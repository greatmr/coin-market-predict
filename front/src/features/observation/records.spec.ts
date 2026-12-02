// Record milestone text in the Chart view (docs/lbank-spot-observation.md § 8c). Synthetic views
// (controlled cases, not production data). Run by the root `npm test` (unit project).
import { describe, expect, it } from 'vitest';

import {
  noRecordText,
  recordName,
  recordPct,
  recordTag,
  runText,
  stateText,
  stopText,
  unavailableText,
} from './records';
import type { Milestone, MilestoneView } from './types';

const fmt = (iso: string) => `<${iso}>`;
const m = (over: Partial<Milestone> = {}): Milestone => ({
  type: 'HIGH',
  price: '1.08',
  pct: '6.93',
  at: '2030-01-02T00:17:20.000Z',
  fromStartMs: 107_543,
  evidenceId: 't1',
  sameInstant: false,
  superseded: 0,
  firstOfRun: null,
  ...over,
});
const view = (over: Partial<MilestoneView> = {}): MilestoneView => ({
  status: 'DERIVED',
  reason: null,
  basis: 'SPOT_VERIFIED_TRADES',
  reference: { price: '1.01', at: '2030-01-02T00:15:40.123Z' },
  knownThrough: '2030-01-02T00:20:00.000Z',
  stop: null,
  milestones: [],
  latestHigh: null,
  latestLow: null,
  records: 0,
  ...over,
});

describe('record milestone labels', () => {
  it('Futures records are named observed sampled records; Spot ones plain records', () => {
    expect(recordName('SPOT_VERIFIED_TRADES', 'HIGH')).toBe('Record high');
    expect(recordName('FUTURES_OBSERVED_QUOTES', 'LOW')).toBe('Observed sampled record low');
  });

  it('a small record move never reads as +0.00%', () => {
    expect(recordPct('0.004450600979083297730307076101')).toBe('+0.0045%');
    expect(recordPct('-0.0133')).toBe('−0.013%');
    expect(recordPct('6.93')).toBe('+6.93%');
    expect(recordPct('0')).toBe('0.00%');
  });

  it('tags number the retained sequence and say the type by letter', () => {
    expect([recordTag(m(), 0), recordTag(m({ type: 'LOW' }), 1)]).toEqual(['H1', 'L2']);
  });

  it('provisional while the observation runs; incomplete and ambiguous say so', () => {
    expect(stateText(view(), true)).toBe('Provisional');
    expect(stateText(view(), false)).toBe('Final');
    expect(stateText(view({ status: 'INCOMPLETE' }), false)).toBe('Final · incomplete evidence');
    expect(stateText(view({ status: 'AMBIGUOUS' }), true)).toBe('Provisional · ambiguous order');
    expect(stateText(view({ status: 'UNAVAILABLE' }), true)).toBe('Unavailable');
  });

  it('an explicit no-record state, only when nothing was retained', () => {
    expect(noRecordText(view(), true)).toMatch(/^No record high or low after the reference yet/);
    expect(noRecordText(view(), false)).toBe('No record high or low after the reference.');
    expect(noRecordText(view({ status: 'INCOMPLETE' }), false)).toMatch(/before the stop below/);
    expect(noRecordText(view({ milestones: [m()] }), true)).toBeNull();
    expect(noRecordText(view({ status: 'UNAVAILABLE' }), true)).toBeNull();
  });

  it('stop reasons name the instant and never offer a value', () => {
    const s = (
      reason: NonNullable<MilestoneView['stop']>['reason'],
      detail: string | null = null,
    ) => stopText(view({ stop: { at: '2030-01-02T00:19:00.000Z', reason, detail } }), fmt)!;
    expect(s('TRADES_NOT_VERIFIED')).toMatch(
      /minute from <2030-01-02T00:19:00.000Z> are not verified/,
    );
    expect(s('NO_CANDLE', 'NOT_FETCHED')).toMatch(/\(not fetched\)/);
    expect(s('SAME_INSTANT_HIGH_AND_LOW')).toMatch(/order is not recorded/);
    expect(stopText(view(), fmt)).toBeNull();
  });

  it('a compressed run names how many records it replaced and the first one', () => {
    expect(runText(m(), fmt)).toBeNull();
    expect(
      runText(
        m({
          superseded: 2,
          firstOfRun: { price: '1.02', at: '2030-01-02T00:15:50Z', evidenceId: 'a' },
        }),
        fmt,
      ),
    ).toBe('replaced 2 earlier records of this run (first 1.02 at <2030-01-02T00:15:50Z>)');
  });

  it('unavailable reasons in words (legacy Futures method has no records)', () => {
    expect(unavailableText(view({ status: 'UNAVAILABLE', reason: 'OLD_METHOD' }))).toMatch(
      /Older Futures method/,
    );
    expect(unavailableText(view({ status: 'UNAVAILABLE', reason: 'X_Y' }))).toBe(
      'Not available (X_Y).',
    );
  });
});
