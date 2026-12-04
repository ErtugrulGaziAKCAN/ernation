import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { BIG_CELL_BYTES, PIECE_BYTES, WINDOW_BYTES, WINDOW_ROWS, type Cell, type Cursor } from '@ernation/shared/backup';
import { beforeAll, describe, expect, it } from 'vitest';
import worker from '../src/index';
import { b64url, bootstrapOwner, createTeamspace, insertPage, mintToken, ORIGIN, send, sha256Hex, type Who } from './helpers';
import { refStatements } from '../src/rooms/refs';

// Plan 9 Task 1: the read-only backup door. Every answer is one JSON string built by D1 in a
// window of ≤ 500 rows and ≤ 1,500,000 UTF-8 bytes; cells over 400,000 bytes come as {$big} and
// are read in hex pieces of 500,000 source bytes. The key is generated here for this run only.

const KEY = `erb_${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;
let HASH = '';
let owner: Who;
let space = '';

type Table = { name: string; kind: string; columns: string[]; alias: string | null; key: string[] | null; without_rowid: boolean; foreign: string[] };
type Catalog = { at: number; epoch: string; schema_version: string; migrations: string[]; tables: Table[]; next: string | null };
type Window = { rows: Cell[][]; next: Cursor | null };

/** A request to the Worker with the backup key (or `key`), the door configured with HASH (or `hash`; null = unset). */
async function door(path: string, opts: { key?: string | null; hash?: string | null; next?: string; method?: string; body?: string; headers?: Record<string, string>; db?: D1Database } = {}) {
  const key = opts.key === undefined ? KEY : opts.key;
  const hash = opts.hash === undefined ? HASH : opts.hash;
  const headers: Record<string, string> = { ...(key ? { authorization: `Bearer ${key}` } : {}), ...opts.headers };
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(ORIGIN + path, { method: opts.method ?? 'GET', headers, body: opts.body }),
    { ...env, ...(opts.db ? { DB: opts.db } : {}), ...(hash ? { BACKUP_KEY_SHA256: hash } : {}), ...(opts.next ? { BACKUP_KEY_SHA256_NEXT: opts.next } : {}) } as never,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

const bytesOf = (s: string) => new TextEncoder().encode(s).byteLength;

let catalog: Catalog;
const table = (name: string) => catalog.tables.find((t) => t.name === name)!;

/** One window of `name` after `after`: its rows, next cursor and size in bytes. */
async function window(name: string, after?: Cursor) {
  const res = await door(`/api/backup/rows/${name}${after === undefined ? '' : `?after=${encodeURIComponent(JSON.stringify(after))}`}`);
  expect(res.status, await res.clone().text().then((t) => t.slice(0, 200))).toBe(200);
  expect(res.headers.get('content-type')).toContain('application/json');
  const text = await res.text();
  return { ...(JSON.parse(text) as Window), bytes: bytesOf(text) };
}

/** Every window of `name` from the start: the rows and each answer's row count and size. */
async function walk(name: string) {
  const rows: Cell[][] = [];
  const answers: { n: number; bytes: number; next: Cursor | null }[] = [];
  let after: Cursor | undefined;
  for (;;) {
    const w = await window(name, after);
    rows.push(...w.rows);
    answers.push({ n: w.rows.length, bytes: w.bytes, next: w.next });
    expect(w.rows.length).toBeLessThanOrEqual(WINDOW_ROWS);
    expect(w.bytes).toBeLessThanOrEqual(WINDOW_BYTES);
    if (w.next === null) break;
    after = w.next;
    if (answers.length > 200) throw new Error('the walk does not end');
  }
  return { rows, answers };
}

/** The hex pieces of a big cell, joined into its bytes. */
async function pieces(name: string, column: string, key: Cursor) {
  const parts: Uint8Array[] = [];
  let total = -1;
  for (let offset = 0; total < 0 || offset < total; offset += PIECE_BYTES) {
    const res = await door(`/api/backup/cell/${name}/${column}?key=${encodeURIComponent(JSON.stringify(key))}&offset=${offset}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/plain');
    total = Number(res.headers.get('x-total-bytes'));
    const hex = await res.text();
    expect(hex.length).toBe(2 * Math.min(PIECE_BYTES, total - offset));
    parts.push(Uint8Array.from(hex.match(/../g) ?? [], (h) => parseInt(h, 16)));
  }
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of parts) out.set(p, (at += p.byteLength) - p.byteLength);
  expect(out.byteLength).toBe(total);
  return out;
}

