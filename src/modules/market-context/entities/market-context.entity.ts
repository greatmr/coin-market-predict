import {
  Check,
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryColumn,
  type Relation,
  Unique,
} from 'typeorm';

import { BigintColumn, HasBigintId } from '../../../common/entities/bigint.js';
import type { DValue } from '../../../common/utils/decimal.js';

import { MarketSnapshot } from '../../ingestion/entities/market-snapshot.entity.js';
import { ExactNumericColumn } from '../../lbank-observation/entities/exact-numeric.js';
import { Observation } from '../../lbank-observation/entities/observation.entity.js';
import type {
  ContextEventType,
  ContextInterval,
  ContextSource,
  ContextSymbol,
} from '../market-context.constants.js';

/** One CMC history request of the market context (M026): provenance and the job's record. */
@Entity({ name: 'market_context_fetch' })
@Index('ix_market_context_fetch_series', ['providerId', 'symbol', 'granularity', 'requestedAt'])
@Check('market_context_fetch_symbol', `symbol IN ('BTC', 'ETH')`)
@Check('market_context_fetch_granularity', `granularity IN ('1h', '1d')`)
@Check('market_context_fetch_purpose', `purpose IN ('latest', 'backfill')`)
export class MarketContextFetch extends HasBigintId {
  @Column({ name: 'provider_id', type: 'text' })
  providerId!: string;

  @Column({ type: 'text' })
  symbol!: ContextSymbol;

  @Column({ type: 'text' })
  granularity!: ContextInterval;

  /** latest: the newest closed periods; backfill: walking back in time. */
  @Column({ type: 'text' })
  purpose!: 'latest' | 'backfill';

  @Column({ type: 'text' })
  endpoint!: string;

  @Column({ type: 'jsonb' })
  params!: Record<string, string>;

  @Column({ name: 'response_sha256', type: 'text', nullable: true })
  responseSha256!: string | null;

  @Column({ name: 'requested_at', type: 'timestamptz' })
  requestedAt!: Date;

  @Column({ name: 'retrieved_at', type: 'timestamptz', nullable: true })
  retrievedAt!: Date | null;

  @Column({ name: 'rows_returned', type: 'integer' })
  rowsReturned!: number;

  @Column({ name: 'rows_inserted', type: 'integer' })
  rowsInserted!: number;

  @Column({ type: 'integer' })
  revisions!: number;

  @Column({ type: 'text', nullable: true })
  error!: string | null;
}

/**
 * One CMC hourly or daily row of BTC / ETH (USD; values as of the period's end), insert-only
 * (trigger). Revision 1 is the first stored value; a later different value is a new revision.
 */
@Entity({ name: 'market_context_row' })
@Unique('ux_market_context_row_period', [
  'providerId',
  'symbol',
  'granularity',
  'periodStart',
  'revision',
])
@Index('ix_market_context_row_xid', ['xid'])
@Index('ix_market_context_row_fetch', ['fetchId'])
@Check('market_context_row_symbol', `symbol IN ('BTC', 'ETH')`)
@Check('market_context_row_granularity', `granularity IN ('1h', '1d')`)
@Check('market_context_row_source', `source IN ('live', 'backfill')`)
@Check(
  'market_context_row_revision',
  `revision >= 1 AND (revision = 1) = (revised_at IS NULL) AND (revision = 1 OR source = 'backfill')`,
)
@Check('market_context_row_period', `period_end > period_start`)
export class MarketContextRow extends HasBigintId {
  @Column({ name: 'provider_id', type: 'text' })
  providerId!: string;

  @Column({ type: 'text' })
  symbol!: ContextSymbol;

  @Column({ type: 'text' })
  granularity!: ContextInterval;

  @Column({ name: 'period_start', type: 'timestamptz' })
  periodStart!: Date;

  @Column({ name: 'period_end', type: 'timestamptz' })
  periodEnd!: Date;

  @Column({ type: 'smallint' })
  revision!: number;

  @Column({ type: 'text' })
  source!: ContextSource;

  @ExactNumericColumn({ nullable: true })
  open!: DValue | null;

  @ExactNumericColumn({ nullable: true })
  high!: DValue | null;

  @ExactNumericColumn({ nullable: true })
  low!: DValue | null;

  @ExactNumericColumn({ nullable: true })
  close!: DValue | null;

  /** CMC's rolling 24 h volume at the period's end (a daily row: the UTC day's volume). */
  @ExactNumericColumn({ name: 'volume_24h', nullable: true })
  volume24h!: DValue | null;

  /** Circulating market cap. */
  @ExactNumericColumn({ name: 'market_cap', nullable: true })
  marketCap!: DValue | null;

  @ExactNumericColumn({ name: 'circulating_supply', nullable: true })
  circulatingSupply!: DValue | null;

  /** CMC's own quote timestamp (the period's end). */
  @Column({ name: 'source_timestamp', type: 'timestamptz', nullable: true })
  sourceTimestamp!: Date | null;

  /** When we received it. */
  @Column({ name: 'observed_at', type: 'timestamptz' })
  observedAt!: Date;

  @Column({ name: 'revised_at', type: 'timestamptz', nullable: true })
  revisedAt!: Date | null;

  @BigintColumn({ name: 'fetch_id' })
  fetchId!: number;

