import { Check, Column, CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';

/** The backfill's plan: its fixed download range and the job's phase (one row per cohort). */
@Entity({ name: 'lbank_bf_plan' })
@Check('lbank_bf_plan_range', 'until_minute > from_minute')
@Check('lbank_bf_plan_phase', `phase IN ('plan', 'candles', 'verify', 'build', 'done')`)
export class BfPlan {
  @PrimaryColumn({ type: 'text' })
  cohort!: string;

  @Column({ name: 'from_minute', type: 'timestamptz' })
  fromMinute!: Date;

  /** Exclusive end of the downloaded minutes, fixed when the plan is made. */
  @Column({ name: 'until_minute', type: 'timestamptz' })
  untilMinute!: Date;

  @Column({ type: 'text' })
  phase!: string;

  @Column({ name: 'phase_at', type: 'timestamptz' })
  phaseAt!: Date;

  @Column({ name: 'paused_reason', type: 'text', nullable: true })
  pausedReason!: string | null;

  @Column({ name: 'paused_at', type: 'timestamptz', nullable: true })
  pausedAt!: Date | null;

  @Column({ name: 'last_tick_at', type: 'timestamptz', nullable: true })
  lastTickAt!: Date | null;

  @Column({ type: 'integer', default: 0 })
  ticks!: number;

  @Column({ name: 'spot_requests', type: 'integer', default: 0 })
  spotRequests!: number;

  @Column({ name: 'v3_requests', type: 'integer', default: 0 })
  v3Requests!: number;

  @Column({ type: 'jsonb', default: () => "'{}'" })
  notes!: Record<string, unknown>;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}
