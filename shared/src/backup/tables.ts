// The backup's view of D1 (Plan 9, F17, F18): which tables it copies and how, the values it treats
// as derived, and the size limits of the backup door's answers. Tables are classified by name over
// the live `sqlite_schema`, so a table a later plan adds is copied (`full`) without a code change.

export type TableKind = 'full' | 'append' | 'segment' | 'skip';

/**
 * Not backed up: auth and handoff state (sessions, login backoff, registration counters, desktop
 * handoffs, OAuth grants whose KV is not backed up either), room-local and restore bookkeeping,
 * D1's and SQLite's internal tables (`d1_migrations` travels as the manifest's migration list),
 * Plan 7 upload reservations and Plan 8 import keys, and the tables the triggers derive from `pages` and
 * `databases` (P9-R90: `row_access`, Plan 5b's grants of the rows' people values, and `relation_refs`, the reverse
 * index of relation values). A night does not carry them and a restore does not copy them row by row: its close
 * rebuilds them from the restored pages (worker/src/backup/derived.ts), so a night read at two moments or a row
 * left out by P9-R85 can never leave a grant or an index entry that its page does not support.
 */
const SKIP = new Set([
  'sessions', 'login_attempts', 'register_quota', 'desktop_handoffs', 'desktop_cancels', 'oauth_grants',
  'room_d1_lag', 'epoch_guard', 'd1_migrations', 'file_uploads', 'import_keys',
  'row_access', 'relation_refs',
]);
/** The skip tables above that the restore's close rebuilds from `pages` and `databases` (P9-R90). */
export const REBUILT_AT_CLOSE = ['row_access', 'relation_refs'];
const SKIP_PREFIXES = ['_restore_', '_cf_', 'sqlite_'];
/** The shadow tables FTS5 keeps beside a virtual table `<name>`. */
const SHADOW_SUFFIXES = ['_data', '_idx', '_content', '_docsize', '_config'];

/**
 * The backup class of D1 table `name`, given the names of the virtual tables in the schema:
 * `append` (`changes`, read after its last `seq`), `segment` (`history`, items keyed by `id`),
 * `skip` (see SKIP, every virtual table and its shadow tables), `full` for every other table.
 * SQLite table names are case-insensitive, and so is this.
 */
export function classifyTable(name: string, virtualTables: string[]): { kind: TableKind; cursor?: 'seq'; item?: 'id' } {
  const n = name.toLowerCase();
  if (SKIP.has(n) || SKIP_PREFIXES.some((p) => n.startsWith(p))) return { kind: 'skip' };
  for (const v of virtualTables.map((t) => t.toLowerCase())) {
    if (n === v || SHADOW_SUFFIXES.some((s) => n === v + s)) return { kind: 'skip' };
  }
  if (n === 'changes') return { kind: 'append', cursor: 'seq' };
  if (n === 'history') return { kind: 'segment', item: 'id' };
  return { kind: 'full' };
}

/**
 * Values a restore cannot or must not reproduce (F18): the restore check compares them by rule,
 * every other cell by hash. `meta` keys `epoch` and `rooms_epoch` get fresh values, `files_bytes`
 * and the `file_shards` table are recounted from the restored files, and `d1_migrations.applied_at`
 * is the restore's own time. `rows` are rows the check leaves out of its comparison.
 */
export const DERIVED: { metaKeys: string[]; tables: string[]; columns: Record<string, string[]>; rows: Record<string, string> } = {
  metaKeys: ['epoch', 'rooms_epoch', 'files_bytes'],
  tables: ['file_shards'],
  columns: { d1_migrations: ['applied_at'] },
  /** Rows `check` ignores (SQL over the table's columns): staged uploads, page-less `files` rows the restore's close drops (P9-R67). */
  rows: { files: 'page_id IS NULL' },
};

/**
 * A reference from rows of `table` to rows of `parent` (P9-R85): the values of `columns` name a row whose
 * `parent_columns` hold them (a row with a NULL in `columns` names nothing). The catalog lists every
 * foreign key of the schema as one (`references`); LOGICAL_REFERENCES adds those the schema keeps without
 * a foreign key. The nightly checks each one on what it read, the restore drops a row whose parent is gone.
 */
export type Reference = { table: string; columns: string[]; parent: string; parent_columns: string[] };

/**
 * References without a foreign key in the schema; each one applies only when the catalog has both tables and
 * all their columns (`row_access` is skip, rebuilt at the restore's close (P9-R90): the rule is inert while it is).
 */
export const LOGICAL_REFERENCES: Reference[] = [
  { table: 'databases', columns: ['page_id'], parent: 'pages', parent_columns: ['id'] },
  { table: 'row_access', columns: ['page_id'], parent: 'pages', parent_columns: ['id'] },
];

/**
 * Pairs whose two halves live in two tables (P9-R85): a row of `table` has `column` = `value` exactly when
 * `child` has a row whose `child_column` is the row's `key`. A database page has its `databases` row; a row
 * page has `row_granted` = 1 exactly while `row_access` holds a grant for it (Plan 5b). Checked only when
 * the catalog has both tables and all the columns.
 */
export type Pair = { table: string; key: string; column: string; value: string | number; child: string; child_column: string };
export const PAIRS: Pair[] = [
  { table: 'pages', key: 'id', column: 'kind', value: 'database', child: 'databases', child_column: 'page_id' },
  { table: 'pages', key: 'id', column: 'row_granted', value: 1, child: 'row_access', child_column: 'page_id' },
];

/** Rows in one answer of the backup door. */
export const WINDOW_ROWS = 500;
/** UTF-8 bytes of one answer's JSON (F5; a lone row larger than this comes with its largest cells as `$big`). */
export const WINDOW_BYTES = 1_500_000;
/** A cell whose JSON is larger than this many bytes travels as `{$big}` and is read in pieces. */
export const BIG_CELL_BYTES = 400_000;
/** Source bytes of one piece of a big cell (its hex is twice as long). */
export const PIECE_BYTES = 500_000;
/** The largest restore body: equal to the window, so every dump window can be sent back as one body. */
export const RESTORE_BODY_BYTES = 1_500_000;
/** Items in one `ids` answer of a segment table (F31). */
export const IDS_PER_ANSWER = 20_000;
/** Ids in one `by-id` request. */
export const BY_ID_MAX = 500;

/**
 * One cell of a dumped row: SQL NULL, an integer or a real, text, a blob as hex (`$b`), or a cell
 * too large for a window (`$big`: its size in source bytes and whether it is text or a blob; read
 * it with the door's `cell` route).
 */
export type Cell = null | number | string | { $b: string } | { $big: number; t: 't' | 'b' };
/** Where a table walk continues: the last row's rowid or INTEGER PRIMARY KEY, else its key values. */
export type Cursor = number | (string | number)[];
