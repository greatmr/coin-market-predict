import { Check, Column, Entity, PrimaryColumn } from 'typeorm';

/** Columns shared by the two archive tables (M033). */
abstract class BfArchiveColumns {
  @PrimaryColumn({ name: 'utc_date', type: 'date' })
  utcDate!: string;

  @Column({ name: 'first_minute', type: 'timestamptz' })
  firstMinute!: Date;

  @Column({ name: 'last_minute', type: 'timestamptz' })
  lastMinute!: Date;

  @Column({ type: 'integer' })
  bars!: number;

  @Column({ name: 'traded_bars', type: 'integer' })
  tradedBars!: number;

  /** Spot `csv-gzip-v1` (as live); Futures `futures-csv-gzip-v1`. */
  @Column({ type: 'text' })
  encoding!: string;

  @Column({ type: 'bytea' })
  content!: Buffer;

  /** SHA-256 of the uncompressed CSV. */
  @Column({ name: 'content_sha256', type: 'text' })
  contentSha256!: string;

  @Column({ name: 'raw_bytes', type: 'integer' })
  rawBytes!: number;

  @Column({ name: 'archived_at', type: 'timestamptz' })
  archivedAt!: Date;
}

/**
 * One pair's backfilled Spot 1-minute candles of one UTC day: gzip of the canonical CSV
 * `open_ms,open,high,low,close,volume` (exact digits, as the live archive). Immutable (trigger).
 */
@Entity({ name: 'lbank_bf_spot_candle_archive' })
@Check(
  'lbank_bf_spot_candle_archive_span',
  'first_minute <= last_minute AND bars > 0 AND traded_bars >= 0 AND traded_bars <= bars',
)
export class BfSpotCandleArchive extends BfArchiveColumns {
  @PrimaryColumn({ name: 'pair_symbol', type: 'text' })
  pairSymbol!: string;
}

/**
 * One contract's backfilled Futures MARKET 1-minute candles of one UTC day: gzip of the CSV
 * `open_ms,open,high,low,close,qty,amount` (exact digits). Immutable (trigger).
 */
@Entity({ name: 'lbank_bf_futures_candle_archive' })
@Check(
  'lbank_bf_futures_candle_archive_span',
  'first_minute <= last_minute AND bars > 0 AND traded_bars >= 0 AND traded_bars <= bars',
)
export class BfFuturesCandleArchive extends BfArchiveColumns {
  @PrimaryColumn({ name: 'contract', type: 'text' })
  contract!: string;
}
