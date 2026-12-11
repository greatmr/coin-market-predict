import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * M031 (docs/backtest-lab.md § 8, the Lab's check of 2026-12-11, point 2): `backtest_check`, one row
 * per run of `lab:check`, the acceptance checks of PROMPT § 7.1–7.4 on this app's engine and data:
 * which passed, on which engine, the numbers and the report as printed. The tab shows the latest.
 * Insert-only (the Lab tables' read-only trigger). PAPER ONLY; never a rule, signal or observation
 * input.
 */
export class M031BacktestCheck1793923200031 implements MigrationInterface {
  name = 'M031BacktestCheck1793923200031';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE backtest_check (
  id                 bigint GENERATED ALWAYS AS IDENTITY,
  checked_at         timestamptz NOT NULL,
  engine_version     text NOT NULL,
  engine_sha256      text NOT NULL,
  test_sim_passed    boolean NOT NULL,
  golden_passed      boolean NOT NULL,
  repeat_passed      boolean NOT NULL,
  look_ahead_passed  boolean NOT NULL,
  passed             boolean NOT NULL,
  data_through       timestamptz,
  summary            jsonb NOT NULL,
  report             text NOT NULL,
  CONSTRAINT backtest_check_pkey PRIMARY KEY (id),
  CONSTRAINT backtest_check_passed
    CHECK (passed = (test_sim_passed AND golden_passed AND repeat_passed AND look_ahead_passed))
)`);
    await q.query(`CREATE INDEX ix_backtest_check_checked_at ON backtest_check (checked_at)`);
    await q.query(
      `CREATE TRIGGER backtest_check_read_only BEFORE UPDATE OR DELETE ON backtest_check FOR EACH ROW EXECUTE FUNCTION backtest_read_only()`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE backtest_check`);
  }
}
