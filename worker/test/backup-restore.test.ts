import { env, runInDurableObject } from 'cloudflare:test';
import { PIECE_BYTES, RESTORE_BODY_BYTES, type Cell, type Cursor } from '@ernation/shared/backup';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { Workspace } from '../src/databases/workspace-do';
import type { Env } from '../src/env';
import { backupDoor } from './backup-door-helpers';
import { dbHelpers } from './db-helpers';
import { bootstrapOwner, createTeamspace, insertPage, mintToken, newUser, send, type Who } from './helpers';
import { workspaceStub } from './import-helpers';

// Plan 9 Task 6: the restore-mode routes (`/api/backup/restore/*`). They exist only while RESTORE_MODE is
// `on`, take only the backup key, restore into an empty database without triggers (so no row writes an
// FTS or derived row on the way) and never REPLACE a row. The round trip below dumps a database through
// the read door, empties it, restores it through these routes in a deliberately bad table order and dumps
// it again: every table must come back cell for cell.

const e = env as unknown as Env;
const ON = { RESTORE_MODE: 'on' };
const restoreDoor = (path: string, opts: Parameters<typeof backupDoor>[1] = {}) => backupDoor(`/api/backup/restore${path}`, { extraEnv: ON, ...opts });
const post = (path: string, body: unknown) => restoreDoor(path, { method: 'POST', body: JSON.stringify(body) });
const json = async <T = Record<string, unknown>>(res: Response) => (await res.json()) as T;

type Table = { name: string; kind: string; columns: string[]; alias: string | null; key: string[] | null; without_rowid: boolean; foreign: string[] };
type Window = { rows: Cell[][]; next: Cursor | null };
type Big = { table: string; column: string; key: Cursor; size: number; pieces: string[] };

const readDoor = async <T>(path: string): Promise<T> => {
  const res = await backupDoor(`/api/backup${path}`);
  expect(res.status, path).toBe(200);
  return (await res.json()) as T;
};
const catalog = async () => (await readDoor<{ tables: Table[] }>('/catalog')).tables.filter((t) => t.kind !== 'skip');
const tableIn = (tables: Table[], name: string) => tables.find((t) => t.name === name)!;

/** A table's rows through the door's windows, in paging-key order. */
async function walk(name: string): Promise<{ rows: Cell[][]; windows: number }> {
  const rows: Cell[][] = [];
  let windows = 0;
  let after: Cursor | undefined;
  for (;;) {
    const w = await readDoor<Window>(`/rows/${name}${after === undefined ? '' : `?after=${encodeURIComponent(JSON.stringify(after))}`}`);
    rows.push(...w.rows);
    windows++;
    if (w.next === null) return { rows, windows };
    after = w.next;
  }
}

function keyOf(t: Table, row: Cell[]): Cursor {
  const at = (c: string) => row[t.columns.indexOf(c) + (t.key ? 0 : 1)] as string | number;
  if (!t.key) return row[0] as number;
  if (t.key.length === 1 && t.key[0] === t.alias) return at(t.alias) as number;
  return t.key.map(at);
}

/** Every `$big` cell of `rows`, read in PIECE_BYTES hex pieces from the door. */
async function bigsOf(t: Table, rows: Cell[][]): Promise<Big[]> {
  const out: Big[] = [];
  for (const row of rows) {
    for (let i = 0; i < row.length; i++) {
      const cell = row[i];
      if (cell === null || typeof cell !== 'object' || !('$big' in cell)) continue;
      const column = t.columns[i - (t.key ? 0 : 1)]!;
      const key = keyOf(t, row);
      const pieces: string[] = [];
      for (let off = 0; off < cell.$big; off += PIECE_BYTES) {
        const res = await backupDoor(`/api/backup/cell/${t.name}/${column}?key=${encodeURIComponent(JSON.stringify(key))}&offset=${off}`);
        expect(res.status).toBe(200);
        pieces.push(await res.text());
      }
      out.push({ table: t.name, column, key, size: cell.$big, pieces });
    }
  }
  return out;
}

const KEEP_META = new Map<string, string>();

/** Empties every row of the database (triggers fire; foreign keys deferred), keeping the migrated `meta` defaults. */
async function wipe() {
  const names = (await e.DB.prepare(`SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name <> 'd1_migrations' AND name NOT LIKE 'pages\\_fts\\_%' ESCAPE '\\' AND name <> 'pages_fts' AND name <> 'meta'`).all<{ name: string }>()).results.map((r) => r.name);
  const stmts = [e.DB.prepare('PRAGMA defer_foreign_keys = ON'), ...names.map((n) => e.DB.prepare(`DELETE FROM "${n}"`)), e.DB.prepare('DELETE FROM meta')];
  for (const [key, value] of KEEP_META) stmts.push(e.DB.prepare('INSERT INTO meta (key, value) VALUES (?1, ?2)').bind(key, value));
  await e.DB.batch(stmts);
}

