import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../env';

/**
 * The SQL runner (Plan 7 Task 8, spec §3, P7-R32/F25): MCP `query` mode `sql` runs here, in an
 * in-memory SQLite (sql.js, SQLite compiled to WebAssembly). The Workspace DO builds the tables of
 * the rows the caller can see and calls `run` DO-to-DO; the Worker never holds them. One object per
 * caller (`idFromName('sql:' + caller id)`), so a runaway query resets only that caller's runner.
 * It keeps nothing: no storage is ever read or written, a fresh database lives for one call.
 *
 * sql.js loads on the runner's first call (a dynamic import; the Worker's own requests never
 * evaluate it), once per isolate. Every call is bounded:
 * - exactly one statement, a SELECT (or WITH … SELECT, VALUES): anything else `sql_read_only`, a
 *   second statement `sql_invalid`; `PRAGMA query_only` is on before the statement is prepared, and
 *   the build has no extension loading (OMIT_LOAD_EXTENSION). ATTACH is not a SELECT.
 * - time: SQLite's progress callback runs every PROGRESS_OPS virtual-machine steps and stops the
 *   statement after SQL_VM_STEPS (`interrupted` → `sql_timeout`). sql.js does not export
 *   `sqlite3_progress_handler`, so the runner sets the connection's `xProgress`, `pProgressArg` and
 *   `nProgressOps` fields itself (PROGRESS_FIELDS, the struct offset of SQLite 3.54.1 in sql.js
 *   1.16.0). It checks the layout once per isolate (the update hook's field where the layout puts
 *   it) and proves the guard stops a recursive query before it runs anything else; if either
 *   check fails, every call fails (`sql_timeout`): no query runs unguarded. Workers freeze the
 *   clock while code runs, so the budget counts steps, not milliseconds.
 * - memory: `PRAGMA hard_heap_limit` (SQL_HEAP_BYTES) for everything SQLite allocates, and
 *   `temp_store = MEMORY` so sorts and temporary tables count against it (`out of memory` →
 *   `sql_timeout`); the connection's limits (sqlite3_limit's array, set the same way as the
 *   progress fields) cap a string or blob at SQL_MAX_RESULT_BYTES (a lazy `zeroblob` would
 *   otherwise reach sql.js's byte-by-byte copy at full size; `string or blob too big` →
 *   `sql_invalid`), a compiled statement at SQL_MAX_OPCODES and attached databases at 0.
 * - the answer: at most SQL_MAX_ROWS rows (one more is stepped for `has_more`) and
 *   SQL_MAX_RESULT_BYTES of JSON; `params` at most SQL_MAX_PARAMS.
 * The platform's own limit (30 s of CPU, then the object is reset) stays behind all of this.
 */
export const SQL_MAX_ROWS = 100;
export const SQL_MAX_PARAMS = 100;
export const SQL_MAX_RESULT_BYTES = 1_000_000;
export const SQL_HEAP_BYTES = 32 * 1024 * 1024;
/** Virtual-machine steps one statement may take: ~0.3–0.7 s of CPU (measured in Node's V8). */
export const SQL_VM_STEPS = 50_000_000;
const PROGRESS_OPS = 1000;
/**
 * The byte offset of the progress callback's three fields (`xProgress`, `pProgressArg`,
 * `nProgressOps`) in `struct sqlite3`, SQLite 3.54.1 as sql.js 1.16.0 builds it (wasm32; found by
 * probing, and it follows the struct: `xUpdateCallback` at 260, then 120 bytes of fields and the
 * 60-byte Lookaside). A sql.js upgrade must re-measure it: the version check refuses any other.
 */
const PROGRESS_FIELDS = 380;
/**
 * `aLimit[]` in the same struct (sqlite3_limit's array; the build's defaults, LIMIT_DEFAULTS, are
 * checked before it is written): the length of a string or blob (0), the opcodes of one statement
 * (5) and the attached databases (7). sql.js exports no sqlite3_limit.
 */
const LIMITS_FIELD = 120;
const LIMIT_DEFAULTS = [1_000_000_000, 1_000_000_000, 2000, 1000, 500, 250_000_000, 1000, 10, 50_000, 32_766, 1000, 0];
const LIMIT_LENGTH = 0;
const LIMIT_VDBE_OP = 5;
const LIMIT_ATTACHED = 7;
/** Opcodes of one compiled statement: an ordinary query needs hundreds; inlining bombs (NOT MATERIALIZED) stop here. */
export const SQL_MAX_OPCODES = 100_000;
const SQLITE_VERSION = '3.54.1';

