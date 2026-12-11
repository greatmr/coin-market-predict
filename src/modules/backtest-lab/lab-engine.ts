import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import * as Opt from './engine/opt.js';
import {
  LAB_CAPITAL_USDT,
  LAB_COSTS,
  LAB_DISPLAY_NAMES,
  LAB_ENGINE_PORTED_FROM,
  LAB_ENGINE_VERSION,
  LAB_STRATEGY_KEYS,
  type LabStrategyKey,
} from './lab.constants.js';
import {
  LAB_FROZEN_FILES,
  LAB_STRATEGY_SEED,
  type LabAccountSpec,
  type LabFrozenFile,
  type LabStrategyEntry,
} from './strategies.js';

/**
 * The Lab's engine as this app runs it: the TypeScript port in `engine/` and the strategies, each one
 * checked against its original frozen file (`strategies.ts`) before it runs. PAPER ONLY.
 */

export interface LabStrategy {
  key: LabStrategyKey;
  name: string;
  label: string;
  hash: string;
  frozenAt: string;
  frozenAtMs: number;
  sourceFile: string;
  rule: Opt.Rule;
  /**
   * The hash equals `Opt.hash` of the original frozen file (PROMPT § 1.1 "verified"). Always true for a
   * checked strategy: one that does not verify is refused.
   */
  hashVerified: true;
  /** The rule text as the Lab wrote it. */
  text: string;
  account: LabAccountSpec;
  assumptions: typeof LAB_COSTS;
  side: 'long' | 'short';
  lev: number;
  margin: number;
  maxOpen: number;
}

export interface LabEngine {
  /** The strategies to run: the seed's (code) or the `backtest_strategy` rows, each checked. */
  strategies: readonly LabStrategy[];
  /** SHA-256 of the engine's version and of the Lab files it was ported from, stored with every result. */
  fingerprint: string;
  /** LAB_ENGINE_VERSION. */
  version: string;
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** The engine's identity, stored with every result: a new engine version gives new results. */
export const LAB_ENGINE_FINGERPRINT = sha256(
  JSON.stringify([LAB_ENGINE_VERSION, Object.entries(LAB_ENGINE_PORTED_FROM)]),
);

/**
 * The Lab's hash of a frozen file (`strategies_5.json`: "hash = Opt.hash(JSON.stringify({assumptions,
 * account, [main,] strategies})) of the original frozen file").
 */
export function frozenFileHash(f: LabFrozenFile): string {
  const { assumptions, account, main, strategies } = f;
  return Opt.hash(
    JSON.stringify(
      main === undefined
        ? { assumptions, account, strategies }
        : { assumptions, account, main, strategies },
    ),
  );
}

/** The value kinds a rule's selection reads (`stars`, `points`, `prior`, `move`), nested `and` included. */
export function filterKeys(filter: unknown): string[] {
  if (!filter || typeof filter !== 'object') return [];
  const f = filter as { k?: unknown; list?: unknown };
  if (f.k === 'and' && Array.isArray(f.list)) return f.list.flatMap(filterKeys);
  return typeof f.k === 'string' ? [f.k] : [];
}

/**
 * One strategy checked against its original frozen file: the hash (verified), frozenAt, the rule, the
 * costs and the account. Refuses anything that does not match: a changed rule is a new version from
 * the Lab, never an edit.
 */
export function checkStrategy(
  s: LabStrategyEntry,
  frozenFiles: Readonly<Record<string, LabFrozenFile>> = LAB_FROZEN_FILES,
): LabStrategy {
  const key = s.id as LabStrategyKey;
  const fail = (why: string) => new Error(`Backtest Lab strategy ${s.id}: ${why}`);
  if (!LAB_STRATEGY_KEYS.includes(key)) throw fail('unknown strategy key');
  const frozen = Object.hasOwn(frozenFiles, s.sourceFile) ? frozenFiles[s.sourceFile] : undefined;
  if (!frozen) throw fail(`unknown source file ${s.sourceFile}`);
  const side = s.rule.side ?? 'long';
  const original = frozen.strategies.find((x) => x.direction === side);
  const computed = frozenFileHash(frozen);
  if (computed !== s.hash)
    throw fail(`hash ${s.hash} does not verify (the frozen file gives ${computed})`);
  if (frozen.frozenAt !== s.frozenAt) throw fail('frozenAt differs from the frozen file');
  if (!original || !isDeepStrictEqual(original.rule, s.rule))
    throw fail(`rule differs from the frozen file's ${side} rule`);
  if (
    !isDeepStrictEqual(s.assumptions, LAB_COSTS) ||
    !isDeepStrictEqual(frozen.assumptions, LAB_COSTS)
  )
    throw fail('cost assumptions differ from PROMPT § 1.2');
  const a = s.account;
  if (
    !a ||
    a.capital !== LAB_CAPITAL_USDT ||
    a.marginUsdt !== s.rule.margin ||
    a.maxOpen !== (s.rule.maxOpen ?? 0) ||
    a.onePositionPerCoin !== true
  )
    throw fail('account differs from the rule (capital 1000, margin, max open, one per coin)');
  // The worker evaluates one event at a time; a coin-history stop (rule.dyn) or a selection on
  // earlier signals of the coin (filter "prior") would need every usable event up front.
  if (s.rule.dyn) throw fail('coin-history stops are not supported by the forward worker');
  if (filterKeys(s.rule.filter).includes('prior'))
    throw fail('"prior" selections are not supported by the forward worker');
  if (!(Number(s.rule.margin) > 0)) throw fail('rule has no margin');
  const frozenAtMs = Date.parse(s.frozenAt);
  if (!Number.isFinite(frozenAtMs)) throw fail('frozenAt is not a time');
  return {
    key,
    name: LAB_DISPLAY_NAMES[key],
    label: s.label,
    hash: s.hash,
    frozenAt: new Date(frozenAtMs).toISOString(),
    frozenAtMs,
    sourceFile: s.sourceFile,
    rule: s.rule,
    hashVerified: true,
    text: s.text,
    account: a,
    assumptions: LAB_COSTS,
    side,
    lev: s.rule.lev ?? 10,
    margin: Number(s.rule.margin),
    maxOpen: s.rule.maxOpen ?? 0,
  };
}

/** Checked strategies in the order A, B, C, S, E; anything else is refused. */
export function checkStrategies(
  entries: readonly LabStrategyEntry[],
  frozenFiles: Readonly<Record<string, LabFrozenFile>> = LAB_FROZEN_FILES,
): LabStrategy[] {
  const out: LabStrategy[] = [];
  for (const e of entries) {
    if (out.some((x) => x.key === e.id))
      throw new Error(`Backtest Lab strategy ${e.id}: strategy key listed twice`);
    out.push(checkStrategy(e, frozenFiles));
  }
  const keys = out.map((s) => s.key);
  if (!isDeepStrictEqual(keys, [...LAB_STRATEGY_KEYS]))
    throw new Error(
      `Backtest Lab strategies: expected ${LAB_STRATEGY_KEYS.join(', ')}, got ${keys.join(', ')}`,
    );
  return out;
}

let loaded: LabEngine | null = null;

/** The engine with the seed's strategies, checked once (the seed of `backtest_strategy`). */
export function loadLabEngine(): LabEngine {
  loaded ??= {
    strategies: checkStrategies(LAB_STRATEGY_SEED),
    fingerprint: LAB_ENGINE_FINGERPRINT,
    version: LAB_ENGINE_VERSION,
  };
  return loaded;
}
