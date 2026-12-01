import { Check, Column, Entity, PrimaryColumn } from 'typeorm';

import type { DValue } from '../../../common/utils/decimal.js';

import { ExactNumericColumn } from './exact-numeric.js';

/**
 * One closed LBank Futures 1-minute candle of a contract's TRADED price (V3 kline `type: market`,
 * docs/lbank-spot-observation.md § 13d, ADR-0017), as the API sent it (exact digits), stored once per
 * contract and minute and shared by every observation of the contract. `price_type` is always
 * `MARKET`: mark and index candles are never stored here. OPEN is the previous close (LBank's
 * convention), so HIGH / LOW can be that open. Values are immutable (trigger); the minute still in
 * progress is never stored.
 */
@Entity({ name: 'lbank_futures_candle' })
@Check('lbank_futures_candle_type', `price_type = 'MARKET'`)
@Check('lbank_futures_candle_minute', `open_time = date_trunc('minute', open_time)`)
@Check(
  'lbank_futures_candle_values',
  'low > 0 AND high >= low AND open >= low AND open <= high AND close >= low AND close <= high AND qty >= 0 AND amount >= 0',
)
export class FuturesCandle {
  @PrimaryColumn({ type: 'text' })
  contract!: string;

  /** UTC open time of the minute. */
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

  /** Traded quantity in the minute (0: no trade, a flat bar). */
  @ExactNumericColumn({ name: 'qty' })
  qty!: DValue;

  @ExactNumericColumn({ name: 'amount' })
  amount!: DValue;

  @Column({ name: 'fetched_at', type: 'timestamptz' })
  fetchedAt!: Date;
}
