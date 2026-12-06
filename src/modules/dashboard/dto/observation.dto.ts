import { z } from 'zod';

import { FUTURES_STATUSES } from '../../lbank-observation/futures-rules.js';
import {
  EXPORT_MARKETS,
  STATUS_GROUP_FILTERS,
} from '../../lbank-observation/observation-export.js';
import {
  COVERAGE_FILTERS,
  ELIGIBILITY_CLASSES,
  FLAG_FILTERS,
  OBSERVATION_STATUSES,
  OBS_SORT_KEYS,
} from '../../lbank-observation/observation.constants.js';
import {
  TOP_RISE_LIMIT_MAX,
  TOP_RISE_LOOKBACKS,
  TOP_RISE_STATUS_FILTERS,
  TOP_RISE_VENUES,
} from '../../lbank-observation/top-rises.js';
import {
  CONTEXT_IDS,
  CONTEXT_INTERVALS,
  CONTEXT_KIND,
} from '../../market-context/market-context.constants.js';

const isoDateTime = z
  .string()
  .trim()
  .max(40)
  .refine((s) => !Number.isNaN(Date.parse(s)), 'not a date or time');

/** Filters shared by the observation list, its summary and its export. */
export const ObservationFilterSchema = z.object({
  status: z.enum(OBSERVATION_STATUSES).optional(),
  eligibility: z.enum(ELIGIBILITY_CLASSES).optional(),
  stars: z.coerce.number().int().min(1).max(3).optional(),
  coverage: z.enum(COVERAGE_FILTERS).optional(),
  flags: z.enum(FLAG_FILTERS).optional(),
  /** The Futures side's status (rules lbank-futures-sampled-1). */
  futures: z.enum(FUTURES_STATUSES).optional(),
  from: isoDateTime.optional(),
  to: isoDateTime.optional(),
  search: z.string().trim().max(64).optional(),
});
export type ObservationFilterDto = z.infer<typeof ObservationFilterSchema>;

/** `GET /api/observations`. */
export const ObservationListQuerySchema = ObservationFilterSchema.extend({
  /**
   * `market_context`: only the BTC / ETH context series (`ctx-btc`, `ctx-eth`) instead of the
   * observations (docs/market-context.md § 6). Without it the list is the observations as before.
   */
  kind: z.enum([CONTEXT_KIND]).optional(),
  sort: z.enum(OBS_SORT_KEYS).default('detected'),
  dir: z.enum(['asc', 'desc']).default('desc'),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});
export type ObservationListQueryDto = z.infer<typeof ObservationListQuerySchema>;

/** `GET /api/observations/export.csv`. */
export const ObservationExportQuerySchema = ObservationFilterSchema.extend({
  sort: z.enum(OBS_SORT_KEYS).default('detected'),
  dir: z.enum(['asc', 'desc']).default('desc'),
});
export type ObservationExportQueryDto = z.infer<typeof ObservationExportQuerySchema>;

const calendarDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'not a YYYY-MM-DD date')
  .refine((s) => {
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s);
  }, 'not a calendar date');

/**
 * `GET /api/observations/export/count` and `export.xlsx` (docs § 8e): one CMC id, Asia/Tehran
 * calendar dates of the window start (inclusive), market, stars and status group, combined with AND.
 */
export const ObservationXlsxQuerySchema = z
  .object({
    cmcId: z.coerce.number().int().positive().optional(),
    from: calendarDate.optional(),
    to: calendarDate.optional(),
    market: z.enum(EXPORT_MARKETS).default('all'),
    stars: z.coerce.number().int().min(1).max(3).optional(),
    group: z.enum(STATUS_GROUP_FILTERS).default('all'),
  })
  .refine((q) => !q.from || !q.to || q.from <= q.to, {
    message: '`from` is after `to`',
    path: ['from'],
  });
export type ObservationXlsxQueryDto = z.infer<typeof ObservationXlsxQuerySchema>;

/** `GET /api/observations/export/coins`: the export dialog's coin search. */
export const ObservationExportCoinsQuerySchema = z.object({
  search: z.string().trim().min(1).max(64),
});
export type ObservationExportCoinsQueryDto = z.infer<typeof ObservationExportCoinsQuerySchema>;

/**
 * `GET /api/observations/:id/path`: the whole-window price path of one event's Chart view. `unless`:
 * the signature the chart already holds; while it still matches, only `{ unchanged: true }` returns.
 */
export const ObservationPathQuerySchema = z.object({
  unless: z
    .string()
    .regex(/^[0-9a-f]{1,64}$/)
    .optional(),
  /**
   * `<spot minutes>.<futures points>.<candle minutes>.<hash>` the chart holds: only the tail is sent
   * when it matches. The three-part form of a dashboard from before the candles is accepted (and
   * answered with everything).
   */
  have: z
    .string()
    .regex(/^\d{1,6}\.\d{1,6}(\.\d{1,6})?\.[0-9a-f]{8}$/)
    .optional(),
});
export type ObservationPathQueryDto = z.infer<typeof ObservationPathQuerySchema>;

