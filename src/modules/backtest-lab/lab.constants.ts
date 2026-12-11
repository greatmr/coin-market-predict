/**
 * Backtest Lab (docs/backtest-lab.md, docs/adr/0022-backtest-lab.md): a paper forward test of the Lab
 * team's frozen Futures strategies (`strategies.ts`) on this database's stored data. PAPER ONLY: nothing
 * here places an order, holds an exchange key or talks to the trade-bot.
 */

/**
 * The engine (`engine/sim.ts`, `engine/opt.ts`): the Lab's `engine/sim.js` and `engine/opt.js` ported to
 * TypeScript line for line, with the same floating-point steps. PROMPT § 0: a port must pass the golden
 * check of § 7 row by row before anything is shown (docs/backtest-lab.md § 12). Any change to `engine/`
 * is a new version, checked again; the version is part of every stored result's fingerprint.
 */
export const LAB_ENGINE_VERSION = 'lab-engine-ts-1';

/** SHA-256 of the Lab's files the engine and its test were ported from (PROMPT_EN.txt, 2026-12-11). */
export const LAB_ENGINE_PORTED_FROM: Readonly<Record<string, string>> = {
  'engine/sim.js': 'e58d42cfe9f1df249976926fb424cdd6a573ba51563fd90c40f65f43744dcc54',
  'engine/opt.js': 'd74a151927b9c01bf98200cbefe25ebbcca5449d97c6f7911b8dab310a4af77d',
  'engine/test_sim.js': '0bc59e4164dc52c545c9c8d43d5b9e2fb475fca105310ca5883175d5dc6adec9',
};

export const LAB_STRATEGY_KEYS = ['A', 'B', 'C', 'S', 'E'] as const;
export type LabStrategyKey = (typeof LAB_STRATEGY_KEYS)[number];

/** Display names (the Lab's own, from its 2026-12-10 files; strategies_5.json carries none). */
export const LAB_DISPLAY_NAMES: Readonly<Record<LabStrategyKey, string>> = {
  A: 'A - Long, low risk',
  B: 'B - Long, instant, low risk',
  C: 'C - Long, high risk',
  S: 'S - Short',
  E: 'E - Long, 2 stars+, wait 1 min, 4 h',
};

/** The cost assumptions of PROMPT § 1.2 (the Lab's, not exchange data); every strategy must carry them. */
export const LAB_COSTS = {
  mmrPct: 0.5,
  feePct: 0.1,
  slipPct: 0.05,
  fundPct8h: 0,
  gapFill: true,
} as const;

/** One paper account per strategy, from the first signal on, never reset (PROMPT § 2). */
export const LAB_CAPITAL_USDT = 1000;

/**
 * The first signal of the data (PROMPT § 1.4: "from 27 Nov 2026"). Events whose observation starts
 * before this are not part of the account.
 */
export const LAB_FIRST_SIGNAL_AT = '2026-11-27T00:00:00.000Z';

/**
 * Version of how this worker builds events and stores results (not a rule: the rules are the Lab's,
 * named by their hash). A change of the event build or of the stored view is a new version.
 */
export const LAB_FORWARD_VERSION = 'lab-forward-2';

/**
 * The golden snapshot (PROMPT § 7.2: "data up to 2026-12-10 08:34 UTC"; golden_summary.json
 * "2026-12-10T08:34Z"): its newest candle minute is 08:33, ending at 08:34 (the Lab's saved reports
 * of the 12-10 delivery: dataThrough 08:33:00), so minutes before 08:34. Checked on the
 * production copy of 2026-12-10 20:40 UTC: with this cut all 1,351 rows and all totals of the five
 * strategies are equal; with minutes before 08:35, the one trade still open (T) differs. Rows stored
 * by 08:40 (the Lab read after T's 08:33 candle was stored, at 08:37:14); a later store-time cut
 * gives the same result.
 */
export const LAB_GOLDEN_BEFORE = '2026-12-10T08:34:00.000Z';
export const LAB_GOLDEN_STORED_BY = '2026-12-10T08:40:00.000Z';

/**
 * The golden files (PROMPT § 1.3, § 7.2): the Lab's answer key for the 2026-12-10 08:34 UTC snapshot,
 * byte for byte as delivered, kept as test fixtures in `test/fixtures/backtest-lab/golden/` (not in the
 * database: they check the code, docs/backtest-lab.md § 12): the totals, one trade list per strategy
 * and the snapshot's event ids.
 */
export const LAB_GOLDEN_FIXTURES = 'backtest-lab/golden';
export const LAB_GOLDEN_FILES = [
  'golden_summary.json',
  'golden_trades_A.csv',
  'golden_trades_B.csv',
  'golden_trades_C.csv',
  'golden_trades_S.csv',
  'golden_trades_E.csv',
  'snapshot_event_ids.txt',
] as const;
export type LabGoldenFile = (typeof LAB_GOLDEN_FILES)[number];

/** SHA-256 of the golden files, checked whenever they are read. */
export const LAB_GOLDEN_SHA256: Readonly<Record<LabGoldenFile, string>> = {
  'golden_summary.json': '2ef172393cbe2b62d0803c6f848f4e6cd9250fe41f187d8a7352cc854f72d144',
  'golden_trades_A.csv': '9cd0c6d4e01691a01707b265f90323108d9b17f5211ce97668f2807dfcda75a0',
  'golden_trades_B.csv': 'da9e95780bfaee8fdda6f87a455bccd183d7ab5db8feb25d579f6a7ca4814196',
  'golden_trades_C.csv': '241bd31a814a49237c35bcc3961d8de715601392c03e314cc81bae9a6bd93bf2',
  'golden_trades_S.csv': '29bb06ffe2c2ba48c30a4b3dea5cc0f1435d93fbbe01341cb16b9583a32ea762',
  'golden_trades_E.csv': 'c8d8a871ea6ca524bbb2787d52b117503c00dd84259a482a02403dc7a3173a1e',
  'snapshot_event_ids.txt': '2c306551143c92ff076295c85c6baf83803c371fa3e4cc9621300ba4e035f719',
};

/** A hole longer than this inside an open trade is shown as a data gap (PROMPT § 4). */
export const LAB_DATA_GAP_MINUTES = 30;

/** The display clock of the tab (PROMPT § 5.9): Iran time, UTC+3:30, no daylight saving. */
export const LAB_IRAN_OFFSET_MS = 3.5 * 3_600_000;

export const MINUTE_MS = 60_000;
export const HOUR_MS = 3_600_000;
