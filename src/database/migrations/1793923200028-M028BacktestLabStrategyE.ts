import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * M028 (docs/backtest-lab.md, docs/adr/0022-backtest-lab.md): the Lab's Strategy E add-on (2026-12-10).
 * The strategy key check of `lab_forward_strategy` also allows 'E'. No row, rule or result changes:
 * the worker stores E's paper account on its next run, from scratch, like A, B, C and S. PAPER ONLY.
 */
export class M028BacktestLabStrategyE1793923200028 implements MigrationInterface {
  name = 'M028BacktestLabStrategyE1793923200028';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE lab_forward_strategy DROP CONSTRAINT lab_forward_strategy_key`);
    await q.query(
      `ALTER TABLE lab_forward_strategy ADD CONSTRAINT lab_forward_strategy_key CHECK (strategy IN ('A', 'B', 'C', 'S', 'E'))`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    // E's stored result goes with it (its trades cascade); A, B, C and S stay as they are.
    await q.query(`DELETE FROM lab_forward_strategy WHERE strategy = 'E'`);
    await q.query(`ALTER TABLE lab_forward_strategy DROP CONSTRAINT lab_forward_strategy_key`);
    await q.query(
      `ALTER TABLE lab_forward_strategy ADD CONSTRAINT lab_forward_strategy_key CHECK (strategy IN ('A', 'B', 'C', 'S'))`,
    );
  }
}