/**
 * `GET /api/observations/ctx-btc/path` (and ctx-eth; docs/market-context.md § 6): `unless` as above,
 * plus the context's own parameters. An observation id is parsed with ObservationPathQuerySchema.
 */
export const ContextPathQuerySchema = z.object({
  unless: z
    .string()
    .regex(/^[0-9a-f]{1,64}$/)
    .optional(),
  /** `1h` (default) or `1d` rows. */
  interval: z.enum(CONTEXT_INTERVALS).default('1h'),
  /** Only rows (and events) with `t` at or after this instant (ISO time or epoch ms). */
  since: z
    .union([
      z
        .string()
        .regex(/^\d{10,14}$/)
        .transform(Number),
      z.string().datetime({ offset: true }),
    ])
    .transform((v) => new Date(v))
    .refine((d) => Number.isFinite(d.getTime()), 'invalid time')
    .optional(),
  /**
   * `table`: the dashboard tab's newest-first rows with the baselines of `windows` / `levels`;
   * `events`: coverage, events and episodes only (no series).
   */
  view: z.enum(['table', 'events']).optional(),
  windows: z
    .string()
    .regex(/^\d{1,3}(,\d{1,3}){0,7}$/)
    .transform((v) => [...new Set(v.split(',').map(Number))].filter((n) => n >= 1 && n <= 365))
    .pipe(z.array(z.number()).min(1))
    .optional(),
  levels: z
    .string()
    .regex(/^\d{1,3}(\.\d{1,4})?(,\d{1,3}(\.\d{1,4})?){0,5}$/)
    .transform((v) => v.split(','))
    .optional(),
  limit: z.coerce.number().int().min(1).max(2000).default(200),
  before: z
    .string()
    .datetime({ offset: true })
    .transform((v) => new Date(v))
    .optional(),
});
export type ContextPathQueryDto = z.infer<typeof ContextPathQuerySchema>;

/** `:id` of `/api/observations/:id/path`: an observation id, or a context series id. */
export const ObservationPathIdSchema = z.union([z.string().uuid(), z.enum(CONTEXT_IDS)]);

/** `GET /api/observations/top-rises`: one venue's ranking for the Overview (docs § 8d). */
export const TopRisesQuerySchema = z.object({
  venue: z.enum(TOP_RISE_VENUES).default('spot'),
  status: z.enum(TOP_RISE_STATUS_FILTERS).default('all'),
  since: z.enum(TOP_RISE_LOOKBACKS).default('7d'),
  stars: z.coerce.number().int().min(1).max(3).optional(),
  limit: z.coerce.number().int().min(1).max(TOP_RISE_LIMIT_MAX).default(15),
});
export type TopRisesQueryDto = z.infer<typeof TopRisesQuerySchema>;

/** `GET /api/observations/top-rises/coins`: the same filters, one row per CMC id (docs § 8d). */
export const TopRiseCoinsQuerySchema = TopRisesQuerySchema;
export type TopRiseCoinsQueryDto = TopRisesQueryDto;

/**
 * `GET /api/observations/top-rises/history`: one coin's matching events. `asOf` = the coins
 * response's `asOf`, so the lookback bound (and with it the population) is the same.
 */
export const TopRiseHistoryQuerySchema = z.object({
  venue: z.enum(TOP_RISE_VENUES).default('spot'),
  status: z.enum(TOP_RISE_STATUS_FILTERS).default('all'),
  since: z.enum(TOP_RISE_LOOKBACKS).default('7d'),
  stars: z.coerce.number().int().min(1).max(3).optional(),
  cmcId: z.coerce.number().int().positive(),
  asOf: z.coerce.date().optional(),
});
export type TopRiseHistoryQueryDto = z.infer<typeof TopRiseHistoryQuerySchema>;

/** An opaque Research API cursor (base64url; its content is checked by the service). */
const ResearchCursorSchema = z.string().regex(/^[A-Za-z0-9_-]{1,512}$/, 'not a cursor');

/**
 * `GET /api/observations/changes` (docs/adr/0019-research-api-delta.md): without `since`, the
 * answer says to load everything and gives the cursor to start from.
 */
export const ObservationChangesQuerySchema = z.object({
  since: ResearchCursorSchema.optional(),
  /** `market_context`: also the BTC / ETH context rows and events written since the cursor. */
  kinds: z.enum([CONTEXT_KIND]).optional(),
  limit: z.coerce.number().int().min(1).max(2000).default(500),
});
export type ObservationChangesQueryDto = z.infer<typeof ObservationChangesQuerySchema>;

/** `GET /api/research/paths`: `ids` (comma list, at most 50) or pages by (crawl time, id). */
export const ResearchPathsQuerySchema = z
  .object({
    ids: z
      .string()
      .max(50 * 37)
      .transform((v) => [...new Set(v.split(',').map((x) => x.trim().toLowerCase()))])
      .pipe(z.array(z.string().uuid()).min(1).max(50))
      .optional(),
    after: ResearchCursorSchema.optional(),
    limit: z.coerce.number().int().min(1).max(50).default(50),
  })
  .refine((q) => !(q.ids && q.after), { message: 'use ids or after, not both' });
export type ResearchPathsQueryDto = z.infer<typeof ResearchPathsQuerySchema>;
