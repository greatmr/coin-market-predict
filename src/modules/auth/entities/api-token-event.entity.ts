import { Column, Entity, Index, JoinColumn, ManyToOne, type Relation } from 'typeorm';

import { HasBigintId } from '../../../common/entities/bigint.js';
import { CreatedAtColumn } from '../../../common/entities/columns.js';

import { ApiToken } from './api-token.entity.js';
import { AppUser } from './app-user.entity.js';

export const API_TOKEN_EVENT_KINDS = [
  'token_created',
  'token_revoked',
  'auth_failed',
  'bearer_refused',
  'rate_limited',
] as const;
export type ApiTokenEventKind = (typeof API_TOKEN_EVENT_KINDS)[number];

/**
 * Audit trail of personal API tokens: created, revoked, refused authentications (with the internal
 * reason, which the client never sees), Bearer use where it is not allowed, and rate limiting.
 * Never holds a token or any part of one beyond its id.
 */
@Entity({ name: 'api_token_event' })
@Index('ix_api_token_event_created', ['createdAt'])
export class ApiTokenEvent extends HasBigintId {
  @Column({ type: 'enum', enum: [...API_TOKEN_EVENT_KINDS], enumName: 'api_token_event_kind' })
  kind!: ApiTokenEventKind;

  @Column({ name: 'token_id', type: 'uuid', nullable: true })
  tokenId!: string | null;

  @ManyToOne(() => ApiToken, { onDelete: 'SET NULL' })
  @JoinColumn({ name: 'token_id' })
  token?: Relation<ApiToken>;

  @Column({ name: 'user_id', type: 'uuid', nullable: true })
  userId!: string | null;

  @ManyToOne(() => AppUser, { onDelete: 'SET NULL' })
  @JoinColumn({ name: 'user_id' })
  user?: Relation<AppUser>;

  @Column({ type: 'text', nullable: true })
  reason!: string | null;

  @Column({ type: 'text', nullable: true })
  ip!: string | null;

  @Column({ type: 'text', nullable: true })
  method!: string | null;

  @Column({ type: 'text', nullable: true })
  route!: string | null;

  @CreatedAtColumn()
  createdAt!: Date;
}
