import {
  Check,
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryColumn,
  type Relation,
  Unique,
} from 'typeorm';

import { HasBigintId } from '../../../common/entities/bigint.js';

import { Observation } from '../../lbank-observation/entities/observation.entity.js';

/**
 * Backtest Lab paper account (M027, M030, docs/backtest-lab.md): the stored result of one strategy
 * version (its key and frozen rule hash), replaced as a whole by the worker in one transaction.
 * PAPER ONLY. Numbers are the engine's floating-point results (double precision keeps them exactly);
 * they never feed a rule, star, score, signal or observation.
 */
@Entity({ name: 'backtest_account' })
@Check('backtest_account_strategy_key', `strategy IN ('A', 'B', 'C', 'S', 'E')`)
export class BacktestAccount {
  @PrimaryColumn({ type: 'text' })
  strategy!: string;

  /** The frozen rule's hash (`backtest_strategy`); a new rule is a new hash and a new row. */
  @PrimaryColumn({ name: 'rules_hash', type: 'text' })
  rulesHash!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ name: 'frozen_at', type: 'timestamptz' })
  frozenAt!: Date;

  /** How the worker builds events and its view (LAB_FORWARD_VERSION). */
  @Column({ name: 'forward_version', type: 'text' })
  forwardVersion!: string;

  /** The engine's fingerprint (LAB_ENGINE_VERSION and the Lab files it was ported from). */
  @Column({ name: 'engine_sha256', type: 'text' })
  engineSha256!: string;

  /** Hash of the stored result: a run whose result has this hash writes nothing. */
  @Column({ name: 'result_sig', type: 'text' })
  resultSig!: string;

  @Column({ name: 'equity_usdt', type: 'double precision' })
  equityUsdt!: number;

  @Column({ name: 'net_usdt', type: 'double precision' })
  netUsdt!: number;

  @Column({ name: 'open_positions', type: 'integer' })
  openPositions!: number;

  /** Skips by reason: event (not usable), engine, rule filter, account. */
  @Column({ type: 'jsonb' })
  skips!: Record<string, unknown>;

  /** The view the endpoint serves for this strategy (metrics, curve, days, open positions). */
  @Column({ type: 'jsonb' })
  view!: Record<string, unknown>;

  @Column({ name: 'events_checked', type: 'integer' })
  eventsChecked!: number;

  @Column({ name: 'events_usable', type: 'integer' })
  eventsUsable!: number;

  /** End of the newest closed Futures 1-minute candle the run used. */
  @Column({ name: 'data_through', type: 'timestamptz', nullable: true })
  dataThrough!: Date | null;

  /** When this result was stored (it changed). */
  @Column({ name: 'computed_at', type: 'timestamptz' })
  computedAt!: Date;

  /** The last run that confirmed it (unchanged runs touch only this, at most once a minute). */
  @Column({ name: 'checked_at', type: 'timestamptz' })
  checkedAt!: Date;
}

/**
 * One trade of a strategy's rule (PROMPT § 4): an entered trade, taken by the continuous paper
 * account or skipped by it (MAX_OPEN, SAME_COIN, NO_MARGIN). Replaced with its strategy row.
 */
@Entity({ name: 'backtest_trade' })
@Unique('ux_backtest_trade_event', ['strategy', 'rulesHash', 'observationId'])
@Index('ix_backtest_trade_observation', ['observationId'])
@Check('backtest_trade_side', `side IN ('long', 'short')`)
@Check('backtest_trade_phase', `phase IN ('backtest', 'forward')`)
@Check('backtest_trade_status', `status IN ('OPEN', 'CLOSED')`)
@Check(
  'backtest_trade_taken',
  `(taken AND skip_reason IS NULL AND margin_usdt IS NOT NULL AND result_usdt IS NOT NULL)
   OR (NOT taken AND skip_reason IN ('MAX_OPEN', 'SAME_COIN', 'NO_MARGIN') AND margin_usdt IS NULL AND result_usdt IS NULL)`,
)
@Check(
  'backtest_trade_exit',
  `(status = 'CLOSED' AND exit_at IS NOT NULL AND exit_price IS NOT NULL AND mark_at IS NULL)
   OR (status = 'OPEN' AND exit_at IS NULL AND exit_price IS NULL)`,
)
export class BacktestTrade extends HasBigintId {
  @Column({ type: 'text' })
  strategy!: string;

  @Column({ name: 'rules_hash', type: 'text' })
  rulesHash!: string;

  @ManyToOne(() => BacktestAccount, { onDelete: 'CASCADE' })
  @JoinColumn([
    { name: 'strategy', referencedColumnName: 'strategy' },
    { name: 'rules_hash', referencedColumnName: 'rulesHash' },
  ])
  strategyRow?: Relation<BacktestAccount>;

  /** The LBank observation (the Lab's event id). */
  @Column({ name: 'observation_id', type: 'uuid' })
  observationId!: string;

