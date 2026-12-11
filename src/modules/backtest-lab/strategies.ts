import type { Assumptions, Rule } from './engine/opt.js';

/**
 * The Backtest Lab's five frozen strategies as code (PROMPT § 1.1: `data/strategies_5.json` of the
 * Lab's 2026-12-11 delivery) and the original frozen files their hashes are taken from (2026-12-08 and
 * 2026-12-10). Values and key order exactly as delivered: a hash is `Opt.hash` of
 * `JSON.stringify({assumptions, account, [main,] strategies})` of the frozen file, so order matters.
 * Each frozen file's own `hash` field is left out: it is not part of the hash, and frozen_e.json's
 * still carried the value the Lab corrected on 2026-12-11.
 *
 * This is the seed of `backtest_strategy` (insert-only); the app reads the strategies from that table
 * and checks each row against these files. Never edit a value here: a changed rule is the Lab's new
 * version, with a new hash and frozenAt (docs/backtest-lab.md § 11). PAPER ONLY, NOT RELIABLE.
 */

/** The paper account of a strategy (PROMPT § 2). */
export interface LabAccountSpec {
  capital: number;
  marginUsdt: number;
  maxOpen: number;
  onePositionPerCoin: boolean;
}

/** One strategy as the Lab delivered it and as `backtest_strategy` stores it. */
export interface LabStrategyEntry {
  id: string;
  label: string;
  hash: string;
  frozenAt: string;
  sourceFile: string;
  text: string;
  rule: Rule;
  account: LabAccountSpec;
  assumptions: Assumptions;
}

/** An original frozen file, without its own `hash` field. */
export interface LabFrozenFile {
  kind: string;
  frozenAt: string;
  replaces?: string;
  label?: string;
  note: string;
  assumptions: Assumptions;
  account: {
    capital: number;
    riskPerTradeUsdt?: number;
    marginUsdt?: number;
    maxOpen?: number;
    onePositionPerCoin: boolean;
  };
  main?: 'long' | 'short';
  strategies: Array<{
    direction: 'long' | 'short';
    entry?: string;
    rule: Rule;
    text: string;
    label: string;
  }>;
}

