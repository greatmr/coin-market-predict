import {
  Check,
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  type Relation,
  Unique,
} from 'typeorm';

import { CreatedAtColumn, TextArrayColumn } from '../../../common/entities/columns.js';

import { AppUser } from './app-user.entity.js';

/**
 * A personal read-only API token (docs/adr/0018-personal-api-tokens.md). The plaintext is shown
 * once at creation and never stored: only its SHA-256 and a short prefix for the list. Deleting the
 * user deletes their tokens.
 */
@Entity({ name: 'api_token' })
@Unique('api_token_token_hash_key', ['tokenHash'])
@Index('ix_api_token_user', ['userId'])
@Check(
  'api_token_scopes_check',
  `cardinality(scopes) > 0 AND scopes <@ ARRAY['research:read']::text[]`,
)
@Check('api_token_hash_check', `token_hash ~ '^[0-9a-f]{64}$'`)
@Check('api_token_expiry_check', `expires_at > created_at`)
export class ApiToken {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'user_id', type: 'uuid' })
  userId!: string;

  @ManyToOne(() => AppUser, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'user_id' })
  user?: Relation<AppUser>;

  @Column({ type: 'text' })
  name!: string;

  /** The token's first characters (`cpt_` + 8), to tell tokens apart. */
  @Column({ name: 'token_prefix', type: 'text' })
  tokenPrefix!: string;

  /** SHA-256 (hex) of the full token. */
  @Column({ name: 'token_hash', type: 'text' })
  tokenHash!: string;

  @TextArrayColumn('scopes', { default: undefined })
  scopes!: string[];

  @Column({ name: 'expires_at', type: 'timestamptz' })
  expiresAt!: Date;

  @Column({ name: 'revoked_at', type: 'timestamptz', nullable: true })
  revokedAt!: Date | null;

  /** Written at most once a minute per token. */
  @Column({ name: 'last_used_at', type: 'timestamptz', nullable: true })
  lastUsedAt!: Date | null;

  @CreatedAtColumn()
  createdAt!: Date;

  @Column({ name: 'created_ip', type: 'text', nullable: true })
  createdIp!: string | null;
}
