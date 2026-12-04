import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * M024: personal read-only API tokens for external research clients
 * (docs/adr/0018-personal-api-tokens.md). Only the SHA-256 of a token is stored. Deleting the user
 * deletes their tokens (so they stop working); their audit events stay, with the ids set to null.
 * The scope list and event kinds mirror `modules/auth/api-token.ts` and `api-token-event.entity.ts`.
 */
export class M024ApiTokens1793923200024 implements MigrationInterface {
  name = 'M024ApiTokens1793923200024';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE api_token (
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL,
  name          text NOT NULL,
  token_prefix  text NOT NULL,
  token_hash    text NOT NULL,
  scopes        text[] NOT NULL,
  expires_at    timestamptz NOT NULL,
  revoked_at    timestamptz,
  last_used_at  timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  created_ip    text,
  CONSTRAINT api_token_pkey PRIMARY KEY (id),
  CONSTRAINT api_token_token_hash_key UNIQUE (token_hash),
  CONSTRAINT api_token_user_id_fkey FOREIGN KEY (user_id) REFERENCES app_user (id) ON DELETE CASCADE,
  CONSTRAINT api_token_scopes_check CHECK (cardinality(scopes) > 0 AND scopes <@ ARRAY['research:read']::text[]),
  CONSTRAINT api_token_hash_check CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT api_token_expiry_check CHECK (expires_at > created_at)
)`);
    await queryRunner.query(`CREATE INDEX ix_api_token_user ON api_token (user_id)`);
    await queryRunner.query(
      `CREATE TYPE api_token_event_kind AS ENUM ('token_created', 'token_revoked', 'auth_failed', 'bearer_refused', 'rate_limited')`,
    );
    await queryRunner.query(`CREATE TABLE api_token_event (
  id          bigint GENERATED ALWAYS AS IDENTITY,
  kind        api_token_event_kind NOT NULL,
  token_id    uuid,
  user_id     uuid,
  reason      text,
  ip          text,
  method      text,
  route       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT api_token_event_pkey PRIMARY KEY (id),
  CONSTRAINT api_token_event_token_id_fkey FOREIGN KEY (token_id) REFERENCES api_token (id) ON DELETE SET NULL,
  CONSTRAINT api_token_event_user_id_fkey FOREIGN KEY (user_id) REFERENCES app_user (id) ON DELETE SET NULL
)`);
    await queryRunner.query(
      `CREATE INDEX ix_api_token_event_created ON api_token_event (created_at)`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE api_token_event`);
    await queryRunner.query(`DROP TYPE api_token_event_kind`);
    await queryRunner.query(`DROP TABLE api_token`);
  }
}
