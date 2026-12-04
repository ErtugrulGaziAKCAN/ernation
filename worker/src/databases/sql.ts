import { sqlRows, sqlTable } from '@ernation/shared';
import type { Env } from '../env';
import type { SqlSnapshot } from './query';
import { ok, refuse, type DbResult } from './result';
import { SQL_MAX_TABLE_BYTES, SQL_RPC_VERSION, tableText, utf8Bytes, type SqlRefusal } from '../sql/shared';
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
/** SQL calls one Workspace DO serves at once; more answer 429 sql_busy (review round 4 S3). */
export const SQL_MAX_IN_FLIGHT = 2;
/** Characters of one query. */
export const SQL_MAX_QUERY_CHARS = 20_000;
/** Keys the Workspace DO remembers having sent (each names its caller): the table goes as a key only. */
const SENT_MAX = 1000;

/** A built table's key: SHA-256 of its snapshot's material (hex). */
export async function sqlKey(material: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(material));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** A snapshot's table as the runner takes it (`tableText`: a header line, then a JSON line per row). */
export function buildTable(s: SqlSnapshot): string {
  const table = sqlTable(s.schema, s.dsId);
  return tableText({ name: table.name, create: table.create, columns: table.columns.length }, sqlRows(s.schema, s.rows, s.nctx));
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
  /** Forgets every key (the Workspace DO after a D1 rewind: each table is sent whole once more, P9-R63). */
  clear(): void {
    this.keys.clear();
  }
}

/** What runSql needs of the Workspace DO besides the snapshots. */
export type RunSqlOptions = {
  /** The request's origin: the files cells' addresses start with it. */
  origin: string;
  /** The DO's file signer (P7-R76): the answer's file addresses are signed when it is shown (N8). */
  signFiles?: (origin: string, paths: string[]) => Promise<Map<string, { url: string; expiry_time: string }> | null>;
  /** Called as each table is built (tests: outside the lock, N7). */
  built?: () => void;
};

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The answer with each file address of the tables' files cells (`<origin>/api/files/<page>/<file>`,
 * one of `files`) replaced by its signed address, one signing pass for the ones it names. Addresses
 * the tables do not hold (text a query made up) stay unsigned, so a query cannot sign a file the
 * caller cannot see. Tables keep unsigned addresses: a cached table never serves an expired one.
 * A host without a signing key (P7-R89) leaves them as they are (plain addresses, which need the
 * caller's credential), so the rest of the answer still comes (P7-R113).
 */
async function signAnswer(text: string, files: Set<string>, opts: RunSqlOptions): Promise<DbResult<string>> {
  if (files.size === 0 || !text.includes('/api/files/')) return ok(text);
  const origin = opts.origin.replace(/\/+$/, '');
  const re = new RegExp(`${escapeRe(origin)}(/api/files/[0-9a-f-]{36}/[0-9a-f-]{36})(?![?#\\w-])`, 'g');
  const named = new Set<string>();
  for (const m of text.matchAll(re)) if (files.has(m[1]!)) named.add(m[1]!);
  if (named.size === 0) return ok(text);
  const signed = opts.signFiles ? await opts.signFiles(opts.origin, [...named]) : null;
  if (!signed) return ok(text);
  return ok(text.replace(re, (whole, path: string) => (files.has(path) ? (signed.get(path)?.url ?? whole) : whole)));
}

/**
 * Runs `query` over the snapshots' tables in the caller's SqlRunner (`idFromName('sql:' + caller
 * id)`): tables `sent` says the runner holds go as keys, the others built; when the runner answers
 * `missing` (its isolate was reset or dropped them) those are built and sent once more. More than
 * SQL_MAX_TABLE_BYTES of tables (UTF-8) → `sql_too_large`; a runner that throws or was reset (a
 * query past the platform's limit) → `sql_timeout`. The answer's file addresses are signed (N8).
 */
export async function runSql(env: Env, by: Caller, snapshots: SqlSnapshot[], sent: SentKeys, query: string, params: unknown[], opts: RunSqlOptions): Promise<DbResult<string>> {
  const keys = await Promise.all(snapshots.map((s) => sqlKey(s.material)));
  const built = new Map<number, string>();
  const tablesFor = (need: (i: number) => boolean): DbResult<(string | null)[]> => {
    let size = 0;
    const out = snapshots.map((s, i) => {
      if (!need(i)) return null;
      let t = built.get(i);
      if (t === undefined) {
        opts.built?.();
        t = buildTable(s);
        built.set(i, t);
      }
      size += utf8Bytes(t);
      return t;
    });
    if (size > SQL_MAX_TABLE_BYTES) return refuse(413, 'sql_too_large', { max: SQL_MAX_TABLE_BYTES });
    return ok(out);
  };
  const runner = env.SQL_RUNNER.get(env.SQL_RUNNER.idFromName(`sql:${by.id}`));
  let tables = tablesFor((i) => !sent.has(keys[i]!));
  if (!tables.ok) return tables;
  let text: string;
  try {
    text = await runner.run({ v: SQL_RPC_VERSION, keys, tables: tables.value, sql: query, params });
    if (text.startsWith('{"missing":')) {
      const missing = new Set((JSON.parse(text) as { missing: string[] }).missing);
      sent.forget([...missing]);
      tables = tablesFor((i) => missing.has(keys[i]!));
      if (!tables.ok) return tables;
      text = await runner.run({ v: SQL_RPC_VERSION, keys, tables: tables.value, sql: query, params });
    }
  } catch (e) {
    sent.forget(keys);
    console.error('SQL_RUNNER_FAILED', String((e as Error)?.message ?? e).slice(0, 200));
    return refuse(503, 'sql_timeout');
  }
  if (text.startsWith('{"missing":')) return refuse(503, 'sql_timeout');
  sent.remember(keys);
  if (!text.startsWith('{"error":')) return signAnswer(text, new Set(snapshots.flatMap((s) => s.files)), opts);
  const { error } = JSON.parse(text) as SqlRefusal;
  if (error.code === 'sql_invalid') return refuse(400, 'sql_invalid', { message: error.message ?? '' });
  if (error.code === 'sql_too_large') return refuse(413, 'sql_too_large', { max: error.max ?? SQL_MAX_TABLE_BYTES });
  if (error.code === 'sql_unavailable') {
    console.error('SQL_RUNNER_VERSION', error.message ?? '');
    return refuse(503, 'sql_unavailable');
  }
  return error.code === 'sql_read_only' ? refuse(400, 'sql_read_only') : refuse(503, 'sql_timeout');
}
