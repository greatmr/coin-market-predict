import { Check, Column, Entity, PrimaryColumn } from 'typeorm';

/**
 * How far a contract's 1-minute candles have been read from LBank (docs § 13d): every closed minute
 * in [from_minute, synced_until) was requested; a minute in it without a stored bar is a gap (LBank
 * serves a bar for every minute, a flat one without trades). One row per contract, updated by the
 * candle collector only.
 */
@Entity({ name: 'lbank_futures_candle_sync' })
@Check('lbank_futures_candle_sync_range', 'synced_until >= from_minute')
export class FuturesCandleSync {
  @PrimaryColumn({ type: 'text' })
  contract!: string;

  @Column({ name: 'from_minute', type: 'timestamptz' })
  fromMinute!: Date;

  @Column({ name: 'synced_until', type: 'timestamptz' })
  syncedUntil!: Date;

  @Column({ name: 'last_fetch_at', type: 'timestamptz', nullable: true })
  lastFetchAt!: Date | null;

  /** The last time a request added bars (moves the dashboard's Futures change token). */
  @Column({ name: 'last_stored_at', type: 'timestamptz', nullable: true })
  lastStoredAt!: Date | null;

  @Column({ type: 'integer', default: 0 })
  requests!: number;

  @Column({ type: 'integer', default: 0 })
  bars!: number;

  /** UNSUPPORTED (V3 answered "symbol not found"), or the last request error; null when fine. */
  @Column({ name: 'last_error', type: 'text', nullable: true })
  lastError!: string | null;

  @Column({ name: 'last_error_at', type: 'timestamptz', nullable: true })
  lastErrorAt!: Date | null;
}
