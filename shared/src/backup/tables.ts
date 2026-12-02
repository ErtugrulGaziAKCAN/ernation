// The backup door's wire types and window constants (Plan 9 Task 1's interface). Task 4 (tools/backup) was
// written in parallel against this interface; Task 1's tables.ts is the full version (classifyTable, DERIVED).

export type TableKind = 'full' | 'append' | 'segment' | 'skip';

/** A cell as the door sends it: a blob as hex, a cell over BIG_CELL_BYTES as its size in source bytes. */
export type Cell = null | number | string | { $b: string } | { $big: number; t: 't' | 'b' };

/** A paging position: a rowid or an INTEGER PRIMARY KEY, or the values of the table's key columns. */
export type Cursor = number | (string | number)[];

export const WINDOW_ROWS = 500;
export const WINDOW_BYTES = 1_500_000;
export const BIG_CELL_BYTES = 400_000;
export const PIECE_BYTES = 500_000;
export const RESTORE_BODY_BYTES = 1_500_000;
export const IDS_PER_ANSWER = 20_000;
export const BY_ID_MAX = 500;
