import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { LeaseService } from '../pipeline/lease.service.js';

import { LAB_ENTITIES } from './entities/lab-forward.entity.js';
import { LabForwardService } from './lab-forward.service.js';
import { LabViewService } from './lab-view.service.js';

/**
 * Backtest Lab (docs/backtest-lab.md, docs/adr/0022-backtest-lab.md): the Lab's saved backtests and
 * the forward paper test of its frozen strategies (A, B, C, S, E). PAPER ONLY: no order, no exchange
 * key, no connection to the trade-bot. It reads the stored observations; nothing else reads it.
 */
@Module({
  imports: [TypeOrmModule.forFeature(LAB_ENTITIES)],
  providers: [LeaseService, LabForwardService, LabViewService],
  exports: [LabForwardService, LabViewService],
})
export class BacktestLabModule {}
