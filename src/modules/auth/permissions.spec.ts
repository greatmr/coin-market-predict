import { describe, expect, it } from 'vitest';

import {
  CLAUDE_CHAT_ENABLED,
  PERMISSIONS,
  ROLE_PERMISSIONS,
  USER_ROLES,
  can,
} from './permissions.js';

describe('dashboard roles', () => {
  it('gives the owner every permission, except the Claude chat while it is switched off', () => {
    const expected = PERMISSIONS.filter((p) => CLAUDE_CHAT_ENABLED || p !== 'chat:use');
    expect([...ROLE_PERMISSIONS.owner].sort()).toEqual([...expected].sort());
  });

  it('lets the analyzer read everything and operate the screen, but record no human decisions', () => {
    for (const p of ['data:read', 'health:read', 'exports:read', 'scan:operate'] as const)
      expect(can('analyzer', p)).toBe(true);
    for (const p of ['review:write', 'telegram:manage', 'users:manage'] as const)
      expect(can('analyzer', p)).toBe(false);
  });

  it('lets the reviewer read the market and record reviews, nothing operational or bulk', () => {
    expect(can('reviewer', 'data:read')).toBe(true);
    expect(can('reviewer', 'review:write')).toBe(true);
    for (const p of [
      'health:read',
      'exports:read',
      'scan:operate',
      'telegram:manage',
      'users:manage',
    ] as const)
      expect(can('reviewer', p)).toBe(false);
  });

  it('keeps user management and the Telegram audience owner-only', () => {
    for (const role of USER_ROLES) {
      expect(can(role, 'users:manage')).toBe(role === 'owner');
      expect(can(role, 'telegram:manage')).toBe(role === 'owner');
    }
  });

  it('keeps recovering a failed or missed pipeline run owner-only', () => {
    for (const role of USER_ROLES) expect(can(role, 'pipeline:recover')).toBe(role === 'owner');
  });

  it('keeps the Claude coin agent owner-only', () => {
    for (const role of USER_ROLES) expect(can(role, 'agent:use')).toBe(role === 'owner');
  });

  it('keeps the Claude chat owner-only, and gives it to nobody while it is switched off', () => {
    for (const role of USER_ROLES)
      expect(can(role, 'chat:use')).toBe(CLAUDE_CHAT_ENABLED && role === 'owner');
  });

  it('keeps personal API tokens owner-only', () => {
    for (const role of USER_ROLES) expect(can(role, 'tokens:manage')).toBe(role === 'owner');
  });

  it('shows the Backtest Lab (paper only) to the owner and the analyzer, not the reviewer', () => {
    for (const role of USER_ROLES) expect(can(role, 'lab:read')).toBe(role !== 'reviewer');
  });
});
