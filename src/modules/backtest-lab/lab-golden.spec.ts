import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { fixtureUrl, readFixture } from '../../common/testing/fixtures.js';

import { type ComparableTrade, compareGolden, parseGoldenCsv, totalsMatch } from './lab-golden.js';
import {
  LAB_GOLDEN_BEFORE,
  LAB_GOLDEN_FILES,
  LAB_GOLDEN_FIXTURES,
  LAB_GOLDEN_SHA256,
} from './lab.constants.js';

/** A golden file as delivered (test/fixtures/backtest-lab/golden/). */
const golden = (f: string) => readFixture(`${LAB_GOLDEN_FIXTURES}/${f}`);

const HEADER =
  'event_id,symbol,side,entry_time_utc,entry_price,exit_time_utc,exit_reason,ret_pct_on_margin,worst_case_same_minute';
const csv = (...rows: string[]) => [HEADER, ...rows].join('\n') + '\n';

const mine = (o: Partial<ComparableTrade> & Pick<ComparableTrade, 'id'>): ComparableTrade => ({
  sym: 'SYN',
  side: 'long',
  tE: Date.parse('2026-12-01T10:09:00.000Z'),
  pE: 0.1097,
  tX: Date.parse('2026-12-01T14:09:00.000Z'),
  reason: 'TIME',
  retPct: 93.82334,
  worstCase: false,
  ...o,
});

describe('Backtest Lab golden check (PROMPT § 7.2)', () => {
  it('keeps the golden files byte for byte as delivered (PROMPT § 1.3), with the totals of § 7.2', () => {
    for (const f of LAB_GOLDEN_FILES)
      expect(
        createHash('sha256')
          .update(readFileSync(fixtureUrl(`${LAB_GOLDEN_FIXTURES}/${f}`)))
          .digest('hex'),
        f,
      ).toBe(LAB_GOLDEN_SHA256[f]);
    const want = {
      A: [183, 181, 240.88],
      B: [410, 401, 107.86],
      C: [183, 129, 1143.06],
      S: [209, 126, 785.17],
      E: [366, 340, 275.39],
    };
    const summary = JSON.parse(golden('golden_summary.json')) as {
      snapshot: string;
      signalsChecked: number;
      strategies: Record<
        string,
        { tradesFromRule: number; positionsTaken: number; netUsdt: number }
      >;
    };
    // One snapshot for all five: the same 1667 signals.
    expect([summary.snapshot, summary.signalsChecked]).toEqual(['2026-12-10T08:34Z', 1667]);
    const ids = golden('snapshot_event_ids.txt').trim().split('\n');
    expect(new Set(ids).size).toBe(1667);
    expect(Object.keys(summary.strategies).sort()).toEqual(Object.keys(want).sort());
    for (const [k, [n, taken, net]] of Object.entries(want)) {
      const rows = parseGoldenCsv(golden(`golden_trades_${k}.csv`));
      expect(rows).toHaveLength(n!);
      expect(new Set(rows.map((r) => r.eventId)).size).toBe(n);
      expect(rows.every((r) => ids.includes(r.eventId))).toBe(true);
      expect(summary.strategies[k]).toEqual({
        tradesFromRule: n,
        positionsTaken: taken,
        netUsdt: net,
      });
    }
  });

  it('uses only data before the snapshot minute (PROMPT § 7.2: "data up to 2026-12-10 08:34 UTC")', () => {
    const summary = JSON.parse(golden('golden_summary.json')) as { snapshot: string };
    expect(Date.parse(LAB_GOLDEN_BEFORE)).toBe(Date.parse(summary.snapshot.replace('Z', ':00Z')));
  });

  it('refuses a file with other columns', () => {
    expect(() => parseGoldenCsv('event_id,symbol\nx,y\n')).toThrow(/Unexpected golden CSV header/);
  });

  it('compares row by row: entry time and price, exit time, reason, return on margin to 4 decimals', () => {
    const golden = parseGoldenCsv(
      csv(
        'e1,SYN,long,2026-12-01T10:09:00.000Z,0.1097,2026-12-01T14:09:00.000Z,TIME,93.8233,0',
        'e2,SYN,long,2026-12-01T10:09:00.000Z,0.1097,2026-12-01T14:09:00.000Z,TIME,93.8233,0',
        'e3,SYN,long,2026-12-01T10:09:00.000Z,0.1097,2026-12-01T14:09:00.000Z,TIME,93.8233,1',
        'e4,SYN,long,2026-12-01T10:09:00.000Z,0.1097,2026-12-01T14:09:00.000Z,TIME,93.8233,0',
      ),
    );
    const r = compareGolden(golden, [
      mine({ id: 'e1' }),
      mine({ id: 'e2', tX: Date.parse('2026-12-01T14:10:00.000Z'), retPct: 93.82336 }),
      mine({ id: 'e3' }),
      mine({ id: 'e5' }),
    ]);
    expect(r.compared).toBe(4);
    expect(r.equal).toBe(2);
    expect(r.differ).toEqual([
      {
        eventId: 'e2',
        symbol: 'SYN',
        fields: ['exit time', 'return'],
        golden: '2026-12-01T10:09:00.000Z 0.1097 → 2026-12-01T14:09:00.000Z TIME 93.8233',
        mine: '2026-12-01T10:09:00.000Z 0.1097 → 2026-12-01T14:10:00.000Z TIME 93.8234',
      },
    ]);
    expect(r.missing.map((g) => g.eventId)).toEqual(['e4']);
    expect(r.extra.map((t) => t.id)).toEqual(['e5']);
    // The same-minute flag is shown, not a row difference.
    expect(r.worstCaseDiffers).toEqual(['e3']);
  });

  it('on an older copy of the data compares only trades that had exited 2 minutes before its end', () => {
    const golden = parseGoldenCsv(
      csv(
        'e1,SYN,long,2026-12-01T10:09:00.000Z,0.1097,2026-12-01T14:09:00.000Z,TIME,93.8233,0',
        'e2,SYN,long,2026-12-01T10:09:00.000Z,0.1097,2026-12-01T15:59:00.000Z,TIME,93.8233,0',
      ),
    );
    const end = Date.parse('2026-12-01T16:00:00.000Z');
    const r = compareGolden(
      golden,
      [
        mine({ id: 'e1' }),
        mine({ id: 'e2', reason: 'OPEN' }),
        mine({ id: 'e9', reason: 'OPEN', tX: end }),
      ],
      { exitBeforeMs: end },
    );
    expect([r.compared, r.equal, r.skippedOpen, r.extra.length, r.missing.length]).toEqual([
      1, 1, 1, 0, 0,
    ]);
  });

  it('checks totals: rule trades, positions taken and net USDT to the cent', () => {
    const want = { tradesFromRule: 183, positionsTaken: 181, netUsdt: 240.88 };
    expect(
      totalsMatch(want, { tradesFromRule: 183, positionsTaken: 181, netUsdt: 240.8849 }),
    ).toEqual([]);
    expect(
      totalsMatch(want, { tradesFromRule: 182, positionsTaken: 181, netUsdt: 240.886 }),
    ).toEqual(['rule trades 182 ≠ 183', 'net 240.89 ≠ 240.88 USDT']);
  });
});
