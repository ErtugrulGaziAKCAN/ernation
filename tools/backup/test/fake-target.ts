// A stand-in for the Worker's backup door over node:sqlite: the `/api/backup` contract of Plan 9 Task 1
// (worker/src/backup/read.ts: catalog, byte-limited row windows in paging-key order, ids, by-id, cell
// pieces) plus Task 2's files and lagging rooms and Task 3's report sink. Its size rules follow
// read.ts: a text cell is `$big` when its source or its JSON is over BIG_CELL_BYTES, a blob when its
// `{"$b":"<HEX>"}` is; blob hex is uppercase; a window holds ≤ 500 rows whose JSON (+1 each) fits
// WINDOW_BYTES less a 1,024-byte envelope; `next` is null only when fewer than 500 rows came and none
// was cut; a row too large for a window comes alone with its largest cells as `$big`; ids `bytes` is
// the row's source bytes. Its schema is a small mirror of ErNation's tables.
import { DatabaseSync } from 'node:sqlite';
import { BIG_CELL_BYTES, classifyTable, IDS_PER_ANSWER, PIECE_BYTES, WINDOW_BYTES, WINDOW_ROWS, type Cell, type Cursor } from '@ernation/shared/backup';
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

/** Task 1's window budget: WINDOW_BYTES less the answer's envelope. */
const BUDGET = WINDOW_BYTES - 1024;
/** The size Task 1 counts for a `{$big}` mark. */
const BIG_MARK_BYTES = 30;

type Value = null | number | bigint | string | Uint8Array;

export class FakeTarget {
  readonly db = new DatabaseSync(':memory:');
  readonly files = new Map<string, Uint8Array>();
  /** Lagging rooms; a room without `state` answers 404 `file_not_found` (gone since the list). */
  readonly rooms = new Map<string, LaggingRoom & { state?: Uint8Array }>();
  readonly reports: unknown[] = [];
  /** false: a door without Task 2's files and rooms routes (every such path answers 404 `not_found`). */
  task2Routes = true;
  /** The next this many reports answer 503. */
  failReports = 0;
  /** Paths asked, in order (`/catalog`, `/rows/pages?after=…`). */
  readonly asked: string[] = [];
  migrations = ['0001_init.sql', '0002_pages.sql'];
  /** The next this many requests answer 503. */
  failNext = 0;
  /** The catalog's `restoring` (P9-R86): an open restore on this door. */
  restoring: { manifest: string | null } | null = null;
  /** Called before a `rows` window is answered (a write between two table reads, P9-R85). */
  beforeRows?: (table: string, after: Cursor | null) => void;

  constructor() {
    // Foreign keys hold here as in D1 (a purge cascades).
    this.db.exec('PRAGMA foreign_keys = ON');
    this.db.exec(SCHEMA);
  }

  set epoch(value: string) {
    this.db.prepare("UPDATE meta SET value = ? WHERE key = 'epoch'").run(value);
  }

  get epoch(): string {
    // Task 1 answers '' when meta has no epoch.
    return String((this.db.prepare("SELECT value FROM meta WHERE key = 'epoch'").get() as { value: string } | undefined)?.value ?? '');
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
      if (method === 'GET' && parts[0] === 'rows' && parts.length === 2) {
        this.beforeRows?.(parts[1]!, cursorParam(url, 'after'));
        return json(this.rows(this.table(parts[1]!), cursorParam(url, 'after')));
      }
      if (method === 'GET' && parts[0] === 'ids' && parts.length === 2) return json(this.ids(this.table(parts[1]!), cursorParam(url, 'after')));
      if (method === 'POST' && parts[0] === 'rows' && parts[2] === 'by-id') return json(this.byId(this.table(parts[1]!), JSON.parse(String(init?.body)) as string[]));
      if (method === 'GET' && parts[0] === 'cell' && parts.length === 3) return this.cell(this.table(parts[1]!), parts[2]!, cursorParam(url, 'key')!, Number(url.searchParams.get('offset')));
      if (parts[0] === 'files' || parts[0] === 'rooms') {
        if (!this.task2Routes) return json({ error: 'Bulunamadı.', code: 'not_found' }, 404);
        if (method === 'GET' && parts[0] === 'files' && parts.length === 2) {
          const bytes = this.files.get(parts[1]!);
          return bytes ? new Response(bytes) : json({ error: 'no', code: 'file_not_found' }, 404);
        }
        if (method === 'GET' && path === '/rooms') return json({ rooms: [...this.rooms.values()].map(({ page_id, since, reason }) => ({ page_id, since, reason })) });
        if (method === 'GET' && parts[0] === 'rooms' && parts[2] === 'state') {
          const state = this.rooms.get(parts[1]!)?.state;
          return state ? new Response(state, { headers: { 'content-type': 'application/octet-stream' } }) : json({ error: 'no', code: 'file_not_found' }, 404);
        }
      }
      if (method === 'POST' && path === '/report') {
        if (this.failReports > 0) {
          this.failReports--;
          return json({ error: 'down', code: 'unexpected' }, 503);
        }
        const body = JSON.parse(String(init?.body)) as unknown;
        if (!validReport(body)) return json({ error: 'Geçersiz istek.', code: 'invalid_request' }, 400);
        this.reports.push(body);
        return json({ ok: true }, 201);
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
      schema_version: this.migrations.at(-1) ?? '',
      migrations: [...this.migrations],
      tables: names.map((n) => this.describe(n)),
      next: null,
      restoring: this.restoring,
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
      kind: classifyTable(name, []).kind,
      columns: info.map((c) => c.name),
      alias,
      key: pk.length > 0 ? pk.map((c) => c.name) : null,
      without_rowid: withoutRowid,
      ...this.foreignKeys(name),
    };
  }

