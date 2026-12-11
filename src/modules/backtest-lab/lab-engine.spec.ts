import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import * as Opt from './engine/opt.js';
import {
  LAB_ENGINE_FINGERPRINT,
  checkStrategies,
  checkStrategy,
  filterKeys,
  frozenFileHash,
  loadLabEngine,
} from './lab-engine.js';
import { LAB_COSTS, LAB_ENGINE_PORTED_FROM, LAB_ENGINE_VERSION } from './lab.constants.js';
import {
  LAB_FROZEN_FILES,
  LAB_STRATEGY_SEED,
  type LabFrozenFile,
  type LabStrategyEntry,
} from './strategies.js';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const seed = (): LabStrategyEntry[] => structuredClone([...LAB_STRATEGY_SEED]);
const frozen = (): Record<string, LabFrozenFile> => structuredClone({ ...LAB_FROZEN_FILES });

describe('Backtest Lab strategies (PROMPT § 1.1)', () => {
  it('the code holds the delivered strategies and frozen files exactly (strategies_5.json, 2026-12-11)', () => {
    // SHA-256 of JSON.stringify of the delivered values: strategies_5.json's list, and the five
    // frozen files without their own `hash` field. A changed value is a new delivery, never an edit.
    expect(sha256(JSON.stringify(LAB_STRATEGY_SEED))).toBe(
      '2fd52805422373d10d1ad6d16602852a977dd73dabf697ef7ffd4b5a19397152',
    );
    expect(sha256(JSON.stringify(LAB_FROZEN_FILES))).toBe(
      '6dae9b99d3ed8a6f4111c192f2e9de05ddc3cf9556b96eb2f8a43c4a68e55597',
    );
    for (const f of Object.values(LAB_FROZEN_FILES)) expect(Object.keys(f)).not.toContain('hash');
  });

  it('loads the five strategies with their hashes, freeze times, text and account', () => {
    const e = loadLabEngine();
    expect(
      e.strategies.map((s) => [s.key, s.hash, s.frozenAt, s.side, s.lev, s.margin, s.maxOpen]),
    ).toEqual([
      ['A', '1dc563ed', '2026-12-08T12:58:34.633Z', 'long', 10, 10, 0],
      ['B', '0b76e18d', '2026-12-08T14:03:51.308Z', 'long', 5, 10, 0],
      ['C', '8b8b234e', '2026-12-08T15:18:18.309Z', 'long', 10, 55, 10],
      ['S', '63bc88a2', '2026-12-10T09:44:45.783Z', 'short', 10, 55, 10],
      ['E', '2b8e0e07', '2026-12-10T15:38:33.076Z', 'long', 10, 10, 0],
    ]);
    for (const s of e.strategies) {
      const entry = LAB_STRATEGY_SEED.find((x) => x.id === s.key)!;
      expect(s.label).toBe('NOT RELIABLE - paper only');
      expect(s.text).toBe(entry.text);
      expect(s.rule).toEqual(entry.rule);
      expect(s.account).toEqual(entry.account);
      expect(s.assumptions).toEqual(LAB_COSTS);
      expect(s.hashVerified).toBe(true);
    }
  });

  it("every hash is the Lab's Opt.hash of its original frozen file: all five verify", () => {
    for (const s of LAB_STRATEGY_SEED)
      expect(frozenFileHash(LAB_FROZEN_FILES[s.sourceFile]!), s.id).toBe(s.hash);
    // The Lab's definition, spelled out for one file with `main` (A's).
    const f = LAB_FROZEN_FILES['frozen_v6.json']!;
    expect(
      Opt.hash(
        JSON.stringify({
          assumptions: f.assumptions,
          account: f.account,
          main: f.main,
          strategies: f.strategies,
        }),
      ),
    ).toBe('1dc563ed');
  });

  it('the engine identity is its version and the Lab files it was ported from', () => {
    const e = loadLabEngine();
    expect(e.version).toBe(LAB_ENGINE_VERSION);
    expect(e.fingerprint).toBe(LAB_ENGINE_FINGERPRINT);
    expect(e.fingerprint).toBe(
      sha256(JSON.stringify([LAB_ENGINE_VERSION, Object.entries(LAB_ENGINE_PORTED_FROM)])),
    );
    expect(Object.keys(LAB_ENGINE_PORTED_FROM)).toEqual([
      'engine/sim.js',
      'engine/opt.js',
      'engine/test_sim.js',
    ]);
  });

  it('refuses a hash that does not verify', () => {
    const entries = seed();
    entries[4]!.hash = '00000000';
    expect(() => checkStrategies(entries)).toThrow(
      /strategy E: hash 00000000 does not verify \(the frozen file gives 2b8e0e07\)/,
    );
  });

  it('refuses a strategy key listed twice, a missing one, and a changed account or cost', () => {
    const entries = seed();
    expect(() => checkStrategies([...entries, entries[4]!])).toThrow(
      /strategy E: strategy key listed twice/,
    );
    expect(() => checkStrategies(entries.slice(0, 4))).toThrow(/expected A, B, C, S, E/);
    const e = structuredClone(entries[4]!);
    e.account.maxOpen = 3;
    expect(() => checkStrategy(e)).toThrow(/strategy E: account differs/);
    const c = structuredClone(entries[0]!);
    (c.assumptions as unknown as Record<string, number>).fee = 0;
    expect(() => checkStrategy(c)).toThrow(/strategy A: cost assumptions differ/);
  });

  it('refuses an unknown source file, also one named like an object property', () => {
    for (const name of ['frozen_x.json', 'toString', '__proto__', 'constructor']) {
      const a = structuredClone(LAB_STRATEGY_SEED[0]!);
      a.sourceFile = name;
      expect(() => checkStrategy(a)).toThrow(/strategy A: unknown source file/);
    }
  });

  it('refuses a rule that differs from its frozen file (a changed rule is a new version)', () => {
    const a = structuredClone(LAB_STRATEGY_SEED[0]!);
    a.rule.sl = 6;
    expect(() => checkStrategy(a)).toThrow(/strategy A: rule differs/);
    const b = structuredClone(LAB_STRATEGY_SEED[1]!);
    b.frozenAt = '2026-12-08T14:03:52.308Z';
    expect(() => checkStrategy(b)).toThrow(/strategy B: frozenAt differs/);
  });

  it('refuses a frozen file whose content no longer matches the hash', () => {
    const files = frozen();
    files['frozen_v6s.json']!.strategies[0]!.rule.sl = 7;
    expect(() => checkStrategies(LAB_STRATEGY_SEED, files)).toThrow(
      /strategy S: hash 63bc88a2 does not verify/,
    );
  });

  it('refuses rules the one-event-at-a-time worker cannot run (prior selections, coin-history stops)', () => {
    /** A properly re-frozen variant of strategy B: frozen file and entry changed and re-hashed. */
    const refreeze = (change: (rule: Opt.Rule) => void) => {
      const files = frozen();
      const f = files['frozen_v6b.json']!;
      change(f.strategies.find((x) => x.direction === 'long')!.rule);
      const entries = seed();
      change(entries[1]!.rule);
      entries[1]!.hash = frozenFileHash(f);
      entries[1]!.account = { ...entries[1]!.account, maxOpen: entries[1]!.rule.maxOpen ?? 0 };
      return () => checkStrategies(entries, files);
    };
    expect(
      refreeze((r) => (r.dyn = { h: 168, stat: 'median', k: 1, min: 3, max: 9, fallback: 5 })),
    ).toThrow(/coin-history stops are not supported/);
    expect(
      refreeze((r) => (r.filter = { k: 'and', list: [r.filter!, { k: 'prior', op: '>=', v: 1 }] })),
    ).toThrow(/"prior" selections are not supported/);
    // The checks are what refused them: an unchanged re-freeze loads.
    expect(refreeze(() => undefined)().map((s) => s.key)).toEqual(['A', 'B', 'C', 'S', 'E']);
  });

  it('lists the value kinds of a selection, nested and-lists included', () => {
    expect(
      filterKeys({
        k: 'and',
        list: [
          { k: 'stars', op: '>=', v: 3 },
          { k: 'move', op: '<', v: 0 },
        ],
      }),
    ).toEqual(['stars', 'move']);
    expect(filterKeys({ k: 'and', list: [{ k: 'and', list: [{ k: 'prior' }] }] })).toEqual([
      'prior',
    ]);
    expect(filterKeys(null)).toEqual([]);
  });
});
