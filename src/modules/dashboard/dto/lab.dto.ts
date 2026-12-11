import { z } from 'zod';

import { LAB_STRATEGY_KEYS } from '../../backtest-lab/lab.constants.js';

/**
 * `GET /api/lab/forward` (docs/backtest-lab.md § 6): `unless` = the `sig` the tab already holds;
 * while it still matches only `{ unchanged: true, … }` (times and live quotes) returns.
 */
export const LabForwardQuerySchema = z.object({
  unless: z
    .string()
    .regex(/^[0-9a-f]{1,64}$/)
    .optional(),
});
export type LabForwardQueryDto = z.infer<typeof LabForwardQuerySchema>;

/** `GET /api/lab/trades/:strategy/:eventId/chart`: one rule trade of one strategy. */
export const LabTradeParamsSchema = z.object({
  strategy: z.enum(LAB_STRATEGY_KEYS),
  eventId: z.string().uuid(),
});
export type LabTradeParamsDto = z.infer<typeof LabTradeParamsSchema>;