const triggers = async () => (await e.DB.prepare(`SELECT name FROM sqlite_schema WHERE type = 'trigger' ORDER BY name`).all<{ name: string }>()).results.map((r) => r.name);
const restoreTables = async () => (await e.DB.prepare(`SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE '\\_restore\\_%' ESCAPE '\\'`).all<{ name: string }>()).results.map((r) => r.name);
const metaOf = async () => Object.fromEntries((await e.DB.prepare('SELECT key, value FROM meta').all<{ key: string; value: string }>()).results.map((r) => [r.key, r.value]));

/** Parents before children by `foreign`, ties by name (the tool's restoreOrder). */
function restoreOrder(tables: Table[]): string[] {
  const names = tables.map((t) => t.name).sort();
  const done = new Set<string>();
  const out: string[] = [];
  while (out.length < names.length) {
    const next = names.find((n) => !done.has(n) && tableIn(tables, n).foreign.every((f) => f === n || done.has(f) || !names.includes(f)));
    if (!next) throw new Error('cycle');
    done.add(next);
    out.push(next);
  }
  return out;
}

/** Sends `rows` of `t` as restore bodies of at most RESTORE_BODY_BYTES (one body per dump window here), then its big cells in hex pieces. */
async function restoreRows(t: Table, rows: Cell[][], bigs: Big[], sizes: number[] = []) {
  let batch: Cell[][] = [];
  let bytes = 2;
  const flush = async () => {
    if (batch.length === 0) return;
    const body = JSON.stringify(batch);
    sizes.push(new TextEncoder().encode(body).byteLength);
    const res = await restoreDoor(`/rows/${t.name}`, { method: 'POST', body });
    expect(res.status, `${t.name}: ${await res.clone().text()}`).toBe(200);
    batch = [];
    bytes = 2;
  };
  for (const row of rows) {
    const size = new TextEncoder().encode(JSON.stringify(row)).byteLength + 1;
    if (batch.length > 0 && bytes + size > RESTORE_BODY_BYTES) await flush();
    batch.push(row);
    bytes += size;
  }
  await flush();
  for (const big of bigs.filter((b) => b.table === t.name)) {
    for (let i = 0; i < big.pieces.length; i++) {
      const last = i === big.pieces.length - 1;
      const res = await restoreDoor(`/cell/${t.name}/${big.column}?key=${encodeURIComponent(JSON.stringify(big.key))}&offset=${i * PIECE_BYTES}${last ? '&last=1' : ''}`, { method: 'POST', body: big.pieces[i]! });
      expect(res.status, `${t.name}.${big.column}`).toBe(200);
    }
  }
}

let owner: Who;
let member: Who;
let tables: Table[] = [];
let before = new Map<string, Cell[][]>();
let bigs: Big[] = [];
let metaBefore: Record<string, string> = {};
/** The derived state of the live database: the grants, the relation index, the spec, the flags and the search hits of a granted row. */
async function derivedState() {
  const rows = (sql: string) => e.DB.prepare(sql).all().then((r) => r.results);
  const granted = derived.rows[0]!;
  return {
    access: await rows('SELECT page_id, user_id, database_id, level FROM row_access ORDER BY page_id, user_id'),
    refs: await rows('SELECT to_id, from_id FROM relation_refs ORDER BY to_id, from_id'),
    spec: await rows('SELECT page_id, row_access_spec FROM databases ORDER BY page_id'),
    flags: await rows('SELECT id, row_granted FROM pages ORDER BY id'),
    hits: (await e.DB.prepare(`SELECT COUNT(*) AS n FROM pages_fts WHERE pages_fts MATCH ?1`).bind(`r${granted.replaceAll('-', '')}`).first<{ n: number }>())!.n,
  };
}
const derived: { rows: string[]; want: Awaited<ReturnType<typeof derivedState>> } = { rows: [], want: undefined as never };
const randomBytes = (n: number) => {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i += 65_536) crypto.getRandomValues(out.subarray(i, Math.min(n, i + 65_536)));
  return out;
};