  @ManyToOne(() => Observation, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'observation_id' })
  observation?: Relation<Observation>;

  @Column({ type: 'text' })
  symbol!: string;

  @Column({ name: 'cmc_id', type: 'integer' })
  cmcId!: number;

  @Column({ type: 'smallint' })
  stars!: number;

  @Column({ type: 'text' })
  side!: 'long' | 'short';

  /** backtest: the event started at or before frozenAt; forward: after (display only). */
  @Column({ type: 'text' })
  phase!: 'backtest' | 'forward';

  @Column({ name: 'event_start', type: 'timestamptz' })
  eventStart!: Date;

  @Column({ name: 'entry_at', type: 'timestamptz' })
  entryAt!: Date;

  @Column({ name: 'entry_price', type: 'double precision' })
  entryPrice!: number;

  @Column({ name: 'exit_at', type: 'timestamptz', nullable: true })
  exitAt!: Date | null;

  /** Fill price of the last exit (before slippage and fees, which are in ret_pct). */
  @Column({ name: 'exit_price', type: 'double precision', nullable: true })
  exitPrice!: number | null;

  /** OPEN: the end and close of the last closed candle the engine used (the mark). */
  @Column({ name: 'mark_at', type: 'timestamptz', nullable: true })
  markAt!: Date | null;

  @Column({ name: 'mark_price', type: 'double precision', nullable: true })
  markPrice!: number | null;

  /** The engine's t.reason: TP, SL, TRAIL, BE, TIME, LIQ, WINDOW_END, or OPEN. */
  @Column({ type: 'text' })
  reason!: string;

  @Column({ type: 'text' })
  status!: 'OPEN' | 'CLOSED';

  /** Result on margin after the assumed costs, % (OPEN: at the mark). */
  @Column({ name: 'ret_pct', type: 'double precision' })
  retPct!: number;

  @Column({ name: 'worst_case', type: 'boolean' })
  worstCase!: boolean;

  @Column({ type: 'boolean' })
  liquidated!: boolean;

  @Column({ type: 'boolean' })
  taken!: boolean;

  @Column({ name: 'skip_reason', type: 'text', nullable: true })
  skipReason!: 'MAX_OPEN' | 'SAME_COIN' | 'NO_MARGIN' | null;

  @Column({ name: 'margin_usdt', type: 'double precision', nullable: true })
  marginUsdt!: number | null;

  /** Taken only: margin × ret_pct (OPEN: unrealized). */
  @Column({ name: 'result_usdt', type: 'double precision', nullable: true })
  resultUsdt!: number | null;

  /** Longest run of minutes without a candle while the trade was open (> 30: data gap). */
  @Column({ name: 'gap_minutes', type: 'integer' })
  gapMinutes!: number;

  /** Minutes of that span with no stored candle at all (the rest had no trades). */
  @Column({ name: 'missing_minutes', type: 'integer' })
  missingMinutes!: number;

  /** Legs, targets, stop now, liquidation price, excursions (display only). */
  @Column({ type: 'jsonb' })
  detail!: Record<string, unknown>;
}

/**
 * The Lab's frozen strategies (M029, M030, PROMPT § 1.1–1.2), exactly as delivered, seeded from the
 * code (`strategies.ts`); the app reads them from here. Read-only (trigger): a changed rule is a new
 * row with a new hash.
 */
@Entity({ name: 'backtest_strategy' })
@Check('backtest_strategy_key', `id IN ('A', 'B', 'C', 'S', 'E')`)
export class BacktestStrategy {
  @PrimaryColumn({ type: 'text' })
  id!: string;

  @PrimaryColumn({ type: 'text' })
  hash!: string;

  @Column({ type: 'text' })
  label!: string;

  @Column({ name: 'frozen_at', type: 'timestamptz' })
  frozenAt!: Date;

  @Column({ type: 'text' })
  text!: string;

  @Column({ type: 'json' })
  rule!: Record<string, unknown>;

  @Column({ type: 'json' })
  account!: Record<string, unknown>;

  @Column({ type: 'json' })
  assumptions!: Record<string, unknown>;

  @Column({ name: 'source_file', type: 'text' })
  sourceFile!: string;

  @Column({ name: 'stored_at', type: 'timestamptz', default: () => 'now()' })
  storedAt!: Date;
}

/**
 * One run of `lab:check` (M031, docs/backtest-lab.md § 8): the acceptance checks of PROMPT § 7.1–7.4
 * on this app's engine and data, with the report as printed. Insert-only (trigger); the tab shows the
 * latest. PAPER ONLY.
 */
@Entity({ name: 'backtest_check' })
@Index('ix_backtest_check_checked_at', ['checkedAt'])
@Check(
  'backtest_check_passed',
  `passed = (test_sim_passed AND golden_passed AND repeat_passed AND look_ahead_passed)`,
)
export class BacktestCheck extends HasBigintId {
  @Column({ name: 'checked_at', type: 'timestamptz' })
  checkedAt!: Date;

  @Column({ name: 'engine_version', type: 'text' })
  engineVersion!: string;

  /** The engine's fingerprint (`LAB_ENGINE_FINGERPRINT`) the checks ran on. */
  @Column({ name: 'engine_sha256', type: 'text' })
  engineSha256!: string;

  /** PROMPT § 7.1: the Lab's test_sim, "passes 64 fails 0". */
  @Column({ name: 'test_sim_passed', type: 'boolean' })
  testSimPassed!: boolean;

  /** PROMPT § 7.2: the golden files row by row and their totals. */
  @Column({ name: 'golden_passed', type: 'boolean' })
  goldenPassed!: boolean;

  /** PROMPT § 7.3: two runs in a row give identical results. */
  @Column({ name: 'repeat_passed', type: 'boolean' })
  repeatPassed!: boolean;

  /** PROMPT § 7.4: without an OPEN trade's last closed candle only that minute changes. */
  @Column({ name: 'look_ahead_passed', type: 'boolean' })
  lookAheadPassed!: boolean;

  @Column({ type: 'boolean' })
  passed!: boolean;

  /** The newest candle minute of the live data the repeat and look-ahead checks used. */
  @Column({ name: 'data_through', type: 'timestamptz', nullable: true })
  dataThrough!: Date | null;

  /** The numbers of each check (counts, signatures, tested trades). */
  @Column({ type: 'jsonb' })
  summary!: Record<string, unknown>;

  /** The report as `lab:check` printed it. */
  @Column({ type: 'text' })
  report!: string;
}

export const BACKTEST_ENTITIES = [BacktestAccount, BacktestTrade, BacktestStrategy, BacktestCheck];
