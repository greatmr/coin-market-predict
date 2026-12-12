import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { APP_CONFIG } from '../../config/index.js';

import { AppStateModule } from '../app-state/app-state.module.js';
import { AppStateService } from '../app-state/app-state.service.js';
import { LbankObservationModule } from '../lbank-observation/lbank-observation.module.js';
import { LeaseService } from '../pipeline/lease.service.js';
import { ProviderService } from '../sources/provider.service.js';
import { SourceHealthService } from '../sources/source-health.service.js';
import { SourcesModule } from '../sources/sources.module.js';

import { BackfillPathService } from './backfill-path.service.js';
import { BackfillReadService } from './backfill-read.service.js';
import { BACKFILL_SOURCE, createBackfillSource } from './backfill-source.js';
import { BackfillStoreService } from './backfill-store.service.js';
import { BackfillService } from './backfill.service.js';
import { BACKFILL_ENTITIES } from './entities/index.js';

/**
 * LBank backfill of the legacy forward-test signals (docs/lbank-backfill.md, ADR-0023): DATA ONLY.
 * Its own tables, client and job; read-only routes under `/api/legacy-observations` and
 * `/api/observations/:id/pre`. It reads the live observations only to know which pairs and
 * contracts need their 7 days before, and never writes a live table.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([...BACKFILL_ENTITIES]),
    AppStateModule,
    SourcesModule,
    LbankObservationModule,
  ],
  providers: [
    {
      provide: BACKFILL_SOURCE,
      useFactory: createBackfillSource,
      inject: [APP_CONFIG, AppStateService, SourceHealthService, ProviderService],
    },
    LeaseService,
    BackfillStoreService,
    BackfillService,
    BackfillReadService,
    BackfillPathService,
  ],
  exports: [BackfillService, BackfillReadService, BackfillPathService],
})
export class LbankBackfillModule {}
