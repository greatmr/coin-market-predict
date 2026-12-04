# API reference: personal read-only API tokens (Bearer)

For external research clients such as the Backtest Lab. Decision and alternatives:
[ADR-0018](adr/0018-personal-api-tokens.md). Every response is the usual `{ data, errors }`
envelope; an error carries a stable `code`.

## Authentication

- Browser dashboard: the `cp_session` cookie (unchanged).
- External client: `Authorization: Bearer cpt_…` with a token an owner created in the panel
  (_Settings → API tokens_). Only on `GET` / `HEAD`, only on the routes below, only over HTTPS.
  Never put a token in a URL or a request body: they are not read there.
- When a request has a Bearer header, only the token counts (a cookie on it is ignored).

### Routes that accept a token

| Route | Notes |
| --- | --- |
| `GET /api/observations` | the LBank observation list (same query as the dashboard) |
| `GET /api/observations/version` | change token, for cheap polling |
| `GET /api/observations/:id/path` | one event's stored Spot / Futures price path |
| `GET /api/reviews/latest?since=&limit=` | the current revision of each Tier 2 review per (coin, batch), oldest first by `reviewedAt` (`since` inclusive ISO time, `limit` 1–500, default 200); each row carries the plan as decimal strings and the Tier 1 record it was made from. Returns `{ rows, serverTime }`. [ADR-0018 addendum](adr/0018-personal-api-tokens.md#addendum-2026-12-04-current-reviews-for-an-execution-client) |
| `GET /api/research/*` | when built (Research API Request v3); not on this branch yet |

Every other route answers a Bearer request with 403 `BEARER_NOT_ALLOWED`.

### Token endpoints (cookie session only, owner: `tokens:manage`)

All three answer `Cache-Control: no-store`.

```
POST   /api/auth/tokens      { "name": "Backtest Lab", "expiresInDays": 30, "scopes": ["research:read"] }
       201 { data: { id, name, prefix, scopes, expiresAt, revokedAt, lastUsedAt, createdAt, active, token } }
GET    /api/auth/tokens      200 { data: [ { id, name, prefix, scopes, expiresAt, revokedAt, lastUsedAt, createdAt, active } ] }
DELETE /api/auth/tokens/:id  200 { data: { …, revokedAt, active: false } }   (again: no change)
```

`expiresInDays` 1 to `API_TOKEN_MAX_DAYS` (default 90), default 30; `scopes` defaults to
`["research:read"]`, the only scope; `name` 1–60 characters. `token` appears in the create response
only. At most 5 active tokens per user.

## Errors

| Status | `code` | When |
| --- | --- | --- |
| 401 | `TOKEN_INVALID` | any unusable token: unknown, malformed, expired, revoked, wrong scope, user disabled / demoted / deleted (one answer, plus `WWW-Authenticate: Bearer`) |
| 401 | `AUTH_REQUIRED` | no cookie and no Bearer header |
| 403 | `BEARER_NOT_ALLOWED` | Bearer on a write, on a route not listed above, or over plain HTTP |
| 403 | `PERMISSION_DENIED` | token endpoints: the role lacks `tokens:manage` |
| 403 | `WRITE_FORBIDDEN` | token endpoints: cross-origin or non-JSON write (the dashboard's write guard) |
| 404 | `TOKEN_NOT_FOUND` | revoking a token that is not yours or does not exist |
| 409 | `TOKEN_LIMIT_REACHED` | a sixth active token |
| 429 | `RATE_LIMITED` | per-token rate, failed-auth throttle of the client IP, or too many open streams; `Retry-After` in seconds |

## Rate limits

| Limit | Default | Variable |
| --- | --- | --- |
| Requests per token per minute | 120 | `API_TOKEN_RATE_LIMIT_PER_MIN` |
| Failed Bearer authentications per client IP per minute (then 429 for that IP until the minute ends, even with a good token) | 20 | `API_TOKEN_FAILED_AUTH_PER_MIN` |
| Open streaming responses per token (`@BearerStream` routes) | 4 | `API_TOKEN_MAX_STREAMS` |

Fixed one-minute windows, in memory in the `api` process.

## CORS and headers

- Allowed browser origins: `API_TOKEN_CORS_ORIGINS` (exact, comma-separated). Preflight
  (`OPTIONS`) needs no token: allowed origin → 204 with `Access-Control-Allow-Origin: <origin>`,
  `-Methods: GET, HEAD, OPTIONS`, `-Headers: Authorization, Content-Type, If-None-Match`,
  `-Max-Age: 600`; any other origin → 403 without CORS headers.
- Responses to an allowed origin expose `ETag, X-Next-Cursor, Retry-After, X-Request-Id`.
  `Access-Control-Allow-Credentials` is never sent, so `fetch(…, { credentials: 'include' })` fails:
  use the token.
- Every `/api` response has `Vary: Origin`. Bearer responses have `Cache-Control: private, no-cache`.

## Example (browser)

```js
const res = await fetch('https://predict.jahantalab.com/api/observations/version', {
  headers: { Authorization: `Bearer ${token}` },
});
if (res.status === 429) await wait(Number(res.headers.get('Retry-After')) * 1000);
const { data, errors } = await res.json();
```
