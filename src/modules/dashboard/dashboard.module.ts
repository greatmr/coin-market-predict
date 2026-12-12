import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';

import { AgentModule } from '../agent/agent.module.js';
import { AuthGuard } from '../auth/auth.guard.js';
import { AuthModule, OwnerBootstrap } from '../auth/auth.module.js';
import { BacktestLabModule } from '../backtest-lab/backtest-lab.module.js';
import { ForwardTestModule } from '../forward-test/forward-test.module.js';
import { LbankBackfillModule } from '../lbank-backfill/lbank-backfill.module.js';
import { LbankObservationModule } from '../lbank-observation/lbank-observation.module.js';
import { MarketContextModule } from '../market-context/market-context.module.js';
import { PipelineModule } from '../pipeline/pipeline.module.js';
import { ReadModelModule } from '../read-model/read-model.module.js';
import { ReviewsModule } from '../reviews/reviews.module.js';
import { StrategyModule } from '../strategy/index.js';
import { TelegramModule } from '../telegram/telegram.module.js';
import { VenuesModule } from '../venues/venues.module.js';

import { AgentController } from './agent.controller.js';
import { AssetsController } from './assets.controller.js';
import { AuthController } from './auth.controller.js';
import { ChatController } from './chat.controller.js';
import { DashboardController } from './dashboard.controller.js';
import { ForwardController } from './forward.controller.js';
import { LabController } from './lab.controller.js';
import { LbankController } from './lbank.controller.js';
import {
  LegacyObservationController,
  ObservationPreController,
} from './legacy-observation.controller.js';
import { ObservationController } from './observation.controller.js';
import { PipelineController } from './pipeline.controller.js';
import { ResearchController } from './research.controller.js';
import { ReviewsController } from './reviews.controller.js';
import { ScanController } from './scan.controller.js';
import { TelegramAccessController } from './telegram-access.controller.js';
import { TokensController } from './tokens.controller.js';
import { UsersController } from './users.controller.js';

/**
 * The JSON API behind the dashboard (`/api/*`). Every route needs a signed-in user whose role has
 * the route's permission (`AuthGuard`, registered globally here); writes must also be same-origin
 * JSON. Starting the server creates the bootstrap owner when none is active. The only module that
 * imports the domain modules for HTTP, so they stay free of transport code.
 */
@Module({
  imports: [
    ReadModelModule,
    StrategyModule,
    PipelineModule,
    ReviewsModule,
    VenuesModule,
    TelegramModule,
    AuthModule,
    ForwardTestModule,
    LbankObservationModule,
    LbankBackfillModule,
    MarketContextModule,
    BacktestLabModule,
    AgentModule,
  ],
  providers: [{ provide: APP_GUARD, useClass: AuthGuard }, OwnerBootstrap],
  controllers: [
    AuthController,
    TokensController,
    UsersController,
    DashboardController,
    ScanController,
    AssetsController,
    ReviewsController,
    LbankController,
    PipelineController,
    TelegramAccessController,
    ForwardController,
    ObservationController,
    ObservationPreController,
    LegacyObservationController,
    ResearchController,
    AgentController,
    ChatController,
    LabController,
  ],
})
export class DashboardModule {}