beforeAll(async () => {
  for (const r of (await e.DB.prepare('SELECT key, value FROM meta').all<{ key: string; value: string }>()).results) KEEP_META.set(r.key, r.value);
  owner = await bootstrapOwner('sahip@geri-yukle.test');
  member = await newUser(owner, 'uye@geri-yukle.test', 'member');
  const space = await createTeamspace(owner, 'Geri yükleme', 'open');
  const { newDb } = dbHelpers(() => ({ owner, teamspace: space }));
  const pages: string[] = [];
  for (let i = 0; i < 30; i++) pages.push(await insertPage({ title: `Sayfa ${i} ğüşiöç`, createdBy: owner.id, teamspace: space }));
  // 200 pages of ~7 KB: one dump window is ~1.4 MB, which must go back as one body.
  const medium = await insertPage({ title: 'Orta', createdBy: owner.id, teamspace: space });
  for (let i = 0; i < 200; i++) {
    const id = await insertPage({ title: `Orta ${i}`, createdBy: owner.id, teamspace: space, parent: medium });
    await e.DB.prepare('UPDATE pages SET content_md = ?1, search_body = ?1 WHERE id = ?2').bind('Türkçe içerik ğüşıöç '.repeat(300), id).run();
  }
  // A 1.7 MB CJK text cell and a 1.8 MB history snapshot: both travel as `$big` pieces.
  await e.DB.prepare('UPDATE pages SET content_md = ?1 WHERE id = ?2').bind('漢字仮名交じり文'.repeat(70_000).slice(0, 566_000), pages[0]!).run();
  for (const [i, size] of [[0, 1_800_000], [1, 3000]] as const) {
    const snap = randomBytes(size);
    await e.DB.prepare(`INSERT INTO history (id, page_id, at, actors, kind, snapshot, bytes) VALUES (?1, ?2, ?3, '[]', 'auto', ?4, ?5)`).bind(crypto.randomUUID(), pages[1]!, 1_000 + i, snap, size).run();
  }
  const db = await newDb(owner, 'Veri tabanı', []);
  expect(db.id).toBeTruthy();
  // Plan 5b / PR #17 derived state (P9-R90): a database whose people property grants, a row it grants to `member`
  // (row_access, row_granted, the `r<id>` search token), a row that holds it in a relation (relation_refs) and
  // a plain page. The triggers write the derived tables; kind is set before props so the update triggers fire.
  await e.DB.prepare(`UPDATE databases SET schema = json_set(schema, '$.properties[#]', json(?1)) WHERE page_id = ?2`)
    .bind(JSON.stringify({ id: 'sorumlu', type: 'people', name: 'Sorumlu', config: { row_access: 'view' } }), db.id).run();
  for (const title of ['Verilen satır', 'Bağlı satır']) {
    const id = await insertPage({ title, createdBy: owner.id, parent: db.id });
    await e.DB.prepare(`UPDATE pages SET kind = 'row' WHERE id = ?1`).bind(id).run();
    derived.rows.push(id);
  }
  await e.DB.prepare(`UPDATE pages SET props = json(?1) WHERE id = ?2`).bind(JSON.stringify({ sorumlu: [member.id] }), derived.rows[0]!).run();
  await e.DB.prepare(`UPDATE pages SET props = json(?1) WHERE id = ?2`).bind(JSON.stringify({ baglanti: [derived.rows[0]] }), derived.rows[1]!).run();
  derived.want = await derivedState();
  await e.DB.prepare('INSERT INTO favorites (user_id, page_id, position) VALUES (?1, ?2, 1)').bind(member.id, pages[2]!).run().catch(() => undefined);
  await mintToken(member);
  await e.DB.prepare(`INSERT INTO files (id, page_id, name, mime, size, chunks, created_by, created_at, shard) VALUES ('f-real', ?1, 'a.txt', 'text/plain', 5, 1, ?2, 1, 0), ('f-staged', NULL, 'b.txt', 'text/plain', 7, 1, ?2, 1, 0)`).bind(pages[3]!, owner.id).run();
  await e.DB.prepare(`INSERT INTO notifications (id, user_id, kind, page_id, actor_id, snippet, created_at) VALUES ('n1', ?1, 'system', '', 'system', 'x', 1)`).bind(member.id).run();
  await e.DB.prepare(`INSERT INTO meta (key, value) VALUES ('block_index_day', '2026-12-01') ON CONFLICT (key) DO UPDATE SET value = excluded.value`).run();
  tables = await catalog();
  for (const t of tables) {
    if (t.kind === 'skip') continue;
    const w = await walk(t.name);
    before.set(t.name, w.rows);
    bigs.push(...(await bigsOf(t, w.rows)));
  }
  metaBefore = await metaOf();
}, 120_000);

