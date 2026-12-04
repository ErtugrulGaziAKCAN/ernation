// The restore side of the fake backup door (Plan 9 Task 6): FakeTarget plus the `/restore/*` routes, the room
// reset and `files/missing` over node:sqlite, with the rules of worker/src/backup/restore.ts that the tool
// depends on: open needs an empty target (here: no pages) and resumes, rows never replace a row, big cells
// arrive as `{$big}` placeholders and hex pieces, a file's bytes go only where a row exists and its bytes do
// not, a room's state only into an empty room, close drops staged rows and gives the change log a new epoch.
import { randomUUID } from 'node:crypto';
import { DERIVED, type Cell } from '@ernation/shared/backup';
import { FAKE_KEY, FakeTarget } from './fake-target';

const q = (n: string) => `"${n.replace(/"/g, '""')}"`;

export class FakeRestoreDoor extends FakeTarget {
  /** false: the restore routes answer 404 `not_found` (RESTORE_MODE off). */
  restoreMode = true;
  opened = false;
  /** The close batch ran (the real door keeps `_restore_state` until the steps after it finish). */
  closed = false;
  /** The night's manifest id the open restore recorded. */
  manifest: string | undefined;
  /** true: `close` fails (500) after its batch, as the real door does when a later step fails. */
  failCloseAfterBatch = false;
  /** Every `restore/rows` body sent: its table and the rows' first cells (ids), in order. */
  readonly sent: { table: string; rows: Cell[][] }[] = [];
  readonly closeCalls: boolean[] = [];
  /** Rooms the reset loop has to walk: each call resets 1 and moves the cursor. */
  resetSteps = 3;
  readonly resetCursors: (string | undefined)[] = [];
  /** The reset call (1-based) that fails with a 400. */
  failResetAt = 0;
  readonly putFiles: string[] = [];
  readonly putRooms: string[] = [];
  private cellPieces = new Map<string, Map<number, Buffer>>();
  private resetCalls = 0;

