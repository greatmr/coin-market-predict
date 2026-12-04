import { z } from 'zod';

import { CmcIdSchema } from './common.dto.js';

/** `GET /api/reviews?cmcId=`: every review revision of one asset. */
export const ReviewsQuerySchema = z.object({ cmcId: CmcIdSchema });
export type ReviewsQueryDto = z.infer<typeof ReviewsQuerySchema>;

/**
 * `GET /api/reviews/latest`: the current revision of each review whose revision was saved at or
 * after `since` (ISO 8601), oldest first, so a client can page forward by `reviewedAt`.
 */
export const LatestReviewsQuerySchema = z.object({
  since: z
    .string()
    .trim()
    .refine((s) => Number.isFinite(Date.parse(s)), 'since must be an ISO 8601 time')
    .optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});
export type LatestReviewsQueryDto = z.infer<typeof LatestReviewsQuerySchema>;

/** `GET /api/mapping-tasks`: ambiguous LBank mappings by status. */
export const MappingTasksQuerySchema = z.object({
  status: z.enum(['OPEN', 'RESOLVED', 'ALL']).default('OPEN'),
});
export type MappingTasksQueryDto = z.infer<typeof MappingTasksQuerySchema>;
