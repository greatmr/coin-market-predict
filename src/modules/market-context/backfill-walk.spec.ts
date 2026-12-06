import { describe, expect, it } from 'vitest';

import { PAGE, WALK, type WalkState, afterPage, nextEnd } from './backfill-walk.js';
import { HOUR_MS } from './market-context.constants.js';

const H = HOUR_MS;
const T0 = Date.parse('2020-01-01T00:00:00.000Z');
/** Hour index → period start. */
const at = (h: number) => T0 + h * H;

/**
 * A synthetic route with the CMC behaviour: 400 hours ending at `timeEnd`, nothing at all when the
 * hour at `timeEnd` is missing. Walks a series from `top` back until the end is below `floor`.
 */
function walk(series: (h: number) => boolean, top: number, floor: number) {
  const have = (h: number) => h >= 0 && series(h);
  const stored = new Set<number>();
  for (let h = top; h > top - PAGE; h--) if (have(h)) stored.add(h);
  let s: WalkState = WALK;
  let requests = 0;
  for (;;) {
    const oldest = Math.min(...stored);
    const end = nextEnd(s, at(oldest), H);
    if (end < at(floor)) break;
    requests++;
    const endHour = Math.floor((end + 1 - T0) / H) - 1;
    const rows: number[] = [];
    if (have(endHour)) for (let h = endHour; h > endHour - PAGE; h--) if (have(h)) rows.push(h);
    rows.forEach((h) => stored.add(h));
    s = afterPage(s, end, rows.length > 0, H);
    if (requests > 1000) throw new Error('no progress');
  }
  return { stored, requests };
}

describe('backfill walk', () => {
  it('walks contiguous history one page at a time', () => {
    const { stored, requests } = walk(() => true, 4000, 0);
    expect(stored.size).toBe(4001);
    expect(requests).toBe(10);
  });

  it('steps over a hole and stores exactly the rows CMC has around it', () => {
    // hours 2000..2199 missing (like 2020-02-10 → 02-18)
    const have = (h: number) => h < 2000 || h >= 2200;
    const { stored } = walk(have, 4000, 0);
    for (let h = 0; h <= 4000; h++) expect(stored.has(h)).toBe(have(h));
  });

  it('finds both edges whatever the hole width (1 h to several pages)', () => {
    for (const width of [1, 23, 24, 25, 399, 400, 401, 1500]) {
      const have = (h: number) => h < 1700 || h >= 1700 + width;
      const { stored } = walk(have, 4000, 0);
      for (let h = 0; h <= 4000; h++)
        expect(stored.has(h), `width ${width} hour ${h}`).toBe(have(h));
    }
  });

  it('stops at the floor when the series has no older rows (start of history)', () => {
    const { stored, requests } = walk((h) => h >= 3000, 4000, 0);
    expect(Math.min(...stored)).toBe(3000);
    // 3 pages of rows, then 24, 48, 96, 192, 384 and 400-hour steps down to hour 0
    expect(requests).toBeLessThan(15);
  });

  it('bisects to period ends only', () => {
    const s: WalkState = { mode: 'bisect', lo: at(10) - 1, hi: at(15) - 1 };
    const e = nextEnd(s, at(0), H);
    expect((e + 1 - T0) % H).toBe(0);
    expect(e).toBeGreaterThan(s.lo);
    expect(e).toBeLessThan(s.hi);
  });
});
