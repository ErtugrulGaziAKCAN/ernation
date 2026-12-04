// The Worker's backup door (`/api/backup/*`) as seen from the backup tool: one method per route. A 5xx
// answer or a network failure is retried 3 times (after 2, 4 and 8 s), then the run fails with
// `target_unavailable`. The backup key is sent only as the bearer and never logged.
import { execFile } from 'node:child_process';
import type { Cell, Cursor, Reference, TableKind } from '@ernation/shared/backup';

export type CatalogTable = {
  name: string;
  kind: TableKind;
  columns: string[];
  /** The INTEGER PRIMARY KEY column, when the table has one. */
  alias: string | null;
  /** The paging key; null = rowid (each row then starts with its rowid). */
  key: string[] | null;
  without_rowid: boolean;
  foreign: string[];
  /** Its foreign keys column by column (P9-R85); a door before them lists none. */
  references?: Reference[];
};

export type Catalog = {
  at: number;
  epoch: string;
  schema_version: string;
  migrations: string[];
  tables: CatalogTable[];
  next: string | null;
  /** An open restore on this Worker (P9-R86): the nightly skips. Absent from a door before it. */
  restoring?: { manifest: string | null } | null;
};

export type RowsAnswer = { rows: Cell[][]; next: Cursor | null };
/** `[id, bytes, at]` of each live item of a segment table, in id order. */
export type IdsAnswer = { ids: [id: string, bytes: number, at: number][]; next: Cursor | null };
export type LaggingRoom = { page_id: string; since: number; reason: 'too_large' | 'unreadable' | 'retrying' };
/**
 * Task 3's `POST /api/backup/report` body: the night's set, the bytes of every asset its manifest names
 * (the manifest included) and its file count; or the failure's code (`[a-z_]`, ≤ 40 characters).
 */
export type BackupReport =
  | { kind: 'nightly'; ok: true; started_at: number; finished_at: number; manifest: string; bytes: number; files: number }
  | { kind: 'nightly'; ok: false; started_at: number; finished_at: number; code: string }
  /** A restore drill's result (`restore`, `check`, Plan 9 Task 6). */
  | { kind: 'drill'; ok: boolean; started_at: number; finished_at: number; manifest?: string; code?: string };

/** A report code: Task 3 takes `[a-z_]{1,40}` only. */
export const REPORT_CODE = /^[a-z_]{1,40}$/;
/** The 404 code of a file or room gone since it was listed (Task 2); any other 404 fails the run. */
export const PURGED_CODE = 'file_not_found';

export class TargetError extends Error {
  readonly code: string;
  readonly status: number | undefined;
  constructor(code: string, status?: number) {
    super(code);
    this.name = 'TargetError';
    this.code = code;
    this.status = status;
  }
}

type FetchFn = typeof fetch;
export type TargetOptions = { sleep?: (ms: number) => Promise<void> };

const RETRY_DELAYS_MS = [2_000, 4_000, 8_000];

