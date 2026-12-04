import { sqlRows, sqlTable } from '@ernation/shared';
import type { Env } from '../env';
import type { SqlSnapshot } from './query';
import { ok, refuse, type DbResult } from './result';
import { SQL_MAX_TABLE_BYTES, type SqlRefusal } from './sql-runner';
import type { Caller } from './stub';

/**
 * MCP `query` mode `sql` (Plan 7 Task 8, spec §8, P7-R32/F25; review round 1, P7-R96): the Workspace
 * DO snapshots each data source inside its lock (query.ts `sqlSnapshot`: exactly a query's rows and
 * values, hidden rows absent, hidden references masked, and the key of the table they make), then,
 * after the lock, hands the tables to the caller's SqlRunner DO-to-DO: by key alone when the runner
 * should hold them already, else built here (sqlRows, JSON). The Worker makes one DO call and never
 * holds the tables.
 */
/** Data sources one query may name. */
export const SQL_MAX_SOURCES = 10;
/** Characters of one query. */
export const SQL_MAX_QUERY_CHARS = 20_000;
/** Keys the Workspace DO remembers having sent (each names its caller): the table goes as a key only. */
const SENT_MAX = 1000;

/** A built table's key: SHA-256 of its snapshot's material (hex). */
export async function sqlKey(material: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(material));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** A snapshot's table as the runner takes it: `{ name, create, columns, rows }` JSON. */
export function buildTable(s: SqlSnapshot): string {
  const table = sqlTable(s.schema, s.dsId);
  return JSON.stringify({ name: table.name, create: table.create, columns: table.columns.length, rows: sqlRows(s.schema, s.rows, s.nctx) });
}

/** The keys the Workspace DO sent to runners, oldest first (`remember`). */
export class SentKeys {
  private readonly keys = new Map<string, true>();
  has(key: string): boolean {
    return this.keys.has(key);
  }
  remember(keys: string[]): void {
    for (const k of keys) {
      this.keys.delete(k);
      this.keys.set(k, true);
    }
    for (const k of this.keys.keys()) {
      if (this.keys.size <= SENT_MAX) break;
      this.keys.delete(k);
    }
  }
  forget(keys: string[]): void {
    for (const k of keys) this.keys.delete(k);
  }
}

/**
 * Runs `query` over the snapshots' tables in the caller's SqlRunner (`idFromName('sql:' + caller
 * id)`): tables `sent` says the runner holds go as keys, the others built; when the runner answers
 * `missing` (its isolate was reset or dropped them) those are built and sent once more. More than
 * SQL_MAX_TABLE_BYTES of tables → `sql_invalid`; a runner that throws or was reset (a query past the
 * platform's limit) → `sql_timeout`.
 */
export async function runSql(env: Env, by: Caller, snapshots: SqlSnapshot[], sent: SentKeys, query: string, params: unknown[]): Promise<DbResult<string>> {
  const keys = await Promise.all(snapshots.map((s) => sqlKey(s.material)));
  const built = new Map<number, string>();
  const tablesFor = (need: (i: number) => boolean): DbResult<(string | null)[]> => {
    let size = 0;
    const out = snapshots.map((s, i) => {
      if (!need(i)) return null;
      const t = built.get(i) ?? buildTable(s);
      built.set(i, t);
      size += t.length;
      return t;
    });
    if (size > SQL_MAX_TABLE_BYTES) return refuse(400, 'sql_invalid', { message: `the data sources hold more than ${SQL_MAX_TABLE_BYTES} bytes; query fewer at once` });
    return ok(out);
  };
  const runner = env.SQL_RUNNER.get(env.SQL_RUNNER.idFromName(`sql:${by.id}`));
  let tables = tablesFor((i) => !sent.has(keys[i]!));
  if (!tables.ok) return tables;
  let text: string;
  try {
    text = await runner.run(keys, tables.value, query, params);
    if (text.startsWith('{"missing":')) {
      const missing = new Set((JSON.parse(text) as { missing: string[] }).missing);
      sent.forget([...missing]);
      tables = tablesFor((i) => missing.has(keys[i]!));
      if (!tables.ok) return tables;
      text = await runner.run(keys, tables.value, query, params);
    }
  } catch (e) {
    sent.forget(keys);
    console.error('SQL_RUNNER_FAILED', String((e as Error)?.message ?? e).slice(0, 200));
    return refuse(503, 'sql_timeout');
  }
  if (text.startsWith('{"missing":')) return refuse(503, 'sql_timeout');
  sent.remember(keys);
  if (!text.startsWith('{"error":')) return ok(text);
  const { error } = JSON.parse(text) as SqlRefusal;
  if (error.code === 'sql_invalid') return refuse(400, 'sql_invalid', { message: error.message ?? '' });
  return error.code === 'sql_read_only' ? refuse(400, 'sql_read_only') : refuse(503, 'sql_timeout');
}
