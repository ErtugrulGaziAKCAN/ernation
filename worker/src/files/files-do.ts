import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../env';
import { partStream, type PartBody } from './multipart';

/** The chunk size: one SQLite row per MB (a DO row holds at most 2 MB). */
export const CHUNK_BYTES = 1024 * 1024;

export type PutResult = { ok: true; chunks: number; bytes: number } | { ok: false; reason: 'length_mismatch' | 'stream_error' | 'storage_full' };

/**
 * SQLite's "database or disk is full": the object reached its storage limit (1 GB a SQLite DO on
 * the Workers Free plan, 10 GB on Paid). Matched by text, the only thing an RPC error keeps.
 */
export function isStorageFull(e: unknown): boolean {
  const text = e instanceof Error ? `${e.name} ${e.message}` : String(e);
  return /SQLITE_FULL|database or disk is full|maximum (DB|database) size|storage (limit|quota)/i.test(text);
}

/**
 * Images and attachments (spec §2: no R2; DO SQLite storage, 1 GB an object and 5 GB an account
 * on the Free plan): one shard of the workspace's files (`filesStub`; files/routes.ts picks the
 * shard). Bytes only: the `files` row, its shard, the page and the quota are D1's. A file is rows
 * `chunks(file_id, i)` of `CHUNK_BYTES`, the last one shorter; an empty file is one empty chunk.
 * `page_id` lets a trash purge drop a page's files.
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
   * caller rolls back the same way and the runtime logs no rejected call. A full object
   * (SQLITE_FULL) deletes it too (`storage_full`). `upTo`: `size` is only the most the body may
   * hold (a multipart part whose envelope's last line break is optional: /v1/file_uploads); a shorter
   * body is kept and `bytes` says how long it was. `part`: `body` is a whole multipart request body
   * whose file starts after `part.skip` bytes (`filePart`); the end of the part is found here, in
   * the object's CPU budget, never in the Worker's (P8-R112). A malformed end is a `stream_error`.
   */
  async put(
    fileId: string,
    pageId: string,
    body: ReadableStream<Uint8Array>,
    size: number,
    opts: { upTo?: boolean; part?: Omit<PartBody, 'stream'> } = {},
  ): Promise<PutResult> {
    const lengthOf = (i: number) => Math.max(0, Math.min(CHUNK_BYTES, size - i * CHUNK_BYTES));
    const reader = (opts.part ? partStream({ ...opts.part, stream: body }) : body).getReader();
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
            this.writeChunk(fileId, pageId, i, buf.buffer);
            i++;
            buf = new Uint8Array(lengthOf(i));
            fill = 0;
          }
        }
      }
    } catch (e) {
      await reader.cancel().catch(() => {});
      this.drop(fileId);
      return { ok: false, reason: isStorageFull(e) ? 'storage_full' : 'stream_error' };
    }
    if (total !== size && !(opts.upTo && total < size)) {
      this.drop(fileId);
      return { ok: false, reason: 'length_mismatch' };
    }
    if (total < size && fill > 0) {
      // A shorter body (`upTo`): its last, partly filled chunk.
      try {
        this.writeChunk(fileId, pageId, i, buf.slice(0, fill).buffer);
      } catch (e) {
        this.drop(fileId);
        if (!isStorageFull(e)) throw e;
        return { ok: false, reason: 'storage_full' };
      }
      i++;
    }
    if (total === 0) {
      try {
        this.writeChunk(fileId, pageId, 0, new ArrayBuffer(0));
      } catch (e) {
        if (!isStorageFull(e)) throw e;
        return { ok: false, reason: 'storage_full' };
      }
      i = 1;
    }
    return { ok: true, chunks: i, bytes: total };
  }

  /** One chunk row (a method of its own, so a test can stand in for a full object). */
  private writeChunk(fileId: string, pageId: string, i: number, data: ArrayBuffer): void {
    this.ctx.storage.sql.exec('INSERT INTO chunks (file_id, page_id, i, data) VALUES (?, ?, ?, ?)', fileId, pageId, i, data);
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
   * another page in the same shard: POST /api/files/copy). One statement; the number of chunks
   * copied (0 when the file has none), or `storage_full` when the object is full (nothing kept).
   */
  async copy(fromFileId: string, toFileId: string, toPageId: string): Promise<number | 'storage_full'> {
    try {
      return this.ctx.storage.sql.exec(
        'INSERT INTO chunks (file_id, page_id, i, data) SELECT ?, ?, i, data FROM chunks WHERE file_id = ? ORDER BY i RETURNING i',
        toFileId,
        toPageId,
        fromFileId,
      ).toArray().length;
    } catch (e) {
      if (!isStorageFull(e)) throw e;
      this.drop(toFileId);
      return 'storage_full';
    }
  }

  /**
   * Copies several files within this shard (a duplicate's files, P4-R12): each `from` file's chunks
   * as file `to` of page `page`, all in one transaction. The bytes copied, or `storage_full` when
   * the object is full (nothing of this call is kept).
   */
  async copyMany(pairs: { from: string; to: string; page: string }[]): Promise<number | 'storage_full'> {
    const sql = this.ctx.storage.sql;
    try {
      return this.ctx.storage.transactionSync(() => {
        let bytes = 0;
        for (const p of pairs) {
          for (const r of sql.exec<{ n: number }>(
            'INSERT INTO chunks (file_id, page_id, i, data) SELECT ?, ?, i, data FROM chunks WHERE file_id = ? ORDER BY i RETURNING length(data) AS n',
            p.to,
            p.page,
            p.from,
          )) bytes += r.n;
        }
        return bytes;
      });
    } catch (e) {
      if (!isStorageFull(e)) throw e;
      for (const p of pairs) this.drop(p.to);
      return 'storage_full';
    }
  }

  /**
   * Gives these files' chunks to page `toPageId` (staged uploads attached to a page, or put back
   * under their upload when the write that attached them was refused: `/v1/file_uploads`, Plan 7
   * Task 7), so a purge of that page deletes them. The bytes stay where they are; the number of
   * chunks retagged.
   */
  async retag(fileIds: string[], toPageId: string): Promise<number> {
    if (fileIds.length === 0) return 0;
    return this.ctx.storage.sql.exec('UPDATE chunks SET page_id = ? WHERE file_id IN (SELECT value FROM json_each(?)) RETURNING i', toPageId, JSON.stringify(fileIds)).toArray().length;
  }

  /**
   * The ids of the files this shard holds chunks of, after `after` in id order, at most `limit`
   * (Plan 8 Task 12: the owner's chunk reconcile after a D1 restore). Reads the chunk key index.
   */
  async listFiles(after: string, limit: number): Promise<string[]> {
    return this.ctx.storage.sql
      .exec<{ file_id: string }>('SELECT DISTINCT file_id FROM chunks WHERE file_id > ? ORDER BY file_id LIMIT ?', after, Math.max(1, Math.min(limit, 1000)))
      .toArray()
      .map((r) => r.file_id);
  }

  /**
   * Which of these files have their first chunk here (Plan 9 Task 2: the backup's `files/missing`: a `files`
   * row whose chunks are gone has none). One indexed read per id, at most 1,000 ids.
   */
  async has(fileIds: string[]): Promise<string[]> {
    return this.ctx.storage.sql
      .exec<{ file_id: string }>('SELECT file_id FROM chunks WHERE i = 0 AND file_id IN (SELECT value FROM json_each(?))', JSON.stringify(fileIds.slice(0, 1000)))
      .toArray()
      .map((r) => r.file_id);
  }

  /** Deletes the chunks of these files (expired staged uploads: the daily cron); the number of chunks deleted. */
  async deleteFiles(fileIds: string[]): Promise<number> {
    if (fileIds.length === 0) return 0;
    return this.ctx.storage.sql.exec('DELETE FROM chunks WHERE file_id IN (SELECT value FROM json_each(?)) RETURNING i', JSON.stringify(fileIds)).toArray().length;
  }

  /** Deletes one file's chunks (a failed or abandoned upload). */
  async deleteFile(fileId: string): Promise<void> {
    this.drop(fileId);
  }

  private drop(fileId: string): void {
    try {
      this.ctx.storage.sql.exec('DELETE FROM chunks WHERE file_id = ?', fileId);
    } catch (e) {
      // A delete in a full database can fail too; the chunks are then orphans the page purge removes.
      console.error('FILES_DROP_FAILED', fileId, e instanceof Error ? e.name : typeof e);
    }
  }
}

/**
 * A shard of the workspace's files: shard 0 is the original single object (`idFromName('files')`),
 * so files stored before sharding (migration 0016) are found where they always were.
 */
export function filesStub(env: Env, shard = 0): DurableObjectStub<Files> {
  return env.FILES.get(env.FILES.idFromName(shard === 0 ? 'files' : `files-${shard}`));
}
