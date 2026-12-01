// The Chart view's readout (docs/lbank-spot-observation.md § 8a): a hovered plotted point is named
// as one and never shown as a stored extreme; a marker reads its stored values. Run by the root
// `npm test` (unit project); kept out of the dashboard's own type-check and build.
import { describe, expect, it } from 'vitest';

import { type MarkPoint, type PointColumns, decEq, pctVsRef, readoutOf } from './readout';

const MIN = 60_000;
const ms = (iso: string) => Date.parse(iso);

describe('pctVsRef: the stored percentages’ arithmetic', () => {
  // Production values of 2026-12-01 (BLESS, NIL and CASHCAT 2★ events): price, reference, the
  // stored highest / lowest return (numeric(65,30)).
  it.each([
    ['0.016081', '0.014815', '8.545393182585217684778940263247'],
    ['0.014701', '0.014815', '-0.769490381370232872089098886264'],
    ['0.016097', '0.015027', '7.120516403806481666333932255274'],
    ['0.05244', '0.04664', '12.435677530017152658662092624357'],
    ['0.04405', '0.04664', '-5.553173241852487135506003430532'],
    ['0.04382', '0.04643', '-5.621365496446263191901787637303'],
    ['0.06083', '0.05741', '5.957150322243511583347848806828'],
    ['0.0612', '0.0575', '6.434782608695652173913043478261'],
    ['0.057', '0.0575', '-0.869565217391304347826086956522'],
  ])('%s against %s is the stored %s', (price, ref, stored) => {
    expect(pctVsRef(price, ref)).toBe(stored);
  });

  it('gives the hovered points of the reported readouts their own exact %', () => {
    // BLESS Spot minute close 16:50–16:51 (Tehran) and NIL Futures quote: not the extremes.
    expect(pctVsRef('0.015989', '0.014815')).toBe('7.924400944988187647654404319946');
    expect(pctVsRef('0.04423', '0.04643')).toBe('-4.738315744130949816928709885850');
  });

  it('rounds half-even at 30 places (as stored), and is exact at a display boundary', () => {
    expect(pctVsRef('2.0001', '2')).toBe('0.005000000000000000000000000000');
    expect(pctVsRef('1.9999', '2')).toBe('-0.005000000000000000000000000000');
    expect(pctVsRef('1', '3')).toBe('-66.666666666666666666666666666667');
    expect(pctVsRef('2', '3')).toBe('-33.333333333333333333333333333333');
    // A tie at the 31st place rounds to the even digit: 1e-31 % = 0.5 units of the last place.
    expect(pctVsRef('1.000000000000000000000000000000005', '1')).toBe(
      '0.000000000000000000000000000000',
    );
    expect(pctVsRef('1.000000000000000000000000000000015', '1')).toBe(
      '0.000000000000000000000000000002',
    );
  });

  it('is null without a positive reference or plain decimal text', () => {
    expect(pctVsRef('1', '0')).toBeNull();
    expect(pctVsRef('1', '-1')).toBeNull();
    expect(pctVsRef('1e-8', '1')).toBeNull();
  });

  it('compares prices as exact decimals', () => {
    expect(decEq('0.0612', '0.06120')).toBe(true);
    expect(decEq('0.0612', '0.0613')).toBe(false);
  });
});

/** Points as PriceChart's Series columns. */
function cols(rows: Array<[number, string, string, number]>): PointColumns {
  return {
    t: rows.map((r) => r[0]),
    s: rows.map((r) => r[1]),
    kind: rows.map((r) => r[2]).join(''),
    extra: rows.map((r) => r[3]),
  };
}

