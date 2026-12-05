import type { NextFunction, Request, Response } from 'express';

export const TOKEN_CORS = {
  methods: 'GET, HEAD, OPTIONS',
  allowHeaders: 'Authorization, Content-Type, If-None-Match',
  exposeHeaders:
    'ETag, X-Next-Cursor, Retry-After, X-Request-Id, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset',
  maxAgeSec: 600,
} as const;

/**
 * CORS for external research clients that call `/api` with a personal API token
 * (docs/adr/0018-personal-api-tokens.md). Their origins (API_TOKEN_CORS_ORIGINS) get read-only CORS
 * and never `Access-Control-Allow-Credentials`, so a browser cannot attach the session cookie to a
 * cross-origin call. Requests without an Origin and from the credentialed dashboard origins
 * (CORS_ORIGINS, handled by `enableCors` as before) pass through untouched. A preflight from any
 * other origin is refused with 403 and no CORS headers, before authentication and any data.
 */
export function tokenCors(opts: {
  tokenOrigins: readonly string[];
  dashboardOrigins: readonly string[];
}) {
  return (req: Request, res: Response, next: NextFunction) => {
    const path = (req.originalUrl ?? req.url).split('?')[0] ?? '';
    if (!path.startsWith('/api/')) return next();
    res.vary('Origin');
    const origin = req.headers.origin;
    if (!origin || opts.dashboardOrigins.includes(origin)) return next();
    const preflight =
      req.method === 'OPTIONS' && req.headers['access-control-request-method'] !== undefined;
    if (!opts.tokenOrigins.includes(origin)) {
      if (preflight) {
        res.status(403).end();
        return;
      }
      return next(); // answered without CORS headers: the browser withholds it from the page
    }
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Expose-Headers', TOKEN_CORS.exposeHeaders);
    if (preflight) {
      res.setHeader('Access-Control-Allow-Methods', TOKEN_CORS.methods);
      res.setHeader('Access-Control-Allow-Headers', TOKEN_CORS.allowHeaders);
      res.setHeader('Access-Control-Max-Age', String(TOKEN_CORS.maxAgeSec));
      res.status(204).end();
      return;
    }
    next();
  };
}