/** The five strategies in the order A, B, C, S, E. */
export const LAB_STRATEGY_SEED: readonly LabStrategyEntry[] = [
  {
    id: 'A',
    label: 'NOT RELIABLE - paper only',
    hash: '1dc563ed',
    frozenAt: '2026-12-08T12:58:34.633Z',
    sourceFile: 'frozen_v6.json',
    text: 'LONG 10×, margin 10 USDT · only 3★ or more and only if price at entry vs the first Futures quote is below 0% · entry: first candle 1 min after start · SL 5% · TP 4R=20% close 100% · stop not moved after targets · trailing 5% after +10% · time exit 4 h',
    rule: {
      entry: 1,
      sl: 5,
      tpMode: 'r',
      tps: [
        {
          d: 4,
          size: 100,
        },
      ],
      stopMove: 'none',
      trailPct: 5,
      trailAct: 10,
      beTrig: 0,
      beOff: 0,
      holdH: 4,
      filter: {
        k: 'and',
        list: [
          {
            k: 'stars',
            op: '>=',
            v: 3,
          },
          {
            k: 'move',
            op: '<',
            v: 0,
          },
        ],
      },
      side: 'long',
      lev: 10,
      margin: 10,
    },
    account: {
      capital: 1000,
      marginUsdt: 10,
      maxOpen: 0,
      onePositionPerCoin: true,
    },
    assumptions: {
      mmrPct: 0.5,
      feePct: 0.1,
      slipPct: 0.05,
      fundPct8h: 0,
      gapFill: true,
    },
  },
  {
    id: 'B',
    label: 'NOT RELIABLE - paper only',
    hash: '0b76e18d',
    frozenAt: '2026-12-08T14:03:51.308Z',
    sourceFile: 'frozen_v6b.json',
    text: 'LONG 5×, margin 10 USDT · only 3★ or more · entry: first Futures price · SL 10% · TP 1R=10% close 25% / 2R=20% close 25% / 3R=30% close 25% / 4R=40% close 25% · stop not moved after targets · trailing 10% after +20% · time exit 4 h',
    rule: {
      entry: 0,
      sl: 10,
      tpMode: 'r',
      tps: [
        {
          d: 1,
          size: 25,
        },
        {
          d: 2,
          size: 25,
        },
        {
          d: 3,
          size: 25,
        },
        {
          d: 4,
          size: 25,
        },
      ],
      stopMove: 'none',
      trailPct: 10,
      trailAct: 20,
      beTrig: 0,
      beOff: 0,
      holdH: 4,
      filter: {
        k: 'stars',
        op: '>=',
        v: 3,
      },
      side: 'long',
      lev: 5,
      margin: 10,
    },
    account: {
      capital: 1000,
      marginUsdt: 10,
      maxOpen: 0,
      onePositionPerCoin: true,
    },
    assumptions: {
      mmrPct: 0.5,
      feePct: 0.1,
      slipPct: 0.05,
      fundPct8h: 0,
      gapFill: true,
    },
  },
  {
    id: 'C',
    label: 'NOT RELIABLE - paper only',
    hash: '8b8b234e',
    frozenAt: '2026-12-08T15:18:18.309Z',
    sourceFile: 'frozen_v6c.json',
    text: 'LONG 10×, margin 55 USDT, at most 10 open · only 3★ or more and only if price at entry vs the first Futures quote is below 0% · entry: first candle 1 min after start · SL 5% · TP 3R=15% close 100% · stop not moved after targets · trailing 5% after +10% · time exit 12 h',
    rule: {
      entry: 1,
      sl: 5,
      tpMode: 'r',
      tps: [
        {
          d: 3,
          size: 100,
        },
      ],
      stopMove: 'none',
      trailPct: 5,
      trailAct: 10,
      beTrig: 0,
      beOff: 0,
      holdH: 12,
      filter: {
        k: 'and',
        list: [
          {
            k: 'stars',
            op: '>=',
            v: 3,
          },
          {
            k: 'move',
            op: '<',
            v: 0,
          },
        ],
      },
      side: 'long',
      lev: 10,
      margin: 55,
      maxOpen: 10,
    },
    account: {
      capital: 1000,
      marginUsdt: 55,
      maxOpen: 10,
      onePositionPerCoin: true,
    },
    assumptions: {
      mmrPct: 0.5,
      feePct: 0.1,
      slipPct: 0.05,
      fundPct8h: 0,
      gapFill: true,
    },
  },
  {
    id: 'S',
    label: 'NOT RELIABLE - paper only',
    hash: '63bc88a2',
    frozenAt: '2026-12-10T09:44:45.783Z',
    sourceFile: 'frozen_v6s.json',
    text: 'SHORT 10×, margin 55 USDT, at most 10 open · only 3★ or more and only if price at entry vs the first Futures quote is above 0% · entry: first candle 1 min after start · SL 6% · TP 2R=12% close 40% / 3R=18% close 30% / 4R=24% close 30% · stop not moved after targets · trailing 10% after +20% · break-even after +3% (stop at 0.3%) · time exit 12 h',
    rule: {
      entry: 1,
      sl: 6,
      tpMode: 'r',
      tps: [
        {
          d: 2,
          size: 40,
        },
        {
          d: 3,
          size: 30,
        },
        {
          d: 4,
          size: 30,
        },
      ],
      stopMove: 'none',
      trailPct: 10,
      trailAct: 20,
      beTrig: 3,
      beOff: 0.3,
      holdH: 12,
      filter: {
        k: 'and',
        list: [
          {
            k: 'stars',
            op: '>=',
            v: 3,
          },
          {
            k: 'move',
            op: '>',
            v: 0,
          },
        ],
      },
      side: 'short',
      lev: 10,
      margin: 55,
      maxOpen: 10,
    },
    account: {
      capital: 1000,
      marginUsdt: 55,
      maxOpen: 10,
      onePositionPerCoin: true,
    },
    assumptions: {
      mmrPct: 0.5,
      feePct: 0.1,
      slipPct: 0.05,
      fundPct8h: 0,
      gapFill: true,
    },
  },
  {
    id: 'E',
    label: 'NOT RELIABLE - paper only',
    hash: '2b8e0e07',
    frozenAt: '2026-12-10T15:38:33.076Z',
    sourceFile: 'frozen_e.json',
    text: 'LONG 10x, margin 10 USDT · only 2 stars or more, and only if the price at entry is BELOW the first Futures quote · entry: first candle 1 min after start · SL 6% · TP 24% (4R) close 100% · break-even: when +9% (1.5R) the stop moves to entry +0.3% · no trailing · time exit 4 h',
    rule: {
      entry: 1,
      sl: 6,
      tpMode: 'r',
      tps: [
        {
          d: 4,
          size: 100,
        },
      ],
      stopMove: 'none',
      trailPct: 0,
      trailAct: 0,
      beTrig: 9,
      beOff: 0.3,
      holdH: 4,
      filter: {
        k: 'and',
        list: [
          {
            k: 'stars',
            op: '>=',
            v: 2,
          },
          {
            k: 'move',
            op: '<',
            v: 0,
          },
        ],
      },
      side: 'long',
      lev: 10,
      margin: 10,
    },
    account: {
      capital: 1000,
      marginUsdt: 10,
      maxOpen: 0,
      onePositionPerCoin: true,
    },
    assumptions: {
      mmrPct: 0.5,
      feePct: 0.1,
      slipPct: 0.05,
      fundPct8h: 0,
      gapFill: true,
    },
  },
];

