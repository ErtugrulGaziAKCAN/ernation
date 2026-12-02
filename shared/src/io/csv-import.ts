import { foldCase, nameOf } from '../database/schema';
import { MAX_NAME_CHARS, MAX_PROPERTIES, type PropertyType, type Schema } from '../database/types';
import { normalizeForSearch } from '../search';

// CSV import (Task 10; parity "CSV içe aktarma": rows become pages, it only adds, never updates).
// A CSV becomes a new database (every column text, as Notion's CSV import makes them; Plan 4's
// type change converts them later) or is appended to one, its columns matched to properties by
// name. Either way the rows go to POST /api/databases/:id/rows/import in its text-cell form, the
// columns given by position (P5-R77 I2): the server converts each cell.

/**
 * D1 rows the server writes per imported row on the dense fixture (worker/test/import.test.ts
 * `rows written per imported row`: ten text, option, date, people, number, checkbox, URL and
 * email cells and a unique ID): the row's page and change rows with their index entries. Measured
 * 10.04 (4,015 for 400 rows in calls of 100), kept here rounded up to a tenth.
 */
export const IMPORT_ROWS_WRITTEN_PER_ROW = 10.1;
/** The hourly import budget (the Workspace DO's IMPORT_ROWS_PER_HOUR, Plan 5 Task 10). */
const IMPORT_ROWS_PER_HOUR = 15_000;
/**
 * Rows one CSV file may hold (F8): what one hour's import budget writes (15,000 / 10.1 = 1,485),
 * rounded down to a hundred. More are refused before any request.
 */
export const CSV_IMPORT_MAX_ROWS = Math.floor(IMPORT_ROWS_PER_HOUR / IMPORT_ROWS_WRITTEN_PER_ROW / 100) * 100;
/** The daily D1 write quota of the free plan (spec §12): a file over a tenth of it asks first (P6-R58). */
export const DAILY_ROWS_WRITTEN = 100_000;
/** Columns one CSV file may hold: the title and MAX_PROPERTIES − 1 text properties. */
export const CSV_IMPORT_MAX_COLUMNS = MAX_PROPERTIES;
/**
 * The largest CSV file read (review m2): checked on the file's size before it is read, so a huge
 * file never freezes the tab. 1,400 rows of ~15 KB each, far beyond an ordinary table.
 */
export const CSV_IMPORT_MAX_BYTES = 20 * 1024 * 1024;

/** Properties a CSV column never fills: computed, automatic, relations (titles are ambiguous), files and places (no text form). */
const NOT_FROM_TEXT: ReadonlySet<PropertyType> = new Set([
  'formula', 'rollup', 'created_time', 'created_by', 'last_edited_time', 'last_edited_by', 'unique_id', 'relation', 'files', 'place',
]);

export type CsvColumn = { index: number; property: string | null; name: string };
export type CsvImportPlan = { title: number; columns: CsvColumn[] };
/** The names a new database's columns get when the header gives none (the interface's language). */
export type CsvNames = { title: string; column(n: number): string };
const TURKISH: CsvNames = { title: 'Ad', column: (n) => `Sütun ${n}` };

/** A header or property name as names are compared: folded as search folds, spaces collapsed. */
const matchKey = (s: string) => normalizeForSearch(nameOf(s)).replace(/\s+/g, ' ');

/**
 * How a CSV's columns are written. A new database (`target` null): column 0 is the title, named by
 * its header ("Ad" when empty); the others are text properties named by theirs, cleaned as the
 * server cleans names (nameOf), an empty one "Sütun {n}", a repeated one (ignoring case) " 2",
 * " 3"…; `property` is null until the database exists. A merge: each header names the property
 * whose name matches it (normalizeForSearch, spaces collapsed); computed, automatic, relation,
 * files and place properties are never matched, and a property is filled by the first matching
 * column only. Unmatched columns have `property` null (skipped, and listed). `title` is the title
 * column's index (-1 when no column fills it).
 */
export function csvImportPlan(header: string[], target: Schema | null, names: CsvNames = TURKISH): CsvImportPlan {
  if (target === null) {
    const taken = new Set<string>();
    const columns = header.map((h, index): CsvColumn => {
      const raw = nameOf(h) || (index === 0 ? names.title : names.column(index + 1));
      let name = raw;
      for (let n = 2; taken.has(foldCase(name)); n++) {
        const suffix = ` ${n}`;
        name = `${Array.from(raw).slice(0, MAX_NAME_CHARS - suffix.length).join('').trimEnd()}${suffix}`;
      }
      taken.add(foldCase(name));
      return { index, property: null, name };
    });
    return { title: 0, columns };
  }
  const used = new Set<string>();
  let title = -1;
  const columns = header.map((h, index): CsvColumn => {
    const key = matchKey(h);
    const prop = key === '' ? undefined : target.properties.find((p) => !NOT_FROM_TEXT.has(p.type) && !used.has(p.id) && matchKey(p.name) === key);
    if (!prop) return { index, property: null, name: h };
    used.add(prop.id);
    if (prop.type === 'title') title = index;
    return { index, property: prop.id, name: h };
  });
  return { title, columns };
}

/** Whether a property can be a CSV column's target (the mapping's choices). */
export const fillsFromText = (type: PropertyType) => !NOT_FROM_TEXT.has(type);

/** A CSV file read: its header, its rows, and for each row the file line it starts on and whether it was cut. */
export type CsvRead = {
  header: string[];
  rows: string[][];
  delimiter: ',' | ';' | '\t';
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

/** The delimiter the first line holds most of outside quotes. */
function sniff(s: string): ',' | ';' | '\t' {
  const counts = { ',': 0, ';': 0, '\t': 0 };
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === '"') quoted = !quoted;
    else if (!quoted && (c === '\n' || c === '\r')) break;
    else if (!quoted && (c === ',' || c === ';' || c === '\t')) counts[c]++;
  }
  return counts[';'] > counts[','] && counts[';'] >= counts['\t'] ? ';' : counts['\t'] > counts[','] ? '\t' : ',';
}
