import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';

import { type LabEngine, checkStrategies, loadLabEngine } from './lab-engine.js';
import { LAB_STRATEGY_KEYS } from './lab.constants.js';
import { LAB_STRATEGY_SEED, type LabStrategyEntry } from './strategies.js';

interface StrategyDbRow {
  id: string;
  hash: string;
  label: string;
  frozen_at: Date;
  text: string;
  rule: LabStrategyEntry['rule'];
  account: LabStrategyEntry['account'];
  assumptions: LabStrategyEntry['assumptions'];
  source_file: string;
}

/**
 * The Lab's strategies in this database (PROMPT § 1.1, `backtest_strategy`, M029 / M030): seeded
 * insert-only from the code (`strategies.ts`), and read back from the table to run, each row checked
 * against its original frozen file. PAPER ONLY.
 */
@Injectable()
export class LabStrategyStore {
  private cache: { key: string; engine: LabEngine } | null = null;

  constructor(@InjectDataSource() private readonly db: DataSource) {}

  /**
   * Stores the seed's strategies that are not stored yet (a row already there is left as it is).
   * Checks what is stored on every call, so a table emptied by hand is filled again.
   */
  async seed(): Promise<void> {
    // Throws unless every seed strategy verifies: only strategies that verify are stored.
    loadLabEngine();
    const entries = LAB_STRATEGY_SEED;
    const [{ n } = { n: 0 }] = (await this.db.query(
      `SELECT count(*)::int AS n FROM backtest_strategy s
         JOIN json_to_recordset($1::json) AS p(id text, hash text) ON p.id = s.id AND p.hash = s.hash`,
      [JSON.stringify(entries.map((e) => ({ id: e.id, hash: e.hash })))],
    )) as Array<{ n: number }>;
    if (n === entries.length) return;
    for (const e of entries)
      await this.db.query(
        `INSERT INTO backtest_strategy
           (id, hash, label, frozen_at, text, rule, account, assumptions, source_file)
         VALUES ($1, $2, $3, $4, $5, $6::json, $7::json, $8::json, $9)
         ON CONFLICT (id, hash) DO NOTHING`,
        [
          e.id,
          e.hash,
          e.label,
          e.frozenAt,
          e.text,
          JSON.stringify(e.rule),
          JSON.stringify(e.account),
          JSON.stringify(e.assumptions),
          e.sourceFile,
        ],
      );
  }

  /**
   * The engine with the strategies from `backtest_strategy` (PROMPT § 1.1: "the app reads the
   * strategies from this table only"): per id the newest frozen version, each checked against its
   * frozen file.
   */
  async engine(): Promise<LabEngine> {
    await this.seed();
    const base = loadLabEngine();
    const rows = (await this.db.query(
      `SELECT DISTINCT ON (id) id, hash, label, frozen_at, text, rule, account, assumptions, source_file
         FROM backtest_strategy
        ORDER BY id, frozen_at DESC, stored_at DESC`,
    )) as StrategyDbRow[];
    const order = (id: string) =>
      LAB_STRATEGY_KEYS.indexOf(id as (typeof LAB_STRATEGY_KEYS)[number]);
    rows.sort((a, b) => order(a.id) - order(b.id));
    const key = JSON.stringify([base.fingerprint, rows]);
    if (this.cache?.key === key) return this.cache.engine;
    const entries: LabStrategyEntry[] = rows.map((r) => ({
      id: r.id,
      label: r.label,
      hash: r.hash,
      frozenAt: r.frozen_at.toISOString(),
      sourceFile: r.source_file,
      text: r.text,
      rule: r.rule,
      account: r.account,
      assumptions: r.assumptions,
    }));
    const engine: LabEngine = { ...base, strategies: checkStrategies(entries) };
    this.cache = { key, engine };
    return engine;
  }
}