/** The original frozen file of each strategy, by the name its `sourceFile` gives. */
export const LAB_FROZEN_FILES: Readonly<Record<string, LabFrozenFile>> = {
  'frozen_v6.json': {
    kind: 'frozen-v6',
    frozenAt: '2026-12-08T12:58:34.633Z',
    note: 'Paper only. Not confirmed. Only signals whose observation starts after frozenAt count as new.',
    assumptions: {
      mmrPct: 0.5,
      feePct: 0.1,
      slipPct: 0.05,
      fundPct8h: 0,
      gapFill: true,
    },
    account: {
      capital: 1000,
      riskPerTradeUsdt: 5,
      onePositionPerCoin: true,
    },
    main: 'short',
    strategies: [
      {
        direction: 'long',
        rule: {
          entry: 1,
          sl: 5,
          tpMode: 'r',
          tps: [
            {
              d: 4,
              size: 100,
            },
          ],
          stopMove: 'none',
          trailPct: 5,
          trailAct: 10,
          beTrig: 0,
          beOff: 0,
          holdH: 4,
          filter: {
            k: 'and',
            list: [
              {
                k: 'stars',
                op: '>=',
                v: 3,
              },
              {
                k: 'move',
                op: '<',
                v: 0,
              },
            ],
          },
          side: 'long',
          lev: 10,
          margin: 10,
        },
        text: 'LONG 10×, margin 10 USDT · only 3★ or more and only if price at entry vs the first Futures quote is below 0% · entry: first candle 1 min after start · SL 5% · TP 4R=20% close 100% · stop not moved after targets · trailing 5% after +10% · time exit 4 h',
        label: 'NOT RELIABLE',
      },
      {
        direction: 'short',
        rule: {
          entry: 15,
          sl: 5,
          tpMode: 'r',
          tps: [
            {
              d: 5,
              size: 100,
            },
          ],
          stopMove: 'none',
          trailPct: 5,
          trailAct: 5,
          beTrig: 5,
          beOff: 0.3,
          holdH: 72,
          filter: {
            k: 'and',
            list: [
              {
                k: 'stars',
                op: '>=',
                v: 2,
              },
              {
                k: 'move',
                op: '>',
                v: 0,
              },
            ],
          },
          side: 'short',
          lev: 10,
          margin: 10,
        },
        text: 'SHORT 10×, margin 10 USDT · only 2★ or more and only if price at entry vs the first Futures quote is above 0% · entry: first candle 15 min after start · SL 5% · TP 5R=25% close 100% · stop not moved after targets · trailing 5% after +5% · break-even after +5% (stop at 0.3%) · time exit 72 h',
        label: 'NOT RELIABLE',
      },
    ],
  },
  'frozen_v6b.json': {
    kind: 'frozen-v6b',
    frozenAt: '2026-12-08T14:03:51.308Z',
    note: 'Paper only. Not confirmed. Only signals whose observation starts after frozenAt count as new.',
    assumptions: {
      mmrPct: 0.5,
      feePct: 0.1,
      slipPct: 0.05,
      fundPct8h: 0,
      gapFill: true,
    },
    account: {
      capital: 1000,
      riskPerTradeUsdt: 5,
      onePositionPerCoin: true,
    },
    strategies: [
      {
        direction: 'long',
        entry: 'first Futures price',
        rule: {
          entry: 0,
          sl: 10,
          tpMode: 'r',
          tps: [
            {
              d: 1,
              size: 25,
            },
            {
              d: 2,
              size: 25,
            },
            {
              d: 3,
              size: 25,
            },
            {
              d: 4,
              size: 25,
            },
          ],
          stopMove: 'none',
          trailPct: 10,
          trailAct: 20,
          beTrig: 0,
          beOff: 0,
          holdH: 4,
          filter: {
            k: 'stars',
            op: '>=',
            v: 3,
          },
          side: 'long',
          lev: 5,
          margin: 10,
        },
        text: 'LONG 5×, margin 10 USDT · only 3★ or more · entry: first Futures price · SL 10% · TP 1R=10% close 25% / 2R=20% close 25% / 3R=30% close 25% / 4R=40% close 25% · stop not moved after targets · trailing 10% after +20% · time exit 4 h',
        label: 'NOT RELIABLE',
      },
    ],
  },
  'frozen_v6c.json': {
    kind: 'frozen-v6c',
    frozenAt: '2026-12-08T15:18:18.309Z',
    replaces: '5cecdac7',
    note: 'Paper only. Not confirmed. Only signals whose observation starts after frozenAt count as new.',
    assumptions: {
      mmrPct: 0.5,
      feePct: 0.1,
      slipPct: 0.05,
      fundPct8h: 0,
      gapFill: true,
    },
    account: {
      capital: 1000,
      marginUsdt: 55,
      maxOpen: 10,
      onePositionPerCoin: true,
    },
    strategies: [
      {
        direction: 'long',
        rule: {
          entry: 1,
          sl: 5,
          tpMode: 'r',
          tps: [
            {
              d: 3,
              size: 100,
            },
          ],
          stopMove: 'none',
          trailPct: 5,
          trailAct: 10,
          beTrig: 0,
          beOff: 0,
          holdH: 12,
          filter: {
            k: 'and',
            list: [
              {
                k: 'stars',
                op: '>=',
                v: 3,
              },
              {
                k: 'move',
                op: '<',
                v: 0,
              },
            ],
          },
          side: 'long',
          lev: 10,
          margin: 55,
          maxOpen: 10,
        },
        text: 'LONG 10×, margin 55 USDT, at most 10 open · only 3★ or more and only if price at entry vs the first Futures quote is below 0% · entry: first candle 1 min after start · SL 5% · TP 3R=15% close 100% · stop not moved after targets · trailing 5% after +10% · time exit 12 h',
        label: 'NOT RELIABLE',
      },
    ],
  },
  'frozen_v6s.json': {
    kind: 'frozen-v6s',
    frozenAt: '2026-12-10T09:44:45.783Z',
    label: 'NOT RELIABLE',
    note: 'Paper only. Not confirmed. Chosen on snapshot 2026-12-10T0834 among 8,128 rules; honest test thin (3 of 5 blocks positive). Only signals after frozenAt count as new.',
    assumptions: {
      mmrPct: 0.5,
      feePct: 0.1,
      slipPct: 0.05,
      fundPct8h: 0,
      gapFill: true,
    },
    account: {
      capital: 1000,
      marginUsdt: 55,
      maxOpen: 10,
      onePositionPerCoin: true,
    },
    strategies: [
      {
        direction: 'short',
        rule: {
          entry: 1,
          sl: 6,
          tpMode: 'r',
          tps: [
            {
              d: 2,
              size: 40,
            },
            {
              d: 3,
              size: 30,
            },
            {
              d: 4,
              size: 30,
            },
          ],
          stopMove: 'none',
          trailPct: 10,
          trailAct: 20,
          beTrig: 3,
          beOff: 0.3,
          holdH: 12,
          filter: {
            k: 'and',
            list: [
              {
                k: 'stars',
                op: '>=',
                v: 3,
              },
              {
                k: 'move',
                op: '>',
                v: 0,
              },
            ],
          },
          side: 'short',
          lev: 10,
          margin: 55,
          maxOpen: 10,
        },
        text: 'SHORT 10×, margin 55 USDT, at most 10 open · only 3★ or more and only if price at entry vs the first Futures quote is above 0% · entry: first candle 1 min after start · SL 6% · TP 2R=12% close 40% / 3R=18% close 30% / 4R=24% close 30% · stop not moved after targets · trailing 10% after +20% · break-even after +3% (stop at 0.3%) · time exit 12 h',
        label: 'NOT RELIABLE',
      },
    ],
  },
  'frozen_e.json': {
    kind: 'frozen-e',
    frozenAt: '2026-12-10T15:38:33.076Z',
    label: 'NOT RELIABLE',
    note: 'Paper only. Not confirmed. Found on snapshot 2026-12-10T0834 by the exit-families search (best FULL-family Long); same pattern as A (wait 1 min, buy only if price fell, close within 4 h) but also takes 2-star signals. Failed the honest hidden-block test (sum -573); kept only to judge it on new signals. Only signals after frozenAt count as forward.',
    assumptions: {
      mmrPct: 0.5,
      feePct: 0.1,
      slipPct: 0.05,
      fundPct8h: 0,
      gapFill: true,
    },
    account: {
      capital: 1000,
      marginUsdt: 10,
      onePositionPerCoin: true,
    },
    strategies: [
      {
        direction: 'long',
        rule: {
          entry: 1,
          sl: 6,
          tpMode: 'r',
          tps: [
            {
              d: 4,
              size: 100,
            },
          ],
          stopMove: 'none',
          trailPct: 0,
          trailAct: 0,
          beTrig: 9,
          beOff: 0.3,
          holdH: 4,
          filter: {
            k: 'and',
            list: [
              {
                k: 'stars',
                op: '>=',
                v: 2,
              },
              {
                k: 'move',
                op: '<',
                v: 0,
              },
            ],
          },
          side: 'long',
          lev: 10,
          margin: 10,
        },
        text: 'LONG 10x, margin 10 USDT · only 2 stars or more, and only if the price at entry is BELOW the first Futures quote · entry: first candle 1 min after start · SL 6% · TP 24% (4R) close 100% · break-even: when +9% (1.5R) the stop moves to entry +0.3% · no trailing · time exit 4 h',
        label: 'NOT RELIABLE',
      },
    ],
  },
};
