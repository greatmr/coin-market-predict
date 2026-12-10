import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  LAB_COSTS,
  LAB_DIR,
  LAB_FROZEN_FILES,
  LAB_HASH_NOT_REPRODUCED,
  LAB_PINNED_SHA256,
  LAB_RULE_FILES,
  LAB_STRATEGY_KEYS,
  type LabStrategyKey,
} from './lab.constants.js';

/**
 * The Lab's own engine (`engine/sim.js`, `engine/opt.js`), loaded as delivered: README § 0 forbids a
 * re-implementation. This file only types what the worker reads and refuses to load a changed copy.
 */

export interface LabRule {
  entry: number;
  sl: number;
  tpMode: 'pct' | 'r';
  tps: Array<{ d: number; size: number }>;
  stopMove: string;
  trailPct: number;
  trailAct: number;
  beTrig: number;
  beOff: number;
  holdH: number;
  filter: unknown;
  side?: 'long' | 'short';
  lev?: number;
  margin?: number;
  marginPct?: number;
  maxOpen?: number;
  dyn?: unknown;
}

/** A price path as sim.js reads it (README § 4.2): minute starts ascending, Numbers. */
export interface LabPath {
  n: number;
  dur: number;
  t: Float64Array;
  o: Float64Array;
  h: Float64Array;
  l: Float64Array;
  c: Float64Array;
}

/** The event shape of README § 4.2 (times UTC epoch ms, prices Numbers). Futures only: spot null. */
export interface LabEvent {
  id: string;
  sym: string;
  cmc: string;
  stars: number;
  start: number;
  end: number;
  atSignal: { points: number | null };
  fut: {
    ref: { t: number; p: number } | null;
    status: string;
    candles: LabPath | null;
    quotes: null;
  } | null;
  spot: null;
}

export interface SimLeg {
  f: number;
  q: number;
  t: number;
  r: string;
}

/** One entered trade as `Sim.simulate` returns it (only the fields the worker reads). */
export interface SimTrade {
  id: string;
  ev: LabEvent;
  sym: string;
  cmc: string;
  stars: number;
  side: 'long' | 'short';
  lev: number;
  liqDistPct: number | null;
  liquidated: boolean;
  tE: number;
  pE: number;
  tX: number;
  reason: string;
  status: 'OPEN' | 'CLOSED' | 'WINDOW_END';
  retPct: number;
  grossPct: number;
  unlevPct: number;
  mfePct: number;
  maePct: number;
  holdH: number;
  worstCase: boolean;
  partial: boolean;
  legs: SimLeg[];
  bars: number;
  tpHits: Array<{ n: number; q: number; t: number }>;
  tpCount: number;
  stopPath: Array<{ t: number; q: number; kind: string }>;
  riskPct: number | null;
  rMult: number | null;
}

export interface EvaluateResult {
  trades: SimTrade[];
  skips: Record<string, number>;
  filtered: number;
  unknown: number;
  entered: number;
  offered: number;
}

/** A trade as `Opt.account` rebuilds it from `Opt.packTrades` (returns rounded to 4 decimals). */
export interface AccountTrade {
  tE: number;
  tX: number;
  retPct: number;
  grossPct: number;
  cmc: string;
  liquidated: boolean;
  status: 'OPEN' | 'CLOSED';
  id: string;
}

export interface AccountPosition {
  /** Exit time; Infinity while open. */
  x: number;
  m: number;
  pnl: number;
  coin: string;
  tr: AccountTrade;
  unreal: boolean;
}

export interface AccountResult {
  capital: number;
  endEquity: number;
  netPnl: number;
  retPct: number;
  realized: number;
  unrealized: number;
  taken: number;
  skipped: { MAX_OPEN: number; SAME_COIN: number; NO_MARGIN: number };
  skippedList: Array<{ tr: AccountTrade; why: 'MAX_OPEN' | 'SAME_COIN' | 'NO_MARGIN' }>;
  skippedTotal: number;
  maxDD: number;
  maxDDpct: number;
  peakUsed: number;
  liq: number;
  curve: Array<{ t: number; e: number; tr?: AccountTrade; pnl?: number }>;
  positions: AccountPosition[];
  nOpen: number;
}

export interface SpreadDay {
  k: number;
  start: number;
  local: number;
  n: number;
  pnl: number;
  open: number;
  pct: number | null;
}