describe('restore routes need RESTORE_MODE', () => {
  it('are 404 without RESTORE_MODE, whatever the key', async () => {
    for (const [method, path] of [['POST', '/open'], ['POST', '/rows/pages'], ['POST', '/cell/pages/content_md?key=1&offset=0'], ['GET', '/fts'], ['POST', '/close'], ['PUT', '/rooms/x/state?size=0']] as const) {
      const res = await backupDoor(`/api/backup/restore${path}`, { method, body: method === 'GET' ? undefined : '[]' });
      expect(res.status, path).toBe(404);
      expect((await json<{ code: string }>(res)).code).toBe('not_found');
    }
  });

  it('RESTORE_MODE on: a session write → 503 maintenance, the backup key reaches the routes, status says restoring', async () => {
    expect((await backupDoor('/api/backup/restore/fts', { extraEnv: ON })).status).toBe(200);
    const ctxEnv = { ...env, RESTORE_MODE: 'on' };
    const { createExecutionContext, waitOnExecutionContext } = await import('cloudflare:test');
    const worker = (await import('../src/index')).default;
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request('https://ernation.test/api/pages', { method: 'POST', headers: { cookie: owner.cookie, 'content-type': 'application/json' }, body: JSON.stringify({ title: 'x' }) }),
      ctxEnv as never,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(503);
    expect((await json<{ code: string }>(res)).code).toBe('maintenance');
    const status = await send('GET', '/api/backup/status', owner);
    expect((await json<{ restoring: boolean }>(status)).restoring).toBe(false);
    const ctx2 = createExecutionContext();
    const on = await worker.fetch(new Request('https://ernation.test/api/backup/status', { headers: { cookie: owner.cookie } }), ctxEnv as never, ctx2);
    await waitOnExecutionContext(ctx2);
    expect((await json<{ restoring: boolean }>(on)).restoring).toBe(true);
  });
});

describe('open', () => {
  it('on a database with users and no _restore_state → 409 restore_target_not_empty', async () => {
    const res = await post('/open', {});
    expect(res.status).toBe(409);
    expect((await json<{ code: string }>(res)).code).toBe('restore_target_not_empty');
    expect(await restoreTables()).toEqual([]);
  });
});

