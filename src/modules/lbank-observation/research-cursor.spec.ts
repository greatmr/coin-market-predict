import { describe, expect, it } from 'vitest';

import {
  decodeChangesCursor,
  decodePageCursor,
  encodeCursor,
  sinceOf,
  xidBelow,
} from './research-cursor.js';

const ID = '7f1c2a9e-3b4d-4c5e-8f60-718293a4b5c6';

describe('research cursors', () => {
  it('round-trips a changes cursor and a page cursor, opaque (base64url)', () => {
    const c = { k: 'c', s: '9223372036854775', u: '9223372036854999', a: ID } as const;
    const raw = encodeCursor(c);
    expect(raw).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeChangesCursor(raw)).toEqual(c);
    const p = { k: 'p', t: '2026-12-01 10:07:06.454123+00', i: ID } as const;
    expect(decodePageCursor(encodeCursor(p))).toEqual(p);
  });

  it('refuses text it did not issue: wrong kind, extra keys, bad ids, non-base64url, junk', () => {
    const page = encodeCursor({ k: 'p', t: 'x', i: ID });
    expect(decodeChangesCursor(page)).toBeNull();
    expect(decodePageCursor(encodeCursor({ k: 'c', s: '1' }))).toBeNull();
    const extra = Buffer.from(JSON.stringify({ k: 'c', s: '1', x: 1 })).toString('base64url');
    expect(decodeChangesCursor(extra)).toBeNull();
    const clock = Buffer.from(JSON.stringify({ k: 'c', s: '2026-12-05T10:00:00Z' })).toString(
      'base64url',
    );
    expect(decodeChangesCursor(clock)).toBeNull();
    expect(decodeChangesCursor('not base64!')).toBeNull();
    expect(decodeChangesCursor('e30')).toBeNull(); // {}
    expect(decodeChangesCursor('a'.repeat(600))).toBeNull();
  });

  it('reads the change-log instants: FULL, NONE, UTC ms', () => {
    expect(sinceOf('FULL')).toBe(Number.NEGATIVE_INFINITY);
    expect(sinceOf('NONE')).toBeNull();
    expect(sinceOf(null)).toBeNull();
    expect(sinceOf('1764936000123')).toBe(1764936000123);
    expect(() => sinceOf('1.5')).toThrow(RangeError);
  });

  it('compares 64-bit transaction ids exactly (beyond Number.MAX_SAFE_INTEGER)', () => {
    expect(xidBelow('9007199254740993', '9007199254740994')).toBe(true);
    expect(xidBelow('9007199254740994', '9007199254740993')).toBe(false);
    expect(xidBelow('5', '5')).toBe(false);
  });
});
