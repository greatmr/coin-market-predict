// The Backtest Lab's acceptance checks (PROMPT § 7.1–7.4) as `lab:check` runs and reports them, and
// the look-ahead rule for one trade. Pure: no database. PAPER ONLY; the checks decide nothing.
import type { SimEvent, SimTrade } from './engine/sim.js';
import type { LabTrade } from './lab-forward.js';
import { type LabGoldenReport, goldenText } from './lab-forward.service.js';
import { type TestSimResult, testSimLine } from './lab-test-sim.js';

export interface LabRepeatCheck {
  passed: boolean;
  /** Attempts until two runs read the same inputs (new candles can arrive between them). */
  attempts: number;
  /** The inputs did not change during the attempt that counts. */
  stable: boolean;
  observations: number;
  usable: number;
  dataThrough: string | null;
  strategies: Array<{
    key: string;
    hash: string;
    first: string;
    second: string;
    ruleTrades: number;
  }>;
}

export interface LabLookAheadTrade {
  strategy: string;
  eventId: string;
  symbol: string;
  /** With every candle, as the worker has it. */
  full: string;
  /** Without the removed minute. */
  cut: string;
  /** The worker's own result for this event equals `full`. */
  workerEqual: boolean;
  problem: string | null;
}

export interface LabLookAheadCheck {
  passed: boolean;
  /** False when no trade was OPEN at the time (nothing to test). */
  tested: boolean;
  contracts: Array<{
    contract: string;
    /** Start of the removed minute (the contract's last closed candle the engine used). */
    minute: string;
    events: number;
    trades: LabLookAheadTrade[];
  }>;
  /** Per strategy: its account's positions closed before the earliest removed minute, unchanged. */
  accounts: Array<{ key: string; by: string; positions: number; problem: string | null }>;
  problems: string[];
}

export interface LabCheckReport {
  at: string;
  engine: { version: string; sha256: string; strategies: Array<{ key: string; hash: string }> };
  testSim: TestSimResult & { passed: boolean; expected: number };
  golden: { passed: boolean; report: LabGoldenReport | null; error: string | null };
  repeat: LabRepeatCheck;
  lookAhead: LabLookAheadCheck;
  passed: boolean;
  /** The `backtest_check` row, when recorded. */
  recordedId: string | null;
}

const minute = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');

/** One trade as the report shows it. */
export function tradeBrief(t: SimTrade | null): string {
  if (!t) return 'no trade';
  return t.status === 'OPEN'
    ? `OPEN, mark ${minute(t.tX)}`
    : `${t.reason} at ${minute(t.tX)} (${t.retPct.toFixed(4)} %)`;
}

/** The event has a Futures candle before `ms` (the Lab reads Futures candles only). */
function candleBefore(ev: SimEvent, ms: number): boolean {
  const p = ev.fut?.candles;
  return !!p && p.n > 0 && p.t[0]! < ms;
}

/** The trade without its event (the event holds the candles, which differ by the removed minute). */
function comparable(t: SimTrade): Omit<SimTrade, 'ev'> {
  const { ev, ...rest } = t;
  void ev;
  return rest;
}

/**
 * PROMPT § 7.4 for one event and rule: `full` with every candle, `cut` without the minute that starts
 * at `minuteMs` (the contract's last closed candle). Only that minute may change, never an earlier
 * exit:
 *  - an exit decided before that minute stays exactly the same trade: a stop or target is stamped at
 *    the end of the minute that hit it (tX ≤ minuteMs), a time exit at the start of the first minute
 *    at or after the time limit, on that minute's open (tX < minuteMs; one stamped at minuteMs is
 *    that minute's own);
 *  - any other trade is still there, OPEN, with the same entry, its mark no later than the minute's
 *    start (or than its entry, for one that entered inside the minute: with no candle after the
 *    entry the engine marks it at the entry), and the same target hits, stop moves and part exits
 *    before it;
 *  - a trade may go only when it entered in that minute or the minute was its event's only candle
 *    (no path left: the engine skips the event), and no trade appears.
 * Returns what broke the rule, or null.
 */
export function lookAheadProblem(
  full: SimTrade | null,
  cut: SimTrade | null,
  minuteMs: number,
): string | null {
  if (!full) return cut ? `a trade appeared without the minute (${tradeBrief(cut)})` : null;
  const decidedBefore =
    full.status !== 'OPEN' &&
    (full.tX < minuteMs || (full.tX === minuteMs && full.reason !== 'TIME'));
  if (decidedBefore)
    return cut && JSON.stringify(comparable(cut)) === JSON.stringify(comparable(full))
      ? null
      : `an exit before the minute changed: ${tradeBrief(full)} → ${tradeBrief(cut)}`;
  if (!cut)
    return full.tE >= minuteMs || !candleBefore(full.ev, minuteMs)
      ? null
      : `the trade entered at ${minute(full.tE)} is gone without the minute`;
  if (cut.status !== 'OPEN') return `an earlier exit without the minute: ${tradeBrief(cut)}`;
  if (cut.tE !== full.tE || cut.pE !== full.pE)
    return `the entry changed: ${minute(full.tE)} ${full.pE} → ${minute(cut.tE)} ${cut.pE}`;
  if (cut.tX > Math.max(minuteMs, cut.tE))
    return `the mark ${minute(cut.tX)} is after the removed minute`;
  const before = (xs: ReadonlyArray<{ t: number }>) =>
    JSON.stringify(xs.filter((x) => x.t <= minuteMs));
  if (before(full.tpHits) !== before(cut.tpHits)) return 'target hits before the minute changed';
  if (before(full.stopPath) !== before(cut.stopPath)) return 'stop moves before the minute changed';
  const parts = (t: SimTrade) => before(t.legs.filter((l) => l.r === 'PARTIAL'));
  if (parts(full) !== parts(cut)) return 'part exits before the minute changed';
  return null;
}