  @ManyToOne(() => MarketContextFetch, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'fetch_id' })
  fetch?: Relation<MarketContextFetch>;

  /** The writing transaction (research delta cursor). */
  @BigintColumn()
  xid!: number;
}

/** An event parameter version (immutable). */
@Entity({ name: 'market_context_params' })
export class MarketContextParams {
  @PrimaryColumn({ type: 'text' })
  version!: string;

  @Column({ type: 'jsonb' })
  params!: Record<string, unknown>;

  @Column({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}

/** One context event of one hour, with the numbers known when it was computed (insert-only). */
@Entity({ name: 'market_context_event' })
@Unique('ux_market_context_event_hour', [
  'providerId',
  'symbol',
  'paramsVersion',
  'type',
  'periodStart',
])
@Index('ix_market_context_event_xid', ['xid'])
@Index('ix_market_context_event_row', ['rowId'])
@Check('market_context_event_symbol', `symbol IN ('BTC', 'ETH')`)
@Check('market_context_event_type', `type IN ('VOLUME_HIGH', 'PRICE_DROP', 'PRICE_PUMP')`)
@Check('market_context_event_source', `source IN ('live', 'backfill')`)
export class MarketContextEvent extends HasBigintId {
  @Column({ name: 'provider_id', type: 'text' })
  providerId!: string;

  @Column({ type: 'text' })
  symbol!: ContextSymbol;

  @Column({ name: 'params_version', type: 'text' })
  paramsVersion!: string;

  @ManyToOne(() => MarketContextParams, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'params_version' })
  params?: Relation<MarketContextParams>;

  @Column({ type: 'text' })
  type!: ContextEventType;

  @Column({ name: 'period_start', type: 'timestamptz' })
  periodStart!: Date;

  @BigintColumn({ name: 'row_id' })
  rowId!: number;

  @ManyToOne(() => MarketContextRow, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'row_id' })
  row?: Relation<MarketContextRow>;

  @Column({ type: 'text' })
  source!: ContextSource;

  @Column({ name: 'first_seen_at', type: 'timestamptz' })
  firstSeenAt!: Date;

  @ExactNumericColumn({ nullable: true })
  price!: DValue | null;

  @ExactNumericColumn({ name: 'volume_24h', nullable: true })
  volume24h!: DValue | null;

  @ExactNumericColumn({ name: 'market_cap', nullable: true })
  marketCap!: DValue | null;

  @ExactNumericColumn({ nullable: true })
  ratio!: DValue | null;

  @ExactNumericColumn({ name: 'change_1h', nullable: true })
  change1h!: DValue | null;

  @ExactNumericColumn({ name: 'change_6h', nullable: true })
  change6h!: DValue | null;

  @ExactNumericColumn({ name: 'change_24h', nullable: true })
  change24h!: DValue | null;

  @Column({ type: 'jsonb' })
  windows!: unknown[];

  @Column({ type: 'jsonb' })
  hits!: Record<string, string[]>;

  @BigintColumn()
  xid!: number;
}

/** An hour evaluated under a parameter version (whether or not it fired). */
@Entity({ name: 'market_context_eval' })
export class MarketContextEval {
  @PrimaryColumn({ name: 'provider_id', type: 'text' })
  providerId!: string;

  @PrimaryColumn({ type: 'text' })
  symbol!: ContextSymbol;

  @PrimaryColumn({ name: 'params_version', type: 'text' })
  paramsVersion!: string;

  @ManyToOne(() => MarketContextParams, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'params_version' })
  params?: Relation<MarketContextParams>;

  @PrimaryColumn({ name: 'period_start', type: 'timestamptz' })
  periodStart!: Date;

  @Column({ name: 'computed_at', type: 'timestamptz' })
  computedAt!: Date;
}

/** The BTC / ETH listing snapshots stored at or before one observation's signal time. */
@Entity({ name: 'market_context_signal' })
@Unique('ux_market_context_signal_observation', ['observationId'])
export class MarketContextSignal extends HasBigintId {
  @Column({ name: 'observation_id', type: 'uuid' })
  observationId!: string;

  @ManyToOne(() => Observation, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'observation_id' })
  observation?: Relation<Observation>;

  @Column({ name: 'provider_id', type: 'text' })
  providerId!: string;

  @Column({ name: 'signal_at', type: 'timestamptz' })
  signalAt!: Date;

  @BigintColumn({ name: 'btc_snapshot_id', nullable: true })
  btcSnapshotId!: number | null;

  @ManyToOne(() => MarketSnapshot, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'btc_snapshot_id' })
  btcSnapshot?: Relation<MarketSnapshot>;

  @BigintColumn({ name: 'eth_snapshot_id', nullable: true })
  ethSnapshotId!: number | null;

  @ManyToOne(() => MarketSnapshot, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'eth_snapshot_id' })
  ethSnapshot?: Relation<MarketSnapshot>;

  @Column({ name: 'linked_at', type: 'timestamptz' })
  linkedAt!: Date;
}

export const MARKET_CONTEXT_ENTITIES = [
  MarketContextFetch,
  MarketContextRow,
  MarketContextParams,
  MarketContextEvent,
  MarketContextEval,
  MarketContextSignal,
];
