import { Controller, Get, NotFoundException, Param, Query } from '@nestjs/common';

import { ErrorCodes } from '../../common/dto/error-codes.js';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe.js';

import { RequirePermission } from '../auth/auth.guard.js';
import { LabViewService } from '../backtest-lab/lab-view.service.js';

import {
  type LabForwardQueryDto,
  LabForwardQuerySchema,
  type LabTradeParamsDto,
  LabTradeParamsSchema,
} from './dto/lab.dto.js';

/**
 * Backtest Lab tab (docs/backtest-lab.md, ADR-0022): the stored paper accounts of the Lab's frozen
 * strategies. PAPER ONLY, read-only; behind the dashboard sign-in (`lab:read`), never with an API
 * token.
 */
@Controller('lab')
export class LabController {
  constructor(private readonly view: LabViewService) {}

  /**
   * Each strategy's continuous paper account (whole, backtest phase, forward phase), trades, days,
   * equity curve and open positions, as the worker stored them (PROMPT § 6; field names are stable).
   */
  @RequirePermission('lab:read')
  @Get('forward')
  forward(@Query(new ZodValidationPipe(LabForwardQuerySchema)) q: LabForwardQueryDto) {
    return this.view.forward(q.unless);
  }

  /**
   * One rule trade's chart (PROMPT § 5.8): the trade with its levels, moving stop and hit targets,
   * and its event's Futures 1-minute candles over the whole window, as the worker built them.
   */
  @RequirePermission('lab:read')
  @Get('trades/:strategy/:eventId/chart')
  async chart(@Param(new ZodValidationPipe(LabTradeParamsSchema)) p: LabTradeParamsDto) {
    const chart = await this.view.chart(p.strategy, p.eventId);
    if (!chart)
      throw new NotFoundException({
        message: 'No stored trade of this strategy for this event',
        code: ErrorCodes.LAB_TRADE_NOT_FOUND,
      });
    return chart;
  }
}
