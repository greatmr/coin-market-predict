import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { AppStateModule } from '../app-state/app-state.module.js';
import { LeaseService } from '../pipeline/lease.service.js';
import { SourcesModule } from '../sources/sources.module.js';

import { ContextReadService } from './context-read.service.js';
import { MARKET_CONTEXT_ENTITIES } from './entities/market-context.entity.js';
import { MarketContextService } from './market-context.service.js';

/**
 * BTC / ETH market context (docs/market-context.md, docs/adr/0020-market-context.md): its job and
 * its reads. Context only: no other module's rule, signal or stored result reads it.
 */
@Module({
  imports: [TypeOrmModule.forFeature(MARKET_CONTEXT_ENTITIES), AppStateModule, SourcesModule],
  providers: [LeaseService, MarketContextService, ContextReadService],
  exports: [MarketContextService, ContextReadService],
})
export class MarketContextModule {}
