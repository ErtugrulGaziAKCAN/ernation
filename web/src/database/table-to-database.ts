import { fillParams, type InlineContent, type TableContent } from '@ernation/shared';
import type { Messages } from '../i18n/tr';

// "Veritabanına dönüştür" on a simple table (Plan 5 Task 10, F14; Notion "Turn into database"):
// the header row (or, with none, the first row) names the properties: column 1 is the title,
// the others text ("Metin"); an empty name is "Sütun {n}", a repeated one gets " 2", " 3"… Every
// row below is a database row, each cell's inline content kept as rich text (bold stays bold).
// `convertTable` creates the database (POST /api/databases), sends the rows to
// POST …/rows/import in chunks of IMPORT_CHUNK, one after another (1,000 rows: 5 calls), and
// only after the last one succeeds lets the editor swap the table for the database block; on any
// failure the new database goes to the trash and the table stays as it was.

/** Rows one import call carries (the server's IMPORT_MAX_ROWS). */
export const IMPORT_CHUNK = 200;
/** Rows a table may have to become a database (below its header row). */
export const MAX_TABLE_ROWS = 1000;

/** A table over MAX_TABLE_ROWS rows: shown through errorText like the server's errors. */
export class TableTooLarge extends Error {
  readonly code = 'table_too_large_for_database';
  readonly params = { max: MAX_TABLE_ROWS };
  constructor(m: Messages) {
    super(fillParams(m.errors.table_too_large_for_database, { max: MAX_TABLE_ROWS }));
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
    const raw = plain(cellContent(head?.cells[c])) || m.database.inline.column(c + 1);
    let name = raw;
    for (let n = 2; taken.has(name.toLocaleLowerCase('tr')); n++) name = `${raw} ${n}`;
    taken.add(name.toLocaleLowerCase('tr'));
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

/**
 * Turns `table` into a database: creates it, imports its rows chunk by chunk, then `swap(db)`
 * replaces the table (the editor's one transaction). Throws (after trashing the new database)
 * when any step fails; the table is never touched then. The new database's id.
 */
export async function convertTable(table: TableContent, m: Messages, deps: ConvertDeps, swap: (db: string) => void): Promise<string> {
  const { properties, rows } = tableToDatabase(table, m);
  const [title, ...rest] = properties;
  const made = await deps.createDatabase({ title_name: title!.name, properties: rest.map((p) => ({ name: p.name, type: p.type })) });
  const ids = new Map(made.schema.properties.map((p) => [p.name, p.id]));
  try {
    deps.progress(0, rows.length);
    for (let at = 0; at < rows.length; at += IMPORT_CHUNK) {
      const chunk = rows.slice(at, at + IMPORT_CHUNK).map((r) => {
        const values = Object.fromEntries(Object.entries(r.values).flatMap(([name, v]) => (ids.has(name) ? [[ids.get(name)!, v]] : [])));
        return Object.keys(values).length ? { title: r.title, values } : { title: r.title };
      });
      await deps.importRows(made.id, chunk);
      deps.progress(Math.min(rows.length, at + IMPORT_CHUNK), rows.length);
    }
  } catch (e) {
    await deps.trash(made.id).catch(() => undefined);
    throw e;
  }
  swap(made.id);
  return made.id;
}
