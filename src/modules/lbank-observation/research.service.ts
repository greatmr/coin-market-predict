import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';

import { ErrorCodes } from '../../common/dto/error-codes.js';

import { APP_CONFIG, type AppConfig } from '../../config/index.js';

import { type PathChange, PricePathService, type PricePathView } from './price-path.service.js';
import {
  decodeChangesCursor,
  decodePageCursor,
  encodeCursor,
  sinceOf,
  xidBelow,
} from './research-cursor.js';

/** Paths built at once inside one bulk read (each a few small queries; the pool is shared). */
const BUILD_CONCURRENCY = 4;

export interface ChangesPage {
  /** True: this cursor cannot be served from the log; load everything (bulk), then use nextCursor. */
  full: boolean;
  reset: 'NO_CURSOR' | 'CURSOR_EXPIRED' | null;
  items: PathChange[];
  /** Observations named by the log that no longer exist (never expected; listed, not hidden). */
  removed: string[];
  nextCursor: string;
  hasMore: boolean;
}

export interface BulkPage {
  items: PricePathView[];
  /** Requested ids that are not this provider's observations. */
  missing: string[];
  /** Requested ids left out to stay under the size cap, in order: ask for them next. */
  remaining: string[];
  /** Page mode: the cursor of the next page, null after the last one. */
  nextCursor: string | null;
  hasMore: boolean;
  /** Taken before any path was read: start the changes feed here after loading everything. */
  changesCursor: string;
}

const encFrom = (x: string) => `CASE WHEN ${x} IS NULL THEN NULL
       WHEN ${x} = '-infinity' THEN 'FULL' WHEN ${x} = 'infinity' THEN 'NONE'
       ELSE floor(extract(epoch FROM ${x}) * 1000)::bigint::text END`;

/**
 * Every observation with a logged change at or after transaction `$1`, and per series the earliest
 * instant that may differ: S (Spot line), Q (Futures quotes), K (Futures candles). Pair and contract
 * rows reach the observations whose window holds them. Ordered by id, after `$2`, at most `$3`.
 */
const CHANGES_SQL = `
  WITH ch AS (
    SELECT kind, key, min(from_at) AS f FROM research_change WHERE xid >= $1 GROUP BY kind, key
  ), hits AS (
    SELECT key AS id, f AS s, NULL::timestamptz AS q, NULL::timestamptz AS k FROM ch WHERE kind = 'O'
    UNION ALL
    SELECT key, NULL, f, f FROM ch WHERE kind = 'F'
    UNION ALL
    SELECT o.id::text, ch.f, NULL, NULL
      FROM ch JOIN lbank_observation o ON o.pair_id::text = ch.key AND o.observation_end > ch.f
     WHERE ch.kind = 'S'
    UNION ALL
    SELECT f.observation_id::text, NULL, ch.f, NULL
      FROM ch JOIN lbank_futures_observation f ON f.contract = ch.key
      JOIN lbank_observation o ON o.id = f.observation_id AND o.observation_end > ch.f
     WHERE ch.kind = 'Q'
    UNION ALL
    SELECT f.observation_id::text, NULL, NULL, ch.f
      FROM ch JOIN lbank_futures_observation f ON f.contract = ch.key
      JOIN lbank_observation o ON o.id = f.observation_id
       AND (o.observation_end > ch.f OR ch.f = 'infinity')
     WHERE ch.kind = 'K'
  ), per AS (
    SELECT id, min(s) AS s, min(q) AS q, min(k) AS k FROM hits
     WHERE $2::text IS NULL OR id > $2 GROUP BY id
  )
  SELECT per.id, ${encFrom('per.s')} AS s, ${encFrom('per.q')} AS q, ${encFrom('per.k')} AS k,
         lo.id IS NULL AS removed
    FROM per LEFT JOIN lbank_observation lo ON lo.id::text = per.id
   WHERE lo.id IS NULL OR lo.provider_id = $4
   ORDER BY per.id
   LIMIT $3`;

/**
 * Research API (docs/adr/0019-research-api-delta.md): the bulk read of whole price paths and the
 * changes feed that keeps a client's copy current. Read-only over the observation tables; its only
 * write is the retention of its own change log.
 */
