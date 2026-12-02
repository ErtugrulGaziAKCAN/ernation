import { BIG_CELL_BYTES, IDS_PER_ANSWER, PIECE_BYTES, WINDOW_BYTES, WINDOW_ROWS } from '@ernation/shared/backup';
import { fail } from '../auth/http';
import { ident, type TableInfo } from './catalog';

// The backup door's reads (Plan 9 Task 1). D1 builds every answer as text and the Worker only joins
// strings (10 ms CPU): no row is parsed here. Sizes are UTF-8 bytes of the encoded JSON (F5). Table
// and column names come only from the catalog and are quoted with `ident`; cursors, ids and
// offsets are bound.

/** Bytes a window keeps free for `{"rows":[`, `],"next":`, the cursor and `}`. */
const ENVELOPE_BYTES = 1024;
const BUDGET = WINDOW_BYTES - ENVELOPE_BYTES;
const BIG = BIG_CELL_BYTES;
/** At least the size of a `{"$big":<bytes>,"t":"t"}` cell (≤ 27 bytes for a value D1 can hold). */
const BIG_MARK_BYTES = 30;
/** At least the size of a real's text (sign, 17 digits, point and exponent). */
const REAL_BYTES = 25;
/** At least the size of a rowid and its comma at the head of a row of a table without a PRIMARY KEY. */
const ROWID_BYTES = 21;

/** The paging key as SQL: the rowid for a table without a PRIMARY KEY; `numeric`: its cursor is a number, not an array. */
function keyOf(t: TableInfo): { cols: string[]; numeric: boolean } {
  if (t.key === null) return { cols: ['rowid'], numeric: true };
  return { cols: t.key.map(ident), numeric: t.alias !== null };
}

/** `a > ?1` or `(a, b) > (?1, ?2)`, numbered from `first`. */
function compare(cols: string[], op: string, first: number): string {
  if (cols.length === 1) return `${cols[0]} ${op} ?${first}`;
  return `(${cols.join(', ')}) ${op} (${cols.map((_, i) => `?${first + i}`).join(', ')})`;
}

/**
 * A cursor parameter (`after`, `key`) as the values to bind: a safe integer for a table paged by
 * its rowid or INTEGER PRIMARY KEY, else a JSON array of one string or number per key column.
 * Anything else → 400 `invalid_request`.
 */
export function parseCursor(raw: string, t: TableInfo): (string | number)[] {
  const k = keyOf(t);
  let v: unknown;
  try {
    v = raw.length <= 10_000 ? JSON.parse(raw) : undefined;
  } catch {
    fail(400, 'invalid_request');
  }
  if (k.numeric) {
    if (!Number.isSafeInteger(v)) fail(400, 'invalid_request');
    return [v as number];
  }
  if (!Array.isArray(v) || v.length !== k.cols.length || v.some((x) => typeof x !== 'string' && !(typeof x === 'number' && Number.isFinite(x)))) {
    fail(400, 'invalid_request');
  }
  return v as (string | number)[];
}

const bigText = (x: string) => `'{"$big":' || length(CAST(${x} AS BLOB)) || ',"t":"t"}'`;
const bigBlob = (x: string) => `'{"$big":' || length(${x}) || ',"t":"b"}'`;
/** A real as the shortest of 15 or 17 significant digits that reads back as the same value (json_quote keeps only 15). */
const realJson = (x: string) =>
  `CASE WHEN abs(${x}) > 1.7976931348623157e308 THEN json_quote(${x}) WHEN CAST(printf('%!.15g', ${x}) AS REAL) = ${x} THEN printf('%!.15g', ${x}) ELSE printf('%!.17g', ${x}) END`;

