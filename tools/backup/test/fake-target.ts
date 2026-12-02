// A stand-in for the Worker's backup door over node:sqlite: the `/api/backup` contract of Plan 9 Task 1
// (catalog, byte-limited row windows in paging-key order, ids, by-id, cell pieces) plus a files map, a
// lagging-room map and the report sink. Its schema is a small mirror of ErNation's tables.
import { DatabaseSync } from 'node:sqlite';
import { BIG_CELL_BYTES, IDS_PER_ANSWER, PIECE_BYTES, WINDOW_BYTES, WINDOW_ROWS, type Cell, type Cursor, type TableKind } from '@ernation/shared/backup';
import type { Catalog, CatalogTable, LaggingRoom } from '../src/target';

export const FAKE_KEY = 'erb_test-key-for-the-fake-backup-door-0000000';
export const FAKE_ORIGIN = 'https://ernation.test';

const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE pages (rid INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, title TEXT NOT NULL, content_md TEXT, edited_at INTEGER NOT NULL);
CREATE TABLE changes (seq INTEGER PRIMARY KEY AUTOINCREMENT, page_id TEXT NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE history (id TEXT PRIMARY KEY, page_id TEXT NOT NULL, at INTEGER NOT NULL, snapshot BLOB NOT NULL, bytes INTEGER NOT NULL);
CREATE TABLE files (id TEXT PRIMARY KEY, page_id TEXT, name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL);
CREATE TABLE page_links (from_id TEXT NOT NULL, to_id TEXT NOT NULL, PRIMARY KEY (from_id, to_id)) WITHOUT ROWID;
CREATE TABLE notes (body TEXT, data BLOB);
CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL);
INSERT INTO meta (key, value) VALUES ('epoch', 'aaaaaaaa-1111-4111-8111-111111111111'), ('seq', '0');
`;

const KINDS: Record<string, TableKind> = { changes: 'append', history: 'segment', sessions: 'skip', sqlite_sequence: 'skip' };

type Value = null | number | bigint | string | Uint8Array;

export class FakeTarget {
  readonly db = new DatabaseSync(':memory:');
  readonly files = new Map<string, Uint8Array>();
  readonly rooms = new Map<string, LaggingRoom & { state: Uint8Array }>();
  readonly reports: unknown[] = [];
  /** Paths asked, in order (`/catalog`, `/rows/pages?after=…`). */
  readonly asked: string[] = [];
  migrations = ['0001_init.sql', '0002_pages.sql'];
  /** The next this many requests answer 503. */
  failNext = 0;

  constructor() {
    this.db.exec(SCHEMA);
  }

  set epoch(value: string) {
    this.db.prepare("UPDATE meta SET value = ? WHERE key = 'epoch'").run(value);
  }

  get epoch(): string {
    return String((this.db.prepare("SELECT value FROM meta WHERE key = 'epoch'").get() as { value: string }).value);
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const path = url.pathname.replace(/^\/api\/backup/, '');
    this.asked.push(path + url.search);
    if (this.failNext > 0) {
      this.failNext--;
      return json({ error: 'down', code: 'unexpected' }, 503);
    }
    const auth = new Headers(init?.headers).get('authorization');
    if (auth !== `Bearer ${FAKE_KEY}`) return json({ error: 'no', code: 'backup_key_invalid' }, 401);
    const parts = path.split('/').slice(1).map(decodeURIComponent);
    const method = init?.method ?? 'GET';
    try {
      if (method === 'GET' && path === '/catalog') return json(this.catalog());
      if (method === 'GET' && parts[0] === 'rows' && parts.length === 2) return json(this.rows(this.table(parts[1]!), cursorParam(url, 'after')));
      if (method === 'GET' && parts[0] === 'ids' && parts.length === 2) return json(this.ids(this.table(parts[1]!), cursorParam(url, 'after')));
      if (method === 'POST' && parts[0] === 'rows' && parts[2] === 'by-id') return json(this.byId(this.table(parts[1]!), JSON.parse(String(init?.body)) as string[]));
      if (method === 'GET' && parts[0] === 'cell' && parts.length === 3) return this.cell(this.table(parts[1]!), parts[2]!, cursorParam(url, 'key')!, Number(url.searchParams.get('offset')));
      if (method === 'GET' && parts[0] === 'files' && parts.length === 2) {
        const bytes = this.files.get(parts[1]!);
        return bytes ? new Response(bytes) : json({ error: 'no', code: 'not_found' }, 404);
      }
      if (method === 'GET' && path === '/rooms') return json({ rooms: [...this.rooms.values()].map(({ page_id, reason }) => ({ page_id, reason })) });
      if (method === 'GET' && parts[0] === 'rooms' && parts[2] === 'state') {
        const room = this.rooms.get(parts[1]!);
        return room ? new Response(room.state) : json({ error: 'no', code: 'not_found' }, 404);
      }
      if (method === 'POST' && path === '/report') {
        this.reports.push(JSON.parse(String(init?.body)));
        return json({ ok: true });
      }
    } catch (e) {
      if (e instanceof Unknown) return json({ error: 'no', code: 'backup_table_unknown' }, 404);
      throw e;
    }
    return json({ error: 'no', code: 'not_found' }, 404);
  };

  catalog(): Catalog {
    const names = (this.db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
    return {
      at: Date.now(),
      epoch: this.epoch,
      schema_version: String(this.migrations.length),
      migrations: [...this.migrations],
      tables: names.map((n) => this.describe(n)),
      next: null,
    };
  }

  describe(name: string): CatalogTable {
    const info = this.db.prepare('SELECT name, type, pk FROM pragma_table_info(?) ORDER BY cid').all(name) as { name: string; type: string; pk: number }[];
    const sql = String((this.db.prepare('SELECT sql FROM sqlite_schema WHERE name = ?').get(name) as { sql: string }).sql);
    const withoutRowid = /WITHOUT ROWID/i.test(sql);
    const pk = info.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk);
    const alias = !withoutRowid && pk.length === 1 && pk[0]!.type.toUpperCase() === 'INTEGER' ? pk[0]!.name : null;
    return {
      name,
      kind: KINDS[name] ?? 'full',
      columns: info.map((c) => c.name),
      alias,
      key: pk.length > 0 ? pk.map((c) => c.name) : null,
      without_rowid: withoutRowid,
      foreign: [],
    };
  }

  private table(name: string): CatalogTable {
    const exists = this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name);
    if (!exists || /"/.test(name)) throw new Unknown();
    const t = this.describe(name);
    if (t.kind === 'skip') throw new Unknown();
    return t;
  }

  private select(t: CatalogTable): string {
    const cols = t.columns.map(q).join(', ');
    return t.key ? `SELECT ${cols} FROM ${q(t.name)}` : `SELECT rowid, ${cols} FROM ${q(t.name)}`;
  }

  private keyCols(t: CatalogTable): string[] {
    return t.key ?? ['rowid'];
  }

  private cursorOf(t: CatalogTable, row: Value[]): Cursor {
    if (!t.key) return Number(row[0]);
    const values = t.key.map((k) => row[t.columns.indexOf(k)] as string | number);
    return t.key.length === 1 && t.key[0] === t.alias ? Number(values[0]) : values;
  }

  rows(t: CatalogTable, after: Cursor | null): { rows: Cell[][]; next: Cursor | null } {
    const keys = this.keyCols(t);
    const where = after === null ? '' : ` WHERE (${keys.map(q).join(', ')}) > (${keys.map(() => '?').join(', ')})`;
    const sql = `${this.select(t)}${where} ORDER BY ${keys.map(q).join(', ')} LIMIT ${WINDOW_ROWS + 1}`;
    const raw = this.db.prepare(sql).all(...(after === null ? [] : toArray(after))) as Record<string, Value>[];
    return this.window(t, raw.map((r) => Object.values(r)), raw.length > WINDOW_ROWS);
  }

  private byId(t: CatalogTable, ids: string[]): { rows: Cell[][]; next: Cursor | null } {
    const id = q(t.key![0]!);
    const sql = `${this.select(t)} WHERE ${id} IN (SELECT value FROM json_each(?)) ORDER BY ${id}`;
    const raw = this.db.prepare(sql).all(JSON.stringify(ids)) as Record<string, Value>[];
    return this.window(t, raw.map((r) => Object.values(r)), false);
  }

  /** Task 1's window: ≤ 500 rows and ≤ 1,500,000 bytes; big cells as {$big}; an oversized row comes alone. */
  private window(t: CatalogTable, raw: Value[][], more: boolean): { rows: Cell[][]; next: Cursor | null } {
    const rows: Cell[][] = [];
    let bytes = 0;
    let cut = more;
    let lastRaw: Value[] | null = null;
    for (const r of raw.slice(0, WINDOW_ROWS)) {
      const row = r.map(toCell);
      const size = rowBytes(row);
      if (size > WINDOW_BYTES) {
        // An oversized row comes alone, with its largest cells as {$big}.
        if (rows.length === 0) {
          rows.push(shrink(r, row));
          lastRaw = r;
          cut = raw.length > 1 || more;
        } else cut = true;
        break;
      }
      if (rows.length > 0 && bytes + size > WINDOW_BYTES) {
        cut = true;
        break;
      }
      rows.push(row);
      bytes += size;
      lastRaw = r;
    }
    return { rows, next: cut && lastRaw ? this.cursorOf(t, lastRaw) : null };
  }

  private ids(t: CatalogTable, after: Cursor | null): { ids: [string, number, number][]; next: Cursor | null } {
    const id = q(t.key![0]!);
    const where = after === null ? '' : ` WHERE ${id} > ?`;
    const raw = this.db.prepare(`SELECT ${id} AS id, bytes, at FROM ${q(t.name)}${where} ORDER BY ${id} LIMIT ${IDS_PER_ANSWER + 1}`).all(...(after === null ? [] : toArray(after))) as {
      id: string;
      bytes: number;
      at: number;
    }[];
    const ids = raw.slice(0, IDS_PER_ANSWER).map((r) => [r.id, r.bytes, r.at] as [string, number, number]);
    return { ids, next: raw.length > IDS_PER_ANSWER ? [ids.at(-1)![0]] : null };
  }

  /** Cell pieces asked: `[table, column, offset]`. */
  readonly pieces: [string, string, number][] = [];

  private cell(t: CatalogTable, column: string, key: Cursor, offset: number): Response {
    if (!t.columns.includes(column)) throw new Unknown();
    this.pieces.push([t.name, column, offset]);
    const keys = this.keyCols(t);
    const sql = `SELECT hex(substr(CAST(${q(column)} AS BLOB), ? + 1, ${PIECE_BYTES})) AS piece, length(CAST(${q(column)} AS BLOB)) AS total FROM ${q(t.name)} WHERE (${keys.map(q).join(', ')}) = (${keys.map(() => '?').join(', ')})`;
    const row = this.db.prepare(sql).get(offset, ...toArray(key)) as { piece: string; total: number } | undefined;
    if (!row) return json({ error: 'no', code: 'not_found' }, 404);
    return new Response(row.piece, { headers: { 'content-type': 'text/plain', 'x-total-bytes': String(row.total) } });
  }
}

class Unknown extends Error {}

function q(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function toArray(c: Cursor): (string | number)[] {
  return Array.isArray(c) ? c : [c];
}

function cursorParam(url: URL, name: string): Cursor | null {
  const v = url.searchParams.get(name);
  return v === null ? null : (JSON.parse(v) as Cursor);
}

function toCell(v: Value): Cell {
  if (v === null) return null;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'number') return v;
  if (typeof v === 'string') {
    const n = Buffer.byteLength(v, 'utf8');
    return n > BIG_CELL_BYTES ? { $big: n, t: 't' } : v;
  }
  return v.length > BIG_CELL_BYTES ? { $big: v.length, t: 'b' } : { $b: Buffer.from(v).toString('hex') };
}

/** Cells of a row whose total is over the window turn into {$big}, largest first, until it fits. */
function shrink(raw: Value[], row: Cell[]): Cell[] {
  const out = row.slice();
  const order = raw
    .map((v, i) => ({ i, n: v === null || typeof v === 'number' || typeof v === 'bigint' ? 0 : typeof v === 'string' ? Buffer.byteLength(v) : v.length, t: typeof v === 'string' ? 't' : 'b' }))
    .sort((a, b) => b.n - a.n);
  for (const c of order) {
    if (rowBytes(out) <= WINDOW_BYTES || c.n === 0) break;
    out[c.i] = { $big: c.n, t: c.t as 't' | 'b' };
  }
  return out;
}

function rowBytes(row: Cell[]): number {
  return Buffer.byteLength(JSON.stringify(row)) + 1;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}