@Injectable()
export class ResearchService {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    private readonly paths: PricePathService,
  ) {}

  /** The xmin of a snapshot taken now: every transaction below it has finished. */
  private async xmin(): Promise<string> {
    const [r] = (await this.db.query(
      `SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS x`,
    )) as Array<{ x: string }>;
    return r!.x;
  }

  async changes(cursor: string | undefined, limit: number, now = new Date()): Promise<ChangesPage> {
    const xmin = await this.xmin();
    const reset = (why: ChangesPage['reset']): ChangesPage => ({
      full: true,
      reset: why,
      items: [],
      removed: [],
      nextCursor: encodeCursor({ k: 'c', s: xmin }),
      hasMore: false,
    });
    if (!cursor) return reset('NO_CURSOR');
    const c = decodeChangesCursor(cursor);
    if (!c)
      throw new BadRequestException({
        message: 'Not a changes cursor issued by this server.',
        code: ErrorCodes.RESEARCH_CURSOR_INVALID,
      });
    const [h] = (await this.db.query(
      `SELECT pruned_below::text AS p FROM research_change_horizon WHERE id = 1`,
    )) as Array<{ p: string }>;
    // No row: nothing was ever pruned (prune() always writes it).
    if (h && xidBelow(c.s, h.p)) return reset('CURSOR_EXPIRED');
    // The next sequence starts at the xmin of this sequence's first page.
    const upto = c.u ?? xmin;
    const hits = (await this.db.query(CHANGES_SQL, [
      c.s,
      c.a ?? null,
      limit + 1,
      this.cfg.DATA_SOURCE,
    ])) as Array<{
      id: string;
      s: string | null;
      q: string | null;
      k: string | null;
      removed: boolean;
    }>;
    const page = hits.slice(0, limit);
    const rows = await this.paths.rows(page.filter((x) => !x.removed).map((x) => x.id));
    const items: PathChange[] = [];
    const removed: string[] = [];
    let bytes = 0;
    let sent = 0;
    let cut = false;
    for (let i = 0; i < page.length && !cut; i += BUILD_CONCURRENCY) {
      const batch = page.slice(i, i + BUILD_CONCURRENCY);
      const built = await Promise.all(
        batch.map((x) => {
          const r = rows.get(x.id);
          return r
            ? this.paths.change(
                r,
                { spotMs: sinceOf(x.s), futuresMs: sinceOf(x.q), candlesMs: sinceOf(x.k) },
                now,
              )
            : null;
        }),
      );
      for (const [j, item] of built.entries()) {
        if (item) {
          const size = Buffer.byteLength(JSON.stringify(item));
          if (items.length && bytes + size > this.cfg.RESEARCH_MAX_RESPONSE_BYTES) {
            cut = true;
            break;
          }
          items.push(item);
          bytes += size;
        } else removed.push(batch[j]!.id);
        sent++;
      }
    }
    const hasMore = cut || hits.length > limit;
    return {
      full: false,
      reset: null,
      items,
      removed,
      nextCursor: hasMore
        ? encodeCursor({ k: 'c', s: c.s, u: upto, a: page[sent - 1]!.id })
        : encodeCursor({ k: 'c', s: upto }),
      hasMore,
    };
  }

  /**
   * Whole paths: the ids given (at most 50, in that order), or one page of every observation by
   * (crawl time, id) after `after`. Each item is exactly `GET /api/observations/:id/path`.
   */
  async bulk(
    q: { ids?: string[]; after?: string; limit: number },
    now = new Date(),
  ): Promise<BulkPage> {
    const changesCursor = encodeCursor({ k: 'c', s: await this.xmin() });
    const opts = { maxBytes: this.cfg.RESEARCH_MAX_RESPONSE_BYTES, concurrency: BUILD_CONCURRENCY };
    if (q.ids) {
      const r = await this.paths.paths(q.ids, now, opts);
      return {
        items: r.items,
        missing: r.missing,
        remaining: r.remaining,
        nextCursor: null,
        hasMore: r.remaining.length > 0,
        changesCursor,
      };
    }
    const after = q.after ? decodePageCursor(q.after) : null;
    if (q.after && !after)
      throw new BadRequestException({
        message: 'Not a page cursor issued by this server.',
        code: ErrorCodes.RESEARCH_CURSOR_INVALID,
      });
    const page = (await this.db.query(
      `SELECT id::text AS id, t0::text AS t0 FROM lbank_observation
        WHERE provider_id = $1 AND ($2::timestamptz IS NULL OR (t0, id) > ($2::timestamptz, $3::uuid))
        ORDER BY t0, id LIMIT $4`,
      [this.cfg.DATA_SOURCE, after?.t ?? null, after?.i ?? null, q.limit],
    )) as Array<{ id: string; t0: string }>;
    const r = await this.paths.paths(
      page.map((x) => x.id),
      now,
      opts,
    );
    const last = page[page.length - 1 - r.remaining.length];
    const more = r.remaining.length > 0 || page.length === q.limit;
    return {
      items: r.items,
      missing: r.missing,
      remaining: [],
      nextCursor: more && last ? encodeCursor({ k: 'p', t: last.t0, i: last.id }) : null,
      hasMore: more,
      changesCursor,
    };
  }

  /**
   * Retention of the change log: rows older than RESEARCH_CHANGES_RETENTION_HOURS go, and the
   * horizon moves past every deleted transaction, so an older cursor is answered with a reset
   * instead of silently missing changes.
   */
  async prune(): Promise<number> {
    return this.db.transaction(async (m) => {
      // The database's clock, the one `logged_at` was written with (never a job's simulated time).
      const [r] = (await m.query(
        `WITH d AS (DELETE FROM research_change
                     WHERE logged_at < now() - make_interval(hours => $1) RETURNING xid)
         SELECT count(*)::int AS n, max(xid)::text AS mx FROM d`,
        [this.cfg.RESEARCH_CHANGES_RETENTION_HOURS],
      )) as Array<{ n: number; mx: string | null }>;
      if (r?.mx)
        await m.query(
          `INSERT INTO research_change_horizon (id, pruned_below) VALUES (1, $1::bigint + 1)
           ON CONFLICT (id) DO UPDATE
             SET pruned_below = greatest(research_change_horizon.pruned_below, EXCLUDED.pruned_below)`,
          [r.mx],
        );
      return r?.n ?? 0;
    });
  }
}