/**
 * A cell as JSON text (a `Cell`): null, an integer, a real, quoted text, `{"$b":"<hex>"}` for a blob,
 * `{"$big":<source bytes>,"t":"t"|"b"}` for text or a blob whose JSON is over BIG_CELL_BYTES, or for
 * every text and blob cell of a `forced` column. A cell's source size is checked before `json_quote`
 * runs, so a big cell is never quoted (or hexed) whole: remote D1 refuses any value over 2,000,000 bytes.
 */
function cellJson(x: string, forced: boolean): string {
  const text = forced
    ? bigText(x)
    : `CASE WHEN length(CAST(${x} AS BLOB)) > ${BIG} THEN ${bigText(x)} WHEN length(CAST(json_quote(${x}) AS BLOB)) > ${BIG} THEN ${bigText(x)} ELSE json_quote(${x}) END`;
  const blob = forced ? bigBlob(x) : `CASE WHEN length(${x}) * 2 + 9 > ${BIG} THEN ${bigBlob(x)} ELSE '{"$b":"' || hex(${x}) || '"}' END`;
  return `CASE typeof(${x}) WHEN 'null' THEN 'null' WHEN 'integer' THEN CAST(${x} AS TEXT) WHEN 'real' THEN ${realJson(x)} WHEN 'text' THEN ${text} ELSE ${blob} END`;
}

/** The bytes `cellJson` makes, exact for null, integers, text and small blobs, an upper bound for reals and `$big` marks. */
function cellBytes(x: string, forced: boolean): string {
  const text = forced
    ? `${BIG_MARK_BYTES}`
    : `CASE WHEN length(CAST(${x} AS BLOB)) > ${BIG} THEN ${BIG_MARK_BYTES} WHEN length(CAST(json_quote(${x}) AS BLOB)) > ${BIG} THEN ${BIG_MARK_BYTES} ELSE length(CAST(json_quote(${x}) AS BLOB)) END`;
  const blob = forced ? `${BIG_MARK_BYTES}` : `CASE WHEN length(${x}) * 2 + 9 > ${BIG} THEN ${BIG_MARK_BYTES} ELSE length(${x}) * 2 + 9 END`;
  return `CASE typeof(${x}) WHEN 'null' THEN 4 WHEN 'integer' THEN length(${x}) WHEN 'real' THEN ${REAL_BYTES} WHEN 'text' THEN ${text} ELSE ${blob} END`;
}

type Shape = { forced: Set<string>; after: boolean; byId: boolean };

/** The selected columns of a window: the key as k0…, every catalog column as c0…, from `t` after the cursor and in the id list. */
function source(t: TableInfo, s: Shape, extra = '') {
  const k = keyOf(t);
  const cols = [...k.cols.map((c, i) => `${c} AS k${i}`), ...t.columns.map((c, i) => `${ident(c)} AS c${i}`)].join(', ');
  const where = [
    s.after ? compare(k.cols, '>', 1) : '',
    s.byId ? `${k.cols[0]} IN (SELECT value FROM json_each(?${s.after ? k.cols.length + 1 : 1}))` : '',
    extra,
  ].filter(Boolean);
  return `SELECT ${cols} FROM ${ident(t.name)}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY ${k.cols.join(', ')}`;
}

/**
 * One window as a single statement, reading the candidate rows (≤ `limit` after the cursor, in key
 * order) once for their sizes and the picked ones once more for their JSON (D1 counts every scan,
 * window functions' own tables included):
 * - `tot`: how many rows were looked at and the bytes of all of them;
 * - `cut`: all of them when they fit BUDGET; otherwise the rows that fit, counted with a running sum
 *   over the first `seen × BUDGET / bytes` rows only (the expected cut: a window may stop short of
 *   the most that would fit, never past it);
 * - the picked rows' JSON joined by D1, and the last picked row's cursor.
 * Columns: `seen`, `picked`, `body` (rows comma-joined) and `next` (cursor JSON).
 */
