import { z } from 'zod';

import { FUTURES_STATUSES } from '../../lbank-observation/futures-rules.js';
import {
  OBSERVATION_STATUSES,
  OBS_SORT_KEYS,
} from '../../lbank-observation/observation.constants.js';

const isoDateTime = z
  .string()
  .trim()
  .max(40)
  .refine((s) => !Number.isNaN(Date.parse(s)), 'not a date or time');

/** `GET /api/legacy-observations` (the backfilled legacy cohort, docs/lbank-backfill.md). */
export const LegacyObservationListQuerySchema = z.object({
  status: z.enum(OBSERVATION_STATUSES).optional(),
  futures: z.enum(FUTURES_STATUSES).optional(),
  stars: z.coerce.number().int().min(1).max(3).optional(),
  cmcId: z.coerce.number().int().positive().optional(),
  from: isoDateTime.optional(),
  to: isoDateTime.optional(),
  search: z.string().trim().max(64).optional(),
  sort: z.enum(OBS_SORT_KEYS).default('detected'),
  dir: z.enum(['asc', 'desc']).default('desc'),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});
export type LegacyObservationListQueryDto = z.infer<typeof LegacyObservationListQuerySchema>;
