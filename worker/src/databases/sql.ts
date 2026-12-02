import { sqlRows, sqlTable, type Level } from '@ernation/shared';
import type { Env } from '../env';
import { sqlSource } from './query';
import { ok, refuse, type DbResult } from './result';
import type { RowsCtx } from './rows';
import type { SqlRefusal } from './sql-runner';
import type { Caller } from './stub';

/**
 * MCP `query` mode `sql` (Plan 7 Task 8, spec §8, P7-R32/F25): the Workspace DO builds one SQLite
 * table per data source from the rows the caller can see (sqlSource: exactly a query's rows and
 * values, hidden rows absent, hidden references masked) and hands them to the caller's SqlRunner
 * DO-to-DO, so the Worker makes one DO call and never holds the tables.
 */
/** Data sources one query may name. */
export const SQL_MAX_SOURCES = 10;
/** Characters of one query. */
export const SQL_MAX_QUERY_CHARS = 20_000;
/** JSON bytes of every table of one query together (the runner's and this object's memory: 128 MB per isolate). */
export const SQL_MAX_TABLE_BYTES = 8_000_000;

/**
 * The tables of `dbIds` (`levels[i]`: the caller's level on `dbIds[i]`, from the Worker's access
 * read) as the runner takes them: `{ tables: [{ name, create, columns, rows }] }` text.
 * `origin`: the request's, for row URLs and file addresses.
 */
export async function sqlTables(ctx: RowsCtx, by: Caller, dbIds: string[], levels: Level[], origin: string): Promise<DbResult<string>> {
  const parts: string[] = [];
  const named = new Set<string>();
  let bytes = 0;
  for (const [i, dbId] of dbIds.entries()) {
    const r = await sqlSource(ctx, by, dbId, { level: levels[i] ?? 'none' }, origin);
    if (!r.ok) return r;
    const { schema, dsId, rows, nctx } = r.value;
    const table = sqlTable(schema, dsId);
    if (named.has(table.name)) continue;
    named.add(table.name);
    const json = JSON.stringify({ name: table.name, create: table.create, columns: table.columns.length, rows: sqlRows(schema, rows, nctx) });
    bytes += json.length;
    if (bytes > SQL_MAX_TABLE_BYTES) return refuse(400, 'sql_invalid', { message: `the data sources hold more than ${SQL_MAX_TABLE_BYTES} bytes; query fewer at once` });
    parts.push(json);
  }
  return ok(`{"tables":[${parts.join(',')}]}`);
}

/**
 * Runs `query` over `tables` in the caller's SqlRunner (`idFromName('sql:' + caller id)`): its
 * answer text, or its refusal; a runner that throws or was reset (a query past the platform's
 * limit) is `sql_timeout`.
 */
export async function runSql(env: Env, by: Caller, tables: string, query: string, params: unknown[]): Promise<DbResult<string>> {
  let text: string;
  try {
    const runner = env.SQL_RUNNER.get(env.SQL_RUNNER.idFromName(`sql:${by.id}`));
    text = await runner.run(tables, query, params);
  } catch (e) {
    console.error('SQL_RUNNER_FAILED', String((e as Error)?.message ?? e).slice(0, 200));
    return refuse(503, 'sql_timeout');
  }
  if (!text.startsWith('{"error":')) return ok(text);
  const { error } = JSON.parse(text) as SqlRefusal;
  if (error.code === 'sql_invalid') return refuse(400, 'sql_invalid', { message: error.message ?? '' });
  return error.code === 'sql_read_only' ? refuse(400, 'sql_read_only') : refuse(503, 'sql_timeout');
}
