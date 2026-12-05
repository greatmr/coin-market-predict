import { Controller, Get, Query } from '@nestjs/common';

import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe.js';

import { BearerBulk } from '../auth/auth.guard.js';
import { ResearchService } from '../lbank-observation/research.service.js';

import { type ResearchPathsQueryDto, ResearchPathsQuerySchema } from './dto/observation.dto.js';

/**
 * Research API bulk reads (docs/adr/0019-research-api-delta.md), market-derived data (`data:read`),
 * also with a read-only API token. Read-only.
 */
@Controller('research')
export class ResearchController {
  constructor(private readonly research: ResearchService) {}

  /**
   * Whole price paths, each exactly `GET /api/observations/:id/path`: `ids` (at most 50) or pages of
   * every observation (`after`, `limit` ≤ 50). A response stops below RESEARCH_MAX_RESPONSE_BYTES;
   * what is left is `remaining` (ids) or `nextCursor` (pages). `changesCursor` starts the delta.
   */
  @BearerBulk()
  @Get('paths')
  paths(@Query(new ZodValidationPipe(ResearchPathsQuerySchema)) q: ResearchPathsQueryDto) {
    return this.research.bulk(q);
  }
}