describe('the dump → restore round trip', () => {
  const sizes: number[] = [];
  let triggersBefore: string[] = [];
  let ftsBefore = 0;

  beforeAll(async () => {
    triggersBefore = await triggers();
    ftsBefore = (await e.DB.prepare('SELECT COUNT(*) AS n FROM pages_fts_docsize').first<{ n: number }>())!.n;
    await wipe();
  }, 60_000);

  it('open copies and drops every trigger, creates the bookkeeping tables, and a second open resumes', async () => {
    expect(triggersBefore.length).toBeGreaterThan(0);
    const res = await post('/open', {});
    expect(res.status).toBe(200);
    const open = await json<{ schema_version: string; migrations: string[] }>(res);
    expect(open.migrations.length).toBeGreaterThan(30);
    expect(open.schema_version).toBe(open.migrations.at(-1));
    expect(await triggers()).toEqual([]);
    expect((await restoreTables()).sort()).toEqual(['_restore_cells', '_restore_state', '_restore_triggers']);
    const saved = await e.DB.prepare('SELECT COUNT(*) AS n FROM _restore_triggers').first<{ n: number }>();
    expect(saved!.n).toBe(triggersBefore.length);
    // Resume: users may be non-empty by now, the answer is the same.
    expect((await post('/open', {})).status).toBe(200);
  });

  it('every table goes back parents first (the tool’s restoreOrder: topological by foreign key, ties by name)', async () => {
    const order = restoreOrder(tables);
    expect(order.indexOf('users')).toBeLessThan(order.indexOf('notifications'));
    expect(order.indexOf('pages')).toBeLessThan(order.indexOf('favorites'));
    for (const name of order) {
      const t = tableIn(tables, name);
      await restoreRows(t, before.get(name)!, bigs, sizes);
    }
    expect(Math.max(...sizes)).toBeGreaterThan(1_300_000);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(RESTORE_BODY_BYTES);
  }, 120_000);

  it('re-sending a users window after its children keeps every child row', async () => {
    const users = tableIn(tables, 'users');
    const counts = async () => Object.fromEntries(await Promise.all(['teamspace_members', 'favorites', 'notifications', 'api_tokens'].map(async (n) => [n, (await e.DB.prepare(`SELECT COUNT(*) AS n FROM ${n}`).first<{ n: number }>())!.n])));
    const was = await counts();
    const res = await restoreDoor('/rows/users', { method: 'POST', body: JSON.stringify(before.get(users.name)!) });
    expect(res.status).toBe(200);
    expect((await json<{ inserted: number }>(res)).inserted).toBe(0);
    expect(await counts()).toEqual(was);
    expect(was.notifications).toBeGreaterThan(0);
  });

  it('close recreates the triggers in order, rebuilds pages_fts and answers ok', async () => {
    const res = await post('/close', {});
    expect(res.status).toBe(200);
    expect((await json<{ fts: string }>(res)).fts).toBe('ok');
    expect(await triggers()).toEqual(triggersBefore);
    expect(await restoreTables()).toEqual([]);
    const fts = await json<{ pages: number; indexed: number; integrity: string }>(await restoreDoor('/fts'));
    expect(fts.integrity).toBe('ok');
    expect(fts.indexed).toBe(fts.pages);
    expect(fts.indexed).toBe(ftsBefore);
  });

  it('every table is identical to the dump: rows, types, pages.rid, changes.seq, history by id, a 1.8 MB blob and a CJK text cell', async () => {
    for (const t of tables) {
      if (t.name === 'file_shards') continue;
      const w = await walk(t.name);
      const was = before.get(t.name)!;
      if (t.name === 'files') {
        // The staged row is dropped by close.
        expect(w.rows.map((r) => r[0])).toEqual(was.filter((r) => r[t.columns.indexOf('page_id')] !== null).map((r) => r[0]));
        continue;
      }
      if (t.name === 'meta') continue;
      expect(w.rows, t.name).toEqual(was);
    }
    for (const big of bigs) {
      const t = tableIn(tables, big.table);
      for (let i = 0; i < big.pieces.length; i++) {
        const res = await backupDoor(`/api/backup/cell/${t.name}/${big.column}?key=${encodeURIComponent(JSON.stringify(big.key))}&offset=${i * PIECE_BYTES}`);
        expect(await res.text(), `${big.table}.${big.column}`).toBe(big.pieces[i]);
      }
    }
    expect(bigs.some((b) => b.size >= 1_800_000)).toBe(true);
    expect(bigs.some((b) => b.table === 'pages' && b.size >= 1_000_000)).toBe(true);
  }, 120_000);

  it('restored rows keep databases.version, schema_version and pages.dbv equal to the dump', async () => {
    const col = (t: string, c: string) => tableIn(tables, t).columns.indexOf(c);
    const dbs = (await e.DB.prepare('SELECT page_id, version, schema_version FROM databases ORDER BY page_id').all<{ page_id: string; version: number; schema_version: number }>()).results;
    const was = before.get('databases')!;
    expect(dbs.length).toBeGreaterThan(0);
    expect(dbs.map((d) => [d.page_id, d.version, d.schema_version])).toEqual(was.map((r) => [r[col('databases', 'page_id')], r[col('databases', 'version')], r[col('databases', 'schema_version')]]).sort((x, y) => String(x[0]).localeCompare(String(y[0]))));
    const dbv = (await e.DB.prepare('SELECT id, dbv FROM pages WHERE dbv IS NOT NULL ORDER BY id').all<{ id: string; dbv: number }>()).results;
    const pagesWas = before.get('pages')!.filter((r) => r[col('pages', 'dbv')] !== null).map((r) => [r[col('pages', 'id')], r[col('pages', 'dbv')]]).sort((x, y) => String(x[0]).localeCompare(String(y[0])));
    expect(dbv.map((d) => [d.id, d.dbv])).toEqual(pagesWas);
  });

  it('restored meta equals the dump for seq, max_file_mb, backfill, block_index_backfill, block_index_day and workspace_id; epoch, rooms_epoch and files_bytes follow DERIVED', async () => {
    const after = await metaOf();
    for (const key of ['seq', 'max_file_mb', 'backfill', 'block_index_backfill', 'block_index_day', 'workspace_id']) expect(after[key], key).toBe(metaBefore[key]);
    expect(after.block_index_day).toBe('2026-12-01');
    expect(after.epoch).not.toBe(metaBefore.epoch);
    expect(after.epoch).toMatch(/^[0-9a-f-]{36}$/);
    // Without reset_rooms the rooms epoch is the target's own.
    expect(after.rooms_epoch).toBe(KEEP_META.get('rooms_epoch'));
    // files_bytes counts the real file only: 5 bytes (the staged row's 7 are not counted).
    expect(after.files_bytes).toBe('5');
    expect(Object.keys(after).some((k) => k.startsWith('_restore'))).toBe(false);
  });

  it('after close, rows and cells → 409 restore_not_open', async () => {
    for (const path of ['/rows/pages', '/cell/pages/content_md?key=1&offset=0&last=1']) {
      const res = await restoreDoor(path, { method: 'POST', body: path.startsWith('/rows') ? '[]' : 'AB' });
      expect(res.status, path).toBe(409);
      expect((await json<{ code: string }>(res)).code).toBe('restore_not_open');
    }
    expect((await post('/close', {})).status).toBe(409);
  });
});

