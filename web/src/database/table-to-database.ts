import { foldCase, nameOf, type InlineContent, type TableContent } from '@ernation/shared';
import type { Messages } from '../i18n/tr';

// "Veritabanına dönüştür" on a simple table (Plan 5 Task 10, F14; Notion "Turn into database"):
// the header row (or, with none, the first row) names the properties: column 1 is the title,
// the others text ("Metin"); an empty name is "Sütun {n}", a repeated one gets " 2", " 3"… Every
// row below is a database row, each cell's inline content kept as rich text (bold stays bold).
// `convertTable` creates the database (POST /api/databases), sends the rows to
// POST …/rows/import in chunks of IMPORT_CHUNK, one after another (1,000 rows: 5 calls), and
// only after the last one succeeds lets the editor swap the table for the database block; on any
// failure the new database goes to the trash and the table stays as it was.

/** Rows one import call carries at most (the server's IMPORT_MAX_ROWS). */
export const IMPORT_CHUNK = 200;
/** One import call's JSON body at most: the server's 60 KB (IMPORT_BODY_BYTES) less a margin (review I3). */
export const IMPORT_BODY_LIMIT = 58 * 1024;
/** Characters a property name may have (the server's MAX_NAME_CHARS, `nameOf`). */
const MAX_NAME = 200;
/** Rows a table may have to become a database (below its header row). */
export const MAX_TABLE_ROWS = 1000;

/** A table over MAX_TABLE_ROWS rows (`table_too_large_for_database`, checked here before anything is sent). */
export class TableTooLarge extends Error {
  readonly code = 'table_too_large_for_database';
  readonly params = { max: MAX_TABLE_ROWS };
  constructor(m: Messages) {
    super(m.database.inline.tooLarge(MAX_TABLE_ROWS));
  }
}

/** A row of the table too large for one import call on its own: nothing is created. */
export class RowTooLarge extends Error {
  constructor(m: Messages) {
    super(m.database.inline.rowTooLarge);
  }
}

/** The table changed (or went) while it was being converted: the new database goes, the table stays (review I4). */
export class TableChanged extends Error {
  constructor(m: Messages) {
    super(m.database.inline.tableChanged);
  }
}

export type TableProperty = { name: string; type: 'title' | 'rich_text' };
/** A row as the import takes it, its values by property name (`convertTable` maps them to ids). */
export type TableRow = { title: string; values: Record<string, InlineContent[]> };

type Cell = TableContent['rows'][number]['cells'][number];

/** A cell's inline content (a table cell, or BlockNote's older bare inline list). */
function cellContent(cell: Cell | InlineContent[] | undefined): InlineContent[] {
  if (!cell) return [];
  if (Array.isArray(cell)) return cell;
  return Array.isArray(cell.content) ? cell.content : [];
}

/** A cell's plain text (the row title): text, links' text, mentions' labels, equations' sources. */
function plain(items: InlineContent[]): string {
  return items
    .map((i) => (i.type === 'text' ? i.text : i.type === 'link' ? i.content.map((c) => c.text).join('') : i.type === 'mention' ? i.props.label : i.props.latex))
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
}

/** True when a cell holds no text at all. */
const empty = (items: InlineContent[]) => items.every((i) => i.type === 'text' && i.text.trim() === '');

export function tableToDatabase(table: TableContent, m: Messages): { properties: TableProperty[]; rows: TableRow[] } {
  const [head, ...body] = table.rows;
  if (body.length > MAX_TABLE_ROWS) throw new TableTooLarge(m);
  const width = Math.max(1, ...table.rows.map((r) => r.cells.length));
  const taken = new Set<string>();
  const properties: TableProperty[] = [];
  for (let c = 0; c < width; c++) {
    // As the server cleans names (`nameOf`: NFC, invisible characters out, at most 200 characters),
    // so the names sent are the names kept (review I2).
    const raw = nameOf(plain(cellContent(head?.cells[c]))) || m.database.inline.column(c + 1);
    let name = raw;
    for (let n = 2; taken.has(foldCase(name)); n++) {
      const suffix = ` ${n}`;
      name = `${Array.from(raw).slice(0, MAX_NAME - suffix.length).join('').trimEnd()}${suffix}`;
    }
    taken.add(foldCase(name));
    properties.push({ name, type: c === 0 ? 'title' : 'rich_text' });
  }
  const rows = body.map((r): TableRow => {
    const values: Record<string, InlineContent[]> = {};
    for (let c = 1; c < width; c++) {
      const items = cellContent(r.cells[c]);
      if (!empty(items)) values[properties[c]!.name] = items;
    }
    return { title: plain(cellContent(r.cells[0])), values };
  });
  return { properties, rows };
}