export interface OptApi {
  evaluate(
    rule: LabRule,
    list: readonly LabEvent[],
    snap: { prior: Map<string, number> },
    base: typeof LAB_COSTS,
    cfg: { futSrc: 'candles' },
    capH: number,
  ): EvaluateResult;
  priorCounts(events: readonly LabEvent[]): Map<string, number>;
  packTrades(trades: readonly SimTrade[]): unknown[][];
  account(
    rows: unknown[][],
    o: { capital: number; marginAmt?: number; maxOpen?: number },
  ): AccountResult;
  hash(s: string): string;
  ruleText(rule: LabRule, mmrPct: number): string;
  tpsOf(rule: LabRule, mmrPct: number): Array<{ pct: number; frac: number; r?: number }>;
  liqPct(mmrPct: number, lev: number): number;
  spread(
    items: ReadonlyArray<{ t: number; td?: number; pnl: number; open?: boolean }>,
    offsetMs: number,
    capital: number,
  ): { days: SpreadDay[]; net: number; n: number };
}

export interface LabStrategy {
  key: LabStrategyKey;
  name: string;
  label: string;
  hash: string;
  frozenAt: string;
  frozenAtMs: number;
  sourceFile: string;
  rule: LabRule;
  /**
   * Whether the frozen file's stated hash comes out of its content. False only for a file listed in
   * LAB_HASH_NOT_REPRODUCED (accepted as delivered, flagged until the Lab answers).
   */
  hashVerified: boolean;
  /** `Opt.ruleText` of the rule with the Lab's maintenance margin. */
  text: string;
  side: 'long' | 'short';
  lev: number;
  margin: number;
  maxOpen: number;
}

export interface LabEngine {
  opt: OptApi;
  strategies: readonly LabStrategy[];
  /** SHA-256 over the pinned files (engine + rules), stored with every result. */
  fingerprint: string;
}

const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

/** Fields of a frozen file that are not part of its hash (the Lab's `freeze` bookkeeping). */
const NOT_HASHED = new Set(['kind', 'frozenAt', 'hash', 'note', 'label', 'replaces']);

/** The Lab's hash of a frozen file: `Opt.hash` of the file's other fields, in file order. */
export function frozenFileHash(opt: Pick<OptApi, 'hash'>, file: Record<string, unknown>): string {
  const body: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(file)) if (!NOT_HASHED.has(k)) body[k] = v;
  return opt.hash(JSON.stringify(body));
}

/** Problems with the vendored files (empty when every pin, hash and rule agrees). */
export function checkLabFiles(dir: string = LAB_DIR): string[] {
  const problems: string[] = [];
  for (const [file, want] of Object.entries(LAB_PINNED_SHA256)) {
    let got: string;
    try {
      got = sha256(readFileSync(join(dir, file)));
    } catch {
      problems.push(`${file}: missing`);
      continue;
    }
    if (got !== want) problems.push(`${file}: SHA-256 ${got} differs from the pinned ${want}`);
  }
  return problems;
}

interface StrategyFileEntry {
  name: string;
  label: string;
  sourceFile: string;
  hash: string;
  frozenAt: string;
  rule: LabRule;
  assumptions: unknown;
}

/** The value kinds a rule's selection reads (`stars`, `points`, `prior`, `move`), nested `and` included. */
export function filterKeys(filter: unknown): string[] {
  if (!filter || typeof filter !== 'object') return [];
  const f = filter as { k?: unknown; list?: unknown };
  if (f.k === 'and' && Array.isArray(f.list)) return f.list.flatMap(filterKeys);
  return typeof f.k === 'string' ? [f.k] : [];
}

function readJson(dir: string, file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(dir, file), 'utf8')) as Record<string, unknown>;
}

/**
 * The strategies of every rule file (A, B, C, S, then E), each checked against its original frozen
 * file (hash, time, rule, costs).
 */
