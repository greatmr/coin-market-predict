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
| `GET /api/observations` | the LBank observation list (same query as the dashboard); each row has `pathSig` (the `sig` its `/path` has now); weak `ETag`, so `If-None-Match` gives 304 |
| `GET /api/observations/version` | change token, for cheap polling; its `signals` block is the open-signal token of the push stream ([below](#signal-push-stream-adr-0021)) |
| `GET /api/observations/:id/path` | one event's stored Spot / Futures price path |
| `GET /api/observations/:id/pre` | the 7 days of Spot and Futures 1-minute candles before that event's window start, from the one-time LBank backfill download ([lbank-backfill.md](lbank-backfill.md#7-api)); live answers are unchanged |
| `GET /api/legacy-observations?sort=&dir=&limit=&offset=` | the legacy forward-test signals rebuilt from LBank data (cohort `legacy-2026-11`), in the `/api/observations` row shape, never mixed with it ([lbank-backfill.md](lbank-backfill.md#7-api)) |
| `GET /api/legacy-observations/:id/path` | one rebuilt event's price path in the `/path` shape, plus `pre` and `reconstructedReference` |
| `GET /api/reviews/latest?since=&limit=` | the current revision of each Tier 2 review per (coin, batch), oldest first by `reviewedAt` (`since` inclusive ISO time, `limit` 1–500, default 200); each row carries the plan as decimal strings and the Tier 1 record it was made from. Returns `{ rows, serverTime }`. [ADR-0018 addendum](adr/0018-personal-api-tokens.md#addendum-2026-12-04-current-reviews-for-an-execution-client) |
| `GET /api/observations/changes?since=&limit=` | only what changed since a cursor ([below](#delta-and-bulk-adr-0019)) |
| `GET /api/research/paths?ids=` or `?after=&limit=` | up to 50 whole paths per request ([below](#delta-and-bulk-adr-0019)) |
| `GET /api/research/signals/stream` | Server-Sent Events: told at once when star events are published or the open-signal token moves ([below](#signal-push-stream-adr-0021)); counts as one streaming response |

Every other route answers a Bearer request with 403 `BEARER_NOT_ALLOWED`.

BTC / ETH market context ([market-context.md § 6](market-context.md#6-api-existing-routes-only),
ADR-0020) rides on the same routes, with no new route:

- `?kind=market_context` on the list;
- `ctx-btc` / `ctx-eth` as the `:id` of `/path`;
- a `context` block in `/version`;
- `?kinds=market_context` on `/changes`;
- `btcAtSignal`, `ethAtSignal` and `contextAtSignal` on every list row.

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
| 400 | `RESEARCH_CURSOR_INVALID` | a `since` / `after` cursor this server did not issue |
| 401 | `TOKEN_INVALID` | any unusable token: unknown, malformed, expired, revoked, wrong scope, user disabled / demoted / deleted (one answer, plus `WWW-Authenticate: Bearer`) |
| 401 | `AUTH_REQUIRED` | no cookie and no Bearer header |
| 403 | `BEARER_NOT_ALLOWED` | Bearer on a write, on a route not listed above, or over plain HTTP |
| 403 | `PERMISSION_DENIED` | token endpoints: the role lacks `tokens:manage` |
| 403 | `WRITE_FORBIDDEN` | token endpoints: cross-origin or non-JSON write (the dashboard's write guard) |
| 404 | `TOKEN_NOT_FOUND` | revoking a token that is not yours or does not exist |
| 409 | `TOKEN_LIMIT_REACHED` | a sixth active token |
| 429 | `RATE_LIMITED` | per-token rate, failed-auth throttle of the client IP, too many open streams, or too many bulk / delta requests at once; `Retry-After` in seconds |

## Rate limits

| Limit | Default | Variable |
| --- | --- | --- |
| Requests per token per minute | 600 (120 before 2026-12-05) | `API_TOKEN_RATE_LIMIT_PER_MIN` |
| Failed Bearer authentications per client IP per minute (then 429 for that IP until the minute ends, even with a good token) | 20 | `API_TOKEN_FAILED_AUTH_PER_MIN` |
| Open streaming responses per token (`@BearerStream` routes) | 4 | `API_TOKEN_MAX_STREAMS` |
| Bulk / delta requests per token running at once (`/api/research/paths`, `/api/observations/changes`; then 429, `Retry-After: 2`) | 2 | `API_TOKEN_MAX_BULK` |
| Largest bulk / delta response (raw JSON; the rest comes on the next page) | 10 MiB | `RESEARCH_MAX_RESPONSE_BYTES` |
| How long a changes cursor stays usable (older: `full: true`, `CURSOR_EXPIRED`) | 6 h | `RESEARCH_CHANGES_RETENTION_HOURS` |

Fixed one-minute windows, in memory in the `api` process. Every allowed Bearer response, and the
per-token 429, carries `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset` (seconds
until the window resets).

## CORS and headers

- Allowed browser origins: `API_TOKEN_CORS_ORIGINS` (exact, comma-separated). Preflight
  (`OPTIONS`) needs no token: allowed origin → 204 with `Access-Control-Allow-Origin: <origin>`,
  `-Methods: GET, HEAD, OPTIONS`, `-Headers: Authorization, Content-Type, If-None-Match`,
  `-Max-Age: 600`; any other origin → 403 without CORS headers.
- Responses to an allowed origin expose `ETag, X-Next-Cursor, Retry-After, X-Request-Id,
  X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset`.
  `Access-Control-Allow-Credentials` is never sent, so `fetch(…, { credentials: 'include' })` fails:
  use the token.
- Every `/api` response has `Vary: Origin`. Bearer responses have `Cache-Control: private, no-cache`.
- JSON is gzipped by nginx (level 5) when the request says `Accept-Encoding: gzip` (browsers always
  do): a full path is about 685 KB raw, 116 KB gzipped.
- A browser `fetch` with your own `If-None-Match` gets 304 when nothing changed (the `no-cache` that
  fetch adds to such a request is ignored on `/api`).

## Example (browser)

```js
const res = await fetch('https://predict.jahantalab.com/api/observations/version', {
  headers: { Authorization: `Bearer ${token}` },
});
if (res.status === 429) await wait(Number(res.headers.get('Retry-After')) * 1000);
const { data, errors } = await res.json();
```

## Delta and bulk (ADR-0019)

Decision and numbers: [ADR-0019](adr/0019-research-api-delta.md). The protocol:

1. `GET /api/observations/changes` without `since`. You get `full: true`, `reset: "NO_CURSOR"`
   and a `nextCursor`. Keep that cursor.
2. Load every path with `GET /api/research/paths?limit=50`, then `?after=<nextCursor>&limit=50`
   until `hasMore` is false. Each item is exactly what `/path` returns.
3. Every so often, `GET /api/observations/changes?since=<cursor>`. Apply each item, repeat while
   `hasMore` is true, then keep the last `nextCursor`.
   - `full: true` (`CURSOR_EXPIRED`, after about 6 h without polling): go to step 2 and keep the
     new cursor.
   - `removed`: drop those observations.
   - An id you do not hold: load it with `GET /api/research/paths?ids=<id>`.

Cursors are opaque strings. Send them back unchanged; never build or compare them.

### Bulk: `GET /api/research/paths`

`ids=<uuid,uuid,…>` (1–50, comma-separated), or `after=<cursor>&limit=` (1–50, default 50; by crawl
time, then id). Not both.

```json
{ "data": {
    "items": [ { "observationId": "…", "sig": "…", "delta": null, "now": "…", "window": {…},
                 "windowOpen": true, "available": {…}, "spot": {…}, "futures": {…} } ],
    "missing": [],              // ids mode: ids that do not exist
    "remaining": [],            // ids mode: ids left out by the 10 MiB cap; ask again for them
    "nextCursor": "eyJrIjoicCIs…",   // page mode: next page, null at the end
    "hasMore": true,
    "changesCursor": "eyJrIjoiYyIs…" },   // taken before this read: a valid start for step 3
  "errors": null }
```

### Changes: `GET /api/observations/changes?since=<cursor>&limit=`

`limit` 1–2000, default 500 (observations per page; the 10 MiB cap may stop a page sooner).

```json
{ "data": {
    "full": false, "reset": null,
    "items": [ {
      "observationId": "…", "sig": "…", "now": "2026-12-05T10:15:02.114Z",
      "window": { "start": "…", "end": "…" }, "windowOpen": true, "available": {…},
      "from": { "spot": 9118, "futures": 1903, "candles": null },
      "spot": { "status": "OPEN", "dataThrough": "…", "highest": {…}, "lowest": {…},
                "coverage": {…}, "line": { "m0": …, "kinds": "VQV", "prices": [ … ], "tradeTimes": [ … ],
                                           "highs": [ … ], "lows": [ … ] }, … },
      "futures": { "observedThrough": "…", "points": { "t": [ … ], "lag": [ … ], "p": [ … ], "src": "…" },
                   "candles": null, … } } ],
    "removed": [],
    "nextCursor": "eyJrIjoiYyIs…", "hasMore": false },
  "errors": null }
```

Applying an item (it replaces, so applying it twice is harmless):

- Header fields (`sig`, `window`, `windowOpen`, `available`, the stored values in `spot` /
  `futures`): replace yours.
- `from.spot = k`: keep the first `k` characters of your `spot.line.kinds`, and the first `n` of
  `prices`, `highs` and `lows`, where `n` = how many of those `k` characters are `V`, `C` or `Q`.
  Keep the first `v` of `tradeTimes`, where `v` = how many are `V`. Append the item's line to each.
  `line: null` means the line is gone.
- `from.futures = k`: keep the first `k` of `points.t`, `lag` and `p` and the first `k` characters
  of `src`, then append the item's points.
- `from.candles = k`: keep the first `k` characters of `candles.kinds`, and the first `n` of
  `highs`, `lows` and `closes`, where `n` = how many of those are `T` or `Z`; append the item's.
- `from.x = null`: that series did not change; the item carries nothing for it.
- Not in an item: `reason`, `drawFrom`, `drawBasis`, `gaps`, `minuteRange`, `milestones`
  (derived from the whole path). For one event's full detail, read
  `/api/observations/:id/path?unless=<sig>`.

## Signal push stream (ADR-0021)

`GET /api/research/signals/stream` keeps one response open and tells an execution client (trade-bot)
the moment the set of open star signals changes, so it does not wait for its next poll. It carries
no rows: on a message, read them from `GET /api/observations` as before.

- Answers `text/event-stream` (not the `{ data, errors }` envelope). `retry: 3000` first, then:
  - `event: hello`: `{ token, open, lastPublishedAt, checkedAt, maxStreamMs }`;
  - `event: signals`: the same fields plus `reason` and `eventIds`. `published` comes when the
    pipeline has just opened events from a published Review Queue (their `lbank_obs_event` ids).
    `changed` comes when the token moved;
  - `event: bye`: the server ends the stream after 5 minutes (`maxStreamMs`). Reconnect at once:
    the token is checked only when a stream opens;
  - `: keep-alive` comment lines every 20 s.
- The token is an MD5 over every ACTIVE observation's id, status, Spot listing, pair mapping,
  reference status and start. A new event, a decided Spot listing or reference, and a closed
  observation move it. New minutes and prices do not. The same value is `signals.token` in
  `/version`, so a client that only polls can compare it too.
- One stream counts against `API_TOKEN_MAX_STREAMS` (4 per token) while it is open, and as one
  request when it opens.

