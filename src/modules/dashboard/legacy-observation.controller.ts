import { Controller, Get, Inject, NotFoundException, Param, Query } from '@nestjs/common';

import { ErrorCodes } from '../../common/dto/error-codes.js';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe.js';

import { APP_CONFIG, type AppConfig } from '../../config/index.js';

import { AllowBearer } from '../auth/auth.guard.js';
import { BackfillPathService } from '../lbank-backfill/backfill-path.service.js';
import { BackfillReadService } from '../lbank-backfill/backfill-read.service.js';
import { BackfillService } from '../lbank-backfill/backfill.service.js';
import { ContextReadService } from '../market-context/context-read.service.js';

import { UuidSchema } from './dto/common.dto.js';
import {
  type LegacyObservationListQueryDto,
  LegacyObservationListQuerySchema,
} from './dto/legacy-observation.dto.js';

const notFound = () =>
  new NotFoundException({
    message: 'no backfilled observation with this id',
    code: ErrorCodes.OBSERVATION_NOT_FOUND,
  });

/**
 * The LBank backfill of the legacy forward-test signals (cohort `legacy-2026-11`,
 * docs/lbank-backfill.md): read-only, in the live `/api/observations` row and `/path` shapes, never
 * mixed with the live observations. `:id` is the backfill row id or the legacy forward event id. List
 * and path accept a read-only API token like their live counterparts.
 */
@Controller('legacy-observations')
export class LegacyObservationController {
  constructor(
    private readonly read: BackfillReadService,
    private readonly paths: BackfillPathService,
    private readonly context: ContextReadService,
    private readonly backfill: BackfillService,
  ) {}

  @AllowBearer()
  @Get()
  async list(
    @Query(new ZodValidationPipe(LegacyObservationListQuerySchema))
    q: LegacyObservationListQueryDto,
  ) {
    const res = await this.read.list({ ...q, search: q.search || undefined });
    const at = await this.context.atSignals(
      res.rows.map((r) => ({ id: r.id, signalAt: r.window?.start ?? null })),
    );
    return {
      ...res,
      rows: res.rows.map((r) => ({
        ...r,
        ...(at.get(r.id) ?? { btcAtSignal: null, ethAtSignal: null, contextAtSignal: null }),
      })),
    };
  }

  /** Counts per Spot and Futures status of the cohort. */
  @Get('summary')
  async summary() {
    return this.read.counts();
  }

  /** The run's progress (phase, pause, downloads, trade checks, events built), for the Data page. */
  @Get('progress')
  async progress() {
    return this.backfill.progress();
  }

  @Get(':id')
  async detail(@Param('id', new ZodValidationPipe(UuidSchema)) id: string) {
    const d = await this.read.detail(id);
    if (!d) throw notFound();
    return d;
  }

  /** The `/path` shape, plus `pre` (7 days of 1-minute candles before the start) and `reconstructedReference`. */
  @AllowBearer()
  @Get(':id/path')
  async path(@Param('id', new ZodValidationPipe(UuidSchema)) id: string) {
    const p = await this.paths.path(id, new Date());
    if (!p) throw notFound();
    return p;
  }
}

/**
 * `GET /api/observations/:id/pre`: the 7 days of Spot and Futures 1-minute candles before a current
 * observation's window start, from the backfill's one-time download. A separate controller so the live
 * observation routes and answers stay exactly as they are.
 */
@Controller('observations')
export class ObservationPreController {
  constructor(
    private readonly paths: BackfillPathService,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
  ) {}

  @AllowBearer()
  @Get(':id/pre')
  async pre(@Param('id', new ZodValidationPipe(UuidSchema)) id: string) {
    const p = await this.paths.currentPre(id, this.cfg.DATA_SOURCE);
    if (!p)
      throw new NotFoundException({
        message: 'no observation with this id',
        code: ErrorCodes.OBSERVATION_NOT_FOUND,
      });
    return p;
  }
}
