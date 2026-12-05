# ADR-0019: Research API delta, bulk paths and a higher token budget

Status: accepted, 2026-12-05 (operator request "Backend Rate Limit Fix", for the Backtest Lab).
Builds on [ADR-0018](0018-personal-api-tokens.md). Reference: [docs/api-tokens.md](../api-tokens.md).

## Context

- The Backtest Lab reads every LBank observation's price path. On 2026-12-05, with 1,546
  observations, a first load took about 36 min: about 1,505 requests and 445 MB, about 300 KB per
  path, one `GET /api/observations/:id/path` each. The 120 requests per token per minute of
  ADR-0018 is the bottleneck. A refresh is about 1,500 `path?unless=` requests again, even when
  little changed.
- A path is built on read from the stored series (`PricePathService`): measured on a production
  copy, 18 ms and 27 KB for a new event, 86 ms (p95 156 ms) and about 540–685 KB for a full
  168-hour window. Raising the limit alone would move the cost to the database, not remove it.
- The API does not compress. nginx gzipped only some types before 9eaf400.

## Decision

1. **Delta route** `GET /api/observations/changes?since=<cursor>&limit=` (1–2000, default 500).
   It returns only the series that changed since the cursor, each as a tail that replaces the held
   series from an offset.
   - **Change log** (`research_change`, M025), written only by triggers on the tables behind a
     path. Each row says that series `key` of kind O / F / S / Q / K may differ from `from_at` on.
     The trigger records the writing transaction id. Appended minutes are not logged: they become
     part of a path only when its data-through moves, and that move is logged from the old value.
     Only writes below an existing data-through are logged: a filled gap, a late trade check, a late
     quote or candle. A change in stored values or status logs `infinity` (header only).
   - **Cursor**: base64url JSON holding a snapshot xmin, a transaction id and never a clock time.
     Every transaction below it had finished when it was issued, so `xid >= cursor` misses no
     committed change. Re-reading a few rows is harmless, because applying a tail is idempotent.
     A paged sequence also carries the xmin of its first page and the last observation id sent.
   - **Reset**: no cursor (`NO_CURSOR`), or a cursor older than the retention horizon
     (`CURSOR_EXPIRED`, table `research_change_horizon`). The answer is `full: true` with no items
     and a fresh `nextCursor`: load everything (bulk), then poll. A cursor this server did not issue
     gets 400 `RESEARCH_CURSOR_INVALID`.
   - **Item**: header fields equal to `/path`, `from: { spot, futures, candles }` offsets (`null` =
     unchanged), and each changed series from its offset. The Spot tail restarts at the last traded
     minute before the change, because a quiet minute repeats the previous price.
   - **Not in an item**: `available`, `reason`, `drawFrom`, `drawBasis`, `gaps`, `minuteRange` and
     `milestones`. These are derived on read from the whole path. A client that needs them for one
     event reads `/path?unless=<sig>`.
   - `removed` lists observations that no longer exist.
   - **Retention**: rows older than `RESEARCH_CHANGES_RETENTION_HOURS` (default 6) are pruned in the
     observation job's full sweep. The horizon moves past every pruned transaction.
2. **Bulk route** `GET /api/research/paths?ids=<uuid,…>` (1–50), or paged with `?after=<cursor>&limit=`
   (1–50, by crawl time then id). Each item is exactly the `/path` response at the same `now`
   (tested). The response stops at `RESEARCH_MAX_RESPONSE_BYTES` (default 10 MiB):
   - ids mode lists what was left in `remaining`;
   - page mode continues with `nextCursor`.

   Each page carries `changesCursor`, taken before reading, to start polling with. At most
   `API_TOKEN_MAX_BULK` (default 2) bulk or delta requests per token run at once. A third gets
   429 with `Retry-After: 2`.

3. **Compression** in nginx, not in the API: gzip level 5 for JSON and NDJSON on `/api/` and
   `/api/research/`, with `Vary`, in both configs. A full path is 685 KB raw and 116 KB at level 5,
   which takes 6 ms. A unit spec keeps those directives in place.
4. **List signatures and 304**:
   - Every `GET /api/observations` row gains `pathSig`, the `sig` its `/path` would have now.
   - The list's ETag now answers 304. The Fetch standard adds `Cache-Control: no-cache` to any
     request that sets `If-None-Match` itself, so Express never answered 304.
   - `conditionalGet` drops that directive on `/api` GET / HEAD. Nothing caches `/api`
     (`proxy_no_cache`), so there is nothing for it to bypass.
5. **Budget**:
   - `API_TOKEN_RATE_LIMIT_PER_MIN` default 600, up from 120.
   - Every allowed Bearer response and the per-token 429 carry `X-RateLimit-Limit`, `-Remaining`
     and `-Reset` (seconds), exposed to CORS clients.
   - Unchanged: the 20 failed authentications per IP per minute, the one 401 for every unusable
     token, and the Bearer allowlist. Both new routes are GET only (`@BearerBulk`).

## Numbers (production copy of 2026-12-03, 623 observations; scratch clone, since dropped)

| Case                                                   | Requests | Server time | Raw    | gzip    |
| ------------------------------------------------------ | -------- | ----------- | ------ | ------- |
| Full load, pages of 50                                 | 21       | 18.8 s      | 160 MB | 27.7 MB |
| Refresh one minute later (615 open windows, 619 items) | 1        | 1.25 s      | 1.7 MB | 251 KB  |
| Quiet refresh                                          | 1        | 2 ms        | —      | —       |

At 1,546 observations this is about 50 requests and 47 s of server time for a full load (about
70 MB gzipped), and 1–2 requests and about 3 s for a refresh.

Trigger cost on that copy:

- updating 615 observations: 97 ms with the triggers, 87 ms without;
- inserting 275,560 appended candles: 1.34 s either way, because those inserts log nothing.

## Consequences

- No rule, status, stored result or existing response field changes. The triggers only insert
  into `research_change`. `/path`, the list and every earlier route keep their shapes; the list
  only gains `pathSig`.
- The change log is bookkeeping, never a rule input. Losing it costs a client one reset, never a
  wrong path.
- **Rollback**:
  - `M025.down()` drops the triggers, their functions and both tables. Use `db:revert` only on a
    database whose data can be rebuilt, otherwise ship a follow-up migration that does the same.
  - Reverting the code removes the routes.
  - `API_TOKEN_RATE_LIMIT_PER_MIN=120` restores the old budget without a deploy of code.
