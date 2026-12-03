import { crc32, deflateRawSync } from 'node:zlib';

/**
 * Minimal, dependency-free XLSX (Office Open XML) writer for one sheet holding a real Excel table:
 * short note lines above it, a header row (frozen together with the notes), header filters and
 * banded rows from the table, per-column number formats and widths. Numbers are numeric cells,
 * text goes to the shared-string table. The ZIP container uses a fixed timestamp, so identical
 * content gives a byte-identical file.
 */

/** How a column's numeric cells are shown (the stored value is always the full number). */
export type XlsxFormat = 'general' | 'integer' | 'price' | 'percent' | 'datetime' | 'seconds';

export interface XlsxColumn {
  /** Header text: unique within the table, no line breaks. */
  header: string;
  /** Width in characters. */
  width: number;
  format?: XlsxFormat;
}

/** A cell: number → numeric cell in the column's format; string → text; null / undefined → empty. */
export type XlsxValue = string | number | null | undefined;

export interface XlsxTableSheet {
  /** ≤ 31 characters, no []:*?/\ */
  name: string;
  /** Table name: a letter or underscore first, then letters, digits, underscores, dots. */
  tableName: string;
  /** Text lines above the table (column A); the first is bold. */
  notes: readonly string[];
  columns: readonly XlsxColumn[];
  rows: readonly (readonly XlsxValue[])[];
}

const XML_HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'application/vnd.openxmlformats-officedocument.spreadsheetml';

/** Characters XML 1.0 cannot carry: C0 controls other than tab, LF and CR; U+FFFE; U+FFFF. */
// eslint-disable-next-line no-control-regex
const XML_INVALID_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g;