export class Target {
  /** Requests sent, retries included (the manifest's `stats.requests`). */
  requests = 0;
  readonly origin: string;
  readonly #key: string;
  readonly #fetch: FetchFn;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(origin: string, key: string, fetchFn: FetchFn = globalThis.fetch, options: TargetOptions = {}) {
    this.origin = origin.replace(/\/+$/, '');
    this.#key = key;
    this.#fetch = fetchFn;
    this.#sleep = options.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
  }

  /** `GET /catalog`, following `next` (`?after=<table>`) until it is null. */
  async catalog(): Promise<Catalog> {
    let answer = await this.#json<Catalog>('/catalog');
    const tables = [...answer.tables];
    while (answer.next !== null) {
      answer = await this.#json<Catalog>(`/catalog?after=${encodeURIComponent(answer.next)}`);
      tables.push(...answer.tables);
    }
    return { ...answer, tables, next: null };
  }

  rows(table: string, after?: Cursor): Promise<RowsAnswer> {
    return this.#json<RowsAnswer>(`/rows/${encodeURIComponent(table)}${afterQuery(after)}`);
  }

  ids(table: string, after?: Cursor): Promise<IdsAnswer> {
    return this.#json<IdsAnswer>(`/ids/${encodeURIComponent(table)}${afterQuery(after)}`);
  }

  rowsById(table: string, ids: string[]): Promise<RowsAnswer> {
    return this.#json<RowsAnswer>(`/rows/${encodeURIComponent(table)}/by-id`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(ids),
    });
  }

  /** One piece (≤ PIECE_BYTES source bytes) of a big cell, from `offset`, and the cell's total size. */
  async cell(table: string, column: string, key: Cursor, offset: number): Promise<{ bytes: Buffer; total: number }> {
    const path = `/cell/${encodeURIComponent(table)}/${encodeURIComponent(column)}?key=${encodeURIComponent(JSON.stringify(key))}&offset=${offset}`;
    const res = (await this.#send(path))!;
    const total = Number(res.headers.get('x-total-bytes'));
    const hex = (await res.text()).trim();
    if (!Number.isSafeInteger(total) || total < 0 || !/^(?:[0-9a-fA-F]{2})*$/.test(hex)) throw new TargetError('target_answer_invalid');
    return { bytes: Buffer.from(hex, 'hex'), total };
  }

  /** A stored file's bytes as a stream; null when the door answers 404 `file_not_found` (purged since the files table was read). */
  async file(id: string): Promise<Response | null> {
    return this.#send(`/files/${encodeURIComponent(id)}`, {}, true);
  }

  /** Rooms whose D1 copy lags their Durable Object (too large, unreadable or still retrying). */
  async rooms(): Promise<LaggingRoom[]> {
    return (await this.#json<{ rooms: LaggingRoom[] }>('/rooms')).rooms;
  }

  /** A lagging room's whole state; null when the door answers 404 `file_not_found` (gone since the list). */
  async roomState(pageId: string): Promise<Buffer | null> {
    const res = await this.#send(`/rooms/${encodeURIComponent(pageId)}/state`, {}, true);
    return res ? Buffer.from(await res.arrayBuffer()) : null;
  }

  // Restore (Plan 9 Task 6): the door's `/restore/*` routes, which exist only while RESTORE_MODE is on, and
  // the live-workspace helpers a restore and a heal share.

  /**
   * `POST /restore/open`: the target's migrations; resumes an open restore of the same night (another night's
   * manifest id is refused, 409 `restore_manifest_mismatch`). `closed`: the close batch already ran.
   */
  restoreOpen(manifest: string): Promise<{ schema_version: string; migrations: string[]; closed: boolean }> {
    return this.#json('/restore/open', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ manifest }) });
  }

  /** `POST /restore/rows/:table`: one body (a JSON array of rows, ≤ RESTORE_BODY_BYTES). */
  restoreRows(table: string, body: string): Promise<{ inserted: number; rows_written: number }> {
    return this.#json(`/restore/rows/${encodeURIComponent(table)}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  }

  /** `POST /restore/cell/...`: one hex piece of a big cell, from `offset` source bytes; `last` joins them. */
  async restoreCell(table: string, column: string, key: Cursor, offset: number, hex: string, last: boolean): Promise<void> {
    const path = `/restore/cell/${encodeURIComponent(table)}/${encodeURIComponent(column)}?key=${encodeURIComponent(JSON.stringify(key))}&offset=${offset}${last ? '&last=1' : ''}`;
    await (await this.#send(path, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: hex }))!.body?.cancel();
  }

  /** `PUT /restore/files/:id`: a file's bytes into the shard its row names; false when its bytes are already there (409 `file_exists`). */
  async putFile(id: string, page: string, size: number, bytes: Uint8Array): Promise<boolean> {
    try {
      await (await this.#send(`/restore/files/${encodeURIComponent(id)}?page=${encodeURIComponent(page)}&size=${size}`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: bytes }))!.body?.cancel();
      return true;
    } catch (e) {
      if (e instanceof TargetError && e.code === 'file_exists') return false;
      throw e;
    }
  }

  /** `PUT /restore/rooms/:id/state`: a room's whole state into an empty room. */
  async putRoomState(pageId: string, bytes: Uint8Array): Promise<void> {
    await (await this.#send(`/restore/rooms/${encodeURIComponent(pageId)}/state?size=${bytes.byteLength}`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: bytes }))!.body?.cancel();
  }

  /** `GET /restore/fts`. */
  restoreFts(): Promise<{ pages: number; indexed: number; integrity: 'ok' | 'failed' }> {
    return this.#json('/restore/fts');
  }

  /** `POST /restore/close`. */
  restoreClose(resetRooms: boolean): Promise<{ fts: 'ok' | 'failed' }> {
    return this.#json('/restore/close', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reset_rooms: resetRooms }) });
  }

  /** `POST /rooms/reset`: one step of the room reset; `cursor` undefined is the first call. */
  resetRooms(cursor?: string): Promise<{ done: boolean; cursor: string | null; reset: number }> {
    return this.#json('/rooms/reset', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(cursor === undefined ? {} : { cursor }) });
  }

  /** `POST /files/missing`: of `ids`, those with a row of size > 0 and no chunks. */
  async filesMissing(ids: string[]): Promise<string[]> {
    return (await this.#json<{ missing: string[] }>('/files/missing', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(ids) })).missing;
  }

  /** `GET /files/orphans`: one slice of file ids that have chunks and no row. */
  filesOrphans(after?: [number, string]): Promise<{ ids: string[]; next: [number, string] | null }> {
    return this.#json(`/files/orphans${after === undefined ? '' : `?after=${encodeURIComponent(JSON.stringify(after))}`}`);
  }

  async report(report: BackupReport): Promise<void> {
    const res = (await this.#send('/report', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(report),
    }))!;
    await res.body?.cancel();
  }

  async #json<T>(path: string, init: RequestInit = {}): Promise<T> {
    const res = (await this.#send(path, init))!;
    try {
      return (await res.json()) as T;
    } catch {
      throw new TargetError('target_answer_invalid', res.status);
    }
  }

  /**
   * Sends one request with retries; a 404 `file_not_found` gives null when `allowPurged` (any other 404,
   * such as a route this door does not have, fails). Never puts the key in an error.
   */
  async #send(path: string, init: RequestInit = {}, allowPurged = false): Promise<Response | null> {
    const url = `${this.origin}/api/backup${path}`;
    const headers = { ...(init.headers as Record<string, string> | undefined), authorization: `Bearer ${this.#key}` };
    for (let attempt = 0; ; attempt++) {
      let res: Response | null = null;
      this.requests++;
      try {
        res = await this.#fetch(url, { ...init, headers });
      } catch {
        res = null;
      }
      if (res && res.status < 500) {
        if (res.ok) return res;
        const code = await errorCode(res);
        if (res.status === 404 && allowPurged && code === PURGED_CODE) return null;
        throw new TargetError(code, res.status);
      }
      await res?.body?.cancel();
      const delay = RETRY_DELAYS_MS[attempt];
      if (delay === undefined) throw new TargetError('target_unavailable', res?.status);
      await this.#sleep(delay);
    }
  }
}

function afterQuery(after: Cursor | undefined): string {
  return after === undefined ? '' : `?after=${encodeURIComponent(JSON.stringify(after))}`;
}

/** The door's error code when it is a report code; otherwise `target_refused`. */
async function errorCode(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { code?: unknown };
    if (typeof body.code === 'string' && REPORT_CODE.test(body.code)) return body.code;
  } catch {
    // not a JSON error body
  }
  return 'target_refused';
}

/**
 * The backup key: `ERNATION_BACKUP_KEY`, else the macOS Keychain item `ernation-backup-key`. Null when
 * neither has it. The value is never logged or put in an error.
 */
export async function loadBackupKey(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const fromEnv = env.ERNATION_BACKUP_KEY?.trim();
  if (fromEnv) return fromEnv;
  if (process.platform !== 'darwin') return null;
  return new Promise((resolve) => {
    execFile('security', ['find-generic-password', '-s', 'ernation-backup-key', '-w'], (err, stdout) => {
      const key = err ? '' : String(stdout).trim();
      resolve(key || null);
    });
  });
}