async function gzip(bytes: Uint8Array) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function randomBytes(n: number) {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i += 65_536) crypto.getRandomValues(out.subarray(i, Math.min(n, i + 65_536)));
  return out;
}

beforeAll(async () => {
  HASH = await sha256Hex(KEY);
  owner = await bootstrapOwner('owner@backup.test');
  space = await createTeamspace(owner, 'Yedek', 'open');
  // 1,203 pages: 600 short ones, then 603 with 1–10 KB of Turkish text each (2-byte letters).
  const uuid = `lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-a' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))`;
  await env.DB.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1203)
     INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, search_title, search_body, content_md, created_by, created_at, edited_by, edited_at)
     SELECT ${uuid}, ?1, 'teamspace', 'teamspace', ?1, 't:' || ?1, 'Çalışma ' || i, 'calisma ' || i, '',
       CASE WHEN i <= 600 THEN 'Kısa ğüş ' || i ELSE 'Uzun ' || i || ' ' || replace(hex(zeroblob(60 + (i % 10) * 60)), '00', 'çalışma ğüş ') END,
       ?2, ?3, ?2, ?3 FROM n`,
  ).bind(space, owner.id, Date.now()).run();
  catalog = (await (await door('/api/backup/catalog')).json()) as Catalog;
});

describe('the backup door', () => {
  it('during a key rotation (P9-R82) the door takes a key matching BACKUP_KEY_SHA256 or BACKUP_KEY_SHA256_NEXT, and nothing else', async () => {
    const newKey = `erb_${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;
    const newHash = await sha256Hex(newKey);
    // Phase 1: the new hash beside the old one: both keys open the door.
    expect((await door('/api/backup/catalog', { next: newHash })).status).toBe(200);
    expect((await door('/api/backup/catalog', { key: newKey, next: newHash })).status).toBe(200);
    // Phase 3: the new hash alone: the old key is refused.
    expect((await door('/api/backup/catalog', { key: newKey, hash: newHash })).status).toBe(200);
    expect((await door('/api/backup/catalog', { hash: newHash })).status).toBe(401);
    // A first setup interrupted after phase 1: the second hash alone opens the door for its key only.
    expect((await door('/api/backup/catalog', { key: newKey, hash: null, next: newHash })).status).toBe(200);
    expect((await door('/api/backup/catalog', { hash: null, next: newHash })).status).toBe(401);
  });

  it('no BACKUP_KEY_SHA256 → 404 not_found; a wrong key → 401 backup_key_invalid; an ern_ token or a session → 401', async () => {
    // Unset: the door does not exist, and answers exactly as a route that does not exist.
    const missing = await send('GET', '/api/olmayan-yol', null);
    for (const path of ['/api/backup/catalog', '/api/backup/rows/pages', '/api/backup/ids/history', '/api/backup/cell/pages/title?key=1&offset=0']) {
      const res = await door(path, { hash: null });
      expect(res.status, path).toBe(404);
      expect(res.headers.get('content-type')).toBe(missing.headers.get('content-type'));
      expect(await res.json()).toEqual(await missing.clone().json());
    }
    expect(await (await door('/api/backup/rows/history/by-id', { hash: null, method: 'POST', body: '[]' })).json()).toEqual({ error: 'Bulunamadı.', code: 'not_found' });

    const invalid = { error: 'Yedek anahtarı geçersiz.', code: 'backup_key_invalid' };
    const otherKey = `erb_${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;
    const token = await mintToken(owner);
    const refusals: [string, { key?: string | null; headers?: Record<string, string> }][] = [
      ['a wrong key', { key: otherKey }],
      ['a short key', { key: 'erb_kisa' }],
      ['the key hash itself', { key: HASH }],
      ['no key', { key: null }],
      ['an ern_ token', { key: token }],
      ['a session', { key: null, headers: { cookie: owner.cookie } }],
      ['a session and a wrong key', { key: otherKey, headers: { cookie: owner.cookie } }],
    ];
    for (const [what, opts] of refusals) {
      const res = await door('/api/backup/catalog', opts);
      expect(res.status, what).toBe(401);
      expect(await res.json(), what).toEqual(invalid);
    }
    // The key is checked before anything about the route: a skip table answers 401 too.
    expect((await door('/api/backup/rows/sessions', { key: otherKey })).status).toBe(401);
    expect((await door('/api/backup/rows/history/by-id', { key: null, method: 'POST', body: '[]' })).status).toBe(401);
    // The right key opens it, and other routes are unchanged.
    expect((await door('/api/backup/catalog')).status).toBe(200);
    expect((await send('GET', '/api/tree', owner)).status).toBe(200);
  });

  it('catalog lists pages with alias rid and key [rid], history with key [id], changes as append, the meta epoch and the last migration name', async () => {
    const res = await door('/api/backup/catalog');
    expect(res.headers.get('cache-control')).toBe('no-store');
    const c = (await res.json()) as Catalog;
    expect(table('pages')).toMatchObject({ kind: 'full', alias: 'rid', key: ['rid'], without_rowid: false, foreign: [] });
    expect(table('pages').columns.slice(0, 3)).toEqual(['rid', 'id', 'parent_id']);
    expect(table('pages').columns).toContain('content_md');
    // A generated column is derived and cannot be inserted: not listed, not dumped.
    expect(table('pages').columns).not.toContain('search_acl');
    expect(c.tables.find((t) => t.name === 'history')).toMatchObject({ kind: 'segment', alias: null, key: ['id'], without_rowid: false });
    expect(c.tables.find((t) => t.name === 'changes')).toMatchObject({ kind: 'append', alias: 'seq', key: ['seq'] });
    expect(c.tables.find((t) => t.name === 'acl_grants')).toMatchObject({ kind: 'full', alias: null, key: ['acl_id', 'principal'] });
    expect([...c.tables.find((t) => t.name === 'favorites')!.foreign].sort()).toEqual(['pages', 'users']);
    // Skip tables are listed with their class only: their columns are never read.
    expect(c.tables.find((t) => t.name === 'sessions')).toEqual({ name: 'sessions', kind: 'skip', columns: [], alias: null, key: null, without_rowid: false, foreign: [], references: [] });
    expect(c.epoch).toBe(await env.DB.prepare(`SELECT value FROM meta WHERE key = 'epoch'`).first<string>('value'));
    const applied = (await env.DB.prepare('SELECT name FROM d1_migrations ORDER BY id').all<{ name: string }>()).results.map((r) => r.name);
    expect(c.migrations).toEqual(applied);
    expect(c.migrations.at(-1)).toMatch(/^\d{4}_.*\.sql$/);
    expect(c.schema_version).toBe(applied.at(-1));
    expect(c.next).toBeNull();
    expect(Math.abs(c.at - Date.now())).toBeLessThan(60_000);
    expect(c.tables.map((t) => t.name)).toEqual([...c.tables.map((t) => t.name)].sort());
  });

  it('rows of pages come in rid order, at most 500 per answer and at most 1,500,000 UTF-8 bytes, and the cursor walks every row exactly once', async () => {
    const { rows, answers } = await walk('pages');
    const rids = rows.map((r) => r[0] as number);
    const want = (await env.DB.prepare('SELECT rid FROM pages ORDER BY rid').all<{ rid: number }>()).results.map((r) => r.rid);
    expect(want.length).toBeGreaterThanOrEqual(1203);
    expect(rids).toEqual(want);
    // Both limits cut a window: 500 short rows, then windows that stop at 1,500,000 bytes.
    expect(answers.some((a) => a.n === WINDOW_ROWS)).toBe(true);
    expect(answers.some((a) => a.n < WINDOW_ROWS && a.next !== null && a.bytes > WINDOW_BYTES - 20_000)).toBe(true);
    // The cursor is the rid of the window's last row.
    expect(answers[0]!.next).toBe(rids[answers[0]!.n - 1]);
    // Cells are the stored values, Turkish text byte for byte, in catalog column order.
    const cols = table('pages').columns;
    const one = rows.find((r) => String(r[cols.indexOf('title')]) === 'Çalışma 1100')!;
    const stored = (await env.DB.prepare('SELECT * FROM pages WHERE rid = ?').bind(one[0]).first<Record<string, unknown>>())!;
    expect(Object.fromEntries(cols.map((c, i) => [c, one[i]]))).toEqual(Object.fromEntries(cols.map((c) => [c, stored[c]])));
    expect(one[cols.indexOf('content_md')]).toContain('çalışma ğüş');
  });

  it('a 1.7 MB CJK body comes as {$big} with its length in bytes, and its hex pieces of 500,000 source bytes join to the stored text', async () => {
    const page = await insertPage({ title: 'Büyük CJK', createdBy: owner.id, teamspace: space });
    const text = '漢字かな交じり文。'.repeat(63_000);
    const size = bytesOf(text);
    expect(size).toBeGreaterThan(1_690_000);
    await env.DB.prepare('UPDATE pages SET content_md = ? WHERE id = ?').bind(text, page).run();
    const rid = (await env.DB.prepare('SELECT rid FROM pages WHERE id = ?').bind(page).first<number>('rid'))!;
    const w = await window('pages', rid - 1);
    const cols = table('pages').columns;
    expect(w.rows[0]![0]).toBe(rid);
    expect(w.rows[0]![cols.indexOf('content_md')]).toEqual({ $big: size, t: 't' });
    expect(w.rows[0]![cols.indexOf('title')]).toBe('Büyük CJK');
    expect(new TextDecoder().decode(await pieces('pages', 'content_md', rid))).toBe(text);
  });

  it('a 1.8 MB gzip snapshot comes back in hex pieces of 500,000 source bytes that join to the stored blob', async () => {
    const page = await insertPage({ title: 'Sürümlü', createdBy: owner.id, teamspace: space });
    const gz = await gzip(randomBytes(1_799_000));
    expect(gz.byteLength).toBeGreaterThan(1_799_000);
    const id = crypto.randomUUID();
    await env.DB.prepare(`INSERT INTO history (id, page_id, at, actors, kind, snapshot, bytes) VALUES (?1, ?2, ?3, '[]', 'auto', ?4, ?5)`)
      .bind(id, page, Date.now(), gz, gz.byteLength).run();
    const res = await door('/api/backup/rows/history/by-id', { method: 'POST', body: JSON.stringify([id]) });
    expect(res.status).toBe(200);
    const w = (await res.json()) as Window;
    const cols = table('history').columns;
    expect(w.rows).toHaveLength(1);
    expect(w.rows[0]![cols.indexOf('snapshot')]).toEqual({ $big: gz.byteLength, t: 'b' });
    expect(await pieces('history', 'snapshot', [id])).toEqual(gz);
    // An offset past the end answers an empty piece with the size; an unknown row or column is 404.
    const past = await door(`/api/backup/cell/history/snapshot?key=${encodeURIComponent(JSON.stringify([id]))}&offset=${gz.byteLength + 10}`);
    expect([past.status, await past.text(), past.headers.get('x-total-bytes')]).toEqual([200, '', String(gz.byteLength)]);
    expect((await door(`/api/backup/cell/history/snapshot?key=${encodeURIComponent(JSON.stringify([crypto.randomUUID()]))}&offset=0`)).status).toBe(404);
    expect((await door(`/api/backup/cell/history/nope?key=${encodeURIComponent(JSON.stringify([id]))}&offset=0`)).status).toBe(404);
    for (const q of [`key=${encodeURIComponent(JSON.stringify([id]))}&offset=-1`, `key=${encodeURIComponent(JSON.stringify([id]))}&offset=x`, 'key=12&offset=0', 'key=%5B&offset=0']) {
      expect((await door(`/api/backup/cell/history/snapshot?${q}`)).status, q).toBe(400);
    }
  });

  it('a row whose cells are each under 400,000 bytes but total over 1,500,000 comes alone with its largest cells as {$big}', async () => {
    const page = await insertPage({ title: 'Dolu satır', createdBy: owner.id, teamspace: space });
    const cell = (n: number, ch: string) => ch.repeat(n);
    const values = { content_json: cell(399_000, 'j'), content_md: cell(395_000, 'm'), content_text: cell(390_000, 't'), computed: cell(385_000, 'c') };
    await env.DB.prepare('UPDATE pages SET content_json = ?1, content_md = ?2, content_text = ?3, computed = ?4 WHERE id = ?5')
      .bind(values.content_json, values.content_md, values.content_text, values.computed, page).run();
    const rid = (await env.DB.prepare('SELECT rid FROM pages WHERE id = ?').bind(page).first<number>('rid'))!;
    // A window that starts at an ordinary row stops before the full row ...
    const before = await window('pages', rid - 2);
    expect(before.rows.map((r) => r[0])).toEqual([rid - 1]);
    expect(before.next).toBe(rid - 1);
    // ... and the full row then comes alone, its largest cell as {$big}, the others whole.
    const w = await window('pages', rid - 1);
    const cols = table('pages').columns;
    expect(w.rows).toHaveLength(1);
    expect(w.rows[0]![0]).toBe(rid);
    expect(w.bytes).toBeLessThanOrEqual(WINDOW_BYTES);
    expect(w.next).toBe(rid);
    expect(w.rows[0]![cols.indexOf('content_json')]).toEqual({ $big: 399_000, t: 't' });
    expect(w.rows[0]![cols.indexOf('content_md')]).toBe(values.content_md);
    expect(w.rows[0]![cols.indexOf('content_text')]).toBe(values.content_text);
    expect(w.rows[0]![cols.indexOf('computed')]).toBe(values.computed);
    expect(new TextDecoder().decode(await pieces('pages', 'content_json', rid))).toBe(values.content_json);
    // The walk goes on after it.
    expect((await window('pages', rid)).rows[0]?.[0] ?? null).not.toBe(rid);
    // Every statement of this answer (pages has the most columns) stays under remote D1's 100,000-byte statement limit.
    const lengths: number[] = [];
    const db = new Proxy(env.DB, {
      get: (target, prop) => (prop === 'prepare' ? (sql: string) => (lengths.push(bytesOf(sql)), target.prepare(sql)) : Reflect.get(target, prop)),
    });
    expect((await door(`/api/backup/rows/pages?after=${rid - 1}`, { db })).status).toBe(200);
    expect(lengths).toHaveLength(4);
    // Measured 62,043 bytes after the Plans 6–8 merge (pages gained columns); 80,000 keeps a margin under 100,000.
    expect(Math.max(...lengths)).toBeLessThan(80_000);
  });

  it('a blob cell under 400,000 bytes is {$b: hex}; integers, reals, text and NULL keep their types', async () => {
    await env.DB.batch([
      env.DB.prepare('CREATE TABLE IF NOT EXISTS backup_probe (id INTEGER PRIMARY KEY, i INTEGER, r REAL, t TEXT, b BLOB, n TEXT, any_col)'),
      env.DB.prepare('CREATE TABLE IF NOT EXISTS backup_probe_nopk (a TEXT, b INTEGER)'),
    ]);
    const blob = randomBytes(150_000);
    const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('').toUpperCase();
    const text = 'Çağrı "tırnak" \\ ters\nsatır\t\u0001 😀';
    await env.DB.batch([
      env.DB.prepare('INSERT INTO backup_probe (id, i, r, t, b, n, any_col) VALUES (1, ?1, ?2, ?3, ?4, NULL, ?5)').bind(9_007_199_254_740_991, 0.1 + 0.2, text, new Uint8Array([0, 1, 2, 255]), -2.5e-7),
      env.DB.prepare('INSERT INTO backup_probe (id, i, r, t, b, n, any_col) VALUES (2, -7, 2.0, ?1, ?2, NULL, 1e300)').bind('', blob),
      env.DB.prepare(`INSERT INTO backup_probe_nopk (a, b) VALUES ('bir', 1), ('iki', 2), (NULL, NULL)`),
    ]);
    catalog = (await (await door('/api/backup/catalog')).json()) as Catalog;
    expect(table('backup_probe')).toMatchObject({ kind: 'full', alias: 'id', key: ['id'], columns: ['id', 'i', 'r', 't', 'b', 'n', 'any_col'] });
    const w = await window('backup_probe');
    expect(w.rows).toEqual([
      [1, 9_007_199_254_740_991, 0.1 + 0.2, text, { $b: '000102FF' }, null, -2.5e-7],
      [2, -7, 2, '', { $b: hex(blob) }, null, 1e300],
    ]);
    expect(w.next).toBeNull();
    // A table without a PRIMARY KEY pages by rowid, and each row starts with it.
    expect(table('backup_probe_nopk')).toMatchObject({ kind: 'full', alias: null, key: null, columns: ['a', 'b'] });
    const nopk = await window('backup_probe_nopk');
    expect(nopk.rows).toEqual([[1, 'bir', 1], [2, 'iki', 2], [3, null, null]]);
    expect((await window('backup_probe_nopk', 1)).rows.map((r) => r[0])).toEqual([2, 3]);
    // The limit is on the cell's JSON: a 199,995-byte blob ({"$b":"…"} = 399,999 bytes) stays whole, one byte more is $big.
    await env.DB.prepare('INSERT INTO backup_probe (id, b) VALUES (3, ?1), (4, ?2)').bind(randomBytes(199_995), randomBytes(199_996)).run();
    const edge = await window('backup_probe', 2);
    expect(JSON.stringify(edge.rows[0]![4]).length).toBe(BIG_CELL_BYTES - 1);
    expect(edge.rows[1]![4]).toEqual({ $big: 199_996, t: 'b' });
  });

  it('history is walked by id, not rowid; ids answers [id, bytes, at] and walks every id once; by-id returns exactly the asked rows and ignores unknown ids', async () => {
    // 20,100 versions whose ids fall as their rowids rise.
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20100)
       INSERT INTO history (id, page_id, at, actors, kind, snapshot, bytes) SELECT printf('v%05d', 20100 - i), 'p', 1000 + i, '[]', 'auto', X'00', 1 FROM n`,
    ).run();
    const cols = table('history').columns;
    const want = (await env.DB.prepare('SELECT id FROM history ORDER BY id').all<{ id: string }>()).results.map((r) => r.id);
    const { rows } = await walk('history');
    expect(rows.map((r) => r[cols.indexOf('id')])).toEqual(want);

    const ids: [string, number, number][] = [];
    const answers: number[] = [];
    let after: Cursor | undefined;
    for (;;) {
      const res = await door(`/api/backup/ids/history${after === undefined ? '' : `?after=${encodeURIComponent(JSON.stringify(after))}`}`);
      expect(res.status).toBe(200);
      const a = (await res.json()) as { ids: [string, number, number][]; next: Cursor | null };
      ids.push(...a.ids);
      answers.push(a.ids.length);
      if (a.next === null) break;
      expect(a.next).toEqual([a.ids.at(-1)![0]]);
      after = a.next;
    }
    expect(answers[0]).toBe(20_000);
    expect(ids.map((x) => x[0])).toEqual(want);
    // [id, bytes, at]: `at` is the row's; bytes are its cells' source bytes (text and blobs by length, 8 a number).
    const v1 = ids.find((x) => x[0] === 'v00100')!;
    expect(v1).toEqual(['v00100', 6 + 1 + 8 + 2 + 4 + 1 + 8 + 3, 1000 + 20_000]);

    const asked = ['v00007', 'v12345', crypto.randomUUID(), 'v00001', 'yok'];
    const res = await door('/api/backup/rows/history/by-id', { method: 'POST', body: JSON.stringify(asked) });
    expect(res.status).toBe(200);
    const byId = (await res.json()) as Window;
    expect(byId.rows.map((r) => r[cols.indexOf('id')])).toEqual(['v00001', 'v00007', 'v12345']);
    expect(byId.next).toBeNull();
    const stored = await env.DB.prepare(`SELECT at FROM history WHERE id = 'v12345'`).first<number>('at');
    expect(byId.rows[2]![cols.indexOf('at')]).toBe(stored);
    // At most 500 ids, a JSON array of strings, ≤ 40,000 bytes; by-id is for segment tables.
    const refused: [string, string, number][] = [
      ['history', JSON.stringify(Array.from({ length: 501 }, (_, i) => `v${i}`)), 400],
      ['history', '{"ids": []}', 400],
      ['history', '[1, 2]', 400],
      ['history', 'nope', 400],
      ['history', JSON.stringify(['x'.repeat(40_001)]), 413],
      ['pages', '["a"]', 404],
    ];
    for (const [name, body, status] of refused) {
      expect((await door(`/api/backup/rows/${name}/by-id`, { method: 'POST', body })).status, body.slice(0, 40)).toBe(status);
    }
  });

  it('sessions → 404 backup_table_unknown; a table name with a quote → 404', async () => {
    const unknown = { error: 'Bu tablo yedeklenmiyor.', code: 'backup_table_unknown' };
    for (const path of [
      '/api/backup/rows/sessions', '/api/backup/rows/d1_migrations', '/api/backup/rows/pages_fts', '/api/backup/rows/pages_fts_data',
      '/api/backup/rows/sqlite_sequence', '/api/backup/rows/_cf_KV', '/api/backup/rows/olmayan', '/api/backup/rows/PAGES',
      `/api/backup/rows/${encodeURIComponent('pages"; DROP TABLE users; --')}`, `/api/backup/rows/${encodeURIComponent('pa"ges')}`,
      '/api/backup/ids/pages', '/api/backup/ids/sessions', '/api/backup/cell/sessions/token_hash?key=%5B%22x%22%5D&offset=0',
    ]) {
      const res = await door(path);
      expect(res.status, path).toBe(404);
      expect(await res.json(), path).toEqual(unknown);
    }
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM users').first<number>('n')).toBeGreaterThan(0);
    // A cursor that is not the table's: 400.
    for (const after of ['x', '"1"', '[1]', '1.5', '{"a":1}']) {
      expect((await door(`/api/backup/rows/pages?after=${encodeURIComponent(after)}`)).status, after).toBe(400);
    }
    expect((await door(`/api/backup/rows/acl_grants?after=${encodeURIComponent('["a"]')}`)).status).toBe(400);
  });

  it('page_links (WITHOUT ROWID) seeded with 1,200 links is walked once with a JSON-array cursor', async () => {
    // Plan 6 Task 6's real table (0024_links.sql), written through the page room's D1-copy statements
    // (refStatements, a baseline copy of each linking page): 30 pages each linking to the same 40.
    const ids = (await env.DB.prepare('SELECT id FROM pages ORDER BY rid LIMIT 40').all<{ id: string }>()).results.map((r) => r.id);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM page_links').first<number>('n')).toBe(0);
    await env.DB.batch(ids.slice(0, 30).flatMap((from) => refStatements(env.DB, from, { pages: ids, users: [] }, null, []).statements));
    catalog = (await (await door('/api/backup/catalog')).json()) as Catalog;
    expect(table('page_links')).toMatchObject({ kind: 'full', alias: null, key: ['to_id', 'from_id'], without_rowid: true, columns: ['from_id', 'to_id'] });
    const { rows, answers } = await walk('page_links');
    expect(rows).toHaveLength(1200);
    expect(answers.map((a) => a.n)).toEqual([500, 500, 200]);
    expect(answers[0]!.next).toEqual([rows[499]![1], rows[499]![0]]);
    const want = (await env.DB.prepare('SELECT from_id, to_id FROM page_links ORDER BY to_id, from_id').all<{ from_id: string; to_id: string }>()).results;
    expect(rows).toEqual(want.map((r) => [r.from_id, r.to_id]));
    expect(new Set(rows.map((r) => `${r[0]} ${r[1]}`)).size).toBe(1200);
  });
});