  constructor() {
    super();
    const base = this.fetch;
    Object.defineProperty(this, 'fetch', {
      value: (async (input: string | URL | { url: string }, init?: RequestInit) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        const path = url.pathname.replace(/^\/api\/backup/, '');
        const method = init?.method ?? 'GET';
        const parts = path.split('/').slice(1).map(decodeURIComponent);
        const mine = path.startsWith('/restore/') || path.startsWith('/files/orphans') || (method === 'POST' && (path === '/rooms/reset' || path === '/files/missing'));
        // An empty file has no chunks by nature: the real door answers 200 with no body.
        if (method === 'GET' && parts[0] === 'files' && parts.length === 2 && parts[1] !== 'orphans' && !this.files.has(parts[1]!) && this.db.prepare('SELECT 1 AS x FROM files WHERE id = ? AND size = 0').get(parts[1]!)) return new Response(new Uint8Array(0));
        if (!mine) return base(input as never, init);
        this.asked.push(path + url.search);
        if (new Headers(init?.headers).get('authorization') !== `Bearer ${FAKE_KEY}`) return json({ code: 'backup_key_invalid' }, 401);
        return this.handle(method, parts, url, init);
      }) satisfies typeof fetch,
    });
  }

  private handle(method: string, parts: string[], url: URL, init?: RequestInit): Response {
    const body = init?.body;
    if (parts[0] === 'rooms' && parts[1] === 'reset') {
      this.resetCalls++;
      const cursor = (JSON.parse(String(body)) as { cursor?: string }).cursor;
      this.resetCursors.push(cursor);
      if (this.failResetAt === this.resetCalls) return json({ code: 'invalid_request' }, 400);
      const n = cursor === undefined || cursor === '' ? 1 : Number(cursor.slice(1)) + 1;
      return json(n >= this.resetSteps ? { done: true, cursor: null, reset: 1 } : { done: false, cursor: `p${n}`, reset: 1 });
    }
    if (parts[0] === 'files' && parts[1] === 'orphans') return json({ ids: [], next: null });
    if (parts[0] === 'files' && parts[1] === 'missing') {
      const ids = JSON.parse(String(body)) as string[];
      const rows = this.db.prepare('SELECT id FROM files WHERE size > 0').all() as { id: string }[];
      const have = new Set(rows.map((r) => r.id));
      return json({ missing: ids.filter((id) => have.has(id) && !this.files.has(id)).sort() });
    }
    if (!this.restoreMode) return json({ code: 'not_found' }, 404);
    const route = parts[1];
    if (route === 'open') {
      const manifest = (JSON.parse(String(body)) as { manifest?: string }).manifest;
      if (!this.opened) {
        if ((this.db.prepare('SELECT COUNT(*) AS n FROM pages').get() as { n: number }).n > 0) return json({ code: 'restore_target_not_empty' }, 409);
        this.opened = true;
        this.closed = false;
        this.manifest = manifest;
      } else if (manifest !== undefined) {
        if (this.manifest !== undefined && this.manifest !== manifest) return json({ code: 'restore_manifest_mismatch' }, 409);
        this.manifest ??= manifest;
      }
      return json({ schema_version: this.migrations.at(-1) ?? '', migrations: [...this.migrations], closed: this.closed });
    }
    if (route === 'fts') {
      const pages = (this.db.prepare('SELECT COUNT(*) AS n FROM pages').get() as { n: number }).n;
      return json({ pages, indexed: this.closed ? pages : 0, integrity: 'ok' });
    }
    if (route === 'files' && method === 'PUT') {
      const id = parts[2]!;
      const page = url.searchParams.get('page') ?? '';
      const size = Number(url.searchParams.get('size'));
      const row = this.db.prepare('SELECT 1 AS x FROM files WHERE id = ? AND page_id = ? AND size = ?').get(id, page, size);
      if (!row || page === '') return json({ code: 'file_not_found' }, 404);
      if (size === 0 || this.files.has(id)) return json({ code: 'file_exists' }, 409);
      this.files.set(id, new Uint8Array(body as Uint8Array));
      this.putFiles.push(id);
      return json({ ok: true });
    }
    if (route === 'rooms' && method === 'PUT') {
      const id = parts[2]!;
      if (this.rooms.get(id)?.state) return json({ code: 'room_not_empty' }, 409);
      this.rooms.set(id, { page_id: id, since: 0, reason: 'retrying', state: new Uint8Array(body as Uint8Array) });
      this.putRooms.push(id);
      return json({ ok: true });
    }
    if (!this.opened) return json({ code: 'restore_not_open' }, 409);
    if ((route === 'rows' || route === 'cell') && this.closed) return json({ code: 'restore_not_open' }, 409);
    if (route === 'rows') return this.rowsIn(parts[2]!, String(body));
    if (route === 'cell') return this.cellIn(parts[2]!, parts[3]!, url, String(body));
    if (route === 'close') {
      const reset = (JSON.parse(String(body)) as { reset_rooms?: boolean }).reset_rooms === true;
      this.closeCalls.push(reset);
      if (!this.closed) {
        this.epoch = randomUUID();
        this.db.prepare('DELETE FROM files WHERE page_id IS NULL').run();
        this.closed = true;
      }
      if (this.failCloseAfterBatch) return json({ code: 'internal_error' }, 500);
      this.opened = false;
      return json({ fts: 'ok' });
    }
    return json({ code: 'not_found' }, 404);
  }

  private rowsIn(name: string, text: string): Response {
    if (!text.startsWith('[')) return json({ code: 'invalid_request' }, 400);
    const t = this.describe(name);
    const rows = JSON.parse(text) as Cell[][];
    this.sent.push({ table: name, rows });
    const cols = t.key ? t.columns : ['rowid', ...t.columns];
    let inserted = 0;
    // One window is one batch with foreign keys deferred to its end, as the real door: a window naming a parent the
    // target lacks is refused whole (409 restore_order).
    this.db.exec('BEGIN');
    this.db.exec('PRAGMA defer_foreign_keys = ON');
    try {
      inserted = this.insertWindow(name, cols, rows);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      if (String(e).includes('FOREIGN KEY')) return json({ code: 'restore_order' }, 409);
      throw e;
    }
    return json({ inserted, rows_written: inserted * 2 });
  }

  private insertWindow(name: string, cols: string[], rows: Cell[][]): number {
    let inserted = 0;
    for (const row of rows) {
      const values = row.map((c) => {
        if (c === null || typeof c !== 'object') return c;
        if ('$b' in c) return Buffer.from(c.$b, 'hex');
        return c.t === 't' ? '' : Buffer.alloc(0);
      });
      if (name === 'meta') {
        const key = String(values[0]);
        if (DERIVED.metaKeys.includes(key)) continue;
        this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, values[1] as string);
        inserted++;
        continue;
      }
      inserted += Number(this.db.prepare(`INSERT OR IGNORE INTO ${q(name)} (${cols.map(q).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...(values as never[])).changes);
    }
    return inserted;
  }

  private cellIn(table: string, column: string, url: URL, hex: string): Response {
    const t = this.describe(table);
    const key = JSON.parse(url.searchParams.get('key')!) as number | (string | number)[];
    const id = `${table}/${column}/${JSON.stringify(key)}`;
    const pieces = this.cellPieces.get(id) ?? new Map<number, Buffer>();
    pieces.set(Number(url.searchParams.get('offset')), Buffer.from(hex.trim(), 'hex'));
    this.cellPieces.set(id, pieces);
    if (url.searchParams.get('last') === '1') {
      const joined = Buffer.concat([...pieces.entries()].sort((a, b) => a[0] - b[0]).map((p) => p[1]));
      const cols = t.key ?? ['rowid'];
      const values = Array.isArray(key) ? key : [key];
      const where = cols.map((c) => `${c === 'rowid' ? 'rowid' : q(c)} = ?`).join(' AND ');
      const was = (this.db.prepare(`SELECT typeof(${q(column)}) AS ty FROM ${q(table)} WHERE ${where}`).get(...values) as { ty: string } | undefined)?.ty;
      if (!was) return json({ code: 'file_not_found' }, 404);
      this.db.prepare(`UPDATE ${q(table)} SET ${q(column)} = ? WHERE ${where}`).run(was === 'text' ? joined.toString('utf8') : joined, ...values);
      this.cellPieces.delete(id);
    }
    return json({ ok: true });
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}
