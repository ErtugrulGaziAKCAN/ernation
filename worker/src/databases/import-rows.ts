import { createRows, type RowsCtx } from './rows';
import { refuse, type DbResult } from './result';
import type { Caller } from './stub';

// Rows imported in bulk (Plan 5 Task 10, F14): a table turned into a database. The client creates
// the database (POST /api/databases), then sends its rows here in calls of at most IMPORT_MAX_ROWS,
// one after another (1,000 rows: 5 calls). Each call is createRows' value path with a larger cap:
// the rows go at the end of the database in the order given, each with the next unique ID, in
// one json_each insert of the DO's commit batch. The rows written count against the person's
// hourly budget (IMPORT_ROWS_PER_HOUR, as DUPLICATE_ROWS_PER_HOUR for duplicates).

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

/**
 * Workspace.importRows: `rows` (`{ title, values? }`, values by property id as POST …/rows takes
 * them) at the end of database `dbId`, `edit_content` on it. Answers `{ created }`.
 */
export async function importRows(ctx: RowsCtx, by: Caller, dbId: string, rows: unknown): Promise<DbResult<string>> {
  if (!Array.isArray(rows) || rows.length === 0) return refuse(400, 'invalid_request');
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
