import { Column, Entity, PrimaryColumn } from 'typeorm';

import { TextArrayColumn } from '../../../common/entities/columns.js';

/** Download progress of one spot series over the plan's range (minutes before `synced_until` were answered). */
@Entity({ name: 'lbank_bf_spot_series' })
export class BfSpotSeries {
  @PrimaryColumn({ name: 'pair_symbol', type: 'text' })
  pairSymbol!: string;

  /** Why it is downloaded: `legacy` (an old signal's window), `current` (7 days before a live signal). */
  @TextArrayColumn('roles', { default: undefined })
  roles!: string[];

  @Column({ name: 'from_minute', type: 'timestamptz' })
  fromMinute!: Date;

  @Column({ name: 'until_minute', type: 'timestamptz' })
  untilMinute!: Date;

  @Column({ name: 'synced_until', type: 'timestamptz', nullable: true })
  syncedUntil!: Date | null;

  /** LBank does not know the symbol (Spot 10008, V3 404): nothing more to download. */
  @Column({ name: 'unsupported_at', type: 'timestamptz', nullable: true })
  unsupportedAt!: Date | null;

  @Column({ name: 'first_bar_at', type: 'timestamptz', nullable: true })
  firstBarAt!: Date | null;

  @Column({ type: 'integer', default: 0 })
  requests!: number;

  @Column({ type: 'integer', default: 0 })
  bars!: number;

  /** Failed requests in a row (reset on success). */
  @Column({ type: 'integer', default: 0 })
  failures!: number;

  @Column({ name: 'last_error', type: 'text', nullable: true })
  lastError!: string | null;

  @Column({ name: 'last_attempt_at', type: 'timestamptz', nullable: true })
  lastAttemptAt!: Date | null;

  @Column({ name: 'done_at', type: 'timestamptz', nullable: true })
  doneAt!: Date | null;
}
