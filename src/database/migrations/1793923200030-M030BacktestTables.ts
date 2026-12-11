import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * M030 (docs/backtest-lab.md § 12, docs/adr/0022-backtest-lab.md addendum 2026-12-11): the Backtest Lab
 * becomes part of this app's own flow. PAPER ONLY.
 *
 *  - The Lab tables get their own `backtest_*` names (with their constraints, index, triggers,
 *    function and identity sequence): `lab_strategy` → `backtest_strategy`, `lab_forward_strategy` →
 *    `backtest_account`, `lab_forward_trade` → `backtest_trade`. No row or column changes.
 *  - `lab_golden` goes: the golden files are the answer key of the engine check (PROMPT § 7.2), kept
 *    byte for byte with the code as test fixtures; nothing in the app reads them.
 *  - E's stored account under the hash the Lab corrected on 2026-12-11 goes (its trades cascade): the
 *    same rule as E under its corrected hash, a derived result the worker never reads, and PROMPT
 *    § 1.1 says the old value must not appear anywhere. The worker recomputes E from scratch.
 */
export class M030BacktestTables1793923200030 implements MigrationInterface {
  name = 'M030BacktestTables1793923200030';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE lab_strategy RENAME TO backtest_strategy`);
    await q.query(
      `ALTER TABLE backtest_strategy RENAME CONSTRAINT lab_strategy_pkey TO backtest_strategy_pkey`,
    );
    await q.query(
      `ALTER TABLE backtest_strategy RENAME CONSTRAINT lab_strategy_key TO backtest_strategy_key`,
    );
    await q.query(
      `ALTER TRIGGER lab_strategy_read_only ON backtest_strategy RENAME TO backtest_strategy_read_only`,
    );
    await q.query(`DROP TABLE lab_golden`);
    await q.query(`ALTER FUNCTION lab_read_only() RENAME TO backtest_read_only`);

    await q.query(`ALTER TABLE lab_forward_strategy RENAME TO backtest_account`);
    await q.query(
      `ALTER TABLE backtest_account RENAME CONSTRAINT lab_forward_strategy_pkey TO backtest_account_pkey`,
    );
    await q.query(
      `ALTER TABLE backtest_account RENAME CONSTRAINT lab_forward_strategy_key TO backtest_account_strategy_key`,
    );

    await q.query(`ALTER TABLE lab_forward_trade RENAME TO backtest_trade`);
    await q.query(`ALTER SEQUENCE lab_forward_trade_id_seq RENAME TO backtest_trade_id_seq`);
    for (const [from, to] of [
      ['lab_forward_trade_pkey', 'backtest_trade_pkey'],
      ['ux_lab_forward_trade_event', 'ux_backtest_trade_event'],
      ['lab_forward_trade_strategy_rules_hash_fkey', 'backtest_trade_strategy_rules_hash_fkey'],
      ['lab_forward_trade_observation_id_fkey', 'backtest_trade_observation_id_fkey'],
      ['lab_forward_trade_side', 'backtest_trade_side'],
      ['lab_forward_trade_phase', 'backtest_trade_phase'],
      ['lab_forward_trade_status', 'backtest_trade_status'],
      ['lab_forward_trade_taken', 'backtest_trade_taken'],
      ['lab_forward_trade_exit', 'backtest_trade_exit'],
    ])
      await q.query(`ALTER TABLE backtest_trade RENAME CONSTRAINT ${from} TO ${to}`);
    await q.query(
      `ALTER INDEX ix_lab_forward_trade_observation RENAME TO ix_backtest_trade_observation`,
    );

    await q.query(`DELETE FROM backtest_account WHERE strategy = 'E' AND rules_hash <> '2b8e0e07'`);
  }

  public async down(q: QueryRunner): Promise<void> {
    // The deleted E rows are not restored: the worker never read them.
    await q.query(
      `ALTER INDEX ix_backtest_trade_observation RENAME TO ix_lab_forward_trade_observation`,
    );
    for (const [from, to] of [
      ['lab_forward_trade_pkey', 'backtest_trade_pkey'],
      ['ux_lab_forward_trade_event', 'ux_backtest_trade_event'],
      ['lab_forward_trade_strategy_rules_hash_fkey', 'backtest_trade_strategy_rules_hash_fkey'],
      ['lab_forward_trade_observation_id_fkey', 'backtest_trade_observation_id_fkey'],
      ['lab_forward_trade_side', 'backtest_trade_side'],
      ['lab_forward_trade_phase', 'backtest_trade_phase'],
      ['lab_forward_trade_status', 'backtest_trade_status'],
      ['lab_forward_trade_taken', 'backtest_trade_taken'],
      ['lab_forward_trade_exit', 'backtest_trade_exit'],
    ])
      await q.query(`ALTER TABLE backtest_trade RENAME CONSTRAINT ${to} TO ${from}`);
    await q.query(`ALTER SEQUENCE backtest_trade_id_seq RENAME TO lab_forward_trade_id_seq`);
    await q.query(`ALTER TABLE backtest_trade RENAME TO lab_forward_trade`);

    await q.query(
      `ALTER TABLE backtest_account RENAME CONSTRAINT backtest_account_strategy_key TO lab_forward_strategy_key`,
    );
    await q.query(
      `ALTER TABLE backtest_account RENAME CONSTRAINT backtest_account_pkey TO lab_forward_strategy_pkey`,
    );
    await q.query(`ALTER TABLE backtest_account RENAME TO lab_forward_strategy`);

    await q.query(`ALTER FUNCTION backtest_read_only() RENAME TO lab_read_only`);
    await q.query(`CREATE TABLE lab_golden (
  file      text NOT NULL,
  sha256    text NOT NULL,
  content   text NOT NULL,
  stored_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT lab_golden_pkey PRIMARY KEY (file, sha256)
)`);
    await q.query(
      `CREATE TRIGGER lab_golden_read_only BEFORE UPDATE OR DELETE ON lab_golden FOR EACH ROW EXECUTE FUNCTION lab_read_only()`,
    );
    await q.query(
      `ALTER TRIGGER backtest_strategy_read_only ON backtest_strategy RENAME TO lab_strategy_read_only`,
    );
    await q.query(
      `ALTER TABLE backtest_strategy RENAME CONSTRAINT backtest_strategy_key TO lab_strategy_key`,
    );
    await q.query(
      `ALTER TABLE backtest_strategy RENAME CONSTRAINT backtest_strategy_pkey TO lab_strategy_pkey`,
    );
    await q.query(`ALTER TABLE backtest_strategy RENAME TO lab_strategy`);
  }
}