describe('a small restore', () => {
  beforeAll(async () => {
    await wipe();
    expect((await post('/open', {})).status).toBe(200);
  });

  it('a hex piece cut inside a multibyte character is set byte-identical (TEXT) and a rows body must be a JSON array', async () => {
    const t = tableIn(tables, 'pages');
    const row = before.get('pages')![0]!;
    const cols = t.columns;
    const body = row.map((c, i) => (cols[i] === 'content_md' ? { $big: 6, t: 't' } : c));
    // The row comes back from `before` with its own big cell already a marker or a string; the placeholder is what the route inserts.
    const res = await restoreDoor('/rows/pages', { method: 'POST', body: JSON.stringify([body]) });
    expect(res.status).toBe(200);
    const bytes = new TextEncoder().encode('ğü');
    const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('').toUpperCase();
    const key = encodeURIComponent(JSON.stringify(row[0]));
    // Piece 1 ends inside "ü" (bytes 2-3): 3 bytes, then 1 byte.
    expect((await restoreDoor(`/cell/pages/content_md?key=${key}&offset=0`, { method: 'POST', body: hex(bytes.subarray(0, 3)) })).status).toBe(200);
    expect((await restoreDoor(`/cell/pages/content_md?key=${key}&offset=3&last=1`, { method: 'POST', body: hex(bytes.subarray(3)) })).status).toBe(200);
    const got = await e.DB.prepare('SELECT content_md AS c, typeof(content_md) AS t FROM pages WHERE rid = ?1').bind(row[0]).first<{ c: string; t: string }>();
    expect(got).toEqual({ c: 'ğü', t: 'text' });
    expect((await restoreDoor('/rows/pages', { method: 'POST', body: '{"a":1}' })).status).toBe(400);
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM _restore_cells').first<{ n: number }>()).toEqual({ n: 0 });
  });

  it('a window of children sent before its parents → 409 restore_order and nothing is inserted; after the parents it goes in', async () => {
    const n = tableIn(tables, 'notifications');
    const body = JSON.stringify(before.get('notifications')!);
    const res = await restoreDoor('/rows/notifications', { method: 'POST', body });
    expect(res.status).toBe(409);
    expect((await json<{ code: string }>(res)).code).toBe('restore_order');
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM notifications').first<{ n: number }>()).toEqual({ n: 0 });
    expect((await restoreDoor('/rows/users', { method: 'POST', body: JSON.stringify(before.get('users')!) })).status).toBe(200);
    const again = await restoreDoor('/rows/notifications', { method: 'POST', body });
    expect(again.status).toBe(200);
    expect((await json<{ inserted: number }>(again)).inserted).toBe(before.get(n.name)!.length);
  });

  it('close deletes staged files rows, recounts files_bytes, clears file_shards.full_bytes, sets a new random epoch, drops every _restore_ table and resets the Workspace DO; with reset_rooms the rooms epoch moves', async () => {
    const f = tableIn(tables, 'files');
    await restoreDoor('/rows/files', { method: 'POST', body: JSON.stringify(before.get('files')!) });
    await e.DB.prepare('INSERT INTO file_shards (shard, bytes, full_bytes) VALUES (0, 12, 99) ON CONFLICT (shard) DO UPDATE SET full_bytes = 99').run();
    await runInDurableObject(workspaceStub(), (_i: Workspace, state) => {
      state.storage.sql.exec(`INSERT INTO form_log (actor, at, rows) VALUES ('a', ${Date.now()}, 1)`);
    });
    expect(f.columns).toContain('page_id');
    const res = await post('/close', { reset_rooms: true });
    expect(res.status).toBe(200);
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM files WHERE page_id IS NULL').first<{ n: number }>()).toEqual({ n: 0 });
    expect(await e.DB.prepare('SELECT full_bytes FROM file_shards WHERE shard = 0').first<{ full_bytes: number | null }>()).toEqual({ full_bytes: null });
    expect((await metaOf()).files_bytes).toBe('5');
    const meta = await metaOf();
    expect(meta.rooms_epoch).toMatch(/^[0-9a-f]{16}$/);
    expect(meta.rooms_epoch).not.toBe(KEEP_META.get('rooms_epoch'));
    expect(await restoreTables()).toEqual([]);
    expect(await runInDurableObject(workspaceStub(), (_i: Workspace, state) => state.storage.sql.exec('SELECT COUNT(*) AS n FROM form_log').one().n as number)).toBe(0);
  });
});

