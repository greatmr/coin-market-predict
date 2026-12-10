import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Backtest Lab (docs/backtest-lab.md, docs/adr/0022-backtest-lab.md): the Lab team's files, byte for
 * byte as delivered on 2026-12-10 (`vendor/backtest-lab/`: the main handoff and the Strategy E
 * add-on). PAPER ONLY: nothing here places an order, holds an exchange key or talks to the trade-bot.
 */
export const LAB_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../vendor/backtest-lab',
);

/**
 * SHA-256 of every file that decides a result. A changed engine or rule file refuses to load; a new
 * Lab delivery is a deliberate change of these pins (and of the docs), never a silent one.
 */
export const LAB_PINNED_SHA256: Readonly<Record<string, string>> = {
  'engine/sim.js': 'e58d42cfe9f1df249976926fb424cdd6a573ba51563fd90c40f65f43744dcc54',
  'engine/opt.js': 'd74a151927b9c01bf98200cbefe25ebbcca5449d97c6f7911b8dab310a4af77d',
  'engine/package.json': '8005a3491db7d92f36ac66369861589f9c47123d3a7c71e643fc2c06168cd45a',
  'rules/strategies_4.json': '57e2f641f26080cb39a0e3a73222e9e8a486abc38105d7e62435ff88bd507887',
  'rules/strategy_E.json': 'cdb53f41ac7f6eb4da402ca613248ad13490c3de7a32d937e83c47615a49f75d',
  'rules/original_frozen_files/frozen_v6.json':
    '930e2506464a5bd85f368a20e334f607980387c084bb0b25f8cb4262517eddfe',
  'rules/original_frozen_files/frozen_v6b.json':
    '24bb4b753c2bb394ca5fd6d43c1c77cd25f18a3a092f6eaf5444f6f8b53fbaf0',
  'rules/original_frozen_files/frozen_v6c.json':
    '508e62913d7c4eafcaedd3c4017cc61e5e6939e44709700d3915ece578e26571',
  'rules/original_frozen_files/frozen_v6s.json':
    '2f6b7c8d8be5325813df2562ec66e8e52103cdce4f15d22de4cbe09365d124f1',
  'rules/original_frozen_files/frozen_e.json':
    'd8d03ca651bdb45bc3691cac2d359d846ae3e9600ccbd6588bc4d0216f776447',
};

/**
 * The strategy lists, in display order: the main handoff's four, then the add-on's E (its README:
 * "just add its one entry to the list of strategies"). Both files have the same format.
 */
export const LAB_RULE_FILES = ['rules/strategies_4.json', 'rules/strategy_E.json'] as const;

/**
 * Frozen files whose stated hash does not come out of their content with the Lab's `Opt.hash` (the
 * other four do). Each is accepted only as delivered (its bytes are pinned above, and its declared
 * and computed hashes are both named here), and its strategy is flagged `hashVerified: false` until
 * the Lab answers (docs/backtest-lab.md § 9). frozen_e.json: its rule equals strategy_E.json's and
 * opt_v6e.json's; its text is reworded, unlike the other frozen files, which carry `Opt.ruleText`.
 */
export const LAB_HASH_NOT_REPRODUCED: Readonly<
  Record<string, { declared: string; computed: string }>
> = {
  'rules/original_frozen_files/frozen_e.json': { declared: '98941b78', computed: '2b8e0e07' },
};

/** Which frozen file each strategy entry names in `sourceFile`. */
export const LAB_FROZEN_FILES: Readonly<Record<string, string>> = {
  'frozen-v6': 'rules/original_frozen_files/frozen_v6.json',
  'frozen-v6b': 'rules/original_frozen_files/frozen_v6b.json',
  'frozen-v6c': 'rules/original_frozen_files/frozen_v6c.json',
  'frozen-v6s': 'rules/original_frozen_files/frozen_v6s.json',
  'frozen-e': 'rules/original_frozen_files/frozen_e.json',
};

export const LAB_STRATEGY_KEYS = ['A', 'B', 'C', 'S', 'E'] as const;
export type LabStrategyKey = (typeof LAB_STRATEGY_KEYS)[number];

/** The cost assumptions of README § 4.3 (the Lab's, not exchange data); every frozen file must carry them. */
export const LAB_COSTS = {
  mmrPct: 0.5,
  feePct: 0.1,
  slipPct: 0.05,
  fundPct8h: 0,
  gapFill: true,
} as const;

/** One paper account per strategy, from the first signal on, never reset (README § 3). */
export const LAB_CAPITAL_USDT = 1000;

/**
 * The first signal of the data (README § 4.1: "from 27 Nov 2026"). Events whose observation starts
 * before this are not part of the account.
 */
export const LAB_FIRST_SIGNAL_AT = '2026-11-27T00:00:00.000Z';

/**
 * Version of how this worker builds events and stores results (not a rule: the rules are the Lab's,
 * named by their hash). A change of the event build or of the stored view is a new version.
 */
export const LAB_FORWARD_VERSION = 'lab-forward-1';

/**
 * The golden snapshot (README § 6.2: "data to 2026-12-10 08:34 UTC"; golden_summary.json
 * "2026-12-10T08:34Z"): its newest candle minute is 08:33, ending at 08:34 (the Lab's saved reports
 * opt_v6s.json and opt_v6e.json: dataThrough 08:33:00), so minutes before 08:34. Checked on the
 * production copy of 2026-12-10 20:40 UTC: with this cut all 1,351 rows and all totals of the five
 * strategies are equal; with minutes before 08:35, the one trade still open (T) differs. Rows stored
 * by 08:40 (the Lab read after T's 08:33 candle was stored, at 08:37:14); a later store-time cut
 * gives the same result.
 */
export const LAB_GOLDEN_BEFORE = '2026-12-10T08:34:00.000Z';
export const LAB_GOLDEN_STORED_BY = '2026-12-10T08:40:00.000Z';

/** The golden totals (same format, same snapshot): the main handoff's and the E add-on's. */
export const LAB_GOLDEN_SUMMARY_FILES = ['golden_summary.json', 'golden_summary_E.json'] as const;

/** A hole longer than this inside an open trade is shown as a data gap (README § 4.4). */
export const LAB_DATA_GAP_MINUTES = 30;

/** The display clock of the tab (README § 5.2): Iran time, UTC+3:30, no daylight saving. */
export const LAB_IRAN_OFFSET_MS = 3.5 * 3_600_000;

export const MINUTE_MS = 60_000;
export const HOUR_MS = 3_600_000;

/** The panel files served inside the tab (README § 2.1), and nothing else of the folder. */
export const LAB_PANEL_FILES = [
  'Backtest_Lab.html',
  'opt_v6.json',
  'opt_v6b.json',
  'opt_v6c.json',
  'opt_v6s.json',
  'opt_v6e.json',
  'buy_step1.json',
  'buy_step2.json',
  'buy_step3.json',
  'buy_sell_check.json',
  'hist_h2.json',
  'hist_h2b.json',
] as const;
