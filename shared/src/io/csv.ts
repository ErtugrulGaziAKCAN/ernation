// CSV for export (RFC 4180 with CRLF line ends) and import (delimiter sniffing).

/** A cell that would start a formula in a spreadsheet (OWASP CSV injection): `=`, `+`, `-`, `@`, tab, CR; plain numbers excepted. */
const FORMULA_START = /^[=+\-@\t\r]/;
const NEEDS_QUOTES = /[",\r\n]|^\s|\s$/;

/** A plain number (`-5`, `+3`, `1.234,5`, `12%`): no spreadsheet reads it as a formula, so it keeps its sign (review M1). */
const PLAIN_NUMBER = /^[+-]?\d[\d.,]*%?$/;

function field(v: string): string {
  const s = FORMULA_START.test(v) && !PLAIN_NUMBER.test(v) ? `'${v}` : v;
  return NEEDS_QUOTES.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Rows as CSV text: every line ends with CRLF; `bom` puts U+FEFF first (Excel then reads UTF-8). */
export function toCsv(rows: string[][], opts: { bom?: boolean } = {}): string {
  let out = opts.bom ? '﻿' : '';
  for (const r of rows) out += r.map(field).join(',') + '\r\n';
  return out;
}

export type CsvDelimiter = ',' | ';' | '\t';

/** The delimiter that occurs most often in the first line, outside quotes (`,` on a tie or none). */
function sniff(text: string): CsvDelimiter {
  const n = { ',': 0, ';': 0, '\t': 0 };
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') quoted = !quoted;
    else if (!quoted && (c === '\n' || c === '\r')) break;
    else if (!quoted && (c === ',' || c === ';' || c === '\t')) n[c]++;
  }
  if (n[';'] > n[','] && n[';'] >= n['\t']) return ';';
  if (n['\t'] > n[','] && n['\t'] > n[';']) return '\t';
  return ',';
}

/** RFC 4180 CSV: a BOM is dropped, the delimiter sniffed from the header line, blank lines skipped, rows padded or cut to the header's width. */
export function parseCsv(input: string): { header: string[]; rows: string[][]; delimiter: CsvDelimiter } {
  const text = input.startsWith('﻿') ? input.slice(1) : input;
  const delimiter = sniff(text);
  const records: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let i = 0;
  let started = false;
  const endCell = () => {
    row.push(cell);
    cell = '';
  };
  const endRow = () => {
    endCell();
    records.push(row);
    row = [];
    started = false;
  };
  while (i < text.length) {
    const c = text[i]!;
    if (c === '"' && cell === '' && (!started || text[i - 1] === delimiter)) {
      // A quoted field: up to the closing quote; "" is a quote.
      started = true;
      i++;
      while (i < text.length) {
        if (text[i] === '"') {
          if (text[i + 1] === '"') {
            cell += '"';
            i += 2;
          } else {
            i++;
            break;
          }
        } else cell += text[i++]!;
      }
      continue;
    }
    if (c === delimiter) {
      started = true;
      endCell();
      i++;
    } else if (c === '\r' || c === '\n') {
      // A blank line (nothing on it, not even "") is no record (review M10).
      if (started || row.length > 0) endRow();
      i += c === '\r' && text[i + 1] === '\n' ? 2 : 1;
    } else {
      started = true;
      cell += c;
      i++;
    }
  }
  if (started || cell !== '' || row.length > 0) endRow();
  const [header = [], ...rest] = records;
  const width = header.length;
  const rows = rest.map((r) => (r.length >= width ? r.slice(0, width) : [...r, ...Array<string>(width - r.length).fill('')]));
  return { header, rows, delimiter };
}
