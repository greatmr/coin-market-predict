import { describe, expect, it } from 'vitest';

import { ConcurrencyLimiter, FixedWindowLimiter } from './rate-limit.js';

describe('fixed-window limiter', () => {
  it('allows exactly the limit per window per key, then names the seconds to wait', () => {
    const l = new FixedWindowLimiter(3, 60_000);
    const t0 = 1_000_000;
    for (let i = 0; i < 3; i++) expect(l.hit('a', t0 + i).allowed).toBe(true);
    expect(l.hit('a', t0 + 10_000)).toEqual({ allowed: false, retryAfterSec: 50 });
    expect(l.hit('b', t0 + 10_000).allowed).toBe(true); // other keys are independent
    expect(l.hit('a', t0 + 59_999)).toEqual({ allowed: false, retryAfterSec: 1 });
    expect(l.hit('a', t0 + 60_000).allowed).toBe(true); // a new window
  });

  it('does not count refused hits or peeks', () => {
    const l = new FixedWindowLimiter(1, 60_000);
    expect(l.peek('a', 0).allowed).toBe(true);
    expect(l.hit('a', 0).allowed).toBe(true);
    for (let i = 0; i < 10; i++) expect(l.hit('a', 1000).allowed).toBe(false);
    expect(l.peek('a', 60_000).allowed).toBe(true);
  });
});

describe('concurrency limiter', () => {
  it('holds at most the limit open per key; release frees a slot exactly once', () => {
    const c = new ConcurrencyLimiter(2);
    const r1 = c.acquire('t')!;
    const r2 = c.acquire('t')!;
    expect(c.acquire('t')).toBeNull();
    expect(c.acquire('u')).not.toBeNull();
    r1();
    r1(); // a second release changes nothing
    expect(c.inUse('t')).toBe(1);
    expect(c.acquire('t')).not.toBeNull();
    r2();
  });
});
