import { BfFuturesCandleArchive, BfSpotCandleArchive } from './bf-candle-archive.entity.js';
import { BfFuturesCandle } from './bf-futures-candle.entity.js';
import { BfFuturesObservation } from './bf-futures-observation.entity.js';
import { BfFuturesSeries } from './bf-futures-series.entity.js';
import { BfObservation } from './bf-observation.entity.js';
import { BfPlan } from './bf-plan.entity.js';
import { BfSpotCandle } from './bf-spot-candle.entity.js';
import { BfSpotSeries } from './bf-spot-series.entity.js';
import { BfSpotTrade } from './bf-spot-trade.entity.js';
import { BfTradeMinute } from './bf-trade-minute.entity.js';

export {
  BfFuturesCandle,
  BfFuturesCandleArchive,
  BfFuturesObservation,
  BfFuturesSeries,
  BfObservation,
  BfPlan,
  BfSpotCandle,
  BfSpotCandleArchive,
  BfSpotSeries,
  BfSpotTrade,
  BfTradeMinute,
};

/** The LBank backfill's own tables (M032, docs/adr/0023-lbank-backfill.md). */
export const BACKFILL_ENTITIES = [
  BfPlan,
  BfSpotSeries,
  BfSpotCandle,
  BfSpotCandleArchive,
  BfSpotTrade,
  BfTradeMinute,
  BfFuturesSeries,
  BfFuturesCandle,
  BfFuturesCandleArchive,
  BfObservation,
  BfFuturesObservation,
];
