import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * M032: LBank backfill of the legacy forward-test signals (docs/lbank-backfill.md, ADR-0023). Adds
 * tables only, all prefixed `lbank_bf_`: the backfill's own downloaded 1-minute Spot and Futures
 * candles and Spot trades (never shared with the live `lbank_spot_*` / `lbank_futures_*` tables), its
 * plan and per-series progress, and one backfilled observation (Spot + Futures) per legacy
 * `forward_event`. Stored candles, trades and verified minutes are immutable (triggers, as live). No
 * existing row, table, rule or rules version changes; the legacy CMC tables are untouched.
 */
export class M032LbankBackfill1793923200032 implements MigrationInterface {
  name = 'M032LbankBackfill1793923200032';

  public async up(q: QueryRunner): Promise<void> {
    const immutable = async (table: string, what: string) => {
      await q.query(`CREATE FUNCTION ${table}_immutable() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '${table}: a stored ${what} is immutable' USING ERRCODE = 'check_violation';
END
$$`);
      await q.query(
        `CREATE TRIGGER ${table}_immutable BEFORE UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION ${table}_immutable()`,
      );
    };

    // ── The plan: the fixed download range and the job's phase ─────────────────────────────────
    await q.query(`CREATE TABLE lbank_bf_plan (
  cohort          text NOT NULL,
  from_minute     timestamptz NOT NULL,
  until_minute    timestamptz NOT NULL,
  phase           text NOT NULL,
  phase_at        timestamptz NOT NULL,
  paused_reason   text,
  paused_at       timestamptz,
  last_tick_at    timestamptz,
  ticks           integer NOT NULL DEFAULT 0,
  spot_requests   integer NOT NULL DEFAULT 0,
  v3_requests     integer NOT NULL DEFAULT 0,
  notes           jsonb NOT NULL DEFAULT '{}',
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT lbank_bf_plan_pkey PRIMARY KEY (cohort),
  CONSTRAINT lbank_bf_plan_range CHECK (until_minute > from_minute),
  CONSTRAINT lbank_bf_plan_phase CHECK (phase IN ('plan', 'candles', 'verify', 'build', 'done'))
)`);

    // ── Spot: series progress, candles, trades, checked minutes ────────────────────────────────
    await q.query(`CREATE TABLE lbank_bf_spot_series (
  pair_symbol     text NOT NULL,
  roles           text[] NOT NULL,
  from_minute     timestamptz NOT NULL,
  until_minute    timestamptz NOT NULL,
  synced_until    timestamptz,
  unsupported_at  timestamptz,
  first_bar_at    timestamptz,
  requests        integer NOT NULL DEFAULT 0,
  bars            integer NOT NULL DEFAULT 0,
  failures        integer NOT NULL DEFAULT 0,
  last_error      text,
  last_attempt_at timestamptz,
  done_at         timestamptz,
  CONSTRAINT lbank_bf_spot_series_pkey PRIMARY KEY (pair_symbol)
)`);
    await q.query(`CREATE TABLE lbank_bf_spot_candle (
  pair_symbol text NOT NULL,
  open_time   timestamptz NOT NULL,
  open        numeric NOT NULL,
  high        numeric NOT NULL,
  low         numeric NOT NULL,
  close       numeric NOT NULL,
  volume      numeric NOT NULL,
  fetched_at  timestamptz NOT NULL,
  CONSTRAINT lbank_bf_spot_candle_pkey PRIMARY KEY (pair_symbol, open_time),
  CONSTRAINT lbank_bf_spot_candle_minute CHECK (open_time = date_trunc('minute', open_time)),
  CONSTRAINT lbank_bf_spot_candle_values CHECK (low > 0 AND high >= low AND close >= low AND close <= high AND volume >= 0)
)`);
    await immutable('lbank_bf_spot_candle', 'candle');
    await q.query(`CREATE TABLE lbank_bf_spot_trade (
  pair_symbol    text NOT NULL,
  trade_id       text NOT NULL,
  traded_at      timestamptz NOT NULL,
  ms_ord         integer NOT NULL,
  price          numeric NOT NULL,
  qty            numeric NOT NULL,
  is_buyer_maker boolean,
  fetched_at     timestamptz NOT NULL,
  CONSTRAINT lbank_bf_spot_trade_pkey PRIMARY KEY (pair_symbol, trade_id),
  CONSTRAINT lbank_bf_spot_trade_values CHECK (price > 0 AND qty > 0 AND ms_ord >= 0)
)`);
    await q.query(
      `CREATE INDEX ix_lbank_bf_spot_trade_time ON lbank_bf_spot_trade (pair_symbol, traded_at, ms_ord)`,
    );
    await immutable('lbank_bf_spot_trade', 'trade');
    await q.query(`CREATE TABLE lbank_bf_trade_minute (
  pair_symbol      text NOT NULL,
  minute_at        timestamptz NOT NULL,
  status           lbank_trade_check_status NOT NULL,
  trade_count      integer,
  qty_sum          numeric,
  candle_volume    numeric,
  candle_surplus   numeric,
  pages            integer NOT NULL,
  attempts         integer NOT NULL DEFAULT 1,
  responses_sha256 text[] NOT NULL DEFAULT '{}',
  error            text,
  first_checked_at timestamptz NOT NULL,
  checked_at       timestamptz NOT NULL,
  CONSTRAINT lbank_bf_trade_minute_pkey PRIMARY KEY (pair_symbol, minute_at),
  CONSTRAINT lbank_bf_trade_minute_whole CHECK (mod(extract(epoch FROM minute_at), 60) = 0)
)`);
    await q.query(`CREATE FUNCTION lbank_bf_trade_minute_verified() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'VERIFIED' THEN
    RAISE EXCEPTION 'lbank_bf_trade_minute (%, %): a verified minute is immutable', OLD.pair_symbol, OLD.minute_at
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$`);
    await q.query(
      `CREATE TRIGGER lbank_bf_trade_minute_verified BEFORE UPDATE ON lbank_bf_trade_minute FOR EACH ROW EXECUTE FUNCTION lbank_bf_trade_minute_verified()`,
    );

    // ── Futures: series progress and MARKET candles ────────────────────────────────────────────
    await q.query(`CREATE TABLE lbank_bf_futures_series (
  contract        text NOT NULL,
  roles           text[] NOT NULL,
  from_minute     timestamptz NOT NULL,
  until_minute    timestamptz NOT NULL,
  synced_until    timestamptz,
  unsupported_at  timestamptz,
  requests        integer NOT NULL DEFAULT 0,
  bars            integer NOT NULL DEFAULT 0,
  failures        integer NOT NULL DEFAULT 0,
  last_error      text,
  last_attempt_at timestamptz,
  done_at         timestamptz,
  CONSTRAINT lbank_bf_futures_series_pkey PRIMARY KEY (contract)
)`);
    await q.query(`CREATE TABLE lbank_bf_futures_candle (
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
  CONSTRAINT lbank_bf_futures_candle_pkey PRIMARY KEY (contract, open_time),
  CONSTRAINT lbank_bf_futures_candle_type CHECK (price_type = 'MARKET'),
  CONSTRAINT lbank_bf_futures_candle_minute CHECK (open_time = date_trunc('minute', open_time)),
  CONSTRAINT lbank_bf_futures_candle_values CHECK (low > 0 AND high >= low AND open >= low AND open <= high AND close >= low AND close <= high AND qty >= 0 AND amount >= 0)
)`);
    await immutable('lbank_bf_futures_candle', 'candle');

    // ── One backfilled observation per legacy forward-test event ───────────────────────────────
    await q.query(`CREATE TABLE lbank_bf_observation (
  id                          uuid NOT NULL DEFAULT gen_random_uuid(),
  cohort                      text NOT NULL,
  provider_id                 text NOT NULL,
  forward_event_id            uuid NOT NULL,
  cmc_id                      integer NOT NULL,
  t0                          timestamptz NOT NULL,
  start_method                text,
  start_uncertain             boolean,
  start_evidence              jsonb,
  observation_start           timestamptz,
  observation_end             timestamptz,
  pair_symbol                 text,
  quote_asset                 text,
  mapping_status              lbank_obs_mapping_status NOT NULL,
  mapping_reasons             text[] NOT NULL DEFAULT '{}',
  mapping_evidence            jsonb NOT NULL DEFAULT '{}',
  spot_status                 lbank_obs_listing_status NOT NULL,
  spot_trading                text,
  futures_status              lbank_obs_listing_status NOT NULL,
  eligibility                 lbank_obs_eligibility NOT NULL,
  reference_status            lbank_obs_reference_status NOT NULL,
  reference_trade_id          text,
  reference_at                timestamptz,
  reference_price             numeric,
  reference_qty               numeric,
  reference_delay_ms          bigint,
  reference_delayed           boolean,
  highest_trade_id            text,
  highest_at                  timestamptz,
  highest_price               numeric,
  highest_return_pct          numeric,
  lowest_trade_id             text,
  lowest_at                   timestamptz,
  lowest_price                numeric,
  lowest_return_pct           numeric,
  low_before_highest_trade_id text,
  low_before_highest_at       timestamptz,
  low_before_highest_price    numeric,
  extremes_order              lbank_obs_extremes_order,
  extremes_proven             boolean NOT NULL DEFAULT false,
  minutes_expected            integer,
  minutes_present             integer NOT NULL DEFAULT 0,
  minutes_traded              integer NOT NULL DEFAULT 0,
  minutes_missing             integer NOT NULL DEFAULT 0,
  gaps                        jsonb NOT NULL DEFAULT '[]',
  data_through                timestamptz,
  status                      lbank_obs_status NOT NULL,
  reasons                     text[] NOT NULL DEFAULT '{}',
  flags                       text[] NOT NULL DEFAULT '{}',
  flags_evidence              jsonb NOT NULL DEFAULT '{}',
  evidence_sha256             text,
  rules_version               text NOT NULL,
  built_at                    timestamptz NOT NULL,
  CONSTRAINT lbank_bf_observation_pkey PRIMARY KEY (id),
  CONSTRAINT ux_lbank_bf_observation_event UNIQUE (forward_event_id),
  CONSTRAINT lbank_bf_observation_forward_event_id_fkey FOREIGN KEY (forward_event_id) REFERENCES forward_event (id) ON DELETE RESTRICT,
  CONSTRAINT lbank_bf_observation_window CHECK (observation_end IS NULL OR observation_end = observation_start + interval '168 hours')
)`);
    await q.query(
      `CREATE INDEX ix_lbank_bf_observation_t0 ON lbank_bf_observation (provider_id, t0)`,
    );
    await q.query(
      `CREATE INDEX ix_lbank_bf_observation_coin ON lbank_bf_observation (cmc_id, observation_start)`,
    );
    await q.query(`CREATE TABLE lbank_bf_futures_observation (
  id                              uuid NOT NULL DEFAULT gen_random_uuid(),
  observation_id                  uuid NOT NULL,
  mapping_status                  lbank_fut_mapping_status NOT NULL,
  contract                        text,
  mapping_reasons                 text[] NOT NULL DEFAULT '{}',
  mapping_evidence                jsonb NOT NULL DEFAULT '{}',
  status                          lbank_fut_status NOT NULL,
  reasons                         text[] NOT NULL DEFAULT '{}',
  flags                           text[] NOT NULL DEFAULT '{}',
  reconstructed_reference_price   numeric,
  reconstructed_reference_at      timestamptz,
  reconstructed_reference_method  text,
  highest_price                   numeric,
  highest_minute_at               timestamptz,
  highest_return_pct              numeric,
  lowest_price                    numeric,
  lowest_minute_at                timestamptz,
  lowest_return_pct               numeric,
  minute_order                    text,
  range_status                    text,
  minutes_expected                integer NOT NULL DEFAULT 0,
  minutes_present                 integer NOT NULL DEFAULT 0,
  minutes_traded                  integer NOT NULL DEFAULT 0,
  gaps                            jsonb NOT NULL DEFAULT '[]',
  candles_through                 timestamptz,
  rules_version                   text NOT NULL,
  built_at                        timestamptz NOT NULL,
  CONSTRAINT lbank_bf_futures_observation_pkey PRIMARY KEY (id),
  CONSTRAINT ux_lbank_bf_futures_observation UNIQUE (observation_id),
  CONSTRAINT lbank_bf_futures_observation_observation_id_fkey FOREIGN KEY (observation_id) REFERENCES lbank_bf_observation (id) ON DELETE RESTRICT
)`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE lbank_bf_futures_observation`);
    await q.query(`DROP TABLE lbank_bf_observation`);
    for (const t of ['lbank_bf_futures_candle', 'lbank_bf_spot_trade', 'lbank_bf_spot_candle']) {
      await q.query(`DROP TRIGGER ${t}_immutable ON ${t}`);
      await q.query(`DROP FUNCTION ${t}_immutable()`);
    }
    await q.query(`DROP TRIGGER lbank_bf_trade_minute_verified ON lbank_bf_trade_minute`);
    await q.query(`DROP FUNCTION lbank_bf_trade_minute_verified()`);
    for (const t of [
      'lbank_bf_futures_candle',
      'lbank_bf_futures_series',
      'lbank_bf_trade_minute',
      'lbank_bf_spot_trade',
      'lbank_bf_spot_candle',
      'lbank_bf_spot_series',
      'lbank_bf_plan',
    ])
      await q.query(`DROP TABLE ${t}`);
  }
}
