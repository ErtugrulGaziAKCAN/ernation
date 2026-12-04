// The backup's view of D1 (Plan 9, F17, F18): which tables it copies and how, the values it treats
// as derived, and the size limits of the backup door's answers. Tables are classified by name over
// the live `sqlite_schema`, so a table a later plan adds is copied (`full`) without a code change.

export type TableKind = 'full' | 'append' | 'segment' | 'skip';

/**
 * Not backed up: auth and handoff state (sessions, login backoff, registration counters, desktop
 * handoffs, OAuth grants whose KV is not backed up either), room-local and restore bookkeeping,
 * D1's and SQLite's internal tables (`d1_migrations` travels as the manifest's migration list),
 * Plan 7 upload reservations and Plan 8 import keys.
 */
const SKIP = new Set([
  'sessions', 'login_attempts', 'register_quota', 'desktop_handoffs', 'desktop_cancels', 'oauth_grants',
  'room_d1_lag', 'epoch_guard', 'd1_migrations', 'file_uploads', 'import_keys',
]);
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
