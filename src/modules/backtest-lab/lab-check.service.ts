import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { createHash } from 'node:crypto';
import type { DataSource } from 'typeorm';

import { type Clock, systemClock } from '../../common/utils/time.js';

import * as Opt from './engine/opt.js';
import type { SimTrade } from './engine/sim.js';
import {
  type LabCheckReport,
  type LabLookAheadCheck,
  type LabLookAheadTrade,
  type LabRepeatCheck,
  labCheckText,
  lookAheadProblem,
  sameAsWorker,
  tradeBrief,
} from './lab-check.js';
import type { LabEngine } from './lab-engine.js';
import {
  type LabEventPlan,
  type LabObsRow,
  buildCandles,
  byStartThenId,
  planEvent,
  toLabEvent,
} from './lab-events.js';
import type { LabTrade } from './lab-forward.js';
import {
  type ComputedStrategy,
  LabForwardService,
  type LabGoldenReport,
} from './lab-forward.service.js';
import { LabStrategyStore } from './lab-store.service.js';
import { TEST_SIM_CHECKS, runTestSim } from './lab-test-sim.js';
import {
  LAB_CAPITAL_USDT,
  LAB_ENGINE_VERSION,
  LAB_GOLDEN_BEFORE,
  LAB_GOLDEN_STORED_BY,
  MINUTE_MS,
} from './lab.constants.js';

/** Two runs in a row need the same inputs; new candles arrive every few minutes, so try again. */
const REPEAT_ATTEMPTS = 3;

/** The latest `backtest_check` row, as the tab shows it. */
export interface LabCheckLatest {
  id: string;
  at: string;
  passed: boolean;
  engineVersion: string;
  engineSha256: string;
  testSim: { passed: boolean; passes: number; fails: number };
  golden: boolean;
  repeat: boolean;
  lookAhead: boolean;
  lookAheadTested: boolean;
  dataThrough: string | null;
  report: string;
}

interface RepeatBasis {
  now: Date;
  rows: LabObsRow[];
  items: ComputedStrategy[];
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const iso = (ms: number) => new Date(ms).toISOString();

/**
 * The Backtest Lab's acceptance checks of PROMPT § 7.1–7.4 (the Lab's check of 2026-12-11, point 2),
 * run by `lab:check` on this app's engine and live data, printed and recorded in `backtest_check` (the
 * tab shows the latest). It writes nothing else: the repeat and look-ahead checks compute in memory.
 * PAPER ONLY.
 */
@Injectable()
export class LabCheckService {
  clock: Clock = systemClock;

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly forward: LabForwardService,
    private readonly labStore: LabStrategyStore,
  ) {}

  async run(
    o: { goldenDir?: string; record?: boolean } = {},
  ): Promise<{ report: LabCheckReport; text: string }> {
    const at = this.clock.now();
    const engine = await this.labStore.engine();

    const sim = runTestSim();
    const testSim = {
      ...sim,
      expected: TEST_SIM_CHECKS,
      passed: sim.passes === TEST_SIM_CHECKS && sim.fails === 0,
    };

    let golden: LabGoldenReport | null = null;
    let goldenError: string | null = null;
    try {
      golden = await this.forward.golden({
        at: new Date(LAB_GOLDEN_BEFORE),
        storedBy: new Date(LAB_GOLDEN_STORED_BY),
        goldenDir: o.goldenDir,
      });
    } catch (err) {
      goldenError = err instanceof Error ? err.message : String(err);
    }

    const { check: repeat, basis } = await this.repeat(engine);
    const lookAhead = await this.lookAhead(engine, basis);

    const report: LabCheckReport = {
      at: at.toISOString(),
      engine: {
        version: LAB_ENGINE_VERSION,
        sha256: engine.fingerprint,
        strategies: engine.strategies.map((s) => ({ key: s.key, hash: s.hash })),
      },
      testSim,
      golden: { passed: !!golden?.passed, report: golden, error: goldenError },
      repeat,
      lookAhead,
      passed: false,
      recordedId: null,
    };
    report.passed =
      report.testSim.passed && report.golden.passed && repeat.passed && lookAhead.passed;
    const text = labCheckText(report);
    if (o.record !== false) report.recordedId = await this.record(report, text);
    return {
      report,
      text: report.recordedId ? `${text}\nrecorded as check ${report.recordedId}` : text,
    };
  }

