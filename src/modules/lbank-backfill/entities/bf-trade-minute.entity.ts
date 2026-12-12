import { Check, Column, Entity, PrimaryColumn } from 'typeorm';

import { TextArrayColumn } from '../../../common/entities/columns.js';
import type { DValue } from '../../../common/utils/decimal.js';

import { ExactNumericColumn } from '../../lbank-observation/entities/exact-numeric.js';
import {
  TRADE_CHECK_STATUSES,
  type TradeCheckStatus,
} from '../../lbank-observation/observation.constants.js';

/** The check of one minute's complete trade list against its candle (as live; VERIFIED is immutable). */
@Entity({ name: 'lbank_bf_trade_minute' })
@Check('lbank_bf_trade_minute_whole', 'mod(extract(epoch FROM minute_at), 60) = 0')
export class BfTradeMinute {
  @PrimaryColumn({ name: 'pair_symbol', type: 'text' })
  pairSymbol!: string;

  @PrimaryColumn({ name: 'minute_at', type: 'timestamptz' })
  minuteAt!: Date;

  @Column({ type: 'enum', enum: [...TRADE_CHECK_STATUSES], enumName: 'lbank_trade_check_status' })
  status!: TradeCheckStatus;

  @Column({ name: 'trade_count', type: 'integer', nullable: true })
  tradeCount!: number | null;

  @ExactNumericColumn({ name: 'qty_sum', nullable: true })
  qtySum!: DValue | null;

  @ExactNumericColumn({ name: 'candle_volume', nullable: true })
  candleVolume!: DValue | null;

  @ExactNumericColumn({ name: 'candle_surplus', nullable: true })
  candleSurplus!: DValue | null;

  @Column({ type: 'integer' })
  pages!: number;

  @Column({ type: 'integer', default: 1 })
  attempts!: number;

  @TextArrayColumn('responses_sha256')
  responsesSha256!: string[];

  @Column({ type: 'text', nullable: true })
  error!: string | null;

  @Column({ name: 'first_checked_at', type: 'timestamptz' })
  firstCheckedAt!: Date;

  @Column({ name: 'checked_at', type: 'timestamptz' })
  checkedAt!: Date;
}
