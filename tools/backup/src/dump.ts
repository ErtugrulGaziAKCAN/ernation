// Reading D1 through the backup door into NDJSON: one JSON array per row, in paging-key order, with every
// `{$big}` cell resolved to its full value through PIECE_BYTES pieces (text as a string, a blob as
// `{"$b": hex}`). The SHA-256 of that NDJSON is the table's `plain_sha256`. No cell value is ever logged.
import { createHash, type Hash } from 'node:crypto';
import { open, type FileHandle } from 'node:fs/promises';
import { BY_ID_MAX, type Cell, type Cursor } from '@ernation/shared/backup';
import { TargetError, type CatalogTable, type Target } from './target';

/** The by-id body limit of the door (≤ 500 ids, ≤ 40,000 bytes). */
const BY_ID_BODY_BYTES = 40_000;

/** Index of `column` in a row of `table` (a rowid-keyed row starts with its rowid). */
export function cellIndex(table: CatalogTable, column: string): number {
  const i = table.columns.indexOf(column);
  if (i < 0) throw new TargetError('target_answer_invalid');
  return i + (table.key ? 0 : 1);
}

/** The paging key of a row: its rowid or INTEGER PRIMARY KEY as a number, else its key columns' values. */
export function keyOf(table: CatalogTable, row: Cell[]): Cursor {
  if (!table.key) return row[0] as number;
  if (table.key.length === 1 && table.key[0] === table.alias) return row[cellIndex(table, table.alias)] as number;
  return table.key.map((k) => row[cellIndex(table, k)] as string | number);
}

/** Replaces every `{$big}` cell of `row` with its full value, read in pieces. */
export async function resolveRow(target: Target, table: CatalogTable, row: Cell[]): Promise<Cell[]> {
  const offset = table.key ? 0 : 1;
  let key: Cursor | null = null;
  const out = row.slice();
  for (let i = 0; i < row.length; i++) {
    const cell = row[i];
    if (cell === null || typeof cell !== 'object' || !('$big' in cell)) continue;
    key ??= keyOf(table, row);
    const column = table.columns[i - offset];
    if (column === undefined) throw new TargetError('target_answer_invalid');
    const bytes = await readCell(target, table.name, column, key, cell.$big);
    // Blob hex in uppercase, as the door sends a small blob: a value's NDJSON is the same either way.
    out[i] = cell.t === 't' ? utf8(bytes) : { $b: bytes.toString('hex').toUpperCase() };
  }
  return out;
}

/**
 * A big cell's bytes, read in pieces (separate requests: there is no snapshot across them). A cell
 * rewritten meanwhile shows as a changed size, a changed first piece (read again at the end when there
 * were several) or, for text, bytes that are not UTF-8: all `cell_changed`. An edit of the same size
 * that leaves the first piece alone and stays valid UTF-8 is not seen; the next night reads it again.
 */
async function readCell(target: Target, table: string, column: string, key: Cursor, size: number): Promise<Buffer> {
  const pieces: Buffer[] = [];
  let read = 0;
  while (read < size) {
    const piece = await target.cell(table, column, key, read);
    if (piece.total !== size || piece.bytes.length === 0) throw new TargetError('cell_changed');
    pieces.push(piece.bytes);
    read += piece.bytes.length;
  }
  if (read !== size) throw new TargetError('cell_changed');
  if (pieces.length > 1) {
    const again = await target.cell(table, column, key, 0);
    if (again.total !== size || !again.bytes.equals(pieces[0]!)) throw new TargetError('cell_changed');
  }
  return Buffer.concat(pieces, size);
}

const UTF8 = new TextDecoder('utf-8', { fatal: true });

function utf8(bytes: Buffer): string {
  try {
    return UTF8.decode(bytes);
  } catch {
    throw new TargetError('cell_changed');
  }
}

/** An NDJSON file being written: counts rows and bytes and hashes every line. */
export class NdjsonWriter {
  rows = 0;
  bytes = 0;
  readonly path: string;
  readonly #hash: Hash = createHash('sha256');
  #file: FileHandle | null = null;

  constructor(path: string) {
    this.path = path;
  }

