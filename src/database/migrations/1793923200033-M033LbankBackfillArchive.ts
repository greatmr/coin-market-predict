import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * M033 (docs/lbank-backfill.md § 2, ADR-0023 addendum): the backfill's 1-minute candles kept as one
 * gzip of the canonical CSV per pair / contract and UTC day, with its SHA-256 (as the live
 * `lbank_spot_candle_archive`), about 12× smaller than rows. A series' raw rows are archived and
 * deleted once its download is done. Archives are immutable: never updated or deleted.
 */
export class M033LbankBackfillArchive1793923200033 implements MigrationInterface {
  name = 'M033LbankBackfillArchive1793923200033';

  public async up(q: QueryRunner): Promise<void> {
    for (const [table, key] of [
      ['lbank_bf_spot_candle_archive', 'pair_symbol'],
      ['lbank_bf_futures_candle_archive', 'contract'],
    ] as const) {
      await q.query(`CREATE TABLE ${table} (
  ${key.padEnd(14)} text NOT NULL,
  utc_date       date NOT NULL,
  first_minute   timestamptz NOT NULL,
  last_minute    timestamptz NOT NULL,
  bars           integer NOT NULL,
  traded_bars    integer NOT NULL,
  encoding       text NOT NULL,
  content        bytea NOT NULL,
  content_sha256 text NOT NULL,
  raw_bytes      integer NOT NULL,
  archived_at    timestamptz NOT NULL,
  CONSTRAINT ${table}_pkey PRIMARY KEY (${key}, utc_date),
  CONSTRAINT ${table}_span CHECK (first_minute <= last_minute AND bars > 0 AND traded_bars >= 0 AND traded_bars <= bars)
)`);
      await q.query(`CREATE FUNCTION ${table}_immutable() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '${table}: a stored archive is immutable' USING ERRCODE = 'check_violation';
END
$$`);
      await q.query(
        `CREATE TRIGGER ${table}_immutable BEFORE UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION ${table}_immutable()`,
      );
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    for (const table of ['lbank_bf_spot_candle_archive', 'lbank_bf_futures_candle_archive']) {
      await q.query(`DROP TABLE ${table}`);
      await q.query(`DROP FUNCTION ${table}_immutable()`);
    }
  }
}