export function readStrategies(opt: OptApi, dir: string = LAB_DIR): LabStrategy[] {
  const entries = LAB_RULE_FILES.flatMap((f) => readJson(dir, f).strategies as StrategyFileEntry[]);
  const out: LabStrategy[] = [];
  for (const s of entries) {
    const key = s.name.charAt(0) as LabStrategyKey;
    const fail = (why: string) => new Error(`Backtest Lab strategy ${s.name}: ${why}`);
    if (!LAB_STRATEGY_KEYS.includes(key)) throw fail('unknown strategy key');
    if (out.some((x) => x.key === key)) throw fail('strategy key listed twice');
    const frozenPath = LAB_FROZEN_FILES[s.sourceFile];
    if (!frozenPath) throw fail(`unknown source file ${s.sourceFile}`);
    const frozen = readJson(dir, frozenPath);
    const side = s.rule.side ?? 'long';
    const original = (frozen.strategies as Array<{ direction: string; rule: LabRule }>).find(
      (x) => x.direction === side,
    );
    const computed = frozenFileHash(opt, frozen);
    const known = LAB_HASH_NOT_REPRODUCED[frozenPath];
    const hashVerified = computed === frozen.hash;
    if (!hashVerified && !(known && known.declared === frozen.hash && known.computed === computed))
      throw fail('frozen file hash does not verify');
    if (frozen.hash !== s.hash)
      throw fail(`hash ${s.hash} is not the frozen file's ${String(frozen.hash)}`);
    if (frozen.frozenAt !== s.frozenAt) throw fail('frozenAt differs from the frozen file');
    if (!original || !isDeepStrictEqual(original.rule, s.rule))
      throw fail(`rule differs from the frozen file's ${side} rule`);
    if (
      !isDeepStrictEqual(s.assumptions, LAB_COSTS) ||
      !isDeepStrictEqual(frozen.assumptions, LAB_COSTS)
    )
      throw fail('cost assumptions differ from README § 4.3');
    // The worker evaluates one event at a time; a coin-history stop (rule.dyn) or a selection on
    // earlier signals of the coin (filter "prior") would need every usable event up front.
    if (s.rule.dyn) throw fail('coin-history stops are not supported by the forward worker');
    if (filterKeys(s.rule.filter).includes('prior'))
      throw fail('"prior" selections are not supported by the forward worker');
    if (!(Number(s.rule.margin) > 0)) throw fail('rule has no margin');
    const frozenAtMs = Date.parse(s.frozenAt);
    if (!Number.isFinite(frozenAtMs)) throw fail('frozenAt is not a time');
    out.push({
      key,
      name: s.name,
      label: s.label,
      hash: s.hash,
      frozenAt: new Date(frozenAtMs).toISOString(),
      frozenAtMs,
      sourceFile: s.sourceFile,
      rule: s.rule,
      hashVerified,
      text: opt.ruleText(s.rule, LAB_COSTS.mmrPct),
      side,
      lev: s.rule.lev ?? 10,
      margin: Number(s.rule.margin),
      maxOpen: s.rule.maxOpen ?? 0,
    });
  }
  const keys = out.map((s) => s.key);
  if (!isDeepStrictEqual(keys, [...LAB_STRATEGY_KEYS]))
    throw new Error(
      `Backtest Lab strategies: expected ${LAB_STRATEGY_KEYS.join(', ')}, got ${keys.join(', ')}`,
    );
  return out;
}

/** The Lab's Research API adapter, used only by the golden check's `--lab-adapter` mode. */
export interface LabApiAdapter {
  toEvent(row: Record<string, unknown>, path: Record<string, unknown>): LabEvent;
}

/** Requires the CommonJS engine (engine/package.json makes its folder CommonJS). */
export function requireEngine(dir: string = LAB_DIR): { opt: OptApi; sim: unknown } {
  const req = createRequire(join(dir, 'engine', 'package.json'));
  return { sim: req('./sim.js') as unknown, opt: req('./opt.js') as OptApi };
}

/** The Lab's own adapter (engine/api.js, not pinned: it decides no result the worker stores). */
export function requireLabAdapter(dir: string = LAB_DIR): LabApiAdapter {
  const req = createRequire(join(dir, 'engine', 'package.json'));
  return req('./api.js') as LabApiAdapter;
}

let loaded: LabEngine | null = null;

/** The verified engine and strategies (cached). Throws when a pinned file changed. */
export function loadLabEngine(): LabEngine {
  if (loaded) return loaded;
  const problems = checkLabFiles(LAB_DIR);
  if (problems.length) throw new Error(`Backtest Lab files changed: ${problems.join('; ')}`);
  const { opt } = requireEngine(LAB_DIR);
  const strategies = readStrategies(opt, LAB_DIR);
  const fingerprint = sha256(
    Object.entries(LAB_PINNED_SHA256)
      .map(([f, h]) => `${h}  ${f}`)
      .join('\n'),
  );
  loaded = { opt, strategies, fingerprint };
  return loaded;
}