  async write(lines: unknown[]): Promise<void> {
    if (lines.length === 0 && this.#file) return;
    this.#file ??= await open(this.path, 'w');
    if (lines.length === 0) return;
    const text = lines.map((l) => `${JSON.stringify(l)}\n`).join('');
    const buf = Buffer.from(text, 'utf8');
    this.#hash.update(buf);
    await this.#file.write(buf);
    this.rows += lines.length;
    this.bytes += buf.length;
  }

  /** Closes the file (creating it empty when nothing was written) and returns the hash of its bytes. */
  async close(): Promise<{ rows: number; bytes: number; sha256: string }> {
    await this.write([]);
    await this.#file?.close();
    this.#file = null;
    return { rows: this.rows, bytes: this.bytes, sha256: this.#hash.digest('hex') };
  }
}

/**
 * Writes every row of `table` after `after` (all rows when undefined) to `out`, resolved. `onRow` sees each
 * resolved row; returns the first and last rows' paging keys (null when no row came).
 */
export async function dumpRows(
  target: Target,
  table: CatalogTable,
  out: NdjsonWriter,
  options: { after?: Cursor; onRow?: (row: Cell[]) => void } = {},
): Promise<{ first: Cursor | null; last: Cursor | null }> {
  let after = options.after;
  let first: Cursor | null = null;
  let last: Cursor | null = null;
  for (;;) {
    const answer = await target.rows(table.name, after);
    const lines: Cell[][] = [];
    for (const row of answer.rows) {
      const resolved = await resolveRow(target, table, row);
      options.onRow?.(resolved);
      lines.push(resolved);
      last = keyOf(table, row);
      first ??= last;
    }
    await out.write(lines);
    if (answer.next === null) return { first, last };
    if (answer.rows.length === 0) throw new TargetError('target_answer_invalid');
    after = answer.next;
  }
}

/** Writes a full table to `file`; returns its row count and `plain_sha256`. */
export async function dumpTable(
  target: Target,
  table: CatalogTable,
  file: string,
  onRow?: (row: Cell[]) => void,
): Promise<{ rows: number; plain_sha256: string }> {
  const out = new NdjsonWriter(file);
  await dumpRows(target, table, out, { onRow });
  const { rows, sha256 } = await out.close();
  return { rows, plain_sha256: sha256 };
}

export type IdItem = [id: string, bytes: number, at: number];

/** Writes a segment table's live ids to `file` (`[id, bytes, at]` per line, id order) and returns them. */
export async function dumpIds(target: Target, table: CatalogTable, file: string): Promise<{ items: IdItem[]; sha256: string }> {
  const out = new NdjsonWriter(file);
  const items: IdItem[] = [];
  let after: Cursor | undefined;
  for (;;) {
    const answer = await target.ids(table.name, after);
    await out.write(answer.ids);
    items.push(...answer.ids);
    if (answer.next === null) break;
    if (answer.ids.length === 0) throw new TargetError('target_answer_invalid');
    after = answer.next;
  }
  const { sha256 } = await out.close();
  return { items, sha256 };
}

/**
 * Reads the rows of `ids` (sorted by the caller) by id, in batches the door accepts, resolved; `onRow` gets
 * each row in the door's order. Ids the door no longer has (deleted since `ids`) are skipped.
 */
export async function fetchById(target: Target, table: CatalogTable, ids: string[], onRow: (row: Cell[]) => Promise<void>): Promise<void> {
  const idColumn = table.key?.[0];
  if (!idColumn || table.key!.length !== 1) throw new TargetError('target_answer_invalid');
  const idAt = cellIndex(table, idColumn);
  for (const batch of batches(ids)) {
    let pending = batch;
    while (pending.length > 0) {
      const answer = await target.rowsById(table.name, pending);
      const got = new Set<string>();
      for (const row of answer.rows) {
        got.add(String(row[idAt]));
        await onRow(await resolveRow(target, table, row));
      }
      // A window cut the answer short: ask again for the ids it did not bring.
      if (answer.next === null || got.size === 0) break;
      pending = pending.filter((id) => !got.has(id));
    }
  }
}

function* batches(ids: string[]): Generator<string[]> {
  let batch: string[] = [];
  let bytes = 2;
  for (const id of ids) {
    const size = Buffer.byteLength(JSON.stringify(id)) + 1;
    if (batch.length > 0 && (batch.length >= BY_ID_MAX || bytes + size > BY_ID_BODY_BYTES)) {
      yield batch;
      batch = [];
      bytes = 2;
    }
    batch.push(id);
    bytes += size;
  }
  if (batch.length > 0) yield batch;
}
