# ADR-0018: Personal read-only API tokens for external research clients

Status: accepted, 2026-12-04 (operator request "Dev Bearer Auth and Access Request" v1, for the
Backtest Lab). Reference: [docs/api-tokens.md](../api-tokens.md).

## Context

- The Backtest Lab is a static page used by the owner alone, read-only, paper trading only. It runs
  on another origin than `https://predict.jahantalab.com` (`http://localhost:PORT` or a fixed lab
  origin; not claude.ai, whose CSP blocks fetches to other hosts).
- Every `/api` call needs the `cp_session` cookie (HttpOnly, `SameSite=Strict`), which a page on
  another origin can never send. Only `/mcp` takes a Bearer token (`MCP_READ_TOKEN`, one shared
  secret from the server's environment).
- There was no rate limiting anywhere, and no audit table.

## Options

| Option | For | Against |
| --- | --- | --- |
| A. Credentials: the lab posts username / password to a token endpoint | simplest flow | the password is typed into a page outside our origin; the token carries full permissions unless scoped; a public password endpoint with no rate limit invites brute force |
| B. Redirect login (OAuth 2 authorization code + PKCE) | best practice; the password never leaves our origin; short-lived tokens | needs a registered `redirect_uri` (a `file://` page has origin `null` and cannot be one); authorize / token endpoints, PKCE, refresh, consent: the most work |
| C. Panel-issued personal API token: a signed-in user creates a scoped, expiring, revocable token and pastes it into the lab | no password leaves our origin; same sign-in and lockout as today; scoped, hashed at rest; smallest change, same shape as `MCP_READ_TOKEN` | long-lived (up to 90 days), so it must be handled like a secret; copied by hand once per token |

## Decision

Option C now. Option B can be added later on top (if the lab gets a stable HTTPS origin or more
users): it would mint the same tokens, and the Bearer check below stays as it is.

- **Tokens** (`api_token`, M024): `cpt_` + 32 random bytes (base64url). The plaintext is in the
  create response once; the database keeps its SHA-256 and the first 12 characters (`cpt_` + 8) to
  tell tokens apart. Scopes from an allowlist, today only `research:read` (covers `data:read`
  routes), also enforced by a CHECK constraint. Default 30 days, at most `API_TOKEN_MAX_DAYS` (90);
  at most 5 active per user (row lock on the user, so concurrent creations cannot exceed it).
- **Who**: new permission `tokens:manage`, owner only. Token endpoints `POST / GET / DELETE
  /api/auth/tokens` need the cookie session (and the existing same-origin JSON write guard); a user
  sees and revokes only their own tokens. Panel page _Settings → API tokens_.
- **What a token may do** = its scopes AND its user's current role, checked on every request: the
  user must exist, be active, have no pending password change, still hold `tokens:manage`, and hold
  the route's permission. Deleting the user deletes their tokens.
- **Bearer** only on `GET` / `HEAD` of routes marked `@AllowBearer`; first allowlist:
  `GET /api/observations`, `/api/observations/version`, `/api/observations/:id/path` (the
  `/api/research/*` routes of Research API Request v3 do not exist yet; they get `@AllowBearer`, or
  `@BearerStream` for streaming ones, when they are built). Any other route or method with a Bearer
  header answers 403 `BEARER_NOT_ALLOWED`, before the token is looked at. Over plain HTTP too
  (`API_TOKEN_REQUIRE_HTTPS`, default on; behind the proxies HTTPS is read from
  `X-Forwarded-Proto` via `TRUST_PROXY`). A request with a Bearer header is judged by the token
  alone: a cookie on it is ignored. Tokens are never read from the query string or the body.
- **One 401 for every unusable token** (`TOKEN_INVALID`, `WWW-Authenticate: Bearer`): unknown,
  malformed, expired, revoked, wrong scope, user disabled / demoted / deleted. Every path does the
  same single indexed lookup by hash (malformed input looks up a hash that matches nothing) and a
  constant-time hash comparison. The real reason goes to the audit table only.
- **Limits** (in memory, one `api` process per deployment): `API_TOKEN_RATE_LIMIT_PER_MIN` (120)
  requests per token; `API_TOKEN_FAILED_AUTH_PER_MIN` (20) failed authentications per client IP,
  after which that IP gets 429 for the rest of the minute, even with a good token;
  `API_TOKEN_MAX_STREAMS` (4) open streaming responses per token. 429 carries `Retry-After`.
- **CORS**: a new `API_TOKEN_CORS_ORIGINS` (exact origins; no wildcard, no `null`, never also in
  `CORS_ORIGINS`) gets `Access-Control-Allow-Origin` for `/api/*` with methods `GET, HEAD, OPTIONS`,
  headers `Authorization, Content-Type, If-None-Match`, exposed `ETag, X-Next-Cursor, Retry-After,
  X-Request-Id`, `Max-Age 600`, and never `Access-Control-Allow-Credentials`. Preflights are
  answered before authentication; a preflight from any other origin gets 403 with no CORS headers.
  Every `/api` response carries `Vary: Origin`.
- **Caching**: token endpoints `Cache-Control: no-store`; Bearer responses `private, no-cache`;
  Nginx caches nothing under `/api/`.
- **Audit** (`api_token_event`): `token_created`, `token_revoked`, `auth_failed` (with the internal
  reason), `bearer_refused` (method / route / plain HTTP), `rate_limited`; token id, user id, client
  IP, method, route, time. Never a token. Events survive the deletion of their token or user.
- **Logs**: no code logs request headers; `redact()` also masks anything shaped like `cpt_…`.

## Decided differently from the request, and why

- `CORS_ORIGINS` already exists and means "dashboard origins on another host, **with** the session
  cookie" (ADR-0006, `deploy/docker-compose.api-subdomain.yml`). Reusing it for the lab would either
  give the lab credentialed CORS or break the dashboard on its API subdomain, so the lab's origins
  are a new variable, `API_TOKEN_CORS_ORIGINS`.
- Error codes follow the existing upper-case convention: `BEARER_NOT_ALLOWED`, `TOKEN_INVALID`,
  `RATE_LIMITED`, `TOKEN_LIMIT_REACHED`, `TOKEN_NOT_FOUND` (the request wrote `bearer_not_allowed`).
  JSON fields are camelCase like the rest of the API (`expiresInDays`, `expiresAt`).
- The display prefix is 12 characters, not 8: the first 4 are always `cpt_`.
- Losing `tokens:manage` (being demoted from owner) stops the user's tokens, not only losing the
  route's permission: the stricter reading of "the creating user's current permissions".

## Consequences

- An owner can give an external client read-only access to the allowlisted routes without sharing a
  password, and take it back at once. A leaked token reads those routes until it expires or is
  revoked: treat it like a password.
- Limits are per process. Running several `api` replicas would multiply them (none today).
- The login has no 2FA; it has the five-failure / 15-minute lockout. Token creation needs a cookie
  session, so it inherits that sign-in; it does not ask for the password again.
- Out of scope: OAuth (option B), write access, MCP and admin routes with tokens, tokens in URLs.

## Addendum 2026-12-04: current reviews for an execution client

The operator's separate trade-bot (paper by default, live only as an explicit operator setting) reads
the human Tier 2 decisions, so that it acts only on a review saved as `PLAN_READY` with a `COMPLETE`
plan, and never on a Tier 1 star, the Overview or an observation. No allowlisted route carried
reviews (`GET /api/reviews` needs a `cmcId` and is cookie-only), and option A above (a password in
an outside client) was already rejected.

- New route `GET /api/reviews/latest` (`@AllowBearer`, default permission `data:read`, so the
  existing `research:read` scope covers it): the current revision per (provider, CMC id, batch) via
  `DISTINCT ON … ORDER BY revision DESC`, filtered by `reviewed_at >= since`, ordered by
  `reviewed_at, id`, `limit` 1–500. The mapper (`reviews/latest-review.ts`, pure) passes stored
  values through and adds the Tier 1 record of the review's snapshot (stars, passes, multiples,
  VMC, rank, LBank pairs, ruleset versions, `batch { status, isLive }`); missing values are `null`,
  never derived.
- Read-only: nothing is evaluated, written or ranked, and no strategy rule, ruleset version or
  stored result changes. A review is still review material; what an outside client does with it is
  that client's decision and its own documentation.
- Consequence: a token now also reads reviewer names, rationale and trade plans. Revoke a token
  when its client no longer needs them.
- The route exists in production only after this change is deployed; an older server answers the
  client with 403 `BEARER_NOT_ALLOWED` (or 404).

## Addendum (2026-12-05): delta, bulk and a 600 / min budget

The 120 requests per token per minute made a full load of about 1,500 paths take about 36 min.
[ADR-0019](0019-research-api-delta.md) adds a delta route and a bulk route, gzip for the JSON, and
`X-RateLimit-*` headers. It raises the default to 600 / min and caps bulk / delta concurrency at 2
per token. The failed-auth throttle, the single 401 and the GET-only allowlist are unchanged.
