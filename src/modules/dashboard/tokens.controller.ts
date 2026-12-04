import { Body, Controller, Delete, Get, Header, HttpCode, Param, Post, Req } from '@nestjs/common';
import type { Request } from 'express';

import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe.js';

import { ApiTokenService, type RequestMeta } from '../auth/api-token.service.js';
import { type AuthContext, CurrentAuth, RequirePermission } from '../auth/auth.guard.js';

import { userHttpError } from './auth.controller.js';
import { type CreateApiTokenDto, CreateApiTokenSchema } from './dto/auth.dto.js';
import { UuidSchema } from './dto/common.dto.js';

const metaOf = (req: Request): RequestMeta => ({
  ip: req.ip ?? null,
  method: req.method,
  route: req.originalUrl.split('?')[0] ?? null,
});

/**
 * Your own personal read-only API tokens (docs/adr/0018-personal-api-tokens.md), managed from a
 * cookie session only: the guard refuses a Bearer token on every route here. The token itself is
 * in the create response once and nowhere else, so no response here may be cached.
 */
@RequirePermission('tokens:manage')
@Controller('auth/tokens')
export class TokensController {
  constructor(private readonly tokens: ApiTokenService) {}

  @Post()
  @Header('Cache-Control', 'no-store')
  async create(
    @CurrentAuth() a: AuthContext,
    @Body(new ZodValidationPipe(CreateApiTokenSchema)) body: CreateApiTokenDto,
    @Req() req: Request,
  ) {
    return this.tokens.create(a.user, body, metaOf(req)).catch(userHttpError);
  }

  @Get()
  @Header('Cache-Control', 'no-store')
  list(@CurrentAuth() a: AuthContext) {
    return this.tokens.list(a.user.id);
  }

  @Delete(':id')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async revoke(
    @CurrentAuth() a: AuthContext,
    @Param('id', new ZodValidationPipe(UuidSchema)) id: string,
    @Req() req: Request,
  ) {
    return this.tokens.revoke(a.user.id, id, metaOf(req)).catch(userHttpError);
  }
}
