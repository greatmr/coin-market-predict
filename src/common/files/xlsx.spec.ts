import { inflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

import { type XlsxTableSheet, buildXlsxTable, columnName, excelSerial } from './xlsx.js';

const sheet = (over: Partial<XlsxTableSheet> = {}): XlsxTableSheet => ({
  name: 'Observations',
  tableName: 'LBankObservations',
  notes: ['Scope line', 'Filters: All'],
  columns: [
    { header: 'Coin symbol', width: 10 },
    { header: 'Signal start', width: 20, format: 'datetime' },
    { header: 'Price', width: 15, format: 'price' },
    { header: 'Rise (%)', width: 12, format: 'percent' },
  ],
  rows: [
    ['A&B <x>', excelSerial(Date.UTC(2026, 11, 3, 12, 0, 0)), 0.000000012345, 0.1234],
    ['C', null, null, -0.05],
  ],
  ...over,
});

describe('XLSX table writer', () => {
  it('writes a deterministic workbook with one sheet, a real table and a frozen header', () => {
    const a = buildXlsxTable(sheet());
    expect(a.equals(buildXlsxTable(sheet()))).toBe(true);
    const f = unzip(a);
    expect(Object.keys(f)).toEqual(
      expect.arrayContaining([
        '[Content_Types].xml',
        'xl/workbook.xml',
        'xl/worksheets/sheet1.xml',
        'xl/worksheets/_rels/sheet1.xml.rels',
        'xl/tables/table1.xml',
        'xl/sharedStrings.xml',
        'xl/styles.xml',
      ]),
    );
    expect(f['xl/workbook.xml']).toContain('<sheet name="Observations" sheetId="1" r:id="rId1"/>');
    const ws = f['xl/worksheets/sheet1.xml']!;
    // Two notes, header on row 3: rows 1–3 frozen, the table A3:D5 with header filters.
    expect(ws).toContain(
      '<pane ySplit="3" topLeftCell="A4" activePane="bottomLeft" state="frozen"/>',
    );
    expect(ws).toContain('<tablePart r:id="rId1"/>');
    expect(ws).toContain('<col min="2" max="2" width="20" customWidth="1"/>');
    const t = f['xl/tables/table1.xml']!;
    expect(t).toContain('ref="A3:D5"');
    expect(t).toContain('<autoFilter ref="A3:D5"/>');
    expect(t).toContain('<tableColumn id="4" name="Rise (%)"/>');
    expect(f['[Content_Types].xml']).toContain('/xl/tables/table1.xml');
  });

  it('keeps numbers numeric with their column format, text in shared strings, blanks empty', () => {
    const f = unzip(buildXlsxTable(sheet()));
    const ws = f['xl/worksheets/sheet1.xml']!;
    // Price: the full double (upper-case exponent), price format; percent as the fraction.
    expect(ws).toContain('<c r="C4" s="4"><v>1.2345E-8</v></c>');
    expect(ws).toContain('<c r="D4" s="5"><v>0.1234</v></c>');
    expect(ws).toContain('<c r="D5" s="5"><v>-0.05</v></c>');
    // 2026-12-03 12:00 → serial 46359.5, date-time format.
    expect(ws).toContain('<c r="B4" s="6"><v>46359.5</v></c>');
    // Missing values are empty cells, never 0.
    expect(ws).not.toContain('r="B5"');
    expect(ws).not.toContain('r="C5"');
    const sst = f['xl/sharedStrings.xml']!;
    expect(sst).toContain('A&amp;B &lt;x&gt;');
    expect(sst).toContain('<t xml:space="preserve">Coin symbol</t>');
    expect(f['xl/styles.xml']).toContain('formatCode="0.0###################"');
  });

  it('keeps an empty body row so the table stays valid, and refuses bad input', () => {
    const t = unzip(buildXlsxTable(sheet({ rows: [] })))['xl/tables/table1.xml']!;
    expect(t).toContain('ref="A3:D4"');
    expect(() => buildXlsxTable(sheet({ name: 'bad/name' }))).toThrow();
    expect(() => buildXlsxTable(sheet({ tableName: 'A1' }))).toThrow();
    expect(() =>
      buildXlsxTable(
        sheet({
          columns: [
            { header: 'X', width: 5 },
            { header: 'x', width: 5 },
          ],
          rows: [],
        }),
      ),
    ).toThrow();
    expect(() => buildXlsxTable(sheet({ rows: [['only one']] }))).toThrow();
    expect(columnName(0)).toBe('A');
    expect(columnName(18)).toBe('S');
    expect(columnName(27)).toBe('AB');
  });
});

/** Minimal ZIP reader for the test (local headers; deflate). */
function unzip(buf: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let o = 0;
  while (buf.readUInt32LE(o) === 0x04034b50) {
    const method = buf.readUInt16LE(o + 8),
      csize = buf.readUInt32LE(o + 18),
      nameLen = buf.readUInt16LE(o + 26),
      extra = buf.readUInt16LE(o + 28);
    const name = buf.subarray(o + 30, o + 30 + nameLen).toString('utf8');
    const data = buf.subarray(o + 30 + nameLen + extra, o + 30 + nameLen + extra + csize);
    out[name] = (method === 8 ? inflateRawSync(data) : data).toString('utf8');
    o += 30 + nameLen + extra + csize;
  }
  return out;
}
