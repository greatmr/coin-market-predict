import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  Optional,
  SetMetadata,
  UnauthorizedException,
  applyDecorators,
  createParamDecorator,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';

import { ErrorCodes } from '../../common/dto/error-codes.js';
import { assertTrustedWrite } from '../../common/security/write-guard.js';

import { APP_CONFIG, type AppConfig } from '../../config/index.js';

import { ApiTokenLimits } from './api-token-limits.js';
import { parseAuthorization } from './api-token.js';
import { ApiTokenService, type RequestMeta } from './api-token.service.js';
import { AuthService } from './auth.service.js';
import type { AppUser } from './entities/app-user.entity.js';
import { type Permission, ROLE_LABELS, can } from './permissions.js';

export const SESSION_COOKIE = 'cp_session';

const PUBLIC_KEY = 'auth:public';
const PERMISSION_KEY = 'auth:permission';
const PASSWORD_CHANGE_KEY = 'auth:allow-password-change';
const BEARER_KEY = 'auth:allow-bearer';
const BEARER_STREAM_KEY = 'auth:bearer-stream';
const BEARER_BULK_KEY = 'auth:bearer-bulk';

/** Reachable without signing in (sign-in and sign-out only). */
export const Public = () => SetMetadata(PUBLIC_KEY, true);
/** The permission a route needs; routes without one need `data:read`. */
export const RequirePermission = (p: Permission) => SetMetadata(PERMISSION_KEY, p);
/** Reachable while the user still has to replace a temporary password (their own account only). */
export const AllowDuringPasswordChange = () => SetMetadata(PASSWORD_CHANGE_KEY, true);
/**
 * Also reachable with a personal read-only API token (`Authorization: Bearer cpt_…`), for GET and
 * HEAD only (docs/adr/0018-personal-api-tokens.md). Every other route refuses a Bearer token.
 */
export const AllowBearer = () => SetMetadata(BEARER_KEY, true);
/** A Bearer route whose response streams (bulk data): limited to API_TOKEN_MAX_STREAMS open per token. */
export const BearerStream = () =>
  applyDecorators(SetMetadata(BEARER_KEY, true), SetMetadata(BEARER_STREAM_KEY, true));

/**
 * A Bearer route that reads many observations in one request (docs/adr/0019-research-api-delta.md):
 * at most API_TOKEN_MAX_BULK in progress per token, so one request counting once against the rate
 * limit cannot multiply the server's work.
 */
export const BearerBulk = () =>
  applyDecorators(SetMetadata(BEARER_KEY, true), SetMetadata(BEARER_BULK_KEY, true));

export interface AuthContext {
  user: AppUser;
  /** The cookie session; empty for a Bearer request. */
  sessionId: string;
  /** The cookie token; empty for a Bearer request. */
  token: string;
  /** Set when the request was authenticated by a personal API token instead of the cookie. */
  apiTokenId?: string;
}
type AuthedRequest = Request & { auth?: AuthContext };

/** The signed-in user of the request (set by AuthGuard). */
export const CurrentAuth = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): AuthContext | undefined =>
    ctx.switchToHttp().getRequest<AuthedRequest>().auth,
);

