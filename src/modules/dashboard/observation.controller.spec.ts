import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { describe, expect, it } from 'vitest';

import { AuthGuard } from '../auth/auth.guard.js';
import type { AuthService } from '../auth/auth.service.js';
import type { AppUser } from '../auth/entities/app-user.entity.js';
import type { UserRole } from '../auth/permissions.js';

import { ObservationXlsxQuerySchema } from './dto/observation.dto.js';
import { ObservationController } from './observation.controller.js';

type Route = 'list' | 'export' | 'exportCoins' | 'exportCount' | 'exportXlsx';

/** Whether a signed-in user of `role` passes the guard for one observation route. */
async function allowed(role: UserRole, route: Route): Promise<boolean> {
  const auth = {
    userForToken: async () => ({
      user: { id: 'u1', role, mustChangePassword: false, isActive: true } as AppUser,
      sessionId: 's1',
    }),
  } as unknown as AuthService;
  const req = {
    originalUrl: '/api/observations',
    method: 'GET',
    headers: { cookie: 'cp_session=good', host: 'dash.example' },
    is: (t: string) => (t === 'application/json' ? t : false),
  };
  const ctx = {
    getType: () => 'http',
    getHandler: () => ObservationController.prototype[route],
    getClass: () => ObservationController,
    switchToHttp: () => ({ getRequest: () => req }),
  } as unknown as ExecutionContext;
  try {
    return await new AuthGuard(new Reflector(), auth).canActivate(ctx);
  } catch {
    return false;
  }
}

describe('observation Excel export routes', () => {
  it('need exports:read, like the CSV export', async () => {
    for (const route of ['export', 'exportCoins', 'exportCount', 'exportXlsx'] as const) {
      expect(await allowed('reviewer', route), route).toBe(false);
      expect(await allowed('analyzer', route), route).toBe(true);
      expect(await allowed('owner', route), route).toBe(true);
    }
    expect(await allowed('reviewer', 'list')).toBe(true);
  });

  it('accept only calendar dates in order, a known market and status group', () => {
    const ok = ObservationXlsxQuerySchema.safeParse({ from: '2026-12-01', to: '2026-12-01' });
    expect(ok.success && ok.data).toMatchObject({ market: 'all', group: 'all' });
    for (const bad of [
      { from: '2026-12-02', to: '2026-12-01' },
      { from: '2026-02-30' },
      { from: '2026-12-01T00:00:00Z' },
      { market: 'compare' },
      { group: 'final' },
      { stars: '4' },
      { cmcId: '0' },
    ])
      expect(ObservationXlsxQuerySchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });
});