describe('file heal and room state', () => {
  const put = (id: string, query: string, body: string) => backupDoor(`/api/backup/restore/files/${id}${query}`, { method: 'PUT', body: new TextEncoder().encode(body) });
  let page = '';

  beforeAll(async () => {
    page = (await e.DB.prepare('SELECT id FROM pages LIMIT 1').first<{ id: string }>())!.id;
    await e.DB.prepare(`INSERT INTO files (id, page_id, name, mime, size, chunks, created_by, created_at, shard) VALUES ('heal-1', ?1, 'h.txt', 'text/plain', 5, 1, ?2, 1, 0), ('heal-staged', NULL, 'h.txt', 'text/plain', 5, 1, ?2, 1, 0), ('heal-empty', ?1, 'e.txt', 'text/plain', 0, 0, ?2, 1, 0)`).bind(page, owner.id).run();
  });

  it('heal writes a file whose chunks are missing into the row’s shard, in any mode, and refuses one that exists, has no row, or has no page', async () => {
    expect(((await (await backupDoor('/api/backup/files/missing', { method: 'POST', body: JSON.stringify(['heal-1']) })).json()) as { missing: string[] }).missing).toEqual(['heal-1']);
    expect((await put('heal-1', `?page=${page}&size=5`, 'merhab')).status).toBe(400);
    const ok = await put('heal-1', `?page=${page}&size=5`, 'hello');
    expect(ok.status).toBe(200);
    expect(((await (await backupDoor('/api/backup/files/missing', { method: 'POST', body: JSON.stringify(['heal-1']) })).json()) as { missing: string[] }).missing).toEqual([]);
    const again = await put('heal-1', `?page=${page}&size=5`, 'hello');
    expect(again.status).toBe(409);
    expect((await json<{ code: string }>(again)).code).toBe('file_exists');
    const none = await put('no-such-file', `?page=${page}&size=5`, 'hello');
    expect(none.status).toBe(404);
    expect((await json<{ code: string }>(none)).code).toBe('file_not_found');
    expect((await put('heal-staged', `?page=${page}&size=5`, 'hello')).status).toBe(404);
    expect((await put('heal-staged', '?page=&size=5', 'hello')).status).toBe(404);
    expect((await put('heal-1', `?page=${page}&size=6`, 'hello!')).status).toBe(404);
    expect((await put('heal-empty', `?page=${page}&size=0`, '')).status).toBe(409);
    expect((await backupDoor('/api/backup/restore/files/heal-1', { method: 'PUT', key: null, body: 'x' })).status).toBe(401);
  });

  it('a room’s state goes only into an empty room: the page must exist and the state must be a Yjs update', async () => {
    const bad = await restoreDoor(`/rooms/${page}/state?size=3`, { method: 'PUT', body: new Uint8Array([1, 2, 3]) });
    expect(bad.status).toBe(400);
    const gone = await restoreDoor('/rooms/nope/state?size=0', { method: 'PUT', body: new Uint8Array() });
    expect(gone.status).toBe(404);
    const empty = await restoreDoor(`/rooms/${page}/state?size=2`, { method: 'PUT', body: new Uint8Array([0, 0]) });
    expect(empty.status).toBe(200);
    const second = await restoreDoor(`/rooms/${page}/state?size=2`, { method: 'PUT', body: new Uint8Array([0, 0]) });
    expect(second.status).toBe(409);
    expect((await json<{ code: string }>(second)).code).toBe('room_not_empty');
  });
});

