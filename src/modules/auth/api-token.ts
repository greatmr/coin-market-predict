/**
 * Personal read-only API tokens (docs/adr/0018-personal-api-tokens.md): pure rules, no I/O.
 *
 * A token is `cpt_` + 32 random bytes in base64url (43 characters). Only its SHA-256 is stored, and
 * a short prefix to tell tokens apart in the list. What a token may do is its scopes AND what the
 * user who created it may do now, so changing the role or disabling the user also limits the token.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import { type Permission, type UserRole, can } from './permissions.js';

export const TOKEN_PREFIX = 'cpt_';
/** Characters of the token shown in lists (`cpt_` and 8 random ones). */
export const TOKEN_DISPLAY_LENGTH = 12;
const TOKEN_RE = /^cpt_[A-Za-z0-9_-]{43}$/;

/** Every scope a token may carry. */
export const API_TOKEN_SCOPES = ['research:read'] as const;
export type ApiTokenScope = (typeof API_TOKEN_SCOPES)[number];

/** The route permissions each scope covers. */
export const SCOPE_PERMISSIONS: Readonly<Record<ApiTokenScope, readonly Permission[]>> = {
  'research:read': ['data:read'],
};

/** Permission the creating user must still hold for any of their tokens to work. */
export const TOKEN_HOLDER_PERMISSION: Permission = 'tokens:manage';
export const DEFAULT_TOKEN_DAYS = 30;
export const MAX_ACTIVE_TOKENS_PER_USER = 5;

export function generateToken(): string {
  return TOKEN_PREFIX + randomBytes(32).toString('base64url');
}

export const hashToken = (token: string): string =>
  createHash('sha256').update(token).digest('hex');

export const looksLikeToken = (token: string): boolean => TOKEN_RE.test(token);

/** Constant-time comparison of two hex SHA-256 digests. */
export function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === 32 && y.length === 32 && timingSafeEqual(x, y);
}

/**
 * What an Authorization header holds: nothing to do with us (absent, or another scheme, which the
 * cookie flow ignores as before), or a Bearer credential (possibly empty or malformed: still a
 * Bearer attempt, refused like a wrong token).
 */
export function parseAuthorization(
  header: string | string[] | undefined,
): { kind: 'none' } | { kind: 'bearer'; token: string } {
  if (typeof header !== 'string') return { kind: 'none' };
  const m = /^\s*bearer(?:\s+(.*))?$/i.exec(header);
  if (!m) return { kind: 'none' };
  return { kind: 'bearer', token: (m[1] ?? '').trim() };
}

export interface TokenState {
  scopes: readonly string[];
  expiresAt: Date;
  revokedAt: Date | null;
  user: { role: UserRole; isActive: boolean; mustChangePassword: boolean } | null;
}

/** Why a token cannot be used for a route (kept in the audit log only, never told to the client). */
export type TokenRefusal =
  'malformed' | 'unknown' | 'revoked' | 'expired' | 'user_unusable' | 'holder_permission' | 'scope';

export function checkToken(
  t: TokenState,
  needed: Permission,
  now: Date,
): { ok: true } | { ok: false; reason: TokenRefusal } {
  if (t.revokedAt) return { ok: false, reason: 'revoked' };
  if (t.expiresAt <= now) return { ok: false, reason: 'expired' };
  if (!t.user || !t.user.isActive || t.user.mustChangePassword)
    return { ok: false, reason: 'user_unusable' };
  if (!can(t.user.role, TOKEN_HOLDER_PERMISSION) || !can(t.user.role, needed))
    return { ok: false, reason: 'holder_permission' };
  const covered = t.scopes.some(
    (s) =>
      (API_TOKEN_SCOPES as readonly string[]).includes(s) &&
      SCOPE_PERMISSIONS[s as ApiTokenScope].includes(needed),
  );
  return covered ? { ok: true } : { ok: false, reason: 'scope' };
}
