import {
  Check,
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  type Relation,
  Unique,
} from 'typeorm';

import { BigintColumn } from '../../../common/entities/bigint.js';
import { TextArrayColumn } from '../../../common/entities/columns.js';
import type { DValue } from '../../../common/utils/decimal.js';

import { ForwardEvent } from '../../forward-test/entities/forward-event.entity.js';
import { ExactNumericColumn } from '../../lbank-observation/entities/exact-numeric.js';
import {
  ELIGIBILITY_CLASSES,
  EXTREMES_ORDERS,
  type EligibilityClass,
  type ExtremesOrder,
  LISTING_STATUSES,
  type ListingStatus,
  MAPPING_STATUSES,
  type MappingStatus,
  OBSERVATION_STATUSES,
  type ObservationStatus,
  REFERENCE_STATUSES,
  type ReferenceStatus,
} from '../../lbank-observation/observation.constants.js';

/**
 * One backfilled LBank Spot observation of a legacy forward-test event (docs/lbank-backfill.md): the
 * live rules `lbank-spot-obs-2` applied after the fact to the backfill's own candles and verified
 * trades, stored as `lbank-spot-obs-2-backfill`. Joined to the old panel by `forward_event_id` (and the
 * CMC id). Never a live observation; the live pages, statistics and the Backtest Lab never read it.
 */
