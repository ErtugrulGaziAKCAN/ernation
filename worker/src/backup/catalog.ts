import { classifyTable, type Reference, type TableKind } from '@ernation/shared/backup';
import { fail } from '../auth/http';

/** One D1 table as the backup sees it (GET /api/backup/catalog). */
export type TableInfo = {
  name: string;
  kind: TableKind;
  /** Column names in table order (hidden and generated columns are not listed: they are never inserted). */
  columns: string[];
  /** The INTEGER PRIMARY KEY column (the rowid's alias), or null. */
  alias: string | null;
  /** The paging key: the alias, else the PRIMARY KEY columns in key order; null = the rowid (no PRIMARY KEY). */
  key: string[] | null;
  without_rowid: boolean;
  /** The tables this one's foreign keys reference. */
  foreign: string[];
  /**
   * Its foreign keys column by column (P9-R85), each in key order; `parent_columns` is the parent's PRIMARY KEY
   * when the key names none. The nightly checks them on what it read and the restore leaves out a row whose
   * parent the night lacks.
   */
  references: Reference[];
};

export type Catalog = {
  at: number;
  epoch: string;
  schema_version: string;
  migrations: string[];
  tables: TableInfo[];
  next: string | null;
  /**
   * A restore is open on this Worker (P9-R86): RESTORE_MODE is on or `_restore_state` exists. `manifest` is the
   * night it restores, when known. The nightly skips such a night (it would store a half-restored workspace)
   * and prunes nothing. Null otherwise.
   */
  restoring: { manifest: string | null } | null;
};

/** A table or column name as an SQL identifier. Names only ever come from `sqlite_schema` and `pragma_table_info`. */
export const ident = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** Whether a table's statement ends in the WITHOUT ROWID option (read after its column list). */
const withoutRowid = (sql: string) => /\bWITHOUT\s+ROWID\b/i.test(sql.slice(sql.lastIndexOf(')')));
const isVirtual = (sql: string) => /^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(sql);

/** Columns of each table of ?1 (a JSON array of names), from SQLite's pragma functions: [[name, type, pk], …] and the referenced tables. */
const COLUMNS_SQL = `SELECT json_group_array(json_object(
    'name', t.value,
    'columns', json((SELECT json_group_array(json_array(name, type, pk)) FROM (SELECT name, type, pk FROM pragma_table_info(t.value) ORDER BY cid))),
    'foreign', json((SELECT json_group_array(DISTINCT "table") FROM pragma_foreign_key_list(t.value))),
    'keys', json((SELECT json_group_array(json_array(id, "table", "from", "to")) FROM (SELECT id, seq, "table", "from", "to" FROM pragma_foreign_key_list(t.value) ORDER BY id, seq))))) AS j
  FROM json_each(?1) t`;

type Column = [name: string, type: string, pk: number];
/** One column pair of a foreign key: its id (a composite key has several rows), the parent, the child and parent column (null: the parent's key). */
type KeyColumn = [id: number, parent: string, from: string, to: string | null];

/** The foreign keys of `name`, one Reference each; `keyOf(parent)` gives a parent's PRIMARY KEY when a key names no column. */
export function referencesOf(name: string, keys: KeyColumn[], keyOf: (parent: string) => string[] | null): Reference[] {
  const byId = new Map<number, KeyColumn[]>();
  for (const k of keys) byId.set(k[0], [...(byId.get(k[0]) ?? []), k]);
  return [...byId.values()].map((cols) => {
    const parent = cols[0]![1];
    const implicit = cols.some((c) => c[3] === null) ? (keyOf(parent) ?? []) : [];
    return { table: name, columns: cols.map((c) => c[2]), parent, parent_columns: cols.map((c, i) => c[3] ?? implicit[i] ?? '') };
  });
}

/** Alias, paging key and column list of a table from its pragma rows and its statement. */
export function describeTable(name: string, kind: TableKind, sql: string, columns: Column[], foreign: string[], references: Reference[] = []): TableInfo {
  const without = withoutRowid(sql);
  const pk = columns.filter((c) => c[2] > 0).sort((a, b) => a[2] - b[2]);
  const alias = !without && pk.length === 1 && pk[0]![1].toUpperCase() === 'INTEGER' ? pk[0]![0] : null;
  return {
    name,
    kind,
    columns: columns.map((c) => c[0]),
    alias,
    key: alias ? [alias] : pk.length ? pk.map((c) => c[0]) : null,
    without_rowid: without,
    foreign: [...new Set(foreign)].sort(),
    references,
  };
}

