import {
  convertValue,
  fillsFromText,
  isObj,
  MAX_PROPERTIES,
  MAX_TEXT_CHARS,
  MAX_TITLE,
  randomId,
  type ConvertCtx,
  type Option,
  type PropertyDef,
  type ValueResult,
} from '@ernation/shared';
import { createRows, stop, storedValue, type Convert, type Refs, type RowInput, type RowsCtx } from './rows';
import { ok, refuse, type DbResult } from './result';
import type { DbCache } from './cache';
import type { Caller } from './stub';

// Rows imported in bulk (Plan 5 Task 10, F14): a table turned into a database. The client creates
// the database (POST /api/databases), then sends its rows here in calls of at most IMPORT_MAX_ROWS,
// one after another (1,000 rows: 5 calls). Each call is createRows' value path with a larger cap:
// the rows go at the end of the database in the order given, each with the next unique ID, in
// one json_each insert of the DO's commit batch. The rows written count against the person's
// hourly budget (IMPORT_ROWS_PER_HOUR, as DUPLICATE_ROWS_PER_HOUR for duplicates).
//
// Plan 6 Task 10 (F6) adds the text-cell form, a CSV's rows: `{ columns, cells }`, where
// `columns[i]` is the property id cell i fills ('title' for the title, null to skip it; by
// position, P5-R77 I2). The DO converts each cell from text as a type change converts a text value
// (convertValue from a synthetic rich_text property), once the database is read: a cell that does
// not convert stays empty and is reported, a cell over MAX_TEXT_CHARS (a title over MAX_TITLE) is
// cut and reported. Rows are only added, never matched to existing ones (parity: "yalnız ekler").
// Neither form notifies anyone of an assignment (F20) or applies a template (F10).

/** Rows one import call may carry (F14: 5 calls for the largest table, 1,000 rows). */
export const IMPORT_MAX_ROWS = 200;
/** One import call's JSON body (the Worker's limit is 64 KB). */
export const IMPORT_BODY_BYTES = 60 * 1024;
/**
 * D1 rows a person's imports may write in an hour (as DUPLICATE_ROWS_PER_HOUR): a 1,000-row table
 * writes about 9,000 (each row's page and change rows with their index entries;
 * worker/test/import-rows.test.ts), so one such table an hour. An hour's budget is 15 % of the
 * free plan's 100,000 rows a day; seven busy hours of one person could still reach it (no daily cap:
 * plain row writes have none either, carried to the final review).
 */
export const IMPORT_ROWS_PER_HOUR = 15_000;
/**
 * Other rows one import call's relations may change (two-way partners; final review M2, as
 * FORM_MAX_LINKED_ROWS caps a form's submission): one a row on average. A partner row writes about
 * 7 D1 rows, so the largest call stays near 200 × 9 + 200 × 7 ≈ 3,200 rows, about a fifth of the
 * hourly budget; more → 400 invalid_property_value naming the relation, nothing written.
 */
export const IMPORT_MAX_LINKED_ROWS = 200;

/** Problems one text-cell call reports at most (the first ones, in row then column order). */
export const IMPORT_MAX_PROBLEMS = 100;

/** A text-cell call (Task 10): the property each column fills, and the rows' cells as text. */
export type CellsInput = { columns: (string | null)[]; cells: string[][] };
/** What POST …/rows/import carries: Plan 5's rows, or a CSV's text cells. */
export type ImportRowsInput = { title: string; values?: Record<string, unknown> }[] | CellsInput;
export type ImportProblem = { row: number; column: number; code: 'invalid_property_value' | 'cut' };

/**
 * Workspace.importRows (`edit_content` on database `dbId`), rows at its end in order: Plan 5's
 * `rows` (`{ title, values? }`, values by property id as POST …/rows takes them), answered
 * `{ created }`; or a CSV's text cells (`{ columns, cells }`), answered `{ created, problems }`.
 */
