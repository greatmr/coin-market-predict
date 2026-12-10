import { z } from 'zod';

import { LAB_PANEL_FILES } from '../../backtest-lab/lab.constants.js';

/**
 * `GET /api/lab/forward` (docs/backtest-lab.md § 5): `unless` = the `sig` the tab already holds;
 * while it still matches only `{ unchanged: true, … }` (times and live quotes) returns.
 */
export const LabForwardQuerySchema = z.object({
  unless: z
    .string()
    .regex(/^[0-9a-f]{1,64}$/)
    .optional(),
});
export type LabForwardQueryDto = z.infer<typeof LabForwardQuerySchema>;

/** `GET /api/lab/backtest/:file`: one of the Lab's panel files, nothing else of its folder. */
export const LabPanelFileSchema = z.enum(LAB_PANEL_FILES);
