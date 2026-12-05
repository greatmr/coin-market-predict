/**
 * In-memory limits for one API process (the deployment runs one `api` container; several replicas
 * would each keep their own counts). Pure: the clock is passed in, so the specs need no timers.
 */

/** At most `limit` hits per key in each fixed window of `windowMs`. */
export class FixedWindowLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs = 60_000,
  ) {}

  /**
   * Count a hit. Refused hits are not counted (a blocked client cannot extend its own wait). An
   * allowed hit also says how many are left in this window and in how many seconds it ends.
   */
  hit(
    key: string,
    now = Date.now(),
  ):
    | { allowed: true; limit: number; remaining: number; resetSec: number }
    | { allowed: false; retryAfterSec: number } {
    const res = this.peek(key, now);
    if (!res.allowed) return res;
    let w = this.windows.get(key);
    if (w && now - w.start < this.windowMs) w.count++;
    else {
      w = { start: now, count: 1 };
      this.windows.set(key, w);
    }
    this.sweep(now);
    return {
      allowed: true,
      limit: this.limit,
      remaining: Math.max(0, this.limit - w.count),
      resetSec: Math.max(1, Math.ceil((w.start + this.windowMs - now) / 1000)),
    };
  }

  /** The most hits a key may make in one window. */
  get max(): number {
    return this.limit;
  }

  /** Whether a hit would be allowed now, without counting it. */
  peek(
    key: string,
    now = Date.now(),
  ): { allowed: true } | { allowed: false; retryAfterSec: number } {
    const w = this.windows.get(key);
    if (!w || now - w.start >= this.windowMs || w.count < this.limit) return { allowed: true };
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((w.start + this.windowMs - now) / 1000)),
    };
  }

  private lastSweep = 0;
  /** Drop finished windows now and then, so the map stays the size of the active clients. */
  private sweep(now: number) {
    if (now - this.lastSweep < this.windowMs) return;
    this.lastSweep = now;
    for (const [k, w] of this.windows) if (now - w.start >= this.windowMs) this.windows.delete(k);
  }
}

/** At most `limit` open slots per key; a slot is released exactly once. */
export class ConcurrencyLimiter {
  private readonly open = new Map<string, number>();

  constructor(private readonly limit: number) {}

  acquire(key: string): (() => void) | null {
    const n = this.open.get(key) ?? 0;
    if (n >= this.limit) return null;
    this.open.set(key, n + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.open.get(key) ?? 1) - 1;
      if (left > 0) this.open.set(key, left);
      else this.open.delete(key);
    };
  }

  inUse(key: string): number {
    return this.open.get(key) ?? 0;
  }
}
