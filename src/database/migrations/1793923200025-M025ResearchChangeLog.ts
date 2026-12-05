import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * M025: change log of the stored series behind the price paths, for the Research API's delta route
 * (`GET /api/observations/changes`, docs/adr/0019-research-api-delta.md). Append-only bookkeeping:
 * the triggers only INSERT into `research_change`; they never change a source row, a rule input or a
 * stored result.
 *
 * Each row says "the series of `key` may differ from `from_at` on", written by transaction `xid`
 * (`pg_current_xact_id()` as bigint). A reader's cursor is a snapshot xmin: every transaction below it
 * has finished, so "rows with xid >= cursor" never misses a change (re-reading a few is harmless: a
 * delta item replaces its series from an offset). `from_at` = '-infinity': the whole series;
 * 'infinity': only the observation's stored values (header) changed.
 *
 * kind: O = an observation's Spot series and values (key: observation id); F = its Futures quotes,
 * candles and values (key: observation id); S = a Spot pair's candles or trade checks (key: pair id);
 * Q = a Futures contract's observed quotes (key: contract); K = a contract's 1-minute candles or their
 * read-through (key: contract).
 *
 * Appended minutes are not logged where they are written: they become part of a path only when its
 * data-through moves, and that move is logged from the old data-through. Only rows written below a
 * data-through that already exists (a gap filled, a late trade check, a late quote) are logged.
 */
