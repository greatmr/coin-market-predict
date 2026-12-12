import { Check, Column, Entity, PrimaryColumn } from 'typeorm';

import type { DValue } from '../../../common/utils/decimal.js';

import { ExactNumericColumn } from '../../lbank-observation/entities/exact-numeric.js';

/**
 * One closed LBank Futures 1-minute candle of the contract's TRADED price (V3 kline `type: market`),
 * downloaded by the backfill (immutable; never a live row). `price_type` is always MARKET.
 */
@Entity({ name: 'lbank_bf_futures_candle' })
@Check('lbank_bf_futures_candle_type', `price_type = 'MARKET'`)
@Check('lbank_bf_futures_candle_minute', `open_time = date_trunc('minute', open_time)`)
@Check(
  'lbank_bf_futures_candle_values',
  'low > 0 AND high >= low AND open >= low AND open <= high AND close >= low AND close <= high AND qty >= 0 AND amount >= 0',
)
export class BfFuturesCandle {
  @PrimaryColumn({ type: 'text' })
  contract!: string;

  @PrimaryColumn({ name: 'open_time', type: 'timestamptz' })
  openTime!: Date;

  @Column({ name: 'price_type', type: 'text' })
  priceType!: string;

  @ExactNumericColumn({ name: 'open' })
  open!: DValue;

  @ExactNumericColumn({ name: 'high' })
  high!: DValue;

  @ExactNumericColumn({ name: 'low' })
  low!: DValue;

  @ExactNumericColumn({ name: 'close' })
  close!: DValue;

  @ExactNumericColumn({ name: 'qty' })
  qty!: DValue;

  @ExactNumericColumn({ name: 'amount' })
  amount!: DValue;

  @Column({ name: 'fetched_at', type: 'timestamptz' })
  fetchedAt!: Date;
}