export type SqlAnswer = { columns: string[]; rows: unknown[][]; has_more: boolean };
export type SqlRefusal = { error: { code: 'sql_invalid' | 'sql_read_only' | 'sql_timeout'; message?: string } };
/** The tables the Workspace DO builds: each table's CREATE statement, its column count and its rows. */
export type SqlTablesInput = { tables: { create: string; name: string; columns: number; rows: unknown[][] }[] };

// --- the statement's text -----------------------------------------------------------------------

/** The kinds of statement a query may be: anything else changes something (or attaches, or sets a pragma). */
const READS = new Set(['select', 'with', 'values']);

/**
 * The first statement of `sql` (up to its first `;` outside strings, quoted names and comments),
 * whether anything but comments and whitespace follows it, and its first keyword (lower case).
 */
export function splitSql(sql: string): { first: string; more: boolean; keyword: string } {
  let i = 0;
  let end = -1;
  let keyword = '';
  const n = sql.length;
  const skipComment = (): boolean => {
    if (sql.startsWith('--', i)) {
      const nl = sql.indexOf('\n', i);
      i = nl < 0 ? n : nl + 1;
      return true;
    }
    if (sql.startsWith('/*', i)) {
      const close = sql.indexOf('*/', i + 2);
      i = close < 0 ? n : close + 2;
      return true;
    }
    return false;
  };
  const skipQuoted = (open: string, close: string): void => {
    i++;
    while (i < n) {
      if (sql[i] === close) {
        if (close !== ']' && sql[i + 1] === close) i += 2;
        else {
          i++;
          return;
        }
      } else i++;
    }
  };
  while (i < n) {
    const c = sql[i]!;
    if (skipComment()) continue;
    if (c === "'" || c === '"' || c === '`') skipQuoted(c, c);
    else if (c === '[') skipQuoted('[', ']');
    else if (c === ';') {
      end = i;
      i++;
      break;
    } else {
      if (keyword === '' && /[A-Za-z_]/.test(c)) {
        const m = /^[A-Za-z_]+/.exec(sql.slice(i, i + 32))!;
        keyword = m[0].toLowerCase();
        i += m[0].length;
        continue;
      }
      i++;
    }
  }
  if (end < 0) return { first: sql, more: false, keyword };
  // Only comments, whitespace and empty statements may follow.
  let more = false;
  while (i < n) {
    if (skipComment()) continue;
    if (/\s|;/.test(sql[i]!)) i++;
    else {
      more = true;
      break;
    }
  }
  return { first: sql.slice(0, end), more, keyword };
}

// --- sql.js ---------------------------------------------------------------------------------------

/** The part of sql.js the runner uses (it ships no types). */
type SqlValue = string | number | null | Uint8Array;
interface Statement {
  bind(values: SqlValue[]): boolean;
  step(): boolean;
  get(): SqlValue[];
  getColumnNames(): string[];
  run(values: SqlValue[]): void;
  free(): boolean;
}
interface Database {
  db: number;
  exec(sql: string): unknown;
  run(sql: string): Database;
  prepare(sql: string): Statement;
  close(): void;
}
interface SqlJs {
  Database: new () => Database;
}

type Engine = { sql: SqlJs; memory: () => WebAssembly.Memory };
let engine: Promise<Engine> | null = null;

/** The progress callback's budget: its calls in this statement and the call that stops it. */
const guard = { calls: 0, limit: 0, fn: 0 };

/** The connection's limits as the build sets them (the layout check). */
function limitsUntouched(e: Engine, db: Database): boolean {
  const heap = new Int32Array(e.memory().buffer);
  const at = (db.db + LIMITS_FIELD) >> 2;
  return LIMIT_DEFAULTS.every((v, i) => heap[at + i] === v);
}

/** Lowers the connection's limits for the caller's statement (after the tables are in). */
function limit(e: Engine, db: Database): void {
  const heap = new Int32Array(e.memory().buffer);
  const at = (db.db + LIMITS_FIELD) >> 2;
  heap[at + LIMIT_LENGTH] = SQL_MAX_RESULT_BYTES;
  heap[at + LIMIT_VDBE_OP] = SQL_MAX_OPCODES;
  heap[at + LIMIT_ATTACHED] = 0;
}