export class M025ResearchChangeLog1793923200025 implements MigrationInterface {
  name = 'M025ResearchChangeLog1793923200025';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE research_change (
  id         bigint GENERATED ALWAYS AS IDENTITY,
  xid        bigint NOT NULL,
  kind       text NOT NULL,
  key        text NOT NULL,
  from_at    timestamptz NOT NULL,
  logged_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT research_change_pkey PRIMARY KEY (id),
  CONSTRAINT research_change_kind_check CHECK (kind IN ('O', 'F', 'S', 'Q', 'K'))
)`);
    await q.query(`CREATE INDEX ix_research_change_xid ON research_change (xid)`);
    await q.query(`CREATE INDEX ix_research_change_logged ON research_change (logged_at)`);
    // One row: cursors below `pruned_below` may have lost rows to retention (answered with a reset).
    await q.query(`CREATE TABLE research_change_horizon (
  id            smallint NOT NULL,
  pruned_below  bigint NOT NULL,
  CONSTRAINT research_change_horizon_pkey PRIMARY KEY (id),
  CONSTRAINT research_change_horizon_id_check CHECK (id = 1)
)`);
    // Cursors issued before this migration cannot exist: the horizon starts at the current xmin.
    await q.query(
      `INSERT INTO research_change_horizon (id, pruned_below)
       VALUES (1, pg_snapshot_xmin(pg_current_snapshot())::text::bigint)`,
    );

    // ── Observation rows (row level: one row per UPDATE statement in practice) ──
    await q.query(`CREATE FUNCTION research_change_observation() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE f timestamptz;
BEGIN
  IF TG_OP = 'INSERT' THEN
    f := '-infinity';
  ELSIF OLD.pair_id IS DISTINCT FROM NEW.pair_id
     OR OLD.observation_start IS DISTINCT FROM NEW.observation_start
     OR OLD.observation_end IS DISTINCT FROM NEW.observation_end
     OR OLD.reference_status IS DISTINCT FROM NEW.reference_status
     OR OLD.reference_trade_id IS DISTINCT FROM NEW.reference_trade_id
     OR OLD.reference_at IS DISTINCT FROM NEW.reference_at THEN
    f := '-infinity';
  ELSIF OLD.data_through IS DISTINCT FROM NEW.data_through THEN
    f := CASE WHEN OLD.data_through IS NULL OR NEW.data_through IS NULL THEN '-infinity'
              ELSE least(OLD.data_through, NEW.data_through) END;
  ELSIF OLD.values_changed_at IS DISTINCT FROM NEW.values_changed_at
     OR OLD.status IS DISTINCT FROM NEW.status THEN
    f := 'infinity';
  ELSE
    RETURN NULL;
  END IF;
  INSERT INTO research_change (xid, kind, key, from_at)
  VALUES (pg_current_xact_id()::text::bigint, 'O', NEW.id::text, f);
  RETURN NULL;
END $$`);
    await q.query(`CREATE TRIGGER research_change_observation
  AFTER INSERT OR UPDATE ON lbank_observation
  FOR EACH ROW EXECUTE FUNCTION research_change_observation()`);

    await q.query(`CREATE FUNCTION research_change_futures_observation() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE f timestamptz;
BEGIN
  IF TG_OP = 'INSERT' THEN
    f := '-infinity';
  ELSIF OLD.contract IS DISTINCT FROM NEW.contract
     OR OLD.mapping_status IS DISTINCT FROM NEW.mapping_status
     OR OLD.rules_version IS DISTINCT FROM NEW.rules_version
     OR OLD.status IS DISTINCT FROM NEW.status THEN
    f := '-infinity';
  ELSIF OLD.sampled_through IS DISTINCT FROM NEW.sampled_through THEN
    f := CASE WHEN OLD.sampled_through IS NULL OR NEW.sampled_through IS NULL THEN '-infinity'
              ELSE least(OLD.sampled_through, NEW.sampled_through) END;
  ELSIF OLD.values_changed_at IS DISTINCT FROM NEW.values_changed_at THEN
    f := 'infinity';
  ELSE
    RETURN NULL;
  END IF;
  INSERT INTO research_change (xid, kind, key, from_at)
  VALUES (pg_current_xact_id()::text::bigint, 'F', NEW.observation_id::text, f);
  RETURN NULL;
END $$`);
    await q.query(`CREATE TRIGGER research_change_futures_observation
  AFTER INSERT OR UPDATE ON lbank_futures_observation
  FOR EACH ROW EXECUTE FUNCTION research_change_futures_observation()`);

    // The ENTRY reference is a Futures point and, before a sampled-through exists, its data-through.
    await q.query(`CREATE FUNCTION research_change_futures_reference() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind <> 'ENTRY' THEN RETURN NULL; END IF;
  IF TG_OP = 'UPDATE'
     AND OLD.poll_id IS NOT DISTINCT FROM NEW.poll_id
     AND OLD.response_received_at IS NOT DISTINCT FROM NEW.response_received_at
     AND OLD.request_started_at IS NOT DISTINCT FROM NEW.request_started_at
     AND OLD.last_price IS NOT DISTINCT FROM NEW.last_price
     AND OLD.source IS NOT DISTINCT FROM NEW.source THEN
    RETURN NULL;
  END IF;
  INSERT INTO research_change (xid, kind, key, from_at)
  SELECT pg_current_xact_id()::text::bigint, 'F', f.observation_id::text, '-infinity'
    FROM lbank_futures_observation f WHERE f.id = NEW.futures_observation_id;
  RETURN NULL;
END $$`);
    await q.query(`CREATE TRIGGER research_change_futures_reference
  AFTER INSERT OR UPDATE ON lbank_futures_reference
  FOR EACH ROW EXECUTE FUNCTION research_change_futures_reference()`);

    await q.query(`CREATE FUNCTION research_change_candle_sync() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE f timestamptz;
BEGIN
  IF TG_OP = 'INSERT' OR OLD.from_minute IS DISTINCT FROM NEW.from_minute THEN
    f := '-infinity';
  ELSIF OLD.synced_until IS DISTINCT FROM NEW.synced_until THEN
    f := CASE WHEN OLD.synced_until IS NULL OR NEW.synced_until IS NULL THEN '-infinity'
              ELSE least(OLD.synced_until, NEW.synced_until) END;
  ELSIF coalesce(OLD.last_error = 'UNSUPPORTED', false) <> coalesce(NEW.last_error = 'UNSUPPORTED', false) THEN
    f := 'infinity';
  ELSE
    RETURN NULL;
  END IF;
  INSERT INTO research_change (xid, kind, key, from_at)
  VALUES (pg_current_xact_id()::text::bigint, 'K', NEW.contract, f);
  RETURN NULL;
END $$`);
    await q.query(`CREATE TRIGGER research_change_candle_sync
  AFTER INSERT OR UPDATE ON lbank_futures_candle_sync
  FOR EACH ROW EXECUTE FUNCTION research_change_candle_sync()`);

    // ── Series rows (statement level, one log row per pair or contract and statement) ──
    await q.query(`CREATE FUNCTION research_change_spot_candle() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO research_change (xid, kind, key, from_at)
  SELECT pg_current_xact_id()::text::bigint, 'S', n.pair_id::text, min(n.open_time)
    FROM research_new n
   WHERE EXISTS (SELECT 1 FROM lbank_observation o
                  WHERE o.pair_id = n.pair_id AND o.data_through > n.open_time
                    AND o.observation_end > n.open_time)
   GROUP BY n.pair_id;
  RETURN NULL;
END $$`);
    await q.query(`CREATE TRIGGER research_change_spot_candle
  AFTER INSERT ON lbank_spot_candle REFERENCING NEW TABLE AS research_new
  FOR EACH STATEMENT EXECUTE FUNCTION research_change_spot_candle()`);

    await q.query(`CREATE FUNCTION research_change_trade_minute_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO research_change (xid, kind, key, from_at)
  SELECT pg_current_xact_id()::text::bigint, 'S', n.pair_id::text, min(n.minute_at)
    FROM research_new n
   WHERE EXISTS (SELECT 1 FROM lbank_observation o
                  WHERE o.pair_id = n.pair_id AND o.data_through > n.minute_at
                    AND o.observation_end > n.minute_at)
   GROUP BY n.pair_id;
  RETURN NULL;
END $$`);
    await q.query(`CREATE TRIGGER research_change_trade_minute_insert
  AFTER INSERT ON lbank_spot_trade_minute REFERENCING NEW TABLE AS research_new
  FOR EACH STATEMENT EXECUTE FUNCTION research_change_trade_minute_insert()`);
    await q.query(`CREATE FUNCTION research_change_trade_minute_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO research_change (xid, kind, key, from_at)
  SELECT pg_current_xact_id()::text::bigint, 'S', n.pair_id::text, min(n.minute_at)
    FROM research_new n
    JOIN research_old o ON o.pair_id = n.pair_id AND o.minute_at = n.minute_at
   WHERE (o.status, o.trade_count, o.qty_sum) IS DISTINCT FROM (n.status, n.trade_count, n.qty_sum)
     AND EXISTS (SELECT 1 FROM lbank_observation x
                  WHERE x.pair_id = n.pair_id AND x.data_through > n.minute_at
                    AND x.observation_end > n.minute_at)
   GROUP BY n.pair_id;
  RETURN NULL;
END $$`);
    await q.query(`CREATE TRIGGER research_change_trade_minute_update
  AFTER UPDATE ON lbank_spot_trade_minute REFERENCING OLD TABLE AS research_old NEW TABLE AS research_new
  FOR EACH STATEMENT EXECUTE FUNCTION research_change_trade_minute_update()`);

    // A quote's time on the path is its poll's receipt; a late one (at or before the data-through).
    await q.query(`CREATE FUNCTION research_change_futures_sample() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO research_change (xid, kind, key, from_at)
  SELECT pg_current_xact_id()::text::bigint, 'Q', s.contract, min(s.t)
    FROM (SELECT n.contract, least(n.fetched_at, coalesce(p.fetched_at, n.fetched_at)) AS t
            FROM research_new n LEFT JOIN lbank_futures_poll p ON p.id = n.poll_id) s
   WHERE EXISTS (SELECT 1 FROM lbank_futures_observation f
                   LEFT JOIN lbank_futures_reference r ON r.futures_observation_id = f.id AND r.kind = 'ENTRY'
                  WHERE f.contract = s.contract
                    AND coalesce(f.sampled_through, r.response_received_at) >= s.t)
   GROUP BY s.contract;
  RETURN NULL;
END $$`);
    await q.query(`CREATE TRIGGER research_change_futures_sample
  AFTER INSERT ON lbank_futures_sample REFERENCING NEW TABLE AS research_new
  FOR EACH STATEMENT EXECUTE FUNCTION research_change_futures_sample()`);

    await q.query(`CREATE FUNCTION research_change_futures_candle() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO research_change (xid, kind, key, from_at)
  SELECT pg_current_xact_id()::text::bigint, 'K', n.contract, min(n.open_time)
    FROM research_new n
   WHERE EXISTS (SELECT 1 FROM lbank_futures_candle_sync s
                  WHERE s.contract = n.contract AND s.synced_until > n.open_time)
   GROUP BY n.contract;
  RETURN NULL;
END $$`);
    await q.query(`CREATE TRIGGER research_change_futures_candle
  AFTER INSERT ON lbank_futures_candle REFERENCING NEW TABLE AS research_new
  FOR EACH STATEMENT EXECUTE FUNCTION research_change_futures_candle()`);
  }

  public async down(q: QueryRunner): Promise<void> {
    for (const [trigger, table] of [
      ['research_change_futures_candle', 'lbank_futures_candle'],
      ['research_change_futures_sample', 'lbank_futures_sample'],
      ['research_change_trade_minute_update', 'lbank_spot_trade_minute'],
      ['research_change_trade_minute_insert', 'lbank_spot_trade_minute'],
      ['research_change_spot_candle', 'lbank_spot_candle'],
      ['research_change_candle_sync', 'lbank_futures_candle_sync'],
      ['research_change_futures_reference', 'lbank_futures_reference'],
      ['research_change_futures_observation', 'lbank_futures_observation'],
      ['research_change_observation', 'lbank_observation'],
    ] as const) {
      await q.query(`DROP TRIGGER ${trigger} ON ${table}`);
      await q.query(`DROP FUNCTION ${trigger}()`);
    }
    await q.query(`DROP TABLE research_change_horizon`);
    await q.query(`DROP TABLE research_change`);
  }
}