/**
 * The catalog in 2 D1 calls (3 while a restore's `_restore_state` exists) (Plan 9 Task 1): (1) the tables of `sqlite_schema`, `meta.epoch` and the
 * applied migrations; (2) the columns and foreign keys of every table that is not `skip`, through
 * the `pragma_table_info` and `pragma_foreign_key_list` table-valued functions. Skip tables are
 * listed with their class only (D1's own `_cf_*` tables cannot be read). `schema_version` is the
 * name of the last applied migration.
 */
export async function readCatalog(db: D1Database, restoreMode = false): Promise<Catalog> {
  const at = Date.now();
  const head = await db.prepare(
    `SELECT json_object(
       'tables', json((SELECT json_group_array(json_array(name, sql)) FROM (SELECT name, sql FROM sqlite_schema WHERE type = 'table' ORDER BY name))),
       'epoch', (SELECT value FROM meta WHERE key = 'epoch'),
       'migrations', json((SELECT json_group_array(name) FROM (SELECT name FROM d1_migrations ORDER BY id)))) AS j`,
  ).first<{ j: string }>();
  const { tables, epoch, migrations } = JSON.parse(head!.j) as { tables: [string, string | null][]; epoch: string | null; migrations: string[] };
  const virtual = tables.filter(([, sql]) => isVirtual(sql ?? '')).map(([name]) => name);
  const kinds = new Map(tables.map(([name]) => [name, classifyTable(name, virtual).kind]));
  const read = tables.filter(([name]) => kinds.get(name) !== 'skip').map(([name]) => name);
  const cols = read.length
    ? (JSON.parse((await db.prepare(COLUMNS_SQL).bind(JSON.stringify(read)).first<{ j: string }>())!.j) as { name: string; columns: Column[]; foreign: string[]; keys: KeyColumn[] }[])
    : [];
  const byName = new Map(cols.map((c) => [c.name, c]));
  const pkOf = (parent: string) => {
    const pk = (byName.get(parent)?.columns ?? []).filter((c) => c[2] > 0).sort((a, b) => a[2] - b[2]);
    return pk.length ? pk.map((c) => c[0]) : null;
  };
  // An open restore (P9-R86): one more D1 call, only while its bookkeeping table exists.
  let restoring: Catalog['restoring'] = restoreMode ? { manifest: null } : null;
  if (tables.some(([name]) => name === '_restore_state')) {
    const m = await db.prepare(`SELECT v FROM _restore_state WHERE k = 'manifest'`).first<{ v: string }>();
    restoring = { manifest: m?.v ?? null };
  }
  return {
    at,
    epoch: epoch ?? '',
    schema_version: migrations.at(-1) ?? '',
    migrations,
    tables: tables.map(([name, sql]) => {
      const kind = kinds.get(name)!;
      const c = byName.get(name);
      if (kind === 'skip' || !c) return { name, kind, columns: [], alias: null, key: null, without_rowid: withoutRowid(sql ?? ''), foreign: [], references: [] };
      return describeTable(name, kind, sql ?? '', c.columns, c.foreign, referencesOf(name, c.keys, pkOf));
    }),
    next: null,
    restoring,
  };
}

/**
 * One table for a rows, ids or cell request, in 1 D1 call (one scan of `sqlite_schema`): its
 * statement, the virtual tables (for its class) and its columns; `foreign` is left empty (only the
 * catalog lists it). A name D1 does not hold exactly, or a skip table → 404 `backup_table_unknown`;
 * the fixed skip names are refused before any D1 call.
 */
export async function readTable(db: D1Database, name: string): Promise<TableInfo> {
  if (classifyTable(name, []).kind === 'skip') fail(404, 'backup_table_unknown');
  const row = await db.prepare(
    `SELECT json_object(
       'sql', max(CASE WHEN name = ?1 THEN sql END),
       'virtual', json_group_array(name) FILTER (WHERE sql LIKE 'CREATE VIRTUAL TABLE%')) AS j,
     (SELECT json_group_array(json_array(name, type, pk)) FROM (SELECT name, type, pk FROM pragma_table_info(?1) ORDER BY cid)) AS c
     FROM sqlite_schema WHERE type = 'table'`,
  ).bind(name).first<{ j: string; c: string }>();
  const { sql, virtual } = JSON.parse(row!.j) as { sql: string | null; virtual: string[] };
  if (sql === null) fail(404, 'backup_table_unknown');
  const kind = classifyTable(name, virtual).kind;
  if (kind === 'skip') fail(404, 'backup_table_unknown');
  return describeTable(name, kind, sql, JSON.parse(row!.c) as Column[], []);
}
