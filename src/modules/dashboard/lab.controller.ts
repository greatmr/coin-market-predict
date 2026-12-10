import {
  Controller,
  Get,
  NotFoundException,
  Param,
  Query,
  Res,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { Response } from 'express';

import { ErrorCodes } from '../../common/dto/error-codes.js';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe.js';

import { RequirePermission } from '../auth/auth.guard.js';
import { panelAsset } from '../backtest-lab/lab-panel.js';
import { LabViewService } from '../backtest-lab/lab-view.service.js';

import {
  type LabForwardQueryDto,
  LabForwardQuerySchema,
  LabPanelFileSchema,
} from './dto/lab.dto.js';

/**
 * Backtest Lab tab (docs/backtest-lab.md, ADR-0022): the Lab's own page with its saved backtests, and
 * the stored forward paper test. PAPER ONLY, read-only; behind the dashboard sign-in (`lab:read`),
 * never with an API token.
 */
@Controller('lab')
export class LabController {
  constructor(private readonly view: LabViewService) {}

  /**
   * Each strategy's continuous paper account (whole and forward phase), trades, days, equity
   * curve and open positions, as the worker stored them (README § 5.1; field names are stable).
   */
  @RequirePermission('lab:read')
  @Get('forward')
  forward(@Query(new ZodValidationPipe(LabForwardQuerySchema)) q: LabForwardQueryDto) {
    return this.view.forward(q.unless);
  }

  /**
   * One file of the Lab's panel (README § 2.1), byte for byte as delivered (pinned), for the tab's
   * sandboxed same-origin iframe. The page has its own CSP: its inline scripts by hash, this origin
   * only, framed only by this origin.
   */
  @RequirePermission('lab:read')
  @Get('backtest/:file')
  panel(@Param('file') file: string, @Res() res: Response): void {
    const name = LabPanelFileSchema.safeParse(file);
    if (!name.success)
      throw new NotFoundException({
        message: 'Not a Backtest Lab panel file',
        code: ErrorCodes.LAB_FILE_NOT_FOUND,
      });
    let asset;
    try {
      asset = panelAsset(name.data);
    } catch (err) {
      throw new ServiceUnavailableException({
        message: err instanceof Error ? err.message : 'Backtest Lab panel file unavailable',
        code: ErrorCodes.LAB_FILE_CHANGED,
      });
    }
    for (const [k, v] of Object.entries(asset.headers)) res.setHeader(k, v);
    res.status(200).type(asset.contentType).send(asset.body);
  }
}
