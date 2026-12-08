# ADR-0021: Signal push stream for the execution client

Status: accepted, 2026-12-08 (operator request: trade-bot should read signals automatically,
without waiting). Builds on [ADR-0018](0018-personal-api-tokens.md) and
[ADR-0019](0019-research-api-delta.md). Reference: [docs/api-tokens.md](../api-tokens.md#signal-push-stream-adr-0021).

## Context

- trade-bot (a separate repository, paper trading) watches the open star events through
  `GET /api/observations`. It read `/version` every 60 s and read the list again only when
  `observations` (the row count) moved, or every 30 minutes.
- An event is created with `spot_status = UNKNOWN` and `reference_status = PENDING`. The observation
  job decides both a minute or two later, after the start minute closes (follow-up run). trade-bot
  trades only `spot: YES`, and the count does not move when Spot is decided. So a new signal
  usually reached its watchlist at the next 30-minute re-read, not at publication.
- The operator asked for the signals to reach trade-bot automatically. They suggested a direct
  database link. That would expose the production database across the internet, outside the token's
  scope, audit and rate limits.

## Decision

1. **Open-signal token.** `SignalFeedService.state()` returns an MD5 over every ACTIVE observation's
   id, status, Spot listing, mapping, reference status and start, plus the count and the newest
   start. A new event, a decided Spot listing or reference, and a closed observation move it.
   Minute updates do not. It is served additively as `signals` in `GET /api/observations/version`.
2. **Push stream.** `GET /api/research/signals/stream` (`@BearerStream`, `data:read`) is
   Server-Sent Events: `hello` on connect, `signals` on every change, `bye` after 5 minutes,
   comments every 20 s. One shared watcher reads the token every 3 s, and only while a stream is
   open. The pipeline calls `notePublished` right after the observation intake commits, so a
   publication is pushed at once with its event ids (`reason: published`). The stream carries no
   rows: the client reads them from the list it already uses.
3. **Under `/api/research/`.** Both nginx layers already proxy that prefix unbuffered with a 300 s
   read timeout, and gzip only JSON. So the stream needs no server configuration change. The
   heartbeat stays below Cloudflare's 100 s idle limit.
4. **Token lifetime.** A Bearer token is checked when a stream opens. The server ends every stream
   after 5 minutes, so a revoked token keeps a stream for at most that long.

## Consequences

- trade-bot hears of a publication within about a second, and of the Spot decision within about 3 s.
  It then reads only the newest events (one page of 100, a few seconds). The whole ACTIVE list
  (about 1,500 events on 2026-12-08: 16 pages, about a minute and 17 MB) it reads only at startup,
  on request and every 30 minutes. Older trade-bot versions keep polling; nothing changes for them.
- The token reads only the ACTIVE rows (index `ix_lbank_observation_status`). That is one cheap
  query every 3 s while a stream is open, and one per `/version` call.
- Read-only. It adds no rule, status or stored value, and never changes what is published.
- Not done: rows in the push (a client still makes one list request per change), and push for
  Tier 2 reviews (`/api/reviews/latest` is still polled).