function windowSql(t: TableInfo, s: Shape, limit: number): string {
  const k = keyOf(t);
  const ks = k.cols.map((_, i) => `k${i}`).join(', ');
  const cells = t.columns.map((c, i) => ({ x: `c${i}`, forced: s.forced.has(c) }));
  const prefix = t.key === null;
  const size = [`${2 + cells.length - 1}`, ...(prefix ? ['length(k0) + 1'] : []), ...cells.map((c) => cellBytes(c.x, c.forced))].join(' + ');
  const json = `'[' || ${prefix ? `k0 || ',' || ` : ''}${cells.map((c) => cellJson(c.x, c.forced)).join(` || ',' || `)} || ']'`;
  const src = source(t, s);
  // The last picked row's cursor: one aggregate over the picked rows for a one-column key (in key
  // order, so its max); a composite key reads the picked rows' last one again (small tables).
  const last = k.numeric
    ? 'CAST(max(k0) AS TEXT)'
    : k.cols.length === 1
      ? 'json_array(max(k0))'
      : `(SELECT json_array(${ks}) FROM (${src} LIMIT 1 OFFSET (SELECT picked FROM cut) - 1))`;
  return `WITH tot AS MATERIALIZED (SELECT COUNT(*) AS seen, COALESCE(SUM(${size} + 1), 0) AS bytes FROM (${src} LIMIT ${limit})),
    cut AS MATERIALIZED (SELECT seen, CASE WHEN bytes <= ${BUDGET} THEN seen ELSE (
      SELECT COUNT(*) FROM (SELECT SUM(${size} + 1) OVER (ORDER BY ${ks} ROWS UNBOUNDED PRECEDING) AS upto
        FROM (${src} LIMIT (SELECT max(1, seen * ${BUDGET} / bytes) FROM tot))) WHERE upto <= ${BUDGET}) END AS picked FROM tot)
    SELECT cut.seen, cut.picked, b.body, b.next FROM cut,
      (SELECT group_concat(j, ',') AS body, ${last} AS next FROM (SELECT ${ks}, ${json} AS j FROM (${src} LIMIT (SELECT picked FROM cut)))) b`;
}

/** The sizes `cellBytes` gives each cell of the first row after the cursor (a row too large for a window). */
function firstRowSizesSql(t: TableInfo, s: Shape): string {
  const cells = t.columns.map((_, i) => cellBytes(`c${i}`, false));
  return `SELECT json_array(${cells.join(', ')}) AS s FROM (${source(t, s)} LIMIT 1)`;
}

/**
 * The columns to send as `{$big}` so that a row of these cell sizes fits a window alone: its
 * largest text and blob cells first, until it fits (F5). Cells no larger than a mark stay.
 */
function forcedColumns(t: TableInfo, sizes: number[]): Set<string> {
  let total = 2 + sizes.length - 1 + ROWID_BYTES + sizes.reduce((a, b) => a + b, 0);
  const forced = new Set<string>();
  for (const i of sizes.map((_, i) => i).sort((a, b) => sizes[b]! - sizes[a]!)) {
    if (total + 1 <= BUDGET || sizes[i]! <= BIG_MARK_BYTES) break;
    forced.add(t.columns[i]!);
    total -= sizes[i]! - BIG_MARK_BYTES;
  }
  return forced;
}

type WindowRow = { seen: number; picked: number; body: string | null; next: string | null };

/**
 * GET /api/backup/rows/:table and POST …/by-id: `{"rows": Cell[][], "next": Cursor | null}` in
 * paging-key order, ≤ 500 rows and ≤ 1,500,000 bytes (F5, F40, F45). A row starts with its rowid only
 * when the table has no PRIMARY KEY. A row too large for a window comes alone, its largest cells as
 * `{$big}`. `next` is null once the walk is past the last row. `ids`: a JSON array of key values to
 * read (segment tables), bound as one parameter. D1 calls: 1 (3 for a row larger than a window).
 */
