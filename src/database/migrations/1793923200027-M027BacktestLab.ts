import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * M027 (docs/backtest-lab.md, docs/adr/0022-backtest-lab.md): the Backtest Lab forward paper test.
 * Adds two tables only: no existing row, column, rule or result changes. PAPER ONLY.
 *
 *  - `lab_forward_strategy`: per strategy version (key + frozen rule hash) the worker's stored result
 *    (equity, net, open positions, skips, the served view, data-through, computed / checked times).
 *  - `lab_forward_trade`: every trade of the rule, taken by the continuous paper account or skipped
 *    by it (MAX_OPEN / SAME_COIN / NO_MARGIN), with its phase (backtest / forward, display only).
 *
 * Both are derived: the worker replaces a strategy's rows in one transaction from a from-scratch
 * result. The numbers are the Lab engine's floats (double precision keeps them exactly).
 */
export class M027BacktestLab1793923200027 implements MigrationInterface {
  name = 'M027BacktestLab1793923200027';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE lab_forward_strategy (
  strategy        text NOT NULL,
  rules_hash      text NOT NULL,
  name            text NOT NULL,
  frozen_at       timestamptz NOT NULL,
  forward_version text NOT NULL,
  engine_sha256   text NOT NULL,
  result_sig      text NOT NULL,
  equity_usdt     double precision NOT NULL,
  net_usdt        double precision NOT NULL,
  open_positions  integer NOT NULL,
  skips           jsonb NOT NULL,
  view            jsonb NOT NULL,
  events_checked  integer NOT NULL,
  events_usable   integer NOT NULL,
  data_through    timestamptz,
  computed_at     timestamptz NOT NULL,
  checked_at      timestamptz NOT NULL,
  CONSTRAINT lab_forward_strategy_pkey PRIMARY KEY (strategy, rules_hash),
  CONSTRAINT lab_forward_strategy_key CHECK (strategy IN ('A', 'B', 'C', 'S'))
)`);

    await q.query(`CREATE TABLE lab_forward_trade (
  id              bigint GENERATED ALWAYS AS IDENTITY,
  strategy        text NOT NULL,
  rules_hash      text NOT NULL,
  observation_id  uuid NOT NULL,
  symbol          text NOT NULL,
  cmc_id          integer NOT NULL,
  stars           smallint NOT NULL,
  side            text NOT NULL,
  phase           text NOT NULL,
  event_start     timestamptz NOT NULL,
  entry_at        timestamptz NOT NULL,
  entry_price     double precision NOT NULL,
  exit_at         timestamptz,
  exit_price      double precision,
  mark_at         timestamptz,
  mark_price      double precision,
  reason          text NOT NULL,
  status          text NOT NULL,
  ret_pct         double precision NOT NULL,
  worst_case      boolean NOT NULL,
  liquidated      boolean NOT NULL,
  taken           boolean NOT NULL,
  skip_reason     text,
  margin_usdt     double precision,
  result_usdt     double precision,
  gap_minutes     integer NOT NULL,
  missing_minutes integer NOT NULL,
  detail          jsonb NOT NULL,
  CONSTRAINT lab_forward_trade_pkey PRIMARY KEY (id),
  CONSTRAINT ux_lab_forward_trade_event UNIQUE (strategy, rules_hash, observation_id),
  CONSTRAINT lab_forward_trade_strategy_rules_hash_fkey FOREIGN KEY (strategy, rules_hash)
    REFERENCES lab_forward_strategy (strategy, rules_hash) ON DELETE CASCADE,
  CONSTRAINT lab_forward_trade_observation_id_fkey FOREIGN KEY (observation_id)
    REFERENCES lbank_observation (id) ON DELETE CASCADE,
  CONSTRAINT lab_forward_trade_side CHECK (side IN ('long', 'short')),
  CONSTRAINT lab_forward_trade_phase CHECK (phase IN ('backtest', 'forward')),
  CONSTRAINT lab_forward_trade_status CHECK (status IN ('OPEN', 'CLOSED')),
  CONSTRAINT lab_forward_trade_taken CHECK (
    (taken AND skip_reason IS NULL AND margin_usdt IS NOT NULL AND result_usdt IS NOT NULL)
    OR (NOT taken AND skip_reason IN ('MAX_OPEN', 'SAME_COIN', 'NO_MARGIN') AND margin_usdt IS NULL AND result_usdt IS NULL)),
  CONSTRAINT lab_forward_trade_exit CHECK (
    (status = 'CLOSED' AND exit_at IS NOT NULL AND exit_price IS NOT NULL AND mark_at IS NULL)
    OR (status = 'OPEN' AND exit_at IS NULL AND exit_price IS NULL))
)`);
    await q.query(
      `CREATE INDEX ix_lab_forward_trade_observation ON lab_forward_trade (observation_id)`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE lab_forward_trade`);
    await q.query(`DROP TABLE lab_forward_strategy`);
  }
}
