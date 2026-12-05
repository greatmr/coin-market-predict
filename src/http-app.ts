import { RequestMethod } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';

import { AllExceptionsFilter } from './common/filters/all-exceptions.filter.js';
import { ResponseInterceptor } from './common/interceptors/response.interceptor.js';
import { conditionalGet } from './common/security/conditional-get.middleware.js';
import { securityHeaders } from './common/security/security-headers.middleware.js';
import { tokenCors } from './common/security/token-cors.middleware.js';

import type { AppConfig } from './config/index.js';

/** Routes outside the `/api` prefix: MCP keeps its own path (and bearer auth); `/healthz` is the liveness probe. */
export const GLOBAL_PREFIX_EXCLUDES = [
  { path: 'mcp', method: RequestMethod.ALL },
  { path: 'healthz', method: RequestMethod.GET },
];

/** The HTTP setup of the API server, shared by `main.ts` and the HTTP e2e tests. */
export function configureHttpApp(app: NestExpressApplication, cfg: AppConfig): void {
  app.disable('x-powered-by');
  app.use(securityHeaders);
  // An explicit If-None-Match gets its 304 (fetch adds Cache-Control: no-cache to it).
  app.use(conditionalGet);
  // Behind a reverse proxy (nginx, Caddy): real client IPs and HTTPS detection for the session cookie.
  if (cfg.TRUST_PROXY)
    app.set(
      'trust proxy',
      /^\d+$/.test(cfg.TRUST_PROXY) ? Number(cfg.TRUST_PROXY) : cfg.TRUST_PROXY,
    );
  // Dashboard sign-in and permissions: AuthGuard (modules/auth), registered by the dashboard module.
  // JSON API: `/api/*`, every response `{ data, errors }` (see common/dto/api-response.dto.ts).
  app.setGlobalPrefix('api', { exclude: GLOBAL_PREFIX_EXCLUDES });
  app.useGlobalFilters(new AllExceptionsFilter());
  app.useGlobalInterceptors(new ResponseInterceptor());
  // External research clients with a personal API token: read-only CORS, never credentials.
  app.use(
    tokenCors({ tokenOrigins: cfg.API_TOKEN_CORS_ORIGINS, dashboardOrigins: cfg.CORS_ORIGINS }),
  );
  // API only: the dashboard (front/) is served by its own web container, which also proxies /api
  // on the same origin. A dashboard on another host is allowed by CORS_ORIGINS (with the cookie).
  if (cfg.CORS_ORIGINS.length)
    app.enableCors({
      origin: cfg.CORS_ORIGINS,
      credentials: true,
      methods: ['GET', 'POST', 'PATCH', 'DELETE'],
      allowedHeaders: ['content-type', 'accept'],
      // The Excel export states its row count (and its file name) for the dashboard to check.
      exposedHeaders: ['x-row-count', 'content-disposition'],
      maxAge: 600,
    });
  app.enableShutdownHooks();
}