@Entity({ name: 'lbank_bf_observation' })
@Unique('ux_lbank_bf_observation_event', ['forwardEventId'])
@Index('ix_lbank_bf_observation_t0', ['providerId', 't0'])
@Index('ix_lbank_bf_observation_coin', ['cmcId', 'observationStart'])
@Check(
  'lbank_bf_observation_window',
  `observation_end IS NULL OR observation_end = observation_start + interval '168 hours'`,
)
export class BfObservation {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'text' })
  cohort!: string;

  @Column({ name: 'provider_id', type: 'text' })
  providerId!: string;

  @Column({ name: 'forward_event_id', type: 'uuid' })
  forwardEventId!: string;

  @ManyToOne(() => ForwardEvent, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'forward_event_id' })
  forwardEvent?: Relation<ForwardEvent>;

  @Column({ name: 'cmc_id', type: 'integer' })
  cmcId!: number;

  /** The legacy event's crawl time (`detected_at`): identity only, never the window start. */
  @Column({ type: 'timestamptz' })
  t0!: Date;

  @Column({ name: 'start_method', type: 'text', nullable: true })
  startMethod!: string | null;

  @Column({ name: 'start_uncertain', type: 'boolean', nullable: true })
  startUncertain!: boolean | null;

  @Column({ name: 'start_evidence', type: 'jsonb', nullable: true })
  startEvidence!: Record<string, unknown> | null;

  @Column({ name: 'observation_start', type: 'timestamptz', nullable: true })
  observationStart!: Date | null;

  @Column({ name: 'observation_end', type: 'timestamptz', nullable: true })
  observationEnd!: Date | null;

  @Column({ name: 'pair_symbol', type: 'text', nullable: true })
  pairSymbol!: string | null;

  @Column({ name: 'quote_asset', type: 'text', nullable: true })
  quoteAsset!: string | null;

  @Column({
    name: 'mapping_status',
    type: 'enum',
    enum: [...MAPPING_STATUSES],
    enumName: 'lbank_obs_mapping_status',
  })
  mappingStatus!: MappingStatus;

  @TextArrayColumn('mapping_reasons')
  mappingReasons!: string[];

  @Column({ name: 'mapping_evidence', type: 'jsonb', default: () => "'{}'" })
  mappingEvidence!: Record<string, unknown>;

  @Column({
    name: 'spot_status',
    type: 'enum',
    enum: [...LISTING_STATUSES],
    enumName: 'lbank_obs_listing_status',
  })
  spotStatus!: ListingStatus;

  @Column({ name: 'spot_trading', type: 'text', nullable: true })
  spotTrading!: string | null;

  /** Futures LISTING evidence around the signal (as live; no LBank list was stored then: UNKNOWN). */
  @Column({
    name: 'futures_status',
    type: 'enum',
    enum: [...LISTING_STATUSES],
    enumName: 'lbank_obs_listing_status',
  })
  futuresStatus!: ListingStatus;

  @Column({
    type: 'enum',
    enum: [...ELIGIBILITY_CLASSES],
    enumName: 'lbank_obs_eligibility',
  })
  eligibility!: EligibilityClass;

  @Column({
    name: 'reference_status',
    type: 'enum',
    enum: [...REFERENCE_STATUSES],
    enumName: 'lbank_obs_reference_status',
  })
  referenceStatus!: ReferenceStatus;

  @Column({ name: 'reference_trade_id', type: 'text', nullable: true })
  referenceTradeId!: string | null;

  @Column({ name: 'reference_at', type: 'timestamptz', nullable: true })
  referenceAt!: Date | null;

  @ExactNumericColumn({ name: 'reference_price', nullable: true })
  referencePrice!: DValue | null;

  @ExactNumericColumn({ name: 'reference_qty', nullable: true })
  referenceQty!: DValue | null;

  @BigintColumn({ name: 'reference_delay_ms', nullable: true })
  referenceDelayMs!: number | null;

  @Column({ name: 'reference_delayed', type: 'boolean', nullable: true })
  referenceDelayed!: boolean | null;

  @Column({ name: 'highest_trade_id', type: 'text', nullable: true })
  highestTradeId!: string | null;

  @Column({ name: 'highest_at', type: 'timestamptz', nullable: true })
  highestAt!: Date | null;

  @ExactNumericColumn({ name: 'highest_price', nullable: true })
  highestPrice!: DValue | null;

  @ExactNumericColumn({ name: 'highest_return_pct', nullable: true })
  highestReturnPct!: DValue | null;

  @Column({ name: 'lowest_trade_id', type: 'text', nullable: true })
  lowestTradeId!: string | null;

  @Column({ name: 'lowest_at', type: 'timestamptz', nullable: true })
  lowestAt!: Date | null;

  @ExactNumericColumn({ name: 'lowest_price', nullable: true })
  lowestPrice!: DValue | null;

  @ExactNumericColumn({ name: 'lowest_return_pct', nullable: true })
  lowestReturnPct!: DValue | null;

  @Column({ name: 'low_before_highest_trade_id', type: 'text', nullable: true })
  lowBeforeHighestTradeId!: string | null;

  @Column({ name: 'low_before_highest_at', type: 'timestamptz', nullable: true })
  lowBeforeHighestAt!: Date | null;

  @ExactNumericColumn({ name: 'low_before_highest_price', nullable: true })
  lowBeforeHighestPrice!: DValue | null;

  @Column({
    name: 'extremes_order',
    type: 'enum',
    enum: [...EXTREMES_ORDERS],
    enumName: 'lbank_obs_extremes_order',
    nullable: true,
  })
  extremesOrder!: ExtremesOrder | null;

  @Column({ name: 'extremes_proven', type: 'boolean', default: false })
  extremesProven!: boolean;

  @Column({ name: 'minutes_expected', type: 'integer', nullable: true })
  minutesExpected!: number | null;

  @Column({ name: 'minutes_present', type: 'integer', default: 0 })
  minutesPresent!: number;

  @Column({ name: 'minutes_traded', type: 'integer', default: 0 })
  minutesTraded!: number;

  @Column({ name: 'minutes_missing', type: 'integer', default: 0 })
  minutesMissing!: number;

  @Column({ type: 'jsonb', default: () => "'[]'" })
  gaps!: Array<{ from: string; to: string; state: string; detail?: string }>;

  @Column({ name: 'data_through', type: 'timestamptz', nullable: true })
  dataThrough!: Date | null;

  @Column({ type: 'enum', enum: [...OBSERVATION_STATUSES], enumName: 'lbank_obs_status' })
  status!: ObservationStatus;

  @TextArrayColumn('reasons')
  reasons!: string[];

  @TextArrayColumn('flags')
  flags!: string[];

  @Column({ name: 'flags_evidence', type: 'jsonb', default: () => "'{}'" })
  flagsEvidence!: Record<string, unknown>;

  @Column({ name: 'evidence_sha256', type: 'text', nullable: true })
  evidenceSha256!: string | null;

  @Column({ name: 'rules_version', type: 'text' })
  rulesVersion!: string;

  @Column({ name: 'built_at', type: 'timestamptz' })
  builtAt!: Date;
}
