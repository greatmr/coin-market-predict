import { Check, Column, Entity, Index, PrimaryColumn } from 'typeorm';

import type { DValue } from '../../../common/utils/decimal.js';

import { ExactNumericColumn } from '../../lbank-observation/entities/exact-numeric.js';

/** One LBank Spot trade of a verified minute, downloaded by the backfill (immutable). */
@Entity({ name: 'lbank_bf_spot_trade' })
@Index('ix_lbank_bf_spot_trade_time', ['pairSymbol', 'tradedAt', 'msOrd'])
@Check('lbank_bf_spot_trade_values', 'price > 0 AND qty > 0 AND ms_ord >= 0')
export class BfSpotTrade {
  @PrimaryColumn({ name: 'pair_symbol', type: 'text' })
  pairSymbol!: string;

  @PrimaryColumn({ name: 'trade_id', type: 'text' })
  tradeId!: string;

  @Column({ name: 'traded_at', type: 'timestamptz' })
  tradedAt!: Date;

  /** Position among the pair's trades of the same millisecond, in LBank's response order. */
  @Column({ name: 'ms_ord', type: 'integer' })
  msOrd!: number;

  @ExactNumericColumn({ name: 'price' })
  price!: DValue;

  @ExactNumericColumn({ name: 'qty' })
  qty!: DValue;

  @Column({ name: 'is_buyer_maker', type: 'boolean', nullable: true })
  isBuyerMaker!: boolean | null;

  @Column({ name: 'fetched_at', type: 'timestamptz' })
  fetchedAt!: Date;
}