/** Arms the progress callback on `db` with `steps` VM steps. */
function arm(e: Engine, db: Database, steps: number): void {
  const heap = new Int32Array(e.memory().buffer);
  const at = (db.db + PROGRESS_FIELDS) >> 2;
  heap[at] = guard.fn;
  heap[at + 1] = 0;
  heap[at + 2] = PROGRESS_OPS;
  guard.calls = 0;
  guard.limit = Math.ceil(steps / PROGRESS_OPS);
}

const PROBE = 'WITH c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c LIMIT 20000) SELECT count(*) FROM c';

async function load(): Promise<Engine> {
  const [glue, wasm, progress] = await Promise.all([
    import('sql.js/dist/sql-wasm-browser.js'),
    import('sql.js/dist/sql-wasm-browser.wasm'),
    import('./sql-progress.wasm'),
  ]);
  const init = (glue as { default: (config: unknown) => Promise<SqlJs> }).default;
  let instance: WebAssembly.Instance | null = null;
  // The browser build takes workerd for a web worker (it has WorkerGlobalScope) and reads
  // `self.location.href` as the base address of a wasm file it never fetches here
  // (instantiateWasm hands it the bundled module): a placeholder while it starts.
  const g = globalThis as { location?: unknown };
  const shim = g.location === undefined;
  if (shim) g.location = { href: 'https://sql.invalid/' };
  let started: Promise<SqlJs>;
  try {
    started = init({
      instantiateWasm(imports: WebAssembly.Imports, done: (i: WebAssembly.Instance) => void) {
        void WebAssembly.instantiate(wasm.default, imports).then((i) => {
          instance = i;
          done(i);
        });
        return {};
      },
    });
  } finally {
    if (shim) delete g.location;
  }
  const sql = await started;
  const exports = Object.values((instance as WebAssembly.Instance | null)?.exports ?? {});
  const mem = exports.find((x): x is WebAssembly.Memory => x instanceof WebAssembly.Memory);
  const table = exports.find((x): x is WebAssembly.Table => x instanceof WebAssembly.Table);
  if (!mem || !table) throw new Error('sql.js: no memory or table export');
  const e: Engine = { sql, memory: () => mem };
  // The progress callback, `int (*)(void *)`: Workers compile no WebAssembly at run time (sql.js's
  // addFunction would), so a 32-byte bundled module (sql-progress.wasm: imports e.f (i32) -> i32
  // and exports it as f) turns the JS function into a wasm function the table can hold.
  const trampoline = await WebAssembly.instantiate(progress.default, { e: { f: () => (++guard.calls > guard.limit ? 1 : 0) } });
  guard.fn = table.grow(1);
  table.set(guard.fn, trampoline.exports.f as never);
  const db = new sql.Database();
  try {
    // The layout check: SQLite's version, and the progress fields of a fresh connection are empty.
    const version = (db.exec('SELECT sqlite_version()') as { values: unknown[][] }[])[0]?.values[0]?.[0];
    const at = (db.db + PROGRESS_FIELDS) >> 2;
    const heap = new Int32Array(mem.buffer);
    if (version !== SQLITE_VERSION || heap[at] !== 0 || heap[at + 1] !== 0 || heap[at + 2] !== 0 || !limitsUntouched(e, db)) {
      throw new Error(`sql.js: unexpected SQLite ${String(version)} layout`);
    }
    db.exec(`PRAGMA hard_heap_limit = ${SQL_HEAP_BYTES}`);
    // The guard check, on a query that ends by itself: the callback runs, and it stops the statement.
    arm(e, db, Number.MAX_SAFE_INTEGER);
    db.exec(PROBE);
    if (guard.calls === 0) throw new Error('sql.js: the progress callback never ran');
    arm(e, db, 10 * PROGRESS_OPS);
    let stopped = false;
    try {
      db.exec(PROBE);
    } catch (err) {
      stopped = String((err as Error).message).includes('interrupted');
    }
    if (!stopped) throw new Error('sql.js: the progress callback did not stop a query');
    // The limits check: a blob over the length limit is refused.
    limit(e, db);
    let capped = false;
    try {
      db.exec(`SELECT zeroblob(${SQL_MAX_RESULT_BYTES + 1})`);
    } catch (err) {
      capped = String((err as Error).message).includes('too big');
    }
    if (!capped) throw new Error('sql.js: the length limit did not hold');
  } finally {
    db.close();
  }
  return e;
}

/** sql.js, loaded once per isolate (a failed load is tried again by the next call). */
function sqlEngine(): Promise<Engine> {
  engine ??= load().catch((err) => {
    engine = null;
    throw err;
  });
  return engine;
}

const refusal = (code: SqlRefusal['error']['code'], message?: string): SqlRefusal => ({ error: message === undefined ? { code } : { code, message } });

