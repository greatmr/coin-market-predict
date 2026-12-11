import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { LeaseService } from '../pipeline/lease.service.js';

import { BACKTEST_ENTITIES } from './entities/backtest.entity.js';
import { LabCheckService } from './lab-check.service.js';
import { LabForwardService } from './lab-forward.service.js';
import { LabStrategyStore } from './lab-store.service.js';
import { LabViewService } from './lab-view.service.js';

/**
 * Backtest Lab (docs/backtest-lab.md, docs/adr/0022-backtest-lab.md): the paper accounts of the
 * Lab's frozen strategies (A, B, C, S, E), backtest and forward phase. PAPER ONLY: no order, no exchange
 * key, no connection to the trade-bot. It reads the stored observations; nothing else reads it.
 */
@Module({
  imports: [TypeOrmModule.forFeature(BACKTEST_ENTITIES)],
  providers: [LeaseService, LabStrategyStore, LabForwardService, LabCheckService, LabViewService],
  exports: [LabStrategyStore, LabForwardService, LabCheckService, LabViewService],
})
export class BacktestLabModule {}
