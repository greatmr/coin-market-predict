import type { NextFunction, Request, Response } from 'express';

/**
 * Lets an explicit `If-None-Match` on an `/api` GET / HEAD be answered with 304 when the ETag still
 * matches (docs/adr/0019-research-api-delta.md). The Fetch standard adds `Cache-Control: no-cache`
 * (and `Pragma: no-cache`) to every request that sets a conditional header itself, and Express then
 * treats the request as always stale. Nothing between the client and the API caches `/api` (nginx:
 * `proxy_no_cache`), so that directive has nothing to bypass here: it is dropped for such requests.
 */
export function conditionalGet(req: Request, _res: Response, next: NextFunction): void {
  if (
    (req.method === 'GET' || req.method === 'HEAD') &&
    req.headers['if-none-match'] &&
    req.originalUrl.startsWith('/api/')
  ) {
    const cc = req.headers['cache-control'];
    if (typeof cc === 'string' && /(?:^|,)\s*no-cache\s*(?:,|$)/i.test(cc))
      delete req.headers['cache-control'];
    if (req.headers.pragma === 'no-cache') delete req.headers.pragma;
  }
  next();
}