  /**
   * PROMPT § 7.3: the worker's whole computation (every event from scratch, the continuous accounts,
   * the rows it stores) twice in a row on the same inputs; the results must be identical. Attempts
   * whose inputs moved between the runs (new candles) do not count.
   */
  private async repeat(engine: LabEngine): Promise<{ check: LabRepeatCheck; basis: RepeatBasis }> {
    const rowsSig = (rows: readonly LabObsRow[]) => sha256(JSON.stringify(rows));
    for (let attempt = 1; ; attempt++) {
      const now = this.clock.now();
      const rows1 = await this.forward.readRows({});
      const first = await this.forward.compute(engine, rows1, now, { full: true });
      const rows2 = await this.forward.readRows({});
      const second = await this.forward.compute(engine, rows2, now, { full: true });
      const rows3 = await this.forward.readRows({});
      const stable = rowsSig(rows1) === rowsSig(rows2) && rowsSig(rows2) === rowsSig(rows3);
      if (!stable && attempt < REPEAT_ATTEMPTS) continue;
      const strategies = first.items.map((x, i) => ({
        key: x.strategy.key,
        hash: x.strategy.hash,
        first: x.resultSig,
        second: second.items[i]?.resultSig ?? '',
        ruleTrades: x.trades.length,
      }));
      const through = first.items[0]?.dataThroughMs ?? null;
      return {
        check: {
          passed: stable && strategies.every((s) => s.first === s.second),
          attempts: attempt,
          stable,
          observations: rows1.length,
          usable: first.usable,
          dataThrough: through === null ? null : iso(through),
          strategies,
        },
        basis: { now, rows: rows1, items: first.items },
      };
    }
  }

  /**
   * PROMPT § 7.4: for every OPEN trade, its contract's last closed candle is removed from every event
   * that holds it (as deleting the stored candle would) and the engine runs again on those events (it
   * evaluates each event on its own candles; the golden check confirms that equals PROMPT § 4). Only
   * that minute may change (`lookAheadProblem`), each account's positions closed before it stay the
   * same, and the full evaluation must equal the worker's result.
   */
  private async lookAhead(engine: LabEngine, basis: RepeatBasis): Promise<LabLookAheadCheck> {
    const { strategies } = engine;
    const nowMs = basis.now.getTime();
    const plans: LabEventPlan[] = [];
    for (const row of basis.rows) {
      const p = planEvent(row, nowMs);
      if (!('skip' in p)) plans.push(p.plan);
    }
    const evKey = (p: LabEventPlan) => ({ id: p.row.id, start: p.startMs, cmc: p.row.cmcId });
    plans.sort((a, b) => byStartThenId(evKey(a), evKey(b)));
    const prior = Opt.priorCounts(plans.map(evKey));
    const planById = new Map(plans.map((p) => [p.row.id, p]));

    // Each contract's last closed candle the engine used: an OPEN trade's mark is that minute's end.
    const lastMinute = new Map<string, number>();
    for (const item of basis.items)
      for (const r of item.result.rows) {
        const p = planById.get(r.trade.id);
        if (!p || r.trade.status !== 'OPEN') continue;
        const m = r.trade.tX - MINUTE_MS;
        lastMinute.set(p.contract, Math.max(lastMinute.get(p.contract) ?? -Infinity, m));
      }

    const contracts: LabLookAheadCheck['contracts'] = [];
    const problems: string[] = [];
    // Per strategy: event id → its trade without the minute (null: none), and the earliest minute.
    const cuts = strategies.map(() => new Map<string, SimTrade | null>());
    const earliest = strategies.map(() => Infinity);
    for (const [contract, minuteMs] of [...lastMinute].sort((a, b) => a[0].localeCompare(b[0]))) {
      const holders = plans.filter(
        (p) => p.contract === contract && p.firstMs <= minuteMs && minuteMs < p.untilMs,
      );
      const bars = await this.forward.loadBars(
        holders.map((p) => ({ contract, fromMs: p.firstMs, toMs: p.untilMs })),
      );
      const trades: LabLookAheadTrade[] = [];
      holders.forEach((p, j) => {
        const all = bars[j]!;
        const fullEv = toLabEvent(p, buildCandles(all, p.firstMs, p.untilMs).path);
        const cutEv = toLabEvent(
          p,
          buildCandles(
            all.filter((b) => b.ms !== minuteMs),
            p.firstMs,
            p.untilMs,
          ).path,
        );
        strategies.forEach((s, si) => {
          const one = (ev: typeof fullEv): SimTrade | null =>
            (Opt.evaluate(s.rule, [ev], { prior }, s.assumptions, { futSrc: 'candles' }, 0)
              .trades[0] as SimTrade | undefined) ?? null;
          const full = one(fullEv);
          const cut = one(cutEv);
          if (!full && !cut) return;
          const worker =
            basis.items[si]!.result.rows.find((r) => r.trade.id === p.row.id)?.trade ?? null;
          const t: LabLookAheadTrade = {
            strategy: s.key,
            eventId: p.row.id,
            symbol: p.row.symbol,
            full: tradeBrief(full),
            cut: tradeBrief(cut),
            workerEqual: sameAsWorker(full, worker),
            problem: lookAheadProblem(full, cut, minuteMs),
          };
          trades.push(t);
          if (t.problem) problems.push(`${s.key} ${p.row.symbol} ${p.row.id}: ${t.problem}`);
          if (!t.workerEqual)
            problems.push(`${s.key} ${p.row.symbol} ${p.row.id}: not the worker's result`);
          cuts[si]!.set(p.row.id, cut);
          earliest[si] = Math.min(earliest[si]!, minuteMs);
        });
      });
      contracts.push({ contract, minute: iso(minuteMs), events: holders.length, trades });
    }

    // Each account again with those trades: its positions closed before the earliest minute are the same.
    const accounts: LabLookAheadCheck['accounts'] = [];
    strategies.forEach((s, si) => {
      const changed = cuts[si]!;
      if (!changed.size) return;
      const by = earliest[si]!;
      const whole = basis.items[si]!.result.rows.map((r) => r.trade);
      const without = whole.flatMap((t): Array<LabTrade | SimTrade> => {
        if (!changed.has(t.id)) return [t];
        const c = changed.get(t.id);
        return c ? [c] : [];
      });
      const closedBy = (list: ReadonlyArray<LabTrade | SimTrade>) =>
        Opt.account(Opt.packTrades(list as unknown as SimTrade[]), {
          capital: LAB_CAPITAL_USDT,
          marginAmt: s.rule.margin,
          maxOpen: s.rule.maxOpen,
        })
          // Strictly before: a time exit stamped at the minute's start is that minute's own
          // (`lookAheadProblem` checks each exit stamped there).
          .positions.filter((p) => !p.unreal && p.x < by)
          .map((p) => [p.tr.id, p.m, p.pnl].join('|'))
          .sort();
      const before = closedBy(whole);
      const after = closedBy(without);
      const same = JSON.stringify(before) === JSON.stringify(after);
      accounts.push({
        key: s.key,
        by: iso(by),
        positions: before.length,
        problem: same ? null : 'positions closed before the minute changed',
      });
      if (!same) problems.push(`${s.key}: positions closed before ${iso(by)} changed`);
    });

    const tested = lastMinute.size > 0;
    return { passed: tested && !problems.length, tested, contracts, accounts, problems };
  }