export async function readRows(db: D1Database, t: TableInfo, after: (string | number)[] | null, ids: string | null): Promise<string> {
  const s: Shape = { forced: new Set(), after: after !== null, byId: ids !== null };
  const binds = [...(after ?? []), ...(ids !== null ? [ids] : [])];
  let limit = WINDOW_ROWS;
  let w = (await db.prepare(windowSql(t, s, limit)).bind(...binds).first<WindowRow>())!;
  if (w.seen > 0 && w.picked === 0) {
    const sizes = JSON.parse((await db.prepare(firstRowSizesSql(t, s)).bind(...binds).first<{ s: string }>())!.s) as number[];
    s.forced = forcedColumns(t, sizes);
    limit = 1;
    w = (await db.prepare(windowSql(t, s, limit)).bind(...binds).first<WindowRow>())!;
    if (w.picked === 0) throw new Error(`backup: a row of ${t.name} does not fit a window`);
  }
  const done = w.picked === w.seen && w.seen < limit;
  return `{"rows":[${w.body ?? ''}],"next":${done || w.next === null ? 'null' : w.next}}`;
}

/**
 * GET /api/backup/ids/:table (segment tables, F31): `{"ids": [id, bytes, at][], "next": Cursor | null}`
 * in id order, ≤ 20,000 per answer, read in one pass. `bytes`: the row's source bytes (text and blobs by length, 8 a
 * number, 0 a NULL), so a rewritten item shows as changed; `at`: its `at` column (0 without one). 1 D1 call.
 */
export async function readIds(db: D1Database, t: TableInfo, after: (string | number)[] | null): Promise<string> {
  const k = keyOf(t);
  if (k.numeric || k.cols.length !== 1) fail(404, 'backup_table_unknown');
  const bytes = t.columns
    .map((c) => {
      const x = ident(c);
      return `CASE typeof(${x}) WHEN 'null' THEN 0 WHEN 'integer' THEN 8 WHEN 'real' THEN 8 WHEN 'text' THEN length(CAST(${x} AS BLOB)) ELSE length(${x}) END`;
    })
    .join(' + ');
  const at = t.columns.includes('at') ? ident('at') : '0';
  const row = (await db.prepare(
    `SELECT COUNT(*) AS n, group_concat(json_array(i, b, a), ',') AS ids, json_array(max(i)) AS last
     FROM (SELECT ${k.cols[0]} AS i, ${bytes} AS b, ${at} AS a FROM ${ident(t.name)}${after ? ` WHERE ${k.cols[0]} > ?1` : ''} ORDER BY ${k.cols[0]} LIMIT ${IDS_PER_ANSWER})`,
  ).bind(...(after ?? [])).first<{ n: number; ids: string | null; last: string | null }>())!;
  return `{"ids":[${row.ids ?? ''}],"next":${row.n < IDS_PER_ANSWER || row.last === null ? 'null' : row.last}}`;
}

/**
 * GET /api/backup/cell/:table/:column: the hex of source bytes [offset, offset + 500,000) of one cell
 * (text as its UTF-8 bytes) and its whole size in source bytes; `hex()` never runs on a whole big
 * cell (F5). An unknown column or row → 404 `not_found`. 1 D1 call.
 */
export async function readCell(db: D1Database, t: TableInfo, column: string, key: (string | number)[], offset: number): Promise<{ hex: string; total: number }> {
  if (!t.columns.includes(column)) fail(404, 'not_found');
  const k = keyOf(t);
  const x = `CAST(${ident(column)} AS BLOB)`;
  const row = await db.prepare(
    `SELECT hex(substr(${x}, ?${k.cols.length + 1} + 1, ${PIECE_BYTES})) AS h, COALESCE(length(${x}), 0) AS n FROM ${ident(t.name)} WHERE ${compare(k.cols, '=', 1)}`,
  ).bind(...key, offset).first<{ h: string; n: number }>();
  if (!row) fail(404, 'not_found');
  return { hex: row.h, total: row.n };
}
