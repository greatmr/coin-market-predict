import { describe, expect, it } from 'vitest';

import { type ExportFilters, exportQuery, filterSummary } from './export-query';

const ALL: ExportFilters = { coin: null, from: '', to: '', market: 'all', stars: '', group: 'all' };

describe('Excel export dialog query', () => {
  it('defaults to every row: no coin, no dates, all markets, stars and statuses', () => {
    expect(exportQuery(ALL)).toBe('market=all&group=all');
    expect(filterSummary(ALL)).toBe(
      'Coin: All · Signal start: all dates (Asia/Tehran) · Market: All · Stars: All · Status: All',
    );
  });

  it('sends the coin by CMC id (never its symbol) and every chosen filter', () => {
    const f: ExportFilters = {
      coin: { cmcId: 38376, symbol: 'EVAA', name: 'EVAA Protocol', events: 10 },
      from: '2026-12-01',
      to: '2026-12-02',
      market: 'spot',
      stars: '3',
      group: 'completed',
    };
    const q = new URLSearchParams(exportQuery(f));
    expect(Object.fromEntries(q)).toEqual({
      cmcId: '38376',
      from: '2026-12-01',
      to: '2026-12-02',
      market: 'spot',
      stars: '3',
      group: 'completed',
    });
    expect(q.has('search')).toBe(false);
    expect(filterSummary(f)).toBe(
      'Coin: EVAA (CMC id 38376) · Signal start: 2026-12-01 to 2026-12-02 (Asia/Tehran) · Market: Spot only · Stars: 3 · Status: Completed',
    );
  });

  it('leaves out an incomplete date', () => {
    expect(exportQuery({ ...ALL, from: '2026-12' })).toBe('market=all&group=all');
  });
});
