import { Check, Column, Entity, PrimaryColumn } from 'typeorm';

import type { DValue } from '../../../common/utils/decimal.js';

import { ExactNumericColumn } from '../../lbank-observation/entities/exact-numeric.js';

/** One closed LBank Spot 1-minute candle downloaded by the backfill (immutable; never a live row). */
@Entity({ name: 'lbank_bf_spot_candle' })
@Check('lbank_bf_spot_candle_minute', `open_time = date_trunc('minute', open_time)`)
@Check(
  'lbank_bf_spot_candle_values',
  'low > 0 AND high >= low AND close >= low AND close <= high AND volume >= 0',
)
export class BfSpotCandle {
  @PrimaryColumn({ name: 'pair_symbol', type: 'text' })
  pairSymbol!: string;

  @PrimaryColumn({ name: 'open_time', type: 'timestamptz' })
  openTime!: Date;

  @ExactNumericColumn({ name: 'open' })
  open!: DValue;

  @ExactNumericColumn({ name: 'high' })
  high!: DValue;

  @ExactNumericColumn({ name: 'low' })
  low!: DValue;

  @ExactNumericColumn({ name: 'close' })
  close!: DValue;

  @ExactNumericColumn({ name: 'volume' })
  volume!: DValue;

  @Column({ name: 'fetched_at', type: 'timestamptz' })
  fetchedAt!: Date;
}
