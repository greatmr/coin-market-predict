import { Check, Column, Entity, Index, PrimaryColumn } from 'typeorm';

import { BigintColumn, HasBigintId } from '../../../common/entities/bigint.js';

/** Kinds of `research_change` rows (M025; see the migration for their keys). */
export const RESEARCH_CHANGE_KINDS = ['O', 'F', 'S', 'Q', 'K'] as const;
export type ResearchChangeKind = (typeof RESEARCH_CHANGE_KINDS)[number];

/**
 * Change log of the stored series behind the price paths (docs/adr/0019-research-api-delta.md),
 * written only by the M025 triggers and read by the delta route. Bookkeeping: never a rule input.
 */
@Entity({ name: 'research_change' })
@Index('ix_research_change_xid', ['xid'])
@Index('ix_research_change_logged', ['loggedAt'])
@Check('research_change_kind_check', `kind IN ('O', 'F', 'S', 'Q', 'K')`)
export class ResearchChange extends HasBigintId {
  /** The writing transaction (`pg_current_xact_id()`). */
  @BigintColumn()
  xid!: number;

  @Column({ type: 'text' })
  kind!: ResearchChangeKind;

  @Column({ type: 'text' })
  key!: string;

  /** The series may differ from here on; '-infinity': all of it; 'infinity': stored values only. */
  @Column({ name: 'from_at', type: 'timestamptz' })
  fromAt!: Date;

  @Column({ name: 'logged_at', type: 'timestamptz', default: () => 'now()' })
  loggedAt!: Date;
}

/** One row: cursors below `prunedBelow` may have lost log rows to retention. */
@Entity({ name: 'research_change_horizon' })
@Check('research_change_horizon_id_check', `id = 1`)
export class ResearchChangeHorizon {
  @PrimaryColumn({ type: 'smallint' })
  id!: number;

  @BigintColumn({ name: 'pruned_below' })
  prunedBelow!: number;
}
