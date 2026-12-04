import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { type DataSource, IsNull, MoreThan } from 'typeorm';

import { ErrorCodes } from '../../common/dto/error-codes.js';
import { redact } from '../../common/security/redact.js';

import { APP_CONFIG, type AppConfig } from '../../config/index.js';

import {
  type ApiTokenScope,
  DEFAULT_TOKEN_DAYS,
  MAX_ACTIVE_TOKENS_PER_USER,
  TOKEN_DISPLAY_LENGTH,
  TOKEN_HOLDER_PERMISSION,
  type TokenRefusal,
  checkToken,
  generateToken,
  hashToken,
  looksLikeToken,
  sameHash,
} from './api-token.js';
import { ApiTokenEvent, type ApiTokenEventKind } from './entities/api-token-event.entity.js';
import { ApiToken } from './entities/api-token.entity.js';
import { AppUser } from './entities/app-user.entity.js';
import { type Permission, can } from './permissions.js';
import { UserError } from './users.service.js';

/** A token as the API lists it: never the token or its hash. */
export interface PublicApiToken {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  expiresAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
  active: boolean;
}

export interface RequestMeta {
  ip?: string | null;
  method?: string | null;
  route?: string | null;
}

export type TokenAuthResult =
  | { ok: true; user: AppUser; tokenId: string }
  | { ok: false; reason: TokenRefusal; tokenId: string | null; userId: string | null };

/** Never written more often than this per token. */
const LAST_USED_EVERY_MS = 60_000;
/** A well-formed hash that matches no token: malformed input still costs one lookup. */
const NO_TOKEN_HASH = '0'.repeat(64);

const toPublic = (t: ApiToken, now: Date): PublicApiToken => ({
  id: t.id,
  name: t.name,
  prefix: t.tokenPrefix,
  scopes: t.scopes,
  expiresAt: t.expiresAt.toISOString(),
  revokedAt: t.revokedAt?.toISOString() ?? null,
  lastUsedAt: t.lastUsedAt?.toISOString() ?? null,
  createdAt: t.createdAt.toISOString(),
  active: !t.revokedAt && t.expiresAt > now,
});

/**
 * Personal read-only API tokens (docs/adr/0018-personal-api-tokens.md): created, listed and revoked
 * by their own user from a cookie session; checked on every Bearer request against the token AND
 * the user's current role, so disabling the user or removing the permission stops the token.
 */
