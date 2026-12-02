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

/** A CSV file read: its header, its rows, and for each row the file line it starts on and whether it was cut. */
export type CsvRead = {
  header: string[];
  rows: string[][];
  delimiter: CsvDelimiter;
  /** The file line (1-based) each row starts on: quoted line breaks and skipped empty lines count (review m5). */
  lines: number[];
  /** Indexes of rows that had more cells than the header: the extra cells are dropped, and reported (review m1). */
  wide: number[];
};

/**
 * A CSV file's text: RFC 4180 (quoted fields with `""`, line breaks inside quotes kept), a BOM
 * stripped, CRLF, LF or CR line ends, the delimiter (`,`, `;` or tab) the one the header line
 * holds most of outside quotes (`,` on a tie or none). Rows are padded or cut to the header's
 * width (a cut row is listed in `wide`); an empty line is skipped, a line holding only `""` is a
 * row with one empty cell.
 */
export function readCsv(text: string): CsvRead {
  const s = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const delimiter = sniff(s);
  const records: { cells: string[]; line: number }[] = [];
  let field = '';
  let record: string[] = [];
  let quotedRecord = false;
  let quoted = false;
  let line = 1;
  let start = 1;
  let i = 0;
  // A record is pushed at its end; a lone unquoted empty field on a line is an empty line, skipped.
  const end = () => {
    record.push(field);
    if (!(record.length === 1 && record[0] === '' && !quotedRecord)) records.push({ cells: record, line: start });
    record = [];
    field = '';
    quotedRecord = false;
  };
  while (i < s.length) {
    const c = s[i]!;
    if (quoted) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
      } else {
        if (c === '\n' || (c === '\r' && s[i + 1] !== '\n')) line++;
        field += c;
      }
      i++;
      continue;
    }
    if (c === '"' && field === '') quoted = quotedRecord = true;
    else if (c === delimiter) {
      record.push(field);
      field = '';
    } else if (c === '\r' || c === '\n') {
      end();
      if (c === '\r' && s[i + 1] === '\n') i++;
      line++;
      start = line;
    } else field += c;
    i++;
  }
  if (field !== '' || record.length > 0 || quotedRecord) end();
  const [head, ...body] = records;
  const header = head?.cells ?? [];
  const width = header.length;
  const wide: number[] = [];
  const rows = body.map((r, k) => {
    if (r.cells.length > width) wide.push(k);
    return r.cells.length === width ? r.cells : r.cells.length > width ? r.cells.slice(0, width) : [...r.cells, ...Array<string>(width - r.cells.length).fill('')];
  });
  return { header, rows, delimiter, lines: body.map((r) => r.line), wide };
}

/**
 * RFC 4180 CSV (Task 9's contract; the same reader as readCsv, review: one parser for both): a BOM
 * is dropped, the delimiter sniffed from the header line, blank lines skipped, rows padded or cut to
 * the header's width.
 */
export function parseCsv(input: string): { header: string[]; rows: string[][]; delimiter: CsvDelimiter } {
  const { header, rows, delimiter } = readCsv(input);
  return { header, rows, delimiter };
}
