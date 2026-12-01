import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * M022: `lbank_observation.values_changed_at` (docs/lbank-spot-observation.md § 7a, ADR-0015), the
 * Spot twin of M020's Futures column. The Spot job now runs every minute and re-saves the rows it
 * evaluates; the dashboard's Spot change token must move only when a displayed Spot value changes
 * (status, reference, extremes, coverage counters, gaps, data-through, finalization), not on every
 * re-evaluation. Set by a trigger, never by the application. Adds, never rewrites: existing rows keep
 * every value and get NULL until their next change.
 */
export class M022SpotObservationChanged1793923200022 implements MigrationInterface {
  name = 'M022SpotObservationChanged1793923200022';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE lbank_observation ADD values_changed_at timestamptz`);
    await q.query(
      `CREATE INDEX ix_lbank_observation_changed ON lbank_observation (values_changed_at)`,
    );
    // Fires after lbank_observation_frozen (same timing, name order), so a finalized row still
    // rejects a value change before this stamps it; an unchanged write keeps the old stamp.
    await q.query(`CREATE FUNCTION lbank_observation_values_changed() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.values_changed_at := clock_timestamp();
  ELSIF (NEW.status, NEW.reasons, NEW.flags, NEW.eligibility, NEW.spot_status, NEW.futures_status,
         NEW.mapping_status, NEW.observation_start, NEW.observation_end,
         NEW.reference_status, NEW.reference_trade_id, NEW.reference_price, NEW.reference_at,
         NEW.highest_trade_id, NEW.highest_price, NEW.highest_at, NEW.highest_return_pct,
         NEW.lowest_trade_id, NEW.lowest_price, NEW.lowest_at, NEW.lowest_return_pct,
         NEW.low_before_highest_trade_id, NEW.extremes_proven, NEW.minutes_present,
         NEW.minutes_traded, NEW.minutes_missing, NEW.gaps, NEW.data_through, NEW.last_fetch_error,
         NEW.finalized_at, NEW.rules_version)
        IS DISTINCT FROM
        (OLD.status, OLD.reasons, OLD.flags, OLD.eligibility, OLD.spot_status, OLD.futures_status,
         OLD.mapping_status, OLD.observation_start, OLD.observation_end,
         OLD.reference_status, OLD.reference_trade_id, OLD.reference_price, OLD.reference_at,
         OLD.highest_trade_id, OLD.highest_price, OLD.highest_at, OLD.highest_return_pct,
         OLD.lowest_trade_id, OLD.lowest_price, OLD.lowest_at, OLD.lowest_return_pct,
         OLD.low_before_highest_trade_id, OLD.extremes_proven, OLD.minutes_present,
         OLD.minutes_traded, OLD.minutes_missing, OLD.gaps, OLD.data_through, OLD.last_fetch_error,
         OLD.finalized_at, OLD.rules_version) THEN
    NEW.values_changed_at := clock_timestamp();
  ELSE
    NEW.values_changed_at := OLD.values_changed_at;
  END IF;
  RETURN NEW;
END
$$`);
    await q.query(
      `CREATE TRIGGER lbank_observation_values_changed BEFORE INSERT OR UPDATE ON lbank_observation FOR EACH ROW EXECUTE FUNCTION lbank_observation_values_changed()`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TRIGGER lbank_observation_values_changed ON lbank_observation`);
    await q.query(`DROP FUNCTION lbank_observation_values_changed()`);
    await q.query(`DROP INDEX ix_lbank_observation_changed`);
    await q.query(`ALTER TABLE lbank_observation DROP COLUMN values_changed_at`);
  }
}