/** The engine's trade for one event equals the worker's stored one (same engine, same candles). */
export function sameAsWorker(full: SimTrade | null, worker: LabTrade | null): boolean {
  if (!full || !worker) return !full && !worker;
  return (
    full.tE === worker.tE &&
    full.pE === worker.pE &&
    full.tX === worker.tX &&
    full.reason === worker.reason &&
    full.status === worker.status &&
    full.retPct === worker.retPct
  );
}

const verdict = (ok: boolean) => (ok ? '→ PASSED' : '→ NOT PASSED');
const indent = (text: string) =>
  text
    .split('\n')
    .map((l) => (l ? `    ${l}` : l))
    .join('\n');

/** The report as `lab:check` prints it (and `backtest_check.report` keeps it). */
export function labCheckText(r: LabCheckReport): string {
  const L: string[] = [];
  L.push(
    `Backtest Lab acceptance checks (PROMPT § 7.1–7.4) · ${r.at.replace('T', ' ').slice(0, 19)} UTC · PAPER ONLY`,
  );
  L.push(
    `engine ${r.engine.version} · fingerprint ${r.engine.sha256} · ${r.engine.strategies
      .map((s) => `${s.key} ${s.hash}`)
      .join(', ')} (every hash verified against its frozen file)`,
  );
  L.push('');
  L.push(`7.1 test_sim: the Lab's engine/test_sim.js, ported check for check`);
  L.push(`    ${testSimLine(r.testSim)} (expected passes ${r.testSim.expected} fails 0)`);
  for (const f of r.testSim.failures) L.push(`    ${f}`);
  L.push(`    ${verdict(r.testSim.passed)}`);
  L.push('');
  L.push('7.2 golden check: the golden files row by row and their totals');
  if (r.golden.report) L.push(indent(goldenText(r.golden.report)));
  if (r.golden.error) L.push(`    could not run: ${r.golden.error}`);
  L.push(`    ${verdict(r.golden.passed)}`);
  L.push('');
  const p = r.repeat;
  L.push(`7.3 repeat run: the worker's full computation twice in a row from the database`);
  L.push(
    `    ${p.observations} observations, ${p.usable} usable events, candles through ${p.dataThrough ?? '-'} · attempt ${p.attempts}${p.stable ? ', inputs unchanged between the runs' : ', the inputs moved during every attempt (new candles): run it again'}`,
  );
  for (const s of p.strategies)
    L.push(
      `    ${s.key} ${s.hash}: first ${s.first.slice(0, 16)} second ${s.second.slice(0, 16)} ${s.first === s.second ? 'identical' : 'DIFFERENT'} (${s.ruleTrades} rule trades)`,
    );
  L.push(
    `    ${verdict(p.passed)}${p.passed ? ': identical results, field for field (the account view and every trade row as the worker stores them)' : ''}`,
  );
  L.push('');
  const a = r.lookAhead;
  L.push(
    `7.4 no look-ahead: for every OPEN trade, its contract's last closed candle removed and the engine run again`,
  );
  L.push(
    '    (in memory: the stored candles are append-only, a trigger refuses deletes; the events are built from the same rows)',
  );
  if (!a.tested) L.push('    no trade was OPEN at this time: nothing to test, run it again later');
  for (const c of a.contracts) {
    L.push(
      `    ${c.contract}: minute ${minute(Date.parse(c.minute))} UTC removed (${c.events} event${c.events === 1 ? '' : 's'} hold it)`,
    );
    for (const t of c.trades)
      L.push(
        `      ${t.strategy} ${t.symbol} ${t.eventId.slice(0, 8)}: ${t.full} → ${t.cut}${t.problem ? `  ✗ ${t.problem}` : ' · ok'}${t.workerEqual ? '' : '  ✗ not the worker’s result'}`,
      );
  }
  if (a.accounts.length)
    L.push(
      `    accounts, positions closed before the earliest removed minute: ${a.accounts
        .map((x) => `${x.key} ${x.positions} ${x.problem ? `✗ ${x.problem}` : 'unchanged'}`)
        .join(' · ')}`,
    );
  L.push(`    ${verdict(a.passed)}`);
  L.push('');
  L.push(
    r.passed
      ? 'RESULT: PASSED (7.1, 7.2, 7.3 and 7.4)'
      : `RESULT: NOT PASSED (${[
          r.testSim.passed ? null : '7.1',
          r.golden.passed ? null : '7.2',
          r.repeat.passed ? null : '7.3',
          r.lookAhead.passed ? null : '7.4',
        ]
          .filter(Boolean)
          .join(', ')})`,
  );
  return L.join('\n');
}
