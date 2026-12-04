/**
 * What the main Worker and the SQL runner's own Worker (`ernation-sql`, src/sql/index.ts) share of
 * MCP `query` mode `sql` (Plan 7 Task 8; review round 3, P7-R110): the caps, the table text format
 * and the answer's types. Nothing here loads sql.js: the main Worker imports only this file.
 */
export const SQL_MAX_ROWS = 100;
export const SQL_MAX_PARAMS = 100;
/** UTF-8 bytes of one value and of the answer's JSON. */
export const SQL_MAX_RESULT_BYTES = 1_000_000;
/** UTF-8 bytes of all the tables of one call (review round 2, P7-R106). */
export const SQL_MAX_TABLE_BYTES = 2_000_000;
/** UTF-8 bytes of built tables kept per isolate, least recently used out first. */
export const SQL_TABLE_CACHE_BYTES = 4_000_000;
export type SqlAnswer = { columns: string[]; rows: unknown[][]; has_more: boolean };
export type SqlRefusal = { error: { code: 'sql_invalid' | 'sql_read_only' | 'sql_timeout' | 'sql_too_large' | 'sql_unavailable'; message?: string; max?: number } };
/**
 * The version of the call between the main Worker and `ernation-sql` (SqlRunner.run, review round 4
 * S5). `ernation-sql` deploys first, so a new runner meets the previous main Worker until the main
 * deploy lands: change the call, the table text or the caps compatibly (accept the old shape), and
 * raise this only for a change that cannot be; the runner refuses another version with
 * `sql_unavailable`, naming both.
 */
export const SQL_RPC_VERSION = 1;
/**
 * One table as the Workspace DO builds it and the runner keeps it by key: JSON lines, the header
 * `{ name, create, columns }` and then one JSON array per row (`tableText`). The runner reads the
 * rows one line at a time, so a call never holds every row as JS objects (N5).
 */
export type SqlTable = { name: string; create: string; columns: number; text: string; body: number };

/** A table's text: its header line, then one line per row (JSON never holds a raw newline). */
export function tableText(header: { name: string; create: string; columns: number }, rows: unknown[][]): string {
  return [JSON.stringify(header), ...rows.map((r) => JSON.stringify(r))].join('\n');
}

/** UTF-8 bytes of a string (caps count bytes, F8 / N5). */
export function utf8Bytes(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c < 0xdc00 && i + 1 < s.length) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}
