import { describe, expect, it } from 'vitest';

import {
  TOKEN_DISPLAY_LENGTH,
  type TokenState,
  checkToken,
  generateToken,
  hashToken,
  looksLikeToken,
  parseAuthorization,
  sameHash,
} from './api-token.js';

const now = new Date('2026-12-04T12:00:00Z');
const state = (over: Partial<TokenState> = {}): TokenState => ({
  scopes: ['research:read'],
  expiresAt: new Date('2026-12-10T00:00:00Z'),
  revokedAt: null,
  user: { role: 'owner', isActive: true, mustChangePassword: false },
  ...over,
});

describe('personal API tokens (pure rules)', () => {
  it('makes cpt_ + 32 random bytes (base64url), distinct each time, hashed as hex SHA-256', () => {
    const a = generateToken();
    const b = generateToken();
    expect(a).toMatch(/^cpt_[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(b);
    expect(looksLikeToken(a)).toBe(true);
    expect(hashToken(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashToken(a)).not.toBe(hashToken(b));
    expect(a.slice(0, TOKEN_DISPLAY_LENGTH)).toHaveLength(12);
  });

  it('refuses shapes that are not a token', () => {
    for (const t of [
      '',
      'cpt_',
      'cpt_short',
      `xyz_${'a'.repeat(43)}`,
      `cpt_${'a'.repeat(44)}`,
      `cpt_${'a'.repeat(42)}!`,
    ])
      expect(looksLikeToken(t)).toBe(false);
  });

  it('compares hashes in constant time and never matches a malformed digest', () => {
    const h = hashToken(generateToken());
    expect(sameHash(h, h)).toBe(true);
    expect(sameHash(h, hashToken(generateToken()))).toBe(false);
    expect(sameHash(h, 'abc')).toBe(false);
  });

  it('reads only the Bearer scheme; other schemes are left to the cookie flow', () => {
    expect(parseAuthorization(undefined)).toEqual({ kind: 'none' });
    expect(parseAuthorization('Basic dXNlcjpwYXNz')).toEqual({ kind: 'none' });
    expect(parseAuthorization('Bearer cpt_x')).toEqual({ kind: 'bearer', token: 'cpt_x' });
    expect(parseAuthorization('bearer   cpt_x  ')).toEqual({ kind: 'bearer', token: 'cpt_x' });
    // An empty Bearer is still a Bearer attempt (refused like a wrong token).
    expect(parseAuthorization('Bearer')).toEqual({ kind: 'bearer', token: '' });
    expect(parseAuthorization(['Bearer a', 'Bearer b'])).toEqual({ kind: 'none' });
  });

  it('accepts a live token of an active owner for a data:read route', () => {
    expect(checkToken(state(), 'data:read', now)).toEqual({ ok: true });
  });

  it('refuses revoked and expired tokens (expiry exactly now counts as expired)', () => {
    expect(checkToken(state({ revokedAt: now }), 'data:read', now)).toMatchObject({
      reason: 'revoked',
    });
    expect(checkToken(state({ expiresAt: now }), 'data:read', now)).toMatchObject({
      reason: 'expired',
    });
    expect(checkToken(state({ expiresAt: new Date(now.getTime() + 1) }), 'data:read', now).ok).toBe(
      true,
    );
  });

  it('follows the user: deleted, disabled or pending a password change stops the token', () => {
    expect(checkToken(state({ user: null }), 'data:read', now)).toMatchObject({
      reason: 'user_unusable',
    });
    for (const u of [
      { role: 'owner' as const, isActive: false, mustChangePassword: false },
      { role: 'owner' as const, isActive: true, mustChangePassword: true },
    ])
      expect(checkToken(state({ user: u }), 'data:read', now)).toMatchObject({
        reason: 'user_unusable',
      });
  });

  it('is the scope AND the current role: a demoted user loses the token', () => {
    for (const role of ['analyzer', 'reviewer'] as const)
      expect(
        checkToken(
          state({ user: { role, isActive: true, mustChangePassword: false } }),
          'data:read',
          now,
        ),
      ).toMatchObject({ reason: 'holder_permission' });
  });

  it('never reaches beyond research:read, even for an owner', () => {
    for (const p of [
      'exports:read',
      'health:read',
      'users:manage',
      'review:write',
      'tokens:manage',
    ] as const)
      expect(checkToken(state(), p, now)).toMatchObject({ ok: false, reason: 'scope' });
    expect(checkToken(state({ scopes: ['admin:all'] }), 'data:read', now)).toMatchObject({
      reason: 'scope',
    });
    expect(checkToken(state({ scopes: [] }), 'data:read', now)).toMatchObject({ reason: 'scope' });
  });
});