  private async record(r: LabCheckReport, text: string): Promise<string> {
    const summary = {
      testSim: { passes: r.testSim.passes, fails: r.testSim.fails, failures: r.testSim.failures },
      golden: r.golden.report
        ? {
            at: r.golden.report.at,
            storedBy: r.golden.report.storedBy,
            ids: r.golden.report.ids,
            usable: r.golden.report.usable,
            strategies: r.golden.report.strategies.map((s) => ({
              key: s.key,
              hash: s.hash,
              compared: s.comparison.compared,
              equal: s.comparison.equal,
              differ: s.comparison.differ.length,
              missing: s.comparison.missing.length,
              extra: s.comparison.extra.length,
              totals: s.totals.mine,
              golden: s.totals.golden,
              perEventEqual: s.perEventEqual,
            })),
          }
        : { error: r.golden.error },
      repeat: r.repeat,
      lookAhead: {
        tested: r.lookAhead.tested,
        contracts: r.lookAhead.contracts.map((c) => ({
          contract: c.contract,
          minute: c.minute,
          events: c.events,
          trades: c.trades.length,
        })),
        accounts: r.lookAhead.accounts,
        problems: r.lookAhead.problems,
      },
    };
    const rows = (await this.db.query(
      `INSERT INTO backtest_check
         (checked_at, engine_version, engine_sha256, test_sim_passed, golden_passed, repeat_passed,
          look_ahead_passed, passed, data_through, summary, report)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING id::text AS id`,
      [
        r.at,
        r.engine.version,
        r.engine.sha256,
        r.testSim.passed,
        r.golden.passed,
        r.repeat.passed,
        r.lookAhead.passed,
        r.passed,
        r.repeat.dataThrough,
        JSON.stringify(summary),
        text,
      ],
    )) as Array<{ id: string }>;
    return rows[0]!.id;
  }

  /** The latest recorded check (the tab's "Acceptance checks" line), or null before the first. */
  async latest(): Promise<LabCheckLatest | null> {
    const rows = (await this.db.query(
      `SELECT id::text AS id, checked_at, passed, engine_version, engine_sha256, test_sim_passed,
              golden_passed, repeat_passed, look_ahead_passed, data_through, summary, report
         FROM backtest_check
        ORDER BY checked_at DESC, id DESC
        LIMIT 1`,
    )) as Array<{
      id: string;
      checked_at: Date;
      passed: boolean;
      engine_version: string;
      engine_sha256: string;
      test_sim_passed: boolean;
      golden_passed: boolean;
      repeat_passed: boolean;
      look_ahead_passed: boolean;
      data_through: Date | null;
      summary: {
        testSim?: { passes?: number; fails?: number };
        lookAhead?: { tested?: boolean };
      };
      report: string;
    }>;
    const r = rows[0];
    if (!r) return null;
    return {
      id: r.id,
      at: r.checked_at.toISOString(),
      passed: r.passed,
      engineVersion: r.engine_version,
      engineSha256: r.engine_sha256,
      testSim: {
        passed: r.test_sim_passed,
        passes: r.summary.testSim?.passes ?? 0,
        fails: r.summary.testSim?.fails ?? 0,
      },
      golden: r.golden_passed,
      repeat: r.repeat_passed,
      lookAhead: r.look_ahead_passed,
      lookAheadTested: r.summary.lookAhead?.tested ?? false,
      dataThrough: r.data_through ? r.data_through.toISOString() : null,
      report: r.report,
    };
  }
}
