import {
  Column,
  Entity,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  type Relation,
  Unique,
} from 'typeorm';

import { TextArrayColumn } from '../../../common/entities/columns.js';
import type { DValue } from '../../../common/utils/decimal.js';

import { ExactNumericColumn } from '../../lbank-observation/entities/exact-numeric.js';
import {
  FUTURES_MAPPING_STATUSES,
  FUTURES_STATUSES,
  type FuturesMappingStatus,
  type FuturesStatus,
} from '../../lbank-observation/futures-rules.js';

import { BfObservation } from './bf-observation.entity.js';

/**
 * The Futures side of one backfilled observation (rules `lbank-futures-candle-backfill-1`): the
 * contract (by CMC id, URL-pinned), the reconstructed reference (OPEN of the MARKET candle containing
 * the start; no observed quote exists) and the minute-level highest high / lowest low of the window's
 * whole minutes. Never a live Futures row.
 */
@Entity({ name: 'lbank_bf_futures_observation' })
@Unique('ux_lbank_bf_futures_observation', ['observationId'])
export class BfFuturesObservation {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'observation_id', type: 'uuid' })
  observationId!: string;

  @ManyToOne(() => BfObservation, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'observation_id' })
  observation?: Relation<BfObservation>;

  @Column({
    name: 'mapping_status',
    type: 'enum',
    enum: [...FUTURES_MAPPING_STATUSES],
    enumName: 'lbank_fut_mapping_status',
  })
  mappingStatus!: FuturesMappingStatus;

  @Column({ type: 'text', nullable: true })
  contract!: string | null;

  @TextArrayColumn('mapping_reasons')
  mappingReasons!: string[];

  @Column({ name: 'mapping_evidence', type: 'jsonb', default: () => "'{}'" })
  mappingEvidence!: Record<string, unknown>;

  @Column({ type: 'enum', enum: [...FUTURES_STATUSES], enumName: 'lbank_fut_status' })
  status!: FuturesStatus;

  @TextArrayColumn('reasons')
  reasons!: string[];

  @TextArrayColumn('flags')
  flags!: string[];

  @ExactNumericColumn({ name: 'reconstructed_reference_price', nullable: true })
  reconstructedReferencePrice!: DValue | null;

  @Column({ name: 'reconstructed_reference_at', type: 'timestamptz', nullable: true })
  reconstructedReferenceAt!: Date | null;

  @Column({ name: 'reconstructed_reference_method', type: 'text', nullable: true })
  reconstructedReferenceMethod!: string | null;

  @ExactNumericColumn({ name: 'highest_price', nullable: true })
  highestPrice!: DValue | null;

  @Column({ name: 'highest_minute_at', type: 'timestamptz', nullable: true })
  highestMinuteAt!: Date | null;

  @ExactNumericColumn({ name: 'highest_return_pct', nullable: true })
  highestReturnPct!: DValue | null;

  @ExactNumericColumn({ name: 'lowest_price', nullable: true })
  lowestPrice!: DValue | null;

  @Column({ name: 'lowest_minute_at', type: 'timestamptz', nullable: true })
  lowestMinuteAt!: Date | null;

  @ExactNumericColumn({ name: 'lowest_return_pct', nullable: true })
  lowestReturnPct!: DValue | null;

  @Column({ name: 'minute_order', type: 'text', nullable: true })
  minuteOrder!: string | null;

  /** The minute range's status (COMPLETE / INCOMPLETE / NO_DATA). */
  @Column({ name: 'range_status', type: 'text', nullable: true })
  rangeStatus!: string | null;

  @Column({ name: 'minutes_expected', type: 'integer', default: 0 })
  minutesExpected!: number;

  @Column({ name: 'minutes_present', type: 'integer', default: 0 })
  minutesPresent!: number;

  @Column({ name: 'minutes_traded', type: 'integer', default: 0 })
  minutesTraded!: number;

  @Column({ type: 'jsonb', default: () => "'[]'" })
  gaps!: Array<{ from: string; to: string }>;

  @Column({ name: 'candles_through', type: 'timestamptz', nullable: true })
  candlesThrough!: Date | null;

  @Column({ name: 'rules_version', type: 'text' })
  rulesVersion!: string;

  @Column({ name: 'built_at', type: 'timestamptz' })
  builtAt!: Date;
}