  /** The door's `foreign` and `references` (worker/src/backup/catalog.ts) from pragma_foreign_key_list. */
  private foreignKeys(name: string): Pick<CatalogTable, 'foreign' | 'references'> {
    const keys = this.db.prepare('SELECT id, "table" AS parent, "from" AS col, "to" AS ref FROM pragma_foreign_key_list(?) ORDER BY id, seq').all(name) as { id: number; parent: string; col: string; ref: string | null }[];
    const byId = new Map<number, typeof keys>();
    for (const k of keys) byId.set(k.id, [...(byId.get(k.id) ?? []), k]);
    const pkOf = (t: string) => (this.db.prepare('SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk').all(t) as { name: string }[]).map((r) => r.name);
    return {
      foreign: [...new Set(keys.map((k) => k.parent))].sort(),
      references: [...byId.values()].map((cols) => ({
        table: name,
        columns: cols.map((c) => c.col),
        parent: cols[0]!.parent,
        parent_columns: cols.map((c, i) => c.ref ?? pkOf(cols[0]!.parent)[i] ?? ''),
      })),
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
    const sql = `${this.select(t)}${where} ORDER BY ${keys.map(q).join(', ')} LIMIT ${WINDOW_ROWS}`;
    const raw = this.db.prepare(sql).all(...(after === null ? [] : toArray(after))) as Record<string, Value>[];
    return this.window(t, raw.map((r) => Object.values(r)));
  }

  /** By-id answers asked, with how many rows each brought. */
  readonly byIdAnswers: { asked: number; rows: number; next: Cursor | null }[] = [];

  private byId(t: CatalogTable, ids: string[]): { rows: Cell[][]; next: Cursor | null } {
    const id = q(t.key![0]!);
    const sql = `${this.select(t)} WHERE ${id} IN (SELECT value FROM json_each(?)) ORDER BY ${id} LIMIT ${WINDOW_ROWS}`;
    const raw = this.db.prepare(sql).all(JSON.stringify(ids)) as Record<string, Value>[];
    const answer = this.window(t, raw.map((r) => Object.values(r)));
    this.byIdAnswers.push({ asked: ids.length, rows: answer.rows.length, next: answer.next });
    return answer;
  }

  /** Task 1's window over the candidate rows (≤ 500 after the cursor, in key order). */
  private window(t: CatalogTable, raw: Value[][]): { rows: Cell[][]; next: Cursor | null } {
    const rows: Cell[][] = [];
    let bytes = 0;
    for (const r of raw) {
      const row = r.map((v) => toCell(v));
      const size = rowBytes(row);
      if (bytes + size > BUDGET) break;
      rows.push(row);
      bytes += size;
    }
    if (raw.length > 0 && rows.length === 0) {
      // A row too large for a window comes alone, its largest text and blob cells as {$big}.
      const first = raw[0]!;
      const sizes = first.map((v) => cellSize(v));
      const order = sizes.map((_, i) => i).sort((a, b) => sizes[b]! - sizes[a]!);
      let total = rowBytes(first.map((v) => toCell(v)));
      const forced = new Set<number>();
      for (const i of order) {
        if (total <= BUDGET || sizes[i]! <= BIG_MARK_BYTES) break;
        forced.add(i);
        total -= sizes[i]! - BIG_MARK_BYTES;
      }
      rows.push(first.map((v, i) => toCell(v, forced.has(i))));
      return { rows, next: this.cursorOf(t, first) };
    }
    const done = rows.length === raw.length && raw.length < WINDOW_ROWS;
    const last = raw[rows.length - 1];
    return { rows, next: done || !last ? null : this.cursorOf(t, last) };
  }

  private ids(t: CatalogTable, after: Cursor | null): { ids: [string, number, number][]; next: Cursor | null } {
    const id = q(t.key![0]!);
    const where = after === null ? '' : ` WHERE ${id} > ?`;
    const raw = this.db.prepare(`${this.select(t)}${where} ORDER BY ${id} LIMIT ${IDS_PER_ANSWER}`).all(...(after === null ? [] : toArray(after))) as Record<string, Value>[];
    const idAt = t.columns.indexOf(t.key![0]!);
    const atAt = t.columns.indexOf('at');
    const ids = raw.map((r) => {
      const v = Object.values(r);
      // The row's source bytes: text and blobs by length, 8 a number, 0 a NULL (read.ts readIds).
      const bytes = v.reduce<number>((n, x) => n + (x === null ? 0 : typeof x === 'string' ? Buffer.byteLength(x) : typeof x === 'object' ? x.length : 8), 0);
      return [String(v[idAt]), bytes, atAt < 0 ? 0 : Number(v[atAt])] as [string, number, number];
    });
    return { ids, next: raw.length < IDS_PER_ANSWER ? null : [ids.at(-1)![0]] };
  }

  /** Cell pieces asked: `[table, column, offset]`. */
  readonly pieces: [string, string, number][] = [];

  /** Called before each piece is read (a test can rewrite the row between pieces). */
  onPiece: ((offset: number) => void) | null = null;

  private cell(t: CatalogTable, column: string, key: Cursor, offset: number): Response {
    if (!t.columns.includes(column)) throw new Unknown();
    this.pieces.push([t.name, column, offset]);
    this.onPiece?.(offset);
    const keys = this.keyCols(t);
    const sql = `SELECT hex(substr(CAST(${q(column)} AS BLOB), ? + 1, ${PIECE_BYTES})) AS piece, length(CAST(${q(column)} AS BLOB)) AS total FROM ${q(t.name)} WHERE (${keys.map(q).join(', ')}) = (${keys.map(() => '?').join(', ')})`;
    const row = this.db.prepare(sql).get(offset, ...toArray(key)) as { piece: string; total: number } | undefined;
    if (!row) return json({ error: 'no', code: 'not_found' }, 404);
    return new Response(row.piece, { headers: { 'content-type': 'text/plain', 'x-total-bytes': String(row.total) } });
  }
}

class Unknown extends Error {}

/** Task 3's `POST /api/backup/report` body rule; anything else is 400 `invalid_request` there. */
function validReport(b: unknown): boolean {
  if (typeof b !== 'object' || b === null || Array.isArray(b)) return false;
  const r = b as Record<string, unknown>;
  const allowed = ['kind', 'ok', 'started_at', 'finished_at', 'manifest', 'bytes', 'files', 'code'];
  if (Object.keys(r).some((k) => !allowed.includes(k))) return false;
  const count = (v: unknown) => v === undefined || (Number.isSafeInteger(v) && (v as number) >= 0);
  return (
    (r.kind === 'nightly' || r.kind === 'drill') &&
    typeof r.ok === 'boolean' &&
    Number.isSafeInteger(r.started_at) &&
    Number.isSafeInteger(r.finished_at) &&
    (r.manifest === undefined || (typeof r.manifest === 'string' && /^gece-\d{4}-\d{2}-\d{2}(-\d+)?$/.test(r.manifest))) &&
    count(r.bytes) &&
    count(r.files) &&
    (r.code === undefined || (typeof r.code === 'string' && /^[a-z_]{1,40}$/.test(r.code)))
  );
}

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

/** A cell as read.ts sends it; `forced`: a text or blob cell as {$big} whatever its size. */
function toCell(v: Value, forced = false): Cell {
  if (v === null) return null;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'number') return v;
  if (typeof v === 'string') {
    const n = Buffer.byteLength(v, 'utf8');
    return forced || n > BIG_CELL_BYTES || Buffer.byteLength(JSON.stringify(v)) > BIG_CELL_BYTES ? { $big: n, t: 't' } : v;
  }
  return forced || v.length * 2 + 9 > BIG_CELL_BYTES ? { $big: v.length, t: 'b' } : { $b: Buffer.from(v).toString('hex').toUpperCase() };
}

/** The bytes a cell's JSON takes in a window (its `$big` mark's when it travels as one). */
function cellSize(v: Value): number {
  const c = toCell(v);
  return c !== null && typeof c === 'object' && '$big' in c ? BIG_MARK_BYTES : Buffer.byteLength(JSON.stringify(c));
}

function rowBytes(row: Cell[]): number {
  return Buffer.byteLength(JSON.stringify(row)) + 1;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}