describe('readoutOf: Spot', () => {
  // CASHCAT 2★ (start 11:00:15.478 UTC): reference trade, then minute closes at minute ends.
  const ref: MarkPoint = { kind: 'ref', t: ms('2026-12-01T11:00:15.630Z'), price: '0.05741' };
  const high: MarkPoint = { kind: 'high', t: ms('2026-12-01T12:09:12.129Z'), price: '0.06083' };
  const low: MarkPoint = { kind: 'low', t: ms('2026-12-01T11:21:35.661Z'), price: '0.05678' };
  const m = (iso: string) => ms(iso);
  const sr = cols([
    [ref.t, '0.05741', 'R', NaN],
    // Minute 12:08–12:09: its last verified trade 12:08:59.903.
    [m('2026-12-01T12:09:00Z'), '0.06078', 'V', m('2026-12-01T12:08:59.903Z')],
    // Minute 12:09–12:10 holds the highest trade (12:09:12.129) but closes lower.
    [m('2026-12-01T12:10:00Z'), '0.06059', 'V', m('2026-12-01T12:09:58.000Z')],
    // A candle close (trades not read) and a minute without trades.
    [m('2026-12-01T12:11:00Z'), '0.06083', 'C', NaN],
    [m('2026-12-01T12:12:00Z'), '0.06083', 'Q', NaN],
  ]);
  const marks = [ref, high, low];

  it('names a hovered minute close as one, with its minute and its own trade time', () => {
    expect(readoutOf('spot', sr, marks, null, 1)).toEqual({
      type: 'spot-minute',
      index: 1,
      latest: false,
      from: m('2026-12-01T12:08:00Z'),
      to: m('2026-12-01T12:09:00Z'),
      source: 'LAST_VERIFIED_TRADE',
      tradeAt: m('2026-12-01T12:08:59.903Z'),
      isMark: null,
    });
  });

  it('an extreme inside a minute: the minute’s point is its close, the marker the trade', () => {
    const r = readoutOf('spot', sr, marks, null, 2);
    expect(r).toMatchObject({ type: 'spot-minute', source: 'LAST_VERIFIED_TRADE', isMark: null });
    expect(readoutOf('spot', sr, marks, 'high', 2)).toEqual({
      type: 'mark',
      kind: 'high',
      index: null,
    });
  });

  it('a candle close or an unchanged minute at the extreme’s price is still a minute close', () => {
    expect(readoutOf('spot', sr, marks, null, 3)).toMatchObject({
      type: 'spot-minute',
      source: 'CANDLE_CLOSE',
      tradeAt: null,
      isMark: null,
    });
    expect(readoutOf('spot', sr, marks, null, 4)).toMatchObject({
      type: 'spot-minute',
      source: 'NO_TRADE',
      latest: false,
    });
    // Same price as the stored high, so the same % (exactly).
    expect(pctVsRef(sr.s[3]!, ref.price)).toBe(pctVsRef(high.price, ref.price));
  });

  it('an extreme equal to a plotted point: the minute’s last verified trade is the extreme', () => {
    const own = cols([
      [ref.t, '0.05741', 'R', NaN],
      [m('2026-12-01T12:10:00Z'), '0.06083', 'V', high.t],
    ]);
    expect(readoutOf('spot', own, marks, null, 1)).toMatchObject({
      type: 'spot-minute',
      tradeAt: high.t,
      isMark: 'high',
    });
  });

  it('the reference point reads as the reference marker', () => {
    expect(readoutOf('spot', sr, marks, null, 0)).toEqual({ type: 'mark', kind: 'ref', index: 0 });
  });

  it('with no crosshair, the latest point, named as the latest', () => {
    expect(readoutOf('spot', sr, marks, null, null)).toMatchObject({
      type: 'spot-minute',
      index: 4,
      latest: true,
    });
  });

  it('a selected marker wins over the hovered point; an unknown marker does not', () => {
    expect(readoutOf('spot', sr, marks, 'low', 3)).toEqual({
      type: 'mark',
      kind: 'low',
      index: null,
    });
    expect(readoutOf('spot', sr, [ref, high], 'low', 3)).toMatchObject({ type: 'spot-minute' });
  });

  it('nothing to read without points or a marker', () => {
    expect(readoutOf('spot', null, [], null, null)).toEqual({ type: 'none' });
  });
});

describe('readoutOf: Futures', () => {
  // BLESS 1★ Futures: observed quotes at our receipt times, each with its request's send time.
  const ref: MarkPoint = { kind: 'ref', t: ms('2026-12-01T10:07:06.242Z'), price: '0.015027' };
  const high: MarkPoint = { kind: 'high', t: ms('2026-12-01T13:05:00.403Z'), price: '0.016097' };
  const low: MarkPoint = { kind: 'low', t: ms('2026-12-01T10:54:00.415Z'), price: '0.014946' };
  const sr = cols([
    [ref.t, '0.015027', 'P', ms('2026-12-01T10:07:05.900Z')],
    [low.t, '0.014946', 'T', ms('2026-12-01T10:54:00.050Z')],
    [high.t, '0.016097', 'T', ms('2026-12-01T13:05:00.037Z')],
    [ms('2026-12-01T13:21:00.439Z'), '0.015938', 'T', ms('2026-12-01T13:21:00.120Z')],
  ]);
  const marks = [ref, high, low];

  it('a hovered observed quote is named as one, with its receipt and send times', () => {
    expect(readoutOf('futures', sr, marks, null, 3)).toEqual({
      type: 'futures-quote',
      index: 3,
      latest: false,
      receivedAt: ms('2026-12-01T13:21:00.439Z'),
      sentAt: ms('2026-12-01T13:21:00.120Z'),
    });
  });

  it('the observation that is the stored high / low / reference reads as that marker', () => {
    expect(readoutOf('futures', sr, marks, null, 2)).toEqual({
      type: 'mark',
      kind: 'high',
      index: 2,
    });
    expect(readoutOf('futures', sr, marks, null, 1)).toEqual({
      type: 'mark',
      kind: 'low',
      index: 1,
    });
    expect(readoutOf('futures', sr, marks, null, 0)).toEqual({
      type: 'mark',
      kind: 'ref',
      index: 0,
    });
  });

  it('a selected Futures marker points at its own observation', () => {
    expect(readoutOf('futures', sr, marks, 'high', 3)).toEqual({
      type: 'mark',
      kind: 'high',
      index: 2,
    });
  });

  it('a quote at the same price but another time is not the marker', () => {
    const again = cols([
      [high.t, '0.016097', 'T', high.t - 366],
      [high.t + MIN, '0.016097', 'T', high.t + MIN - 300],
    ]);
    expect(readoutOf('futures', again, marks, null, 1)).toMatchObject({ type: 'futures-quote' });
  });
});
