import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../env';

/** The chunk size: one SQLite row per MB (a DO row holds at most 2 MB). */
export const CHUNK_BYTES = 1024 * 1024;

export type PutResult = { ok: true; chunks: number } | { ok: false; reason: 'length_mismatch' | 'stream_error' };

/**
 * Images and attachments (spec §2: no R2; DO SQLite storage, 5 GB an account), one instance
 * (`filesStub`) for the workspace. Bytes only: the `files` row, the page and the quota are
 * D1's (files/routes.ts). A file is rows `chunks(file_id, i)` of `CHUNK_BYTES`, the last one
 * shorter; an empty file is one empty chunk. `page_id` lets a trash purge drop a page's files.
 */
export class Files extends DurableObject {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env as never);
    // Idempotent, synchronous: runs before any call is delivered.
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS chunks (file_id TEXT, page_id TEXT, i INTEGER, data BLOB, PRIMARY KEY (file_id, i))`);
    ctx.storage.sql.exec('CREATE INDEX IF NOT EXISTS chunks_page ON chunks(page_id)');
  }

  /**
   * Stores `body` as file `fileId` of page `pageId`, a chunk as soon as it is full, so at most
   * one chunk is held in memory. A body longer or shorter than `size` deletes what was written
   * (`length_mismatch`; a longer one is cancelled at the first byte past `size`). A failing
   * stream (the client went away) deletes it too (`stream_error`): a value, not a throw, so the
   * caller rolls back the same way and the runtime logs no rejected call.
   */
  async put(fileId: string, pageId: string, body: ReadableStream<Uint8Array>, size: number): Promise<PutResult> {
    const sql = this.ctx.storage.sql;
    const lengthOf = (i: number) => Math.max(0, Math.min(CHUNK_BYTES, size - i * CHUNK_BYTES));
    const reader = body.getReader();
    let i = 0;
    let buf = new Uint8Array(lengthOf(0));
    let fill = 0;
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (total + value.byteLength > size) {
          await reader.cancel().catch(() => {});
          this.drop(fileId);
          return { ok: false, reason: 'length_mismatch' };
        }
        let off = 0;
        while (off < value.byteLength) {
          const n = Math.min(buf.byteLength - fill, value.byteLength - off);
          buf.set(value.subarray(off, off + n), fill);
          fill += n;
          off += n;
          total += n;
          if (fill === buf.byteLength) {
            sql.exec('INSERT INTO chunks (file_id, page_id, i, data) VALUES (?, ?, ?, ?)', fileId, pageId, i, buf.buffer);
            i++;
            buf = new Uint8Array(lengthOf(i));
            fill = 0;
          }
        }
      }
    } catch {
      await reader.cancel().catch(() => {});
      this.drop(fileId);
      return { ok: false, reason: 'stream_error' };
    }
    if (total !== size) {
      this.drop(fileId);
      return { ok: false, reason: 'length_mismatch' };
    }
    if (size === 0) {
      sql.exec('INSERT INTO chunks (file_id, page_id, i, data) VALUES (?, ?, 0, ?)', fileId, pageId, new ArrayBuffer(0));
      i = 1;
    }
    return { ok: true, chunks: i };
  }

  /**
   * The file's bytes, or bytes `start`..`end` (inclusive; the caller keeps them inside the
   * file), read a chunk at a time as the stream is pulled. Null when the file has no chunks.
   */
  async get(fileId: string, range?: { start: number; end: number }): Promise<ReadableStream<Uint8Array> | null> {
    const sql = this.ctx.storage.sql;
    const start = range?.start ?? 0;
    const end = range?.end ?? Number.MAX_SAFE_INTEGER;
    const read = (i: number) => sql.exec<{ data: ArrayBuffer }>('SELECT data FROM chunks WHERE file_id = ? AND i = ?', fileId, i).toArray()[0]?.data;
    let i = Math.floor(start / CHUNK_BYTES);
    let next = read(i);
    if (next === undefined) return null;
    return new ReadableStream<Uint8Array>({
      pull(ctrl) {
        const data = next ?? read(i);
        next = undefined;
        const at = i * CHUNK_BYTES;
        if (data === undefined || at > end) return ctrl.close();
        const from = Math.max(0, start - at);
        const to = Math.min(data.byteLength, end + 1 - at);
        if (to > from) ctrl.enqueue(new Uint8Array(data, from, to - from));
        i++;
        if (data.byteLength < CHUNK_BYTES || i * CHUNK_BYTES > end) ctrl.close();
      },
    });
  }

  /** Deletes the chunks of every file of these pages (a trash purge); the number of chunks deleted. */
  async deleteForPages(pageIds: string[]): Promise<number> {
    if (pageIds.length === 0) return 0;
    return this.ctx.storage.sql.exec('DELETE FROM chunks WHERE page_id IN (SELECT value FROM json_each(?)) RETURNING i', JSON.stringify(pageIds)).toArray().length;
  }

  /**
   * Copies file `fromFileId`'s chunks as file `toFileId` of page `toPageId` (a file carried to
   * another page: POST /api/files/copy). One statement; the number of chunks copied (0 when the
   * file has none).
   */
  async copy(fromFileId: string, toFileId: string, toPageId: string): Promise<number> {
    return this.ctx.storage.sql.exec(
      'INSERT INTO chunks (file_id, page_id, i, data) SELECT ?, ?, i, data FROM chunks WHERE file_id = ? ORDER BY i RETURNING i',
      toFileId,
      toPageId,
      fromFileId,
    ).toArray().length;
  }

  /** Deletes one file's chunks (a failed or abandoned upload). */
  async deleteFile(fileId: string): Promise<void> {
    this.drop(fileId);
  }

  private drop(fileId: string): void {
    this.ctx.storage.sql.exec('DELETE FROM chunks WHERE file_id = ?', fileId);
  }
}

/** The workspace's one Files object. */
export function filesStub(env: Env): DurableObjectStub<Files> {
  return env.FILES.get(env.FILES.idFromName('files'));
}