describe('review fixes: maintenance row, manifest id, resumable close (Plan 9 Task 6 F1, F3, F7)', () => {
  const NIGHT = 'gece-2026-12-01';
  const mustOpen = async (body: Record<string, unknown> = { manifest: NIGHT }) => {
    const res = await post('/open', body);
    expect(res.status).toBe(200);
    return json<{ closed?: boolean }>(res);
  };

  it('F1: a dump holding meta.maintenance = 1 never turns the restored workspace into maintenance; the other meta rows still go in', async () => {
    await wipe();
    await mustOpen();
    const res = await restoreDoor('/rows/meta', { method: 'POST', body: JSON.stringify([['maintenance', '1'], ['block_index_day', '2026-12-02']]) });
    expect(res.status).toBe(200);
    const meta = await metaOf();
    expect(meta.maintenance).toBeUndefined();
    expect(meta.block_index_day).toBe('2026-12-02');
    expect(await post('/close', {})).toHaveProperty('status', 200);
    expect((await metaOf()).maintenance).toBeUndefined();
  });

  it('F7: an open restore records its manifest and refuses a different one (409 restore_manifest_mismatch); the same one, or none, resumes', async () => {
    await wipe();
    await mustOpen();
    const other = await post('/open', { manifest: 'gece-2026-12-02' });
    expect(other.status).toBe(409);
    expect((await json<{ code: string }>(other)).code).toBe('restore_manifest_mismatch');
    await mustOpen();
    await mustOpen({});
    expect((await post('/open', { manifest: 7 })).status).toBe(400);
    expect((await post('/close', {})).status).toBe(200);
  });

  it('F3: a close whose batch committed but a later step failed is resumable: open says closed, rows are refused, close again finishes without a second epoch bump or trigger copy', async () => {
    await wipe();
    const triggersBefore = await triggers();
    await mustOpen();
    const files = await import('../src/files/routes');
    const real = files.recountFilesBytes;
    const spy = vi.spyOn(files, 'recountFilesBytes').mockImplementationOnce(async () => {
      throw new Error('d1 blip');
    });
    let first: Response;
    try {
      first = await post('/close', { reset_rooms: true });
    } finally {
      spy.mockRestore();
    }
    expect(first.status).toBe(500);
    expect(real).toBeTypeOf('function');
    expect(await triggers()).toEqual(triggersBefore);
    expect(await restoreTables()).toEqual(['_restore_state']);
    const roomsEpoch = (await metaOf()).rooms_epoch;
    const epoch = (await metaOf()).epoch;
    // The tool's rerun: open answers (never restore_target_not_empty) and says the close batch is done.
    expect(await mustOpen()).toMatchObject({ closed: true });
    expect((await restoreDoor('/rows/pages', { method: 'POST', body: '[]' })).status).toBe(409);
    const again = await post('/close', { reset_rooms: true });
    expect(again.status).toBe(200);
    expect((await json<{ fts: string }>(again)).fts).toBe('ok');
    expect(await restoreTables()).toEqual([]);
    expect(await triggers()).toEqual(triggersBefore);
    expect(await metaOf()).toMatchObject({ rooms_epoch: roomsEpoch, epoch });
  });
});

describe('derived tables are rebuilt at close, not restored row by row (P9-R90)', () => {
  beforeAll(async () => {
    await wipe();
    expect((await post('/open', {})).status).toBe(200);
  });

  it('the fixture has a grant, a flagged row, a relation entry and a search hit to rebuild', () => {
    expect(derived.want.access).toHaveLength(1);
    expect(derived.want.refs).toHaveLength(1);
    expect(derived.want.flags.filter((f) => (f as { row_granted: number }).row_granted === 1)).toHaveLength(1);
    expect(derived.want.hits).toBe(1);
  });

  it('the catalog skips row_access and relation_refs: the night does not carry what pages and databases derive', () => {
    expect(tables.map((t) => t.name)).not.toContain('row_access');
    expect(tables.map((t) => t.name)).not.toContain('relation_refs');
    expect(tables.map((t) => t.name)).toEqual(expect.arrayContaining(['pages', 'databases']));
  });

  it('close recomputes row_access, databases.row_access_spec, pages.row_granted and relation_refs from the restored pages, and the index finds the granted row', async () => {
    for (const name of restoreOrder(tables)) {
      const t = tableIn(tables, name);
      let rows = before.get(name)!;
      // A night whose derived columns are stale: the granted row lost its flag, a plain page has one, the spec is gone.
      if (name === 'pages') rows = rows.map((r) => r.map((cell, i) => (t.columns[i] === 'row_granted' ? (r[t.columns.indexOf('id')] === derived.rows[0] ? 0 : r[t.columns.indexOf('id')] === derived.rows[1] ? 1 : cell) : cell)));
      if (name === 'databases') rows = rows.map((r) => r.map((cell, i) => (t.columns[i] === 'row_access_spec' ? null : cell)));
      await restoreRows(t, rows, bigs);
    }
    // Stale derived rows a restore of an older catalog would have copied in (the triggers are off while it is open).
    await e.DB.batch([
      e.DB.prepare(`INSERT INTO relation_refs (to_id, from_id) VALUES ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002')`),
      e.DB.prepare(`INSERT INTO row_access (page_id, user_id, database_id, level) VALUES (?1, ?2, ?3, 'full')`).bind(derived.rows[1]!, member.id, derived.rows[0]!),
    ]);
    const res = await post('/close', {});
    expect(res.status).toBe(200);
    expect(await derivedState()).toEqual(derived.want);
    expect((await json<{ fts: string }>(res)).fts).toBe('ok');
  }, 120_000);
});
