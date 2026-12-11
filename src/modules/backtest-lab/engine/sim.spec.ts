import { describe, expect, it } from 'vitest';

import { TEST_SIM_CHECKS, runTestSim, testSimLine } from '../lab-test-sim.js';

/**
 * PROMPT § 7.1 on the TypeScript engine: the Lab's `engine/test_sim.js`, ported check for check in
 * `lab-test-sim.ts` (kept outside engine/ so that `lab:check` runs it too). The Lab's acceptance:
 * "passes 64 fails 0".
 */
describe('Backtest Lab engine, Sim (PROMPT § 7.1)', () => {
  it("the Lab's test_sim checks pass on the port: passes 64, fails 0", () => {
    const r = runTestSim();
    expect(r).toEqual({ passes: TEST_SIM_CHECKS, fails: 0, failures: [] });
    expect(testSimLine(r)).toBe('passes 64 fails 0');
  });
});