export function importRows(ctx: RowsCtx, by: Caller, dbId: string, input: unknown): Promise<DbResult<string>> {
  return Array.isArray(input) ? importValueRows(ctx, by, dbId, input) : importCells(ctx, by, dbId, input);
}

async function importValueRows(ctx: RowsCtx, by: Caller, dbId: string, rows: unknown[]): Promise<DbResult<string>> {
  if (rows.length === 0) return refuse(400, 'invalid_request');
  if (rows.length > IMPORT_MAX_ROWS) return refuse(413, 'import_too_large', { max: IMPORT_MAX_ROWS });
  const clean: { title: string; values?: Record<string, unknown> }[] = [];
  for (const r of rows) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) return refuse(400, 'invalid_request');
    const { title, values } = r as { title?: unknown; values?: unknown };
    if (typeof title !== 'string') return refuse(400, 'invalid_title');
    if (values !== undefined && (!values || typeof values !== 'object' || Array.isArray(values))) return refuse(400, 'invalid_request');
    // Only these fields: never `after` or an icon (the rows go at the end, in order).
    clean.push(values === undefined ? { title } : { title, values: values as Record<string, unknown> });
  }
  // An import notifies nobody it names (F20).
  const r = await createRows(ctx, by, dbId, clean, { max: IMPORT_MAX_ROWS, count: true, maxLinked: IMPORT_MAX_LINKED_ROWS, quiet: true });
  return r;
}

/** A cell converted when the database was read: applyValues writes its value as it is. */
class Cell {
  constructor(readonly result: ValueResult) {}
}
/** The text cells' writer: a converted cell as it is, anything else (the title) as POST …/rows writes it. */
const cellValue: Convert = (prop, raw, refs, current) => (raw instanceof Cell ? raw.result : storedValue(prop, raw, refs, current));
/** The property a cell's text is converted from. */
const TEXT: PropertyDef = { id: '', name: '', type: 'rich_text', config: {} };
/** Types whose value is the cell's text, cut at MAX_TEXT_CHARS. */
const TEXT_TYPES = new Set(['rich_text', 'url', 'email', 'phone']);
const codePoints = (s: string) => Array.from(s).length;

/** `{ columns, cells }` checked (400 invalid_request; more than IMPORT_MAX_ROWS rows 413). */
function cellsOf(input: unknown): CellsInput | DbResult<never> {
  if (!isObj(input) || input.rows !== undefined) return refuse(400, 'invalid_request');
  const { columns, cells } = input;
  if (!Array.isArray(columns) || columns.length === 0 || columns.length > MAX_PROPERTIES) return refuse(400, 'invalid_request');
  const named = columns.filter((c) => c !== null);
  if (named.some((c) => typeof c !== 'string' || c === '') || new Set(named).size !== named.length) return refuse(400, 'invalid_request');
  if (!Array.isArray(cells) || cells.length === 0) return refuse(400, 'invalid_request');
  if (cells.length > IMPORT_MAX_ROWS) return refuse(413, 'import_too_large', { max: IMPORT_MAX_ROWS });
  for (const row of cells) {
    if (!Array.isArray(row) || row.length > columns.length || row.some((c) => typeof c !== 'string')) return refuse(400, 'invalid_request');
  }
  return { columns: columns as (string | null)[], cells: cells as string[][] };
}

async function importCells(ctx: RowsCtx, by: Caller, dbId: string, input: unknown): Promise<DbResult<string>> {
  const checked = cellsOf(input);
  if ('ok' in checked) return checked;
  const { columns, cells } = checked;
  const problems: ImportProblem[] = [];
  const report = (row: number, column: number, code: ImportProblem['code']) => {
    if (problems.length < IMPORT_MAX_PROBLEMS) problems.push({ row, column, code });
  };
  const build = (db: DbCache, refs: Refs, locked: boolean) => ({ rows: cellRows(db, refs, columns, cells, ctx.computer.tz, locked, report), convert: cellValue });
  // `raw` only sizes the call: the rows are built from the cells once the database is read.
  // Like the other form, an import notifies nobody it names (F20).
  const r = await createRows(ctx, by, dbId, cells.map(() => ({})), { max: IMPORT_MAX_ROWS, count: true, maxLinked: IMPORT_MAX_LINKED_ROWS, build, quiet: true });
  if (!r.ok) return r;
  return ok(`{"created":${cells.length},"problems":${JSON.stringify(problems)}}`);
}