export type ConvertDeps = {
  /** POST /api/databases (inline, under the page): the new database's id and schema. */
  createDatabase(input: { title_name: string; properties: { name: string; type: string }[] }): Promise<{ id: string; schema: { properties: { id: string; name: string }[] } }>;
  /** POST /api/databases/:id/rows/import. */
  importRows(db: string, rows: { title: string; values?: Record<string, unknown> }[]): Promise<{ created: number }>;
  /** The new database to the trash (a failed conversion). */
  trash(db: string): Promise<unknown>;
  /** Rows sent so far, of all. */
  progress(done: number, total: number): void;
};

type ImportRow = { title: string; values?: Record<string, unknown> };
const bytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).byteLength;
/** `{"rows":[` … `]}` around the rows. */
const BODY_FRAME = bytes({ rows: [] });

/** Rows as import calls: at most IMPORT_CHUNK rows and IMPORT_BODY_LIMIT bytes of body each (review I3). */
export function importChunks(rows: ImportRow[], maxRows = IMPORT_CHUNK, maxBytes = IMPORT_BODY_LIMIT): ImportRow[][] {
  const out: ImportRow[][] = [];
  let chunk: ImportRow[] = [];
  let size = BODY_FRAME;
  for (const r of rows) {
    const add = bytes(r) + (chunk.length ? 1 : 0);
    if (chunk.length && (chunk.length >= maxRows || size + add > maxBytes)) {
      out.push(chunk);
      chunk = [];
      size = BODY_FRAME;
    }
    chunk.push(r);
    size += bytes(r) + (chunk.length > 1 ? 1 : 0);
  }
  if (chunk.length) out.push(chunk);
  return out;
}

/** The rows keyed by the property ids at the same positions (the title is position 0; review I2). */
function keyed(properties: TableProperty[], rows: TableRow[], ids: string[]): ImportRow[] {
  const at = new Map(properties.map((p, i) => [p.name, i]));
  return rows.map((r) => {
    const values = Object.fromEntries(Object.entries(r.values).flatMap(([name, v]) => (ids[at.get(name)!] ? [[ids[at.get(name)!]!, v]] : [])));
    return Object.keys(values).length ? { title: r.title, values } : { title: r.title };
  });
}

/**
 * Turns `table` into a database: creates it, imports its rows call by call (≤ 200 rows and ≤ 58 KB
 * each, one after another), then `swap(db)` replaces the table (the editor's one transaction; it
 * throws TableChanged when the table changed meanwhile). Throws, after trashing the new database,
 * when any step (the swap too) fails; the table is never touched then. A row too large for a call
 * of its own refuses before anything is created. The new database's id.
 */
export async function convertTable(table: TableContent, m: Messages, deps: ConvertDeps, swap: (db: string) => void): Promise<string> {
  const { properties, rows } = tableToDatabase(table, m);
  // Property ids are 8 characters: sized with stand-ins, a row that fits no call is known now.
  const stand = properties.map((_, i) => (i === 0 ? 'title' : `p${String(i).padStart(7, '0')}`));
  if (importChunks(keyed(properties, rows, stand), 1).some((c) => bytes({ rows: c }) > IMPORT_BODY_LIMIT)) throw new RowTooLarge(m);
  const [title, ...rest] = properties;
  const made = await deps.createDatabase({ title_name: title!.name, properties: rest.map((p) => ({ name: p.name, type: p.type })) });
  try {
    // The server keeps the order it was given: the title first, then the columns.
    const ids = made.schema.properties.map((p) => p.id);
    if (ids.length !== properties.length) throw new Error(m.unexpected);
    const calls = importChunks(keyed(properties, rows, ids));
    let done = 0;
    deps.progress(0, rows.length);
    for (const chunk of calls) {
      await deps.importRows(made.id, chunk);
      done += chunk.length;
      deps.progress(done, rows.length);
    }
    swap(made.id);
  } catch (e) {
    await deps.trash(made.id).catch(() => undefined);
    throw e;
  }
  return made.id;
}
