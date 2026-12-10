import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  checkLabFiles,
  filterKeys,
  frozenFileHash,
  loadLabEngine,
  readStrategies,
  requireEngine,
} from './engine.js';
import { LAB_DIR, LAB_FROZEN_FILES, LAB_HASH_NOT_REPRODUCED } from './lab.constants.js';

const temps: string[] = [];
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A private copy of the vendored Lab files to tamper with. */
function copyLab(): string {
  const dir = mkdtempSync(join(tmpdir(), 'backtest-lab-'));
  temps.push(dir);
  cpSync(LAB_DIR, dir, { recursive: true });
  return dir;
}

const readJson = (dir: string, file: string) =>
  JSON.parse(readFileSync(join(dir, file), 'utf8')) as Record<string, unknown> & {
    strategies: Array<Record<string, unknown> & { rule: Record<string, unknown> }>;
  };
const writeJson = (dir: string, file: string, v: unknown) =>
  writeFileSync(join(dir, file), JSON.stringify(v, null, 2));

describe('Backtest Lab engine files (README § 0, § 6.1)', () => {
  it('the vendored engine and rule files match their pins', () => {
    expect(checkLabFiles()).toEqual([]);
  });

  it('README § 6.1: node engine/test_sim.js passes 64, fails 0', () => {
    const r = spawnSync(process.execPath, [join(LAB_DIR, 'engine', 'test_sim.js')], {
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(r.status).toBe(0);
    expect(r.stdout.trim().split('\n').at(-1)).toBe('passes 64 fails 0');
  });

  it('loads the README strategies and the E add-on with their hashes, freeze times and the Lab rule text', () => {
    const e = loadLabEngine();
    expect(
      e.strategies.map((s) => [s.key, s.hash, s.frozenAt, s.side, s.lev, s.margin, s.maxOpen]),
    ).toEqual([
      ['A', '1dc563ed', '2026-12-08T12:58:34.633Z', 'long', 10, 10, 0],
      ['B', '0b76e18d', '2026-12-08T14:03:51.308Z', 'long', 5, 10, 0],
      ['C', '8b8b234e', '2026-12-08T15:18:18.309Z', 'long', 10, 55, 10],
      ['S', '63bc88a2', '2026-12-10T09:44:45.783Z', 'short', 10, 55, 10],
      // README_STRATEGY_E_EN: Long 10x, margin 10 USDT, no limit on open positions.
      ['E', '98941b78', '2026-12-10T15:38:33.076Z', 'long', 10, 10, 0],
    ]);
    expect(e.strategies.map((s) => s.name).at(-1)).toBe('E - Long, 2 stars+, wait 1 min, 4 h');
    const file = readJson(LAB_DIR, 'rules/strategies_4.json');
    for (const s of e.strategies) {
      expect(s.label).toBe('NOT RELIABLE - paper only');
      if (s.key === 'E') continue;
      expect(s.text).toBe(file.strategies.find((x) => x.name === s.name)!.text);
    }
    // E's entry words its text by hand; the engine's text of its rule is the one the Lab's own
    // saved report (opt_v6e.json) shows.
    const report = readJson(LAB_DIR, 'panel/opt_v6e.json') as unknown as {
      frozenHash: string;
      rules: Array<{ rule: unknown; text: string }>;
    };
    const E = e.strategies.find((s) => s.key === 'E')!;
    expect(E.text).toBe(report.rules[0]!.text);
    expect(report.rules[0]!.rule).toEqual(E.rule);
    expect(report.frozenHash).toBe(E.hash);
    expect(e.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it("each frozen file's hash is the Lab's Opt.hash of its other fields, except the one acknowledged file", () => {
    const { opt } = requireEngine();
    for (const path of Object.values(LAB_FROZEN_FILES)) {
      const f = readJson(LAB_DIR, path);
      const known = LAB_HASH_NOT_REPRODUCED[path];
      if (known) {
        // Accepted only exactly as delivered: both hashes are named, and the strategy is flagged.
        expect([f.hash, frozenFileHash(opt, f)]).toEqual([known.declared, known.computed]);
        expect(f.hash).not.toBe(frozenFileHash(opt, f));
      } else expect(frozenFileHash(opt, f)).toBe(f.hash);
    }
    expect(Object.keys(LAB_HASH_NOT_REPRODUCED)).toEqual([LAB_FROZEN_FILES['frozen-e']]);
    expect(loadLabEngine().strategies.map((s) => [s.key, s.hashVerified])).toEqual([
      ['A', true],
      ['B', true],
      ['C', true],
      ['S', true],
      ['E', false],
    ]);
  });

  it('refuses an unverified frozen file that is not exactly the acknowledged one', () => {
    const dir = copyLab();
    const { opt } = requireEngine(dir);
    const path = LAB_FROZEN_FILES['frozen-e']!;
    const f = readJson(dir, path);
    f.strategies[0]!.rule.beOff = 0.4;
    writeJson(dir, path, f);
    const entries = readJson(dir, 'rules/strategy_E.json');
    entries.strategies[0]!.rule.beOff = 0.4;
    writeJson(dir, 'rules/strategy_E.json', entries);
    expect(() => readStrategies(opt, dir)).toThrow(/E - Long.*: frozen file hash does not verify/);
  });

  it('accepts the E file once its content reproduces its hash, as verified', () => {
    const dir = copyLab();
    const { opt } = requireEngine(dir);
    const path = LAB_FROZEN_FILES['frozen-e']!;
    const f = readJson(dir, path);
    (f as Record<string, unknown>).hash = frozenFileHash(opt, f);
    writeJson(dir, path, f);
    const entries = readJson(dir, 'rules/strategy_E.json');
    entries.strategies[0]!.hash = (f as Record<string, unknown>).hash;
    writeJson(dir, 'rules/strategy_E.json', entries);
    const E = readStrategies(opt, dir).find((s) => s.key === 'E')!;
    expect([E.hash, E.hashVerified]).toEqual([frozenFileHash(opt, f), true]);
  });

  it('refuses a strategy key that two rule files list', () => {
    const dir = copyLab();
    const { opt } = requireEngine(dir);
    const four = readJson(dir, 'rules/strategies_4.json');
    const e = readJson(dir, 'rules/strategy_E.json');
    four.strategies.push(e.strategies[0]!);
    writeJson(dir, 'rules/strategies_4.json', four);
    expect(() => readStrategies(opt, dir)).toThrow(/E - Long.*: strategy key listed twice/);
  });

  it('refuses a changed engine file', () => {
    const dir = copyLab();
    writeFileSync(
      join(dir, 'engine/sim.js'),
      readFileSync(join(dir, 'engine/sim.js'), 'utf8') + '\n',
    );
    expect(checkLabFiles(dir)).toEqual([expect.stringMatching(/^engine\/sim\.js: SHA-256 /)]);
  });

  it('refuses a strategy rule that differs from its frozen file (a changed rule is a new version)', () => {
    const dir = copyLab();
    const { opt } = requireEngine(dir);
    const file = readJson(dir, 'rules/strategies_4.json');
    file.strategies[0]!.rule.sl = 6;
    writeJson(dir, 'rules/strategies_4.json', file);
    expect(() => readStrategies(opt, dir)).toThrow(/A - Long, low risk: rule differs/);
  });

  it('refuses a frozen file whose content no longer matches its hash', () => {
    const dir = copyLab();
    const { opt } = requireEngine(dir);
    const path = LAB_FROZEN_FILES['frozen-v6s']!;
    const f = readJson(dir, path);
    f.strategies[0]!.rule.sl = 7;
    writeJson(dir, path, f);
    expect(() => readStrategies(opt, dir)).toThrow(/S - Short: frozen file hash does not verify/);
    // Re-hashed, it is another version: the strategy entry still names the old hash.
    (f as Record<string, unknown>).hash = frozenFileHash(opt, f);
    writeJson(dir, path, f);
    expect(() => readStrategies(opt, dir)).toThrow(
      /S - Short: hash 63bc88a2 is not the frozen file's/,
    );
  });

  it('refuses rules the one-event-at-a-time worker cannot run (prior selections, coin-history stops)', () => {
    /** A properly re-frozen variant of strategy B: frozen file and entry changed and re-hashed. */
    const refreeze = (change: (rule: Record<string, unknown>) => void) => {
      const dir = copyLab();
      const { opt } = requireEngine(dir);
      const path = LAB_FROZEN_FILES['frozen-v6b']!;
      const frozen = readJson(dir, path);
      change(
        (frozen.strategies as Array<{ direction: string; rule: Record<string, unknown> }>).find(
          (x) => x.direction === 'long',
        )!.rule,
      );
      (frozen as Record<string, unknown>).hash = frozenFileHash(opt, frozen);
      writeJson(dir, path, frozen);
      const file = readJson(dir, 'rules/strategies_4.json');
      change(file.strategies[1]!.rule);
      file.strategies[1]!.hash = frozen.hash;
      writeJson(dir, 'rules/strategies_4.json', file);
      return () => readStrategies(opt, dir);
    };
    expect(refreeze((r) => (r.dyn = { k: 'coin' }))).toThrow(
      /coin-history stops are not supported/,
    );
    expect(
      refreeze((r) => (r.filter = { k: 'and', list: [r.filter, { k: 'prior', op: '>=', v: 1 }] })),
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