@Injectable()
export class ApiTokenService {
  private readonly log = new Logger(ApiTokenService.name);

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
  ) {}

  async create(
    user: AppUser,
    input: { name: string; expiresInDays?: number; scopes: ApiTokenScope[] },
    meta: RequestMeta = {},
    now = new Date(),
  ): Promise<PublicApiToken & { token: string }> {
    if (!can(user.role, TOKEN_HOLDER_PERMISSION))
      throw new UserError(ErrorCodes.PERMISSION_DENIED, "Your role can't create API tokens.", 403);
    const max = this.cfg.API_TOKEN_MAX_DAYS;
    const days = input.expiresInDays ?? Math.min(DEFAULT_TOKEN_DAYS, max);
    if (!Number.isInteger(days) || days < 1 || days > max)
      throw new UserError(
        ErrorCodes.VALIDATION_FAILED,
        `A token lasts 1 to ${max} days (API_TOKEN_MAX_DAYS).`,
      );
    const token = generateToken();
    const row = await this.db.transaction(async (m) => {
      // Serialises concurrent creations by the same user, so the limit cannot be raced past.
      await m.query(`SELECT id FROM app_user WHERE id = $1 FOR UPDATE`, [user.id]);
      const active = await m.getRepository(ApiToken).countBy({
        userId: user.id,
        revokedAt: IsNull(),
        expiresAt: MoreThan(now),
      });
      if (active >= MAX_ACTIVE_TOKENS_PER_USER)
        throw new UserError(
          ErrorCodes.TOKEN_LIMIT_REACHED,
          `You already have ${MAX_ACTIVE_TOKENS_PER_USER} active tokens. Revoke one first.`,
          409,
        );
      const created = m.getRepository(ApiToken).create({
        userId: user.id,
        name: input.name,
        tokenPrefix: token.slice(0, TOKEN_DISPLAY_LENGTH),
        tokenHash: hashToken(token),
        scopes: [...new Set(input.scopes)].sort(),
        expiresAt: new Date(now.getTime() + days * 86_400_000),
        revokedAt: null,
        lastUsedAt: null,
        createdAt: now,
        createdIp: meta.ip?.slice(0, 64) ?? null,
      });
      await m.getRepository(ApiToken).insert(created);
      await m.getRepository(ApiTokenEvent).insert(this.event('token_created', created, meta));
      return created;
    });
    return { ...toPublic(row, now), token };
  }

  async list(userId: string, now = new Date()): Promise<PublicApiToken[]> {
    const rows = await this.db
      .getRepository(ApiToken)
      .find({ where: { userId }, order: { createdAt: 'DESC' } });
    return rows.map((r) => toPublic(r, now));
  }

  /** Revoke one of your own tokens. Revoking a revoked token changes nothing. */
  async revoke(
    userId: string,
    id: string,
    meta: RequestMeta = {},
    now = new Date(),
  ): Promise<PublicApiToken> {
    return this.db.transaction(async (m) => {
      const repo = m.getRepository(ApiToken);
      const t = await repo.findOne({ where: { id, userId }, lock: { mode: 'pessimistic_write' } });
      if (!t) throw new UserError(ErrorCodes.TOKEN_NOT_FOUND, 'No such token.', 404);
      if (!t.revokedAt) {
        t.revokedAt = now;
        await repo.update({ id }, { revokedAt: now });
        await m.getRepository(ApiTokenEvent).insert(this.event('token_revoked', t, meta));
      }
      return toPublic(t, now);
    });
  }

  /**
   * The user behind a Bearer token for a route needing `needed`. Every path does the same single
   * lookup (malformed input looks up a hash that matches nothing), and the stored hash is compared
   * in constant time, so the answer time does not tell a wrong token from an expired one.
   */
  async authenticate(raw: string, needed: Permission, now = new Date()): Promise<TokenAuthResult> {
    const wellFormed = raw.length <= 200 && looksLikeToken(raw);
    const hash = wellFormed ? hashToken(raw) : NO_TOKEN_HASH;
    const t = await this.db
      .getRepository(ApiToken)
      .findOne({ where: { tokenHash: hash }, relations: { user: true } });
    if (!wellFormed) return { ok: false, reason: 'malformed', tokenId: null, userId: null };
    if (!t || !sameHash(t.tokenHash, hash))
      return { ok: false, reason: 'unknown', tokenId: null, userId: null };
    const verdict = checkToken(
      { scopes: t.scopes, expiresAt: t.expiresAt, revokedAt: t.revokedAt, user: t.user ?? null },
      needed,
      now,
    );
    if (!verdict.ok) return { ok: false, reason: verdict.reason, tokenId: t.id, userId: t.userId };
    if (!t.lastUsedAt || now.getTime() - t.lastUsedAt.getTime() >= LAST_USED_EVERY_MS)
      void this.db
        .query(
          `UPDATE api_token SET last_used_at = $2 WHERE id = $1 AND (last_used_at IS NULL OR last_used_at <= $3)`,
          [t.id, now, new Date(now.getTime() - LAST_USED_EVERY_MS)],
        )
        .catch((e: unknown) => this.log.warn(`last_used_at not written: ${redact(e)}`));
    return { ok: true, user: t.user!, tokenId: t.id };
  }

  /** Audit one refused or limited Bearer request. Never fails the request it describes. */
  record(
    kind: Exclude<ApiTokenEventKind, 'token_created' | 'token_revoked'>,
    detail: { tokenId?: string | null; userId?: string | null; reason?: string | null },
    meta: RequestMeta,
  ): void {
    void this.db
      .getRepository(ApiTokenEvent)
      .insert({
        kind,
        tokenId: detail.tokenId ?? null,
        userId: detail.userId ?? null,
        reason: detail.reason ?? null,
        ip: meta.ip?.slice(0, 64) ?? null,
        method: meta.method?.slice(0, 10) ?? null,
        route: meta.route?.slice(0, 300) ?? null,
      })
      .catch((e: unknown) => this.log.warn(`API token event not recorded: ${redact(e)}`));
  }

  private event(kind: ApiTokenEventKind, t: ApiToken, meta: RequestMeta) {
    return {
      kind,
      tokenId: t.id,
      userId: t.userId,
      reason: null,
      ip: meta.ip?.slice(0, 64) ?? null,
      method: meta.method?.slice(0, 10) ?? null,
      route: meta.route?.slice(0, 300) ?? null,
    };
  }
}
