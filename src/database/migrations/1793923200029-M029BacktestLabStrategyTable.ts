import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * M029 (docs/backtest-lab.md, docs/adr/0022-backtest-lab.md, the Lab's PROMPT_EN.txt of 2026-12-11):
 * the Lab's critical data in this database. Adds two insert-only tables; no existing row changes.
 * PAPER ONLY.
 *
 *  - `lab_strategy` (PROMPT § 1.1–1.2): one row per frozen strategy version, exactly as the Lab
 *    delivered it (`json` keeps its text), with its cost assumptions and account. The app reads the
 *    strategies from here. A changed rule is a new row with a new hash; rows are never edited.
 *  - `lab_golden` (PROMPT § 1.3): the reference files of the acceptance check, so it can be re-run
 *    from the database at any time.
 *
 * Both are filled by the app from the pinned vendored files (insert-only, ON CONFLICT DO NOTHING).
 */
export class M029BacktestLabStrategyTable1793923200029 implements MigrationInterface {
  name = 'M029BacktestLabStrategyTable1793923200029';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE lab_strategy (
  id          text NOT NULL,
  hash        text NOT NULL,
  label       text NOT NULL,
  frozen_at   timestamptz NOT NULL,
  text        text NOT NULL,
  rule        json NOT NULL,
  account     json NOT NULL,
  assumptions json NOT NULL,
  source_file text NOT NULL,
  stored_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT lab_strategy_pkey PRIMARY KEY (id, hash),
  CONSTRAINT lab_strategy_key CHECK (id IN ('A', 'B', 'C', 'S', 'E'))
)`);
    await q.query(`CREATE TABLE lab_golden (
  file      text NOT NULL,
  sha256    text NOT NULL,
  content   text NOT NULL,
  stored_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT lab_golden_pkey PRIMARY KEY (file, sha256)
)`);
    await q.query(`CREATE FUNCTION lab_read_only() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% rows are read-only (Backtest Lab: a new version is a new row)', TG_TABLE_NAME;
END $$`);
    await q.query(
      `CREATE TRIGGER lab_strategy_read_only BEFORE UPDATE OR DELETE ON lab_strategy FOR EACH ROW EXECUTE FUNCTION lab_read_only()`,
    );
    await q.query(
      `CREATE TRIGGER lab_golden_read_only BEFORE UPDATE OR DELETE ON lab_golden FOR EACH ROW EXECUTE FUNCTION lab_read_only()`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE lab_golden`);
    await q.query(`DROP TABLE lab_strategy`);
    await q.query(`DROP FUNCTION lab_read_only()`);
  }
}
