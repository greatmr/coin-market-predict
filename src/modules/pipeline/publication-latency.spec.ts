import { describe, expect, it } from 'vitest';

import { publicationLatency, slowPublicationWarning } from './publication-latency.js';

const t0 = new Date('2026-11-30T00:07:00.050Z');

describe('publicationLatency', () => {
  it('flags a 00:07-style run and names the daily stage', () => {
    const l = publicationLatency(t0, new Date(t0.getTime() + 520_000), {
      collectMs: 4000,
      lbankMs: 300,
      dailyMs: 512_000,
      scanMs: 2500,
    });
    expect(l.slow).toBe(true);
    expect(l.slowestStage).toBe('daily');
    expect(slowPublicationWarning(l)).toContain('slowest stage: daily (512.0 s)');
  });

  it('does not flag a normal hourly run', () => {
    const l = publicationLatency(t0, new Date(t0.getTime() + 6_000), {
      collectMs: 4000,
      dailyMs: 900,
    });
    expect(l.slow).toBe(false);
    expect(l.slowestStage).toBe('collect');
  });

  it('says so when no stage timing exists (resumed run)', () => {
    const l = publicationLatency(t0, new Date(t0.getTime() + 300_000), {});
    expect(l.slow).toBe(true);
    expect(l.slowestStage).toBeNull();
    expect(slowPublicationWarning(l)).toContain('stage timing unavailable');
  });

  it('threshold is exclusive', () => {
    expect(publicationLatency(t0, new Date(t0.getTime() + 120_000), {}).slow).toBe(false);
  });
});