/** An SQLite error as the caller's refusal: budgets are `sql_timeout`, writes `sql_read_only`, the rest SQLite's message. */
function refusalOf(err: unknown): SqlRefusal {
  const message = String((err as Error)?.message ?? err);
  if (/interrupted|out of memory/i.test(message)) return refusal('sql_timeout');
  if (/readonly database|read-only/i.test(message)) return refusal('sql_read_only');
  return refusal('sql_invalid', message.slice(0, 500));
}

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
/** A cell as JSON can hold it: a blob as hex text. */
const cellOut = (v: SqlValue): unknown => (v instanceof Uint8Array ? Array.from(v, (b) => HEX[b]).join('') : v);

/** A parameter as SQLite binds it: a boolean is a checkbox value ('__YES__' / '__NO__', as the tables hold them). */
function paramOf(v: unknown): SqlValue | undefined {
  if (v === null || typeof v === 'string') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'boolean') return v ? '__YES__' : '__NO__';
  return undefined;
}

/** A table cell as the Workspace DO wrote it (text, number or null; anything else as JSON text). */
const cellIn = (v: unknown): SqlValue => (v === null || v === undefined ? null : typeof v === 'string' || typeof v === 'number' ? v : JSON.stringify(v));

/** One call: the tables, then the one statement under its budgets (see the header). */
function execute(e: Engine, input: SqlTablesInput, query: string, params: unknown[]): SqlAnswer | SqlRefusal {
  if (!Array.isArray(params) || params.length > SQL_MAX_PARAMS) return refusal('sql_invalid', `at most ${SQL_MAX_PARAMS} params`);
  const bound: SqlValue[] = [];
  for (const p of params) {
    const v = paramOf(p);
    if (v === undefined) return refusal('sql_invalid', 'params must be strings, numbers, booleans or null');
    bound.push(v);
  }
  const split = splitSql(query);
  if (split.keyword === '') return refusal('sql_invalid', 'no statement');
  if (split.more) return refusal('sql_invalid', 'one statement at a time');
  if (!READS.has(split.keyword)) return refusal('sql_read_only');

  const db = new e.sql.Database();
  let stmt: Statement | null = null;
  try {
    db.exec(`PRAGMA hard_heap_limit = ${SQL_HEAP_BYTES}; PRAGMA temp_store = MEMORY`);
    db.exec('BEGIN');
    for (const t of input.tables) {
      db.exec(t.create);
      if (t.rows.length === 0) continue;
      const insert = db.prepare(`INSERT INTO "${t.name.replace(/"/g, '""')}" VALUES (${Array.from({ length: t.columns }, () => '?').join(', ')})`);
      try {
        for (const r of t.rows) insert.run(r.map(cellIn));
      } finally {
        insert.free();
      }
    }
    db.exec('COMMIT');
    db.exec('PRAGMA query_only = ON');
    limit(e, db);
    arm(e, db, SQL_VM_STEPS);
    try {
      stmt = db.prepare(split.first);
      if (bound.length > 0) stmt.bind(bound);
      const columns = stmt.getColumnNames();
      const rows: unknown[][] = [];
      let bytes = 2;
      let more = false;
      while (stmt.step()) {
        if (rows.length === SQL_MAX_ROWS) {
          more = true;
          break;
        }
        const row = stmt.get().map(cellOut);
        bytes += JSON.stringify(row).length + 1;
        if (bytes > SQL_MAX_RESULT_BYTES) {
          if (rows.length === 0) return refusal('sql_invalid', `a result row is larger than ${SQL_MAX_RESULT_BYTES} bytes`);
          more = true;
          break;
        }
        rows.push(row);
      }
      return { columns, rows, has_more: more };
    } catch (err) {
      return refusalOf(err);
    }
  } finally {
    stmt?.free();
    db.close();
  }
}

export class SqlRunner extends DurableObject<Env> {
  /**
   * Runs `sql` with `params` over `tablesJson` (SqlTablesInput, from the Workspace DO) and answers
   * JSON text: `{ columns, rows, has_more }` or `{ error: { code, message? } }`. An exception (sql.js
   * failed to load or its guard check failed) reaches the Workspace DO, which answers `sql_timeout`.
   */
  async run(tablesJson: string, sql: string, params: unknown[]): Promise<string> {
    const e = await sqlEngine();
    return JSON.stringify(execute(e, JSON.parse(tablesJson) as SqlTablesInput, sql, params));
  }
}
