import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * M026 (docs/market-context.md, docs/adr/0020-market-context.md): the BTC / ETH market context.
 * Adds tables, functions and triggers only: no existing row, column, rule or result changes.
 *
 *  - `market_context_fetch`: every CMC history request (purpose, route, parameters, response hash,
 *    error), the provenance of the rows and the job's success / error record.
 *  - `market_context_row`: CMC hourly (`1h`) and daily (`1d`) rows of BTC and ETH, insert-only. A
 *    period's first stored row is revision 1; a later different value is a new revision with
 *    `revised_at` (never an overwrite). `source` = live when first stored within one interval of the
 *    period's close, else backfill; decided at insert.
 *  - `market_context_params`: the event parameter versions (immutable).
 *  - `market_context_event`: VOLUME_HIGH / PRICE_DROP / PRICE_PUMP per hour, stored once with the
 *    numbers known when computed (insert-only); `market_context_eval`: the hours evaluated per version.
 *  - `market_context_signal`: per LBank observation, the BTC / ETH listing snapshots stored at or
 *    before its signal time.
 *  - A guard: hourly listing snapshots of the BTC / ETH benchmarks can no longer be deleted.
 *
 * `xid` (the writing transaction) on rows and events serves the research delta's snapshot cursor.
 */
export class M026MarketContext1793923200026 implements MigrationInterface {
  name = 'M026MarketContext1793923200026';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE market_context_fetch (
  id              bigint GENERATED ALWAYS AS IDENTITY,
  provider_id     text NOT NULL,
  symbol          text NOT NULL,
  granularity     text NOT NULL,
  purpose         text NOT NULL,
  endpoint        text NOT NULL,
  params          jsonb NOT NULL,
  response_sha256 text,
  requested_at    timestamptz NOT NULL,
  retrieved_at    timestamptz,
  rows_returned   integer NOT NULL,
  rows_inserted   integer NOT NULL,
  revisions       integer NOT NULL,
  error           text,
  CONSTRAINT market_context_fetch_pkey PRIMARY KEY (id),
  CONSTRAINT market_context_fetch_symbol CHECK (symbol IN ('BTC', 'ETH')),
  CONSTRAINT market_context_fetch_granularity CHECK (granularity IN ('1h', '1d')),
  CONSTRAINT market_context_fetch_purpose CHECK (purpose IN ('latest', 'backfill'))
)`);
    await q.query(
      `CREATE INDEX ix_market_context_fetch_series ON market_context_fetch (provider_id, symbol, granularity, requested_at)`,
    );

    await q.query(`CREATE TABLE market_context_row (
  id                 bigint GENERATED ALWAYS AS IDENTITY,
  provider_id        text NOT NULL,
  symbol             text NOT NULL,
  granularity        text NOT NULL,
  period_start       timestamptz NOT NULL,
  period_end         timestamptz NOT NULL,
  revision           smallint NOT NULL,
  source             text NOT NULL,
  open               numeric,
  high               numeric,
  low                numeric,
  close              numeric,
  volume_24h         numeric,
  market_cap         numeric,
  circulating_supply numeric,
  source_timestamp   timestamptz,
  observed_at        timestamptz NOT NULL,
  revised_at         timestamptz,
  fetch_id           bigint NOT NULL,
  xid                bigint NOT NULL,
  CONSTRAINT market_context_row_pkey PRIMARY KEY (id),
  CONSTRAINT ux_market_context_row_period UNIQUE (provider_id, symbol, granularity, period_start, revision),
  CONSTRAINT market_context_row_symbol CHECK (symbol IN ('BTC', 'ETH')),
  CONSTRAINT market_context_row_granularity CHECK (granularity IN ('1h', '1d')),
  CONSTRAINT market_context_row_source CHECK (source IN ('live', 'backfill')),
  CONSTRAINT market_context_row_revision CHECK (revision >= 1 AND (revision = 1) = (revised_at IS NULL) AND (revision = 1 OR source = 'backfill')),
  CONSTRAINT market_context_row_period CHECK (period_end > period_start),
  CONSTRAINT market_context_row_fetch_id_fkey FOREIGN KEY (fetch_id) REFERENCES market_context_fetch (id) ON DELETE RESTRICT
)`);
    await q.query(`CREATE INDEX ix_market_context_row_xid ON market_context_row (xid)`);
    await q.query(`CREATE INDEX ix_market_context_row_fetch ON market_context_row (fetch_id)`);
    await q.query(`CREATE FUNCTION market_context_immutable() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% rows are insert-only', TG_TABLE_NAME;
END
$$`);
    await q.query(
      `CREATE TRIGGER market_context_row_immutable BEFORE UPDATE OR DELETE ON market_context_row FOR EACH ROW EXECUTE FUNCTION market_context_immutable()`,
    );

    await q.query(`CREATE TABLE market_context_params (
  version    text NOT NULL,
  params     jsonb NOT NULL,
  created_at timestamptz NOT NULL,
  CONSTRAINT market_context_params_pkey PRIMARY KEY (version)
)`);
    await q.query(
      `CREATE TRIGGER market_context_params_immutable BEFORE UPDATE OR DELETE ON market_context_params FOR EACH ROW EXECUTE FUNCTION market_context_immutable()`,
    );

    await q.query(`CREATE TABLE market_context_event (
  id             bigint GENERATED ALWAYS AS IDENTITY,
  provider_id    text NOT NULL,
  symbol         text NOT NULL,
  params_version text NOT NULL,
  type           text NOT NULL,
  period_start   timestamptz NOT NULL,
  row_id         bigint NOT NULL,
  source         text NOT NULL,
  first_seen_at  timestamptz NOT NULL,
  price          numeric,
  volume_24h     numeric,
  market_cap     numeric,
  ratio          numeric,
  change_1h      numeric,
  change_6h      numeric,
  change_24h     numeric,
  windows        jsonb NOT NULL,
  hits           jsonb NOT NULL,
  xid            bigint NOT NULL,
  CONSTRAINT market_context_event_pkey PRIMARY KEY (id),
  CONSTRAINT ux_market_context_event_hour UNIQUE (provider_id, symbol, params_version, type, period_start),
  CONSTRAINT market_context_event_symbol CHECK (symbol IN ('BTC', 'ETH')),
  CONSTRAINT market_context_event_type CHECK (type IN ('VOLUME_HIGH', 'PRICE_DROP', 'PRICE_PUMP')),
  CONSTRAINT market_context_event_source CHECK (source IN ('live', 'backfill')),
  CONSTRAINT market_context_event_params_version_fkey FOREIGN KEY (params_version) REFERENCES market_context_params (version) ON DELETE RESTRICT,
  CONSTRAINT market_context_event_row_id_fkey FOREIGN KEY (row_id) REFERENCES market_context_row (id) ON DELETE RESTRICT
)`);
    await q.query(`CREATE INDEX ix_market_context_event_xid ON market_context_event (xid)`);
    await q.query(`CREATE INDEX ix_market_context_event_row ON market_context_event (row_id)`);
    await q.query(
      `CREATE TRIGGER market_context_event_immutable BEFORE UPDATE OR DELETE ON market_context_event FOR EACH ROW EXECUTE FUNCTION market_context_immutable()`,
    );

    await q.query(`CREATE TABLE market_context_eval (
  provider_id    text NOT NULL,
  symbol         text NOT NULL,
  params_version text NOT NULL,
  period_start   timestamptz NOT NULL,
  computed_at    timestamptz NOT NULL,
  CONSTRAINT market_context_eval_pkey PRIMARY KEY (provider_id, symbol, params_version, period_start),
  CONSTRAINT market_context_eval_params_version_fkey FOREIGN KEY (params_version) REFERENCES market_context_params (version) ON DELETE RESTRICT
)`);

    await q.query(`CREATE TABLE market_context_signal (
  id              bigint GENERATED ALWAYS AS IDENTITY,
  observation_id  uuid NOT NULL,
  provider_id     text NOT NULL,
  signal_at       timestamptz NOT NULL,
  btc_snapshot_id bigint,
  eth_snapshot_id bigint,
  linked_at       timestamptz NOT NULL,
  CONSTRAINT market_context_signal_pkey PRIMARY KEY (id),
  CONSTRAINT ux_market_context_signal_observation UNIQUE (observation_id),
  CONSTRAINT market_context_signal_observation_id_fkey FOREIGN KEY (observation_id) REFERENCES lbank_observation (id) ON DELETE CASCADE,
  CONSTRAINT market_context_signal_btc_snapshot_id_fkey FOREIGN KEY (btc_snapshot_id) REFERENCES market_snapshot (id) ON DELETE RESTRICT,
  CONSTRAINT market_context_signal_eth_snapshot_id_fkey FOREIGN KEY (eth_snapshot_id) REFERENCES market_snapshot (id) ON DELETE RESTRICT
)`);

    // The live BTC / ETH listing rows are the signals' "as recorded" values: keep them forever.
    await q.query(`CREATE FUNCTION market_snapshot_keep_benchmark() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM asset a WHERE a.id = OLD.asset_id AND a.is_benchmark) THEN
    RAISE EXCEPTION 'BTC / ETH benchmark snapshots are kept forever (market_snapshot %)', OLD.id;
  END IF;
  RETURN OLD;
END
$$`);
    await q.query(
      `CREATE TRIGGER market_snapshot_keep_benchmark BEFORE DELETE ON market_snapshot FOR EACH ROW EXECUTE FUNCTION market_snapshot_keep_benchmark()`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TRIGGER market_snapshot_keep_benchmark ON market_snapshot`);
    await q.query(`DROP FUNCTION market_snapshot_keep_benchmark()`);
    await q.query(`DROP TABLE market_context_signal`);
    await q.query(`DROP TABLE market_context_eval`);
    await q.query(`DROP TABLE market_context_event`);
    await q.query(`DROP TABLE market_context_params`);
    await q.query(`DROP TABLE market_context_row`);
    await q.query(`DROP TABLE market_context_fetch`);
    await q.query(`DROP FUNCTION market_context_immutable()`);
  }
}