export function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      try {
        return decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const BEARER_METHODS = new Set(['GET', 'HEAD']);

/**
 * Every `/api` route: writes must be same-origin JSON; then a valid session is required (unless
 * `@Public`), a pending password change blocks everything but the account routes, and the route's
 * permission is checked against the user's role. `/mcp` (bearer tokens) and `/healthz` are not
 * under `/api` and keep their own rules. Registered globally by the dashboard module.
 *
 * A request with `Authorization: Bearer …` is judged by its token alone (the cookie is ignored):
 * GET / HEAD on an `@AllowBearer` route only, over HTTPS, and every unusable token gets the same
 * 401. Failed attempts are throttled per client IP, good ones per token.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly auth: AuthService,
    /** CORS_ORIGINS: dashboard origins on another host whose writes are trusted. */
    @Optional()
    @Inject(APP_CONFIG)
    private readonly cfg?: Pick<AppConfig, 'CORS_ORIGINS' | 'API_TOKEN_REQUIRE_HTTPS'>,
    @Optional() private readonly tokens?: ApiTokenService,
    @Optional() private readonly limits?: ApiTokenLimits,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (ctx.getType() !== 'http') return true;
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const path = req.originalUrl.split('?')[0] ?? '';
    if (!path.startsWith('/api/')) return true;
    const targets = [ctx.getHandler(), ctx.getClass()];
    const authz = parseAuthorization(req.headers.authorization);
    if (authz.kind === 'bearer')
      return this.bearer(
        req,
        ctx.switchToHttp().getResponse<Response>(),
        authz.token,
        targets,
        path,
      );
    if (UNSAFE.has(req.method)) assertTrustedWrite(req, this.cfg?.CORS_ORIGINS ?? []);

    const token = readCookie(req.headers.cookie, SESSION_COOKIE);
    const found = await this.auth.userForToken(token);
    if (found && token) req.auth = { ...found, token };
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC_KEY, targets)) return true;

    if (!found)
      throw new UnauthorizedException({
        message: 'Sign in to continue.',
        code: ErrorCodes.AUTH_REQUIRED,
      });
    if (
      found.user.mustChangePassword &&
      !this.reflector.getAllAndOverride<boolean>(PASSWORD_CHANGE_KEY, targets)
    )
      throw new ForbiddenException({
        message: 'Choose a new password to continue.',
        code: ErrorCodes.PASSWORD_CHANGE_REQUIRED,
      });
    const needed =
      this.reflector.getAllAndOverride<Permission>(PERMISSION_KEY, targets) ?? 'data:read';
    if (!can(found.user.role, needed))
      throw new ForbiddenException({
        message: `The ${ROLE_LABELS[found.user.role]} role can't do this.`,
        code: ErrorCodes.PERMISSION_DENIED,
      });
    return true;
  }

  private async bearer(
    req: AuthedRequest,
    res: Response,
    raw: string,
    targets: Parameters<Reflector['getAllAndOverride']>[1],
    path: string,
  ): Promise<boolean> {
    const meta: RequestMeta = { ip: req.ip ?? null, method: req.method, route: path };
    const ipKey = req.ip ?? 'unknown';
    if (!this.tokens || !this.limits) throw invalidToken(res);

    const blocked = this.limits.failedAuth.peek(ipKey);
    if (!blocked.allowed) throw rateLimited(res, blocked.retryAfterSec);

    const refuse = (reason: string, message: string) => {
      this.tokens!.record('bearer_refused', { reason }, meta);
      return new ForbiddenException({ message, code: ErrorCodes.BEARER_NOT_ALLOWED });
    };
    if (!BEARER_METHODS.has(req.method))
      throw refuse('method', 'API tokens are read-only: GET and HEAD only.');
    if (!this.reflector.getAllAndOverride<boolean>(BEARER_KEY, targets))
      throw refuse('route', 'This route does not accept API tokens.');
    if ((this.cfg?.API_TOKEN_REQUIRE_HTTPS ?? true) && !req.secure)
      throw refuse('plain_http', 'API tokens are accepted over HTTPS only.');

    const needed =
      this.reflector.getAllAndOverride<Permission>(PERMISSION_KEY, targets) ?? 'data:read';
    const result = await this.tokens.authenticate(raw, needed);
    if (!result.ok) {
      this.limits.failedAuth.hit(ipKey);
      this.tokens.record(
        'auth_failed',
        { tokenId: result.tokenId, userId: result.userId, reason: result.reason },
        meta,
      );
      throw invalidToken(res);
    }
    const rate = this.limits.perToken.hit(result.tokenId);
    if (!rate.allowed) {
      this.tokens.record(
        'rate_limited',
        { tokenId: result.tokenId, userId: result.user.id, reason: 'per_token' },
        meta,
      );
      res.setHeader('X-RateLimit-Limit', String(this.limits.perToken.max));
      res.setHeader('X-RateLimit-Remaining', '0');
      res.setHeader('X-RateLimit-Reset', String(rate.retryAfterSec));
      throw rateLimited(res, rate.retryAfterSec);
    }
    res.setHeader('X-RateLimit-Limit', String(rate.limit));
    res.setHeader('X-RateLimit-Remaining', String(rate.remaining));
    res.setHeader('X-RateLimit-Reset', String(rate.resetSec));
    if (this.reflector.getAllAndOverride<boolean>(BEARER_BULK_KEY, targets)) {
      const release = this.limits.bulk.acquire(result.tokenId);
      if (!release) {
        this.tokens.record(
          'rate_limited',
          { tokenId: result.tokenId, userId: result.user.id, reason: 'bulk' },
          meta,
        );
        throw rateLimited(res, 2, 'Too many bulk reads in progress for this token.');
      }
      res.once('close', release);
    }
    if (this.reflector.getAllAndOverride<boolean>(BEARER_STREAM_KEY, targets)) {
      const release = this.limits.streams.acquire(result.tokenId);
      if (!release) {
        this.tokens.record(
          'rate_limited',
          { tokenId: result.tokenId, userId: result.user.id, reason: 'streams' },
          meta,
        );
        throw rateLimited(res, 5, 'Too many streaming responses open for this token.');
      }
      res.once('close', release);
    }
    req.auth = { user: result.user, sessionId: '', token: '', apiTokenId: result.tokenId };
    res.setHeader('Cache-Control', 'private, no-cache');
    return true;
  }
}

/** The one answer for every unusable token: no hint of why. */
function invalidToken(res: Response) {
  res.setHeader('WWW-Authenticate', 'Bearer realm="coins-predicts"');
  return new UnauthorizedException({
    message: 'Invalid or expired API token.',
    code: ErrorCodes.TOKEN_INVALID,
  });
}

function rateLimited(res: Response, retryAfterSec: number, message = 'Too many requests.') {
  res.setHeader('Retry-After', String(retryAfterSec));
  return new HttpException({ message, code: ErrorCodes.RATE_LIMITED }, 429);
}