/**
 * The rows the cells make, against the database as read: each column's property must exist
 * (404 property_not_found) and take text (no computed, automatic, relation, files or place
 * property: 400 invalid_request). Options a select or multi-select cell names are created once
 * for the call; a status cell picks an existing option only (a status never gains one here), and
 * so does any option cell of a locked database (its schema takes no new option, P5-R84 M1): an
 * unknown name there is reported and left out, the cell's known names kept (review m6). People
 * match by name or email among those the writer may list (`refs.accounts`, P4-R64).
 */
function cellRows(
  db: DbCache,
  refs: Refs,
  columns: (string | null)[],
  cells: string[][],
  tz: string,
  locked: boolean,
  report: (row: number, column: number, code: ImportProblem['code']) => void,
): RowInput[] {
  const props = columns.map((id) => {
    if (id === null) return null;
    const prop = db.schema.properties.find((p) => p.id === id);
    if (!prop) return stop(refuse(404, 'property_not_found', { property: id.slice(0, 200) }));
    if (!fillsFromText(prop.type)) return stop(refuse(400, 'invalid_request'));
    return prop;
  });
  const ctxs = props.map((prop): ConvertCtx | null => {
    if (!prop || prop.type === 'title') return null;
    const options: Option[] = prop.type === 'select' || prop.type === 'multi_select' || prop.type === 'status' ? prop.config.options : [];
    return { newId: randomId, users: refs.accounts, optionsByName: new Map(options.map((o) => [o.name, o])), titles: new Map(), tz };
  });
  return cells.map((row, r) => {
    let title: string | undefined;
    const values: Record<string, unknown> = {};
    props.forEach((prop, c) => {
      const text = row[c] ?? '';
      if (!prop) return;
      if (prop.type === 'title') {
        const t = text.normalize('NFC');
        if (codePoints(t) > MAX_TITLE) report(r, c, 'cut');
        title = Array.from(t).slice(0, MAX_TITLE).join('');
        return;
      }
      if (text.trim() === '') return;
      const cctx = ctxs[c]!;
      // Cut before converting: a text cell keeps its text as it is (convertValue passes text to text unchanged).
      const long = codePoints(text) > MAX_TEXT_CHARS;
      const kept = long ? Array.from(text).slice(0, MAX_TEXT_CHARS).join('') : text;
      const out = convertValue(TEXT, prop, [{ type: 'text', text: kept, styles: {} }], cctx);
      if (!out.ok) return;
      let value = out.value;
      let newOptions = out.newOptions;
      if (newOptions && (prop.type === 'status' || locked)) {
        // An unknown name where no option may be added (a status's groups are the database's own;
        // a locked database's schema is fixed): reported, the cell keeps only the names it knows.
        const fresh = new Set(newOptions.map((o) => o.id));
        for (const o of newOptions) cctx.optionsByName.delete(o.name);
        newOptions = undefined;
        report(r, c, 'invalid_property_value');
        value = Array.isArray(value) ? value.filter((id) => !fresh.has(id as string)) : fresh.has(value as string) ? null : value;
        if (value === null || (Array.isArray(value) && value.length === 0)) return;
      } else if (value === null || value === undefined) return report(r, c, 'invalid_property_value');
      if (long && TEXT_TYPES.has(prop.type)) report(r, c, 'cut');
      values[prop.id] = new Cell(newOptions ? { ok: true, value, newOptions } : { ok: true, value });
    });
    return title === undefined ? { values } : { title, values };
  });
}