export function xmlEscape(s: string): string {
  return s
    .replace(XML_INVALID_CHARS, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function columnName(i: number): string {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26))
    s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

/** Excel's serial day number of a wall-clock time given as ms since 1970-01-01 (no zone applied). */
export function excelSerial(wallClockMs: number): number {
  return wallClockMs / 86_400_000 + 25_569;
}

// Style ids (cellXfs order below).
const S_NOTE_BOLD = 1;
const S_HEADER = 2;
const FORMAT_STYLE: Record<XlsxFormat, number> = {
  general: 0,
  integer: 3,
  // Up to 20 decimals and no trailing zeros: low-priced coins keep every digit the number holds.
  price: 4,
  percent: 5,
  datetime: 6,
  seconds: 7,
};

const STYLES =
  `${XML_HEADER}<styleSheet xmlns="${NS}">` +
  '<numFmts count="4">' +
  '<numFmt numFmtId="164" formatCode="0.0###################"/>' +
  '<numFmt numFmtId="165" formatCode="0.00%"/>' +
  '<numFmt numFmtId="166" formatCode="yyyy-mm-dd hh:mm:ss"/>' +
  '<numFmt numFmtId="167" formatCode="0.0##"/>' +
  '</numFmts>' +
  '<fonts count="2"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="11"/><name val="Calibri"/><family val="2"/></font></fonts>' +
  '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
  '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
  '<cellXfs count="8">' +
  '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
  '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
  '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment wrapText="1" vertical="top"/></xf>' +
  '<xf numFmtId="1" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  '<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  '<xf numFmtId="166" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  '<xf numFmtId="167" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  '</cellXfs>' +
  '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
  '</styleSheet>';

class SharedStrings {
  private readonly index = new Map<string, number>();
  private readonly list: string[] = [];
  count = 0;
  id(s: string): number {
    this.count++;
    let i = this.index.get(s);
    if (i === undefined) {
      i = this.list.length;
      this.index.set(s, i);
      this.list.push(s);
    }
    return i;
  }
  xml(): string {
    const items = this.list.map((s) => `<si><t xml:space="preserve">${xmlEscape(s)}</t></si>`);
    return `${XML_HEADER}<sst xmlns="${NS}" count="${this.count}" uniqueCount="${this.list.length}">${items.join('')}</sst>`;
  }
}

function validate(s: XlsxTableSheet) {
  if (!/^[^[\]:*?/\\]{1,31}$/.test(s.name)) throw new Error(`invalid sheet name ${s.name}`);
  if (
    !/^[A-Za-z_][A-Za-z0-9_.]{0,254}$/.test(s.tableName) ||
    /^[A-Za-z]{1,3}\d+$/.test(s.tableName)
  )
    throw new Error(`invalid table name ${s.tableName}`);
  if (!s.columns.length) throw new Error('a table needs at least one column');
  const seen = new Set<string>();
  for (const c of s.columns) {
    const key = c.header.toLowerCase();
    if (!c.header.trim() || /[\r\n]/.test(c.header) || seen.has(key))
      throw new Error(`invalid or duplicate header ${JSON.stringify(c.header)}`);
    seen.add(key);
  }
  for (const r of s.rows)
    if (r.length !== s.columns.length) throw new Error('every row needs one value per column');
}

/** One sheet with a table; the workbook has no other sheet. */
export function buildXlsxTable(sheet: XlsxTableSheet): Buffer {
  validate(sheet);
  const sst = new SharedStrings();
  const cols = sheet.columns;
  const last = columnName(cols.length - 1);
  const headerRow = sheet.notes.length + 1;
  // A table needs at least one body row: an empty one when there is no data.
  const lastRow = headerRow + Math.max(1, sheet.rows.length);
  const ref = `A${headerRow}:${last}${lastRow}`;

  const text = (ref: string, s: string, style = 0) =>
    `<c r="${ref}"${style ? ` s="${style}"` : ''} t="s"><v>${sst.id(s)}</v></c>`;
  const rowsXml: string[] = [];
  sheet.notes.forEach((n, i) =>
    rowsXml.push(`<row r="${i + 1}">${text(`A${i + 1}`, n, i === 0 ? S_NOTE_BOLD : 0)}</row>`),
  );
  rowsXml.push(
    `<row r="${headerRow}">${cols.map((c, i) => text(`${columnName(i)}${headerRow}`, c.header, S_HEADER)).join('')}</row>`,
  );
  sheet.rows.forEach((row, ri) => {
    const r = headerRow + 1 + ri;
    const cells = row.map((v, ci) => {
      const at = `${columnName(ci)}${r}`;
      if (v === null || v === undefined || v === '') return '';
      if (typeof v === 'number') {
        if (!Number.isFinite(v)) return '';
        const style = FORMAT_STYLE[cols[ci]!.format ?? 'general'];
        // Shortest round-trip text of the double; Excel reads an upper-case exponent.
        return `<c r="${at}"${style ? ` s="${style}"` : ''}><v>${String(v).toUpperCase()}</v></c>`;
      }
      return text(at, v);
    });
    rowsXml.push(`<row r="${r}">${cells.join('')}</row>`);
  });

  const colsXml = cols
    .map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${c.width}" customWidth="1"/>`)
    .join('');
  const sheetXml =
    `${XML_HEADER}<worksheet xmlns="${NS}" xmlns:r="${REL}">` +
    `<dimension ref="A1:${last}${lastRow}"/>` +
    `<sheetViews><sheetView tabSelected="1" workbookViewId="0"><pane ySplit="${headerRow}" topLeftCell="A${headerRow + 1}" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A${headerRow + 1}" sqref="A${headerRow + 1}"/></sheetView></sheetViews>` +
    '<sheetFormatPr defaultRowHeight="15"/>' +
    `<cols>${colsXml}</cols>` +
    `<sheetData>${rowsXml.join('')}</sheetData>` +
    '<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>' +
    '<tableParts count="1"><tablePart r:id="rId1"/></tableParts>' +
    '</worksheet>';
  const tableXml =
    `${XML_HEADER}<table xmlns="${NS}" id="1" name="${sheet.tableName}" displayName="${sheet.tableName}" ref="${ref}" totalsRowShown="0">` +
    `<autoFilter ref="${ref}"/>` +
    `<tableColumns count="${cols.length}">${cols.map((c, i) => `<tableColumn id="${i + 1}" name="${xmlEscape(c.header)}"/>`).join('')}</tableColumns>` +
    '<tableStyleInfo name="TableStyleMedium2" showFirstColumn="0" showLastColumn="0" showRowStripes="1" showColumnStripes="0"/>' +
    '</table>';

  const files: Array<[string, string]> = [
    [
      '[Content_Types].xml',
      `${XML_HEADER}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        `<Override PartName="/xl/workbook.xml" ContentType="${CT}.sheet.main+xml"/>` +
        `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="${CT}.worksheet+xml"/>` +
        `<Override PartName="/xl/tables/table1.xml" ContentType="${CT}.table+xml"/>` +
        `<Override PartName="/xl/styles.xml" ContentType="${CT}.styles+xml"/>` +
        `<Override PartName="/xl/sharedStrings.xml" ContentType="${CT}.sharedStrings+xml"/>` +
        '</Types>',
    ],
    [
      '_rels/.rels',
      `${XML_HEADER}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    ],
    [
      'xl/workbook.xml',
      `${XML_HEADER}<workbook xmlns="${NS}" xmlns:r="${REL}"><bookViews><workbookView activeTab="0"/></bookViews><sheets><sheet name="${xmlEscape(sheet.name)}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    ],
    [
      'xl/_rels/workbook.xml.rels',
      `${XML_HEADER}<Relationships xmlns="${PKG_REL}">` +
        `<Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/>` +
        `<Relationship Id="rId2" Type="${REL}/styles" Target="styles.xml"/>` +
        `<Relationship Id="rId3" Type="${REL}/sharedStrings" Target="sharedStrings.xml"/>` +
        '</Relationships>',
    ],
    ['xl/worksheets/sheet1.xml', sheetXml],
    [
      'xl/worksheets/_rels/sheet1.xml.rels',
      `${XML_HEADER}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL}/table" Target="../tables/table1.xml"/></Relationships>`,
    ],
    ['xl/tables/table1.xml', tableXml],
    ['xl/styles.xml', STYLES],
  ];
  // The shared strings are complete only after every cell was written.
  files.push(['xl/sharedStrings.xml', sst.xml()]);
  return zip(files.map(([name, t]) => ({ name, data: Buffer.from(t, 'utf8') })));
}

/** ZIP (deflate) with a fixed 1980-01-01 timestamp and UTF-8 names. */
export function zip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const DOS_TIME = 0;
  const DOS_DATE = (0 << 9) | (1 << 5) | 1;
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const compressed = deflateRawSync(e.data, { level: 6 });
    const crc = crc32(e.data) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, compressed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(e.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + compressed.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, cd, end]);
}
