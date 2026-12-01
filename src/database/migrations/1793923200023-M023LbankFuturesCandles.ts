import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * M023: LBank Futures 1-minute candles of the contract's traded price (docs/lbank-spot-observation.md
 * § 13d, ADR-0017): `lbank_futures_candle` (one closed V3 `market` bar per contract and minute, shared
 * by every observation of the contract; `price_type` can only be MARKET, so mark or index bars can
 * never be mixed in; values immutable) and `lbank_futures_candle_sync` (how far each contract was
 * read). Adds tables only: no existing row, Futures result or rules version changes.
 */
export class M023LbankFuturesCandles1793923200023 implements MigrationInterface {
  name = 'M023LbankFuturesCandles1793923200023';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE lbank_futures_candle (
  contract    text NOT NULL,
  open_time   timestamptz NOT NULL,
  price_type  text NOT NULL,
  open        numeric NOT NULL,
  high        numeric NOT NULL,
  low         numeric NOT NULL,
  close       numeric NOT NULL,
  qty         numeric NOT NULL,
  amount      numeric NOT NULL,
  fetched_at  timestamptz NOT NULL,
  CONSTRAINT lbank_futures_candle_pkey PRIMARY KEY (contract, open_time),
  CONSTRAINT lbank_futures_candle_type CHECK (price_type = 'MARKET'),
  CONSTRAINT lbank_futures_candle_minute CHECK (open_time = date_trunc('minute', open_time)),
  CONSTRAINT lbank_futures_candle_values CHECK (low > 0 AND high >= low AND open >= low AND open <= high AND close >= low AND close <= high AND qty >= 0 AND amount >= 0)
)`);
    // Evidence: a stored bar's values never change (first write wins; re-reads never differed).
    await q.query(`CREATE FUNCTION lbank_futures_candle_immutable() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'lbank_futures_candle rows are immutable (% %)', OLD.contract, OLD.open_time;
END
$$`);
    await q.query(
      `CREATE TRIGGER lbank_futures_candle_immutable BEFORE UPDATE ON lbank_futures_candle FOR EACH ROW EXECUTE FUNCTION lbank_futures_candle_immutable()`,
    );
    await q.query(`CREATE TABLE lbank_futures_candle_sync (
  contract       text NOT NULL,
  from_minute    timestamptz NOT NULL,
  synced_until   timestamptz NOT NULL,
  last_fetch_at  timestamptz,
  last_stored_at timestamptz,
  requests       integer NOT NULL DEFAULT 0,
  bars           integer NOT NULL DEFAULT 0,
  last_error     text,
  last_error_at  timestamptz,
  CONSTRAINT lbank_futures_candle_sync_pkey PRIMARY KEY (contract),
  CONSTRAINT lbank_futures_candle_sync_range CHECK (synced_until >= from_minute)
)`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE lbank_futures_candle_sync`);
    await q.query(`DROP TRIGGER lbank_futures_candle_immutable ON lbank_futures_candle`);
    await q.query(`DROP FUNCTION lbank_futures_candle_immutable()`);
    await q.query(`DROP TABLE lbank_futures_candle`);
  }
}
