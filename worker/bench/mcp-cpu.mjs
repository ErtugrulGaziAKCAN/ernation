#!/usr/bin/env node
// CPU of the MCP connector's requests (Task 17, spec §12; free plan: 10 ms CPU
// per request). workerd under `wrangler dev` and the vitest pool do not report
// CPU time and freeze timers during execution, so this runs the real Worker
// bundle (esbuild, the same sources) in Node, whose V8 is the engine Workers
// use, against a D1 stand-in on node:sqlite with every migration applied and
// an in-memory KV. For each request it reports the Worker's own JavaScript CPU
// (process.cpuUsage, with the time SQLite spends executing statements taken
// out: on Cloudflare that runs in D1, not in the Worker) and the number of D1
// round trips (each costs the Worker about 1 ms of CPU, measured on Atlas).
//
// Usage: node worker/bench/mcp-cpu.mjs [--runs 30] [--only <part of a request's name>]
import { build } from 'esbuild';
import { wasmModules } from './wasm-node.mjs';
import { readdirSync, readFileSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const here = dirname(fileURLToPath(import.meta.url));
const worker = join(here, '..');
const RUNS = Number(process.argv[process.argv.indexOf('--runs') + 1]) || 30;
const ONLY = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : null;

// --- bundle the Worker for Node --------------------------------------------
const out = mkdtempSync(join(tmpdir(), 'ernation-cpu-'));
await build({
  entryPoints: [join(worker, 'src/index.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  outfile: join(out, 'worker.mjs'),
  loader: { '.md': 'text' },
  logLevel: 'error',
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  plugins: [wasmModules, {
    name: 'cloudflare-workers-shim',
    setup(b) {
      b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: 'cf', namespace: 'shim' }));
      b.onLoad({ filter: /.*/, namespace: 'shim' }, () => ({ contents: 'export class WorkerEntrypoint {} export class DurableObject {} export const env = {};', loader: 'js' }));
    },
  }],
});
// Workers-only API the Worker uses (constant-time compare).
if (!crypto.subtle.timingSafeEqual) {
  const { timingSafeEqual } = await import('node:crypto');
  crypto.subtle.timingSafeEqual = (a, b) => timingSafeEqual(new Uint8Array(a.buffer ?? a, a.byteOffset ?? 0, a.byteLength), new Uint8Array(b.buffer ?? b, b.byteOffset ?? 0, b.byteLength));
}
const { default: app } = await import(pathToFileURL(join(out, 'worker.mjs')).href);
rmSync(out, { recursive: true, force: true });

// --- D1 on node:sqlite -------------------------------------------------------
const sql = new DatabaseSync(':memory:');
for (const f of readdirSync(join(worker, 'migrations')).filter((f) => f.endsWith('.sql')).sort()) sql.exec(readFileSync(join(worker, 'migrations', f), 'utf8'));
let sqliteCpu = 0; // µs spent inside SQLite
let roundTrips = 0;
const cpu = () => { const u = process.cpuUsage(); return u.user + u.system; };
const toSql = (v) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v);
function exec(text, values) {
  const t0 = cpu();
  try {
    const st = sql.prepare(text);
    if (st.columns().length) {
      const rows = st.all(...values).map((r) => ({ ...r }));
      return { results: rows, success: true, meta: { changes: 0, rows_read: rows.length, last_row_id: 0 } };
    }
    const r = st.run(...values);
    return { results: [], success: true, meta: { changes: Number(r.changes), rows_read: 0, last_row_id: Number(r.lastInsertRowid) } };
  } finally {
    sqliteCpu += cpu() - t0;
  }
}
function stmt(text, values = []) {
  return {
    text, values,
    bind: (...v) => stmt(text, v.map(toSql)),
    all: async () => { roundTrips++; return exec(text, values); },
    run: async () => { roundTrips++; return exec(text, values); },
    first: async (col) => { roundTrips++; const r = exec(text, values).results[0]; return r === undefined ? null : col ? r[col] ?? null : r; },
    raw: async () => { roundTrips++; return exec(text, values).results.map((r) => Object.values(r)); },
  };
}
const DB = {
  prepare: (text) => stmt(text),
  batch: async (list) => {
    roundTrips++;
    const t0 = cpu();
    sql.exec('BEGIN');
    sqliteCpu += cpu() - t0;
    try {
      const res = list.map((s) => exec(s.text, s.values));
      const t1 = cpu(); sql.exec('COMMIT'); sqliteCpu += cpu() - t1;
      return res;
    } catch (e) { sql.exec('ROLLBACK'); throw e; }
  },
};

// --- KV in memory ------------------------------------------------------------
const kvMap = new Map();
const KV = {
  get: async (k, o) => { const e = kvMap.get(k); if (!e) return null; const type = typeof o === 'string' ? o : o?.type; return type === 'json' ? JSON.parse(e.v) : e.v; },
  getWithMetadata: async (k, o) => ({ value: await KV.get(k, o), metadata: kvMap.get(k)?.m ?? null }),
  put: async (k, v, o = {}) => { kvMap.set(k, { v: typeof v === 'string' ? v : JSON.stringify(v), m: o.metadata ?? null }); },
  delete: async (k) => { kvMap.delete(k); },
  list: async ({ prefix = '', limit = 1000 } = {}) => ({
    keys: [...kvMap.keys()].filter((k) => k.startsWith(prefix)).slice(0, limit).map((name) => ({ name, metadata: kvMap.get(name).m })),
    list_complete: true,
  }),
};

// Page rooms: content writes are one RPC to the page's Durable Object, which converts the
// markdown and copies D1 on its own CPU budget; only the Worker's side is measured here. A
// comment-thread write (Plan 6 Task 3) is one `threadOp` RPC too, answered with the thread.
const threadAnswer = (body, op = {}) => {
  const at = new Date();
  return {
    type: 'thread', id: op.thread_id ?? crypto.randomUUID(), createdAt: at, updatedAt: at, resolved: false, metadata: { anchor: 'page' },
    comments: [{ type: 'comment', id: op.comment_id ?? crypto.randomUUID(), userId: 'x', createdAt: at, updatedAt: at, reactions: [], metadata: { author: { id: 'x', name: 'Sahip' } }, body }],
  };
};
const roomStub = {
  writeContent: async () => ({ ok: true, editedAt: Date.now() }),
  // Plan 7 Task 4: anchor / match edits plan and apply in the room (its CPU is the DO's).
  editContent: async () => ({ ok: true, edited_at: Date.now(), warnings: [] }),
  // The answered thread carries the op's ids (Plan 7 Task 6's routes answer the comment they wrote).
  threadOp: async (op) => ({ ok: true, thread: threadAnswer(op.body, op) }),
  // Plan 7 Task 5: block reads and writes build Notion's JSON in the room (its CPU is blocks-cpu.mjs's).
  blockChildren: async () => ({ ok: true, text: blockList }),
  blockOps: async () => ({ ok: true, text: blockList }),
};
/** A room's answer to GET children: 100 paragraph blocks (recorded shape). */
const blockList = JSON.stringify({
  object: 'list',
  results: Array.from({ length: 100 }, (_, i) => ({
    object: 'block', id: crypto.randomUUID(), parent: { type: 'page_id', page_id: crypto.randomUUID() }, created_time: '2026-12-01T00:00:00.000Z', last_edited_time: '2026-12-01T00:00:00.000Z',
    created_by: { object: 'user', id: 'x' }, last_edited_by: { object: 'user', id: 'x' }, has_children: false, archived: false, in_trash: false, type: 'paragraph',
    paragraph: { rich_text: [{ type: 'text', text: { content: `Paragraf ${i} ${'metin '.repeat(30)}`, link: null }, annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: 'default' }, plain_text: `Paragraf ${i}`, href: null }], color: 'default' },
  })),
  next_cursor: '100', has_more: true, type: 'block', block: {},
});
const PAGE_ROOM = { idFromName: (n) => n, get: () => roomStub };
// The Workspace DO (Plan 4 Task 8): row values and queries are one RPC each, answered with JSON
// text the DO builds (recorded shapes below); only the Worker's side is measured here.
let dbAnswers = {};
const workspaceStub = {
  query: async () => ({ ok: true, value: dbAnswers.query }),
  rows: async () => ({ ok: true, value: dbAnswers.row }),
  createRows: async (_by, _db, rows) => ({ ok: true, value: dbAnswers.created(rows.length) }),
  writeValues: async () => ({ ok: true, value: dbAnswers.written }),
  duplicatePages: async () => ({ ok: true, value: dbAnswers.duplicated }),
  exportCsv: async () => ({ ok: true, value: dbAnswers.csv }),
  // Plan 7 Task 8: MCP query mode sql; the DO builds the tables and its SqlRunner runs the statement.
  sql: async () => ({ ok: true, value: dbAnswers.sql }),
};
const WORKSPACE = { idFromName: (n) => n, get: () => workspaceStub };
// The Files object (Plan 7 Task 7, create-attachment): the bytes stream to it; it runs on its own budget.
const filesStub = {
  // The bytes are read by the object (its own CPU budget), not by the Worker: the stub does not read them.
  put: async (_id, _page, body, size) => { await body.cancel(); return { ok: true, chunks: Math.max(1, Math.ceil(size / 1048576)), bytes: size }; },
  deleteFile: async () => {},
};
const FILES = { idFromName: (n) => n, get: () => filesStub };
// The backup door (Plan 9 Task 1): a key made for this run; the Worker holds only its SHA-256.
const backupKey = `erb_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')}`;
const BACKUP_KEY_SHA256 = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(backupKey))).toString('hex');
const env = { DB, OAUTH_KV: KV, BOOTSTRAP_SECRET: 'bench-bootstrap', FILE_URL_SECRET: 'bench-file-url-secret-of-32-characters!', PAGE_ROOM, WORKSPACE, FILES, API_LIMIT: { limit: async () => ({ success: true }) }, BACKUP_KEY_SHA256 };
const ctx = () => ({ waitUntil() {}, passThroughOnException() {}, props: {} });
const ORIGIN = 'https://ernation.bench';
const call = (path, init = {}) => app.fetch(new Request(ORIGIN + path, init), { ...env }, ctx());

// --- a workspace -------------------------------------------------------------
const b64 = (n) => Buffer.from(crypto.getRandomValues(new Uint8Array(n))).toString('base64url');
const json = (method, body, headers = {}) => ({ method, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const inv = await (await call('/auth/invite', json('POST', { email: 'owner@bench.test' }, { 'x-bootstrap': 'bench-bootstrap' }))).json();
const joined = await call('/auth/join', json('POST', { token: inv.url.split('#')[1], name: 'Sahip', key: b64(32), salt: b64(16) }));
const cookie = /ern_session=[^;]*/.exec(joined.headers.get('set-cookie'))[0];
const ts = (await (await call('/api/teamspaces', json('POST', { name: 'Genel', access: 'open' }, { cookie }))).json()).teamspace.id;
const token = (await (await call('/api/tokens', json('POST', { label: 'Ölçüm' }, { cookie }))).json()).token;
// 3,000 pages whose titles share a word, and 400 top-level pages in the teamspace.
// Ids are UUID-shaped, as the app makes them (the tools refuse anything else as page_not_found).
sql.prepare(`WITH RECURSIVE n(i, h) AS (SELECT 1, lower(hex(randomblob(16))) UNION ALL SELECT i + 1, lower(hex(randomblob(16))) FROM n WHERE i < 3000)
  INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, search_title, search_body, position, created_by, created_at, edited_by, edited_at)
  SELECT substr(h, 1, 8) || '-' || substr(h, 9, 4) || '-4' || substr(h, 14, 3) || '-8' || substr(h, 18, 3) || '-' || substr(h, 21, 12), ?1, 'teamspace', 'teamspace', ?1, 't:' || ?1, 'Belge ' || i, 'belge ' || i, '', 'b' || printf('%05d', i), 'x', 1, 'x', 1 FROM n`).run(ts);

// A 401-page subtree for the search `in` filter: a root, 20 children, 19 grandchildren under each.
const dalRoot = crypto.randomUUID();
sql.prepare(`INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, search_title, search_body, position, created_by, created_at, edited_by, edited_at)
  VALUES (?1, ?2, 'teamspace', 'teamspace', ?2, 't:' || ?2, 'Dal kökü', 'dal koku', '', 'a2', 'x', 1, 'x', 1)`).run(dalRoot, ts);
for (let i = 0; i < 20; i++) {
  const kid = crypto.randomUUID();
  sql.prepare(`INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, search_title, search_body, position, created_by, created_at, edited_by, edited_at)
    VALUES (?1, ?2, 'page', 'teamspace', ?3, 't:' || ?3, ?4, ?5, '', ?6, 'x', 1, 'x', 1)`).run(kid, dalRoot, ts, `Dal belgesi ${i}`, `dal belgesi ${i}`, `c${i}`);
  for (let j = 0; j < 19; j++) {
    sql.prepare(`INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, search_title, search_body, position, created_by, created_at, edited_by, edited_at)
      VALUES (?1, ?2, 'page', 'teamspace', ?3, 't:' || ?3, ?4, ?5, '', ?6, 'x', 1, 'x', 1)`).run(crypto.randomUUID(), kid, ts, `Dal belgesi alt ${j}`, `dal belgesi alt ${j}`, `d${j}`);
  }
}

// A page with a 50 KB body (markdown in D1, as the room copies it).
const body50 = Array.from({ length: 500 }, (_, i) => `Paragraf ${i}: ${'içerik '.repeat(13)}`).join('\n').slice(0, 50_000);
const bodyPage = crypto.randomUUID();
sql.prepare(`INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, search_title, search_body, content_md, content_edited_at, position, created_by, created_at, edited_by, edited_at)
  VALUES (?1, ?2, 'teamspace', 'teamspace', ?2, 't:' || ?2, 'Uzun gövde', 'uzun govde', '', ?3, 1, 'a0', 'x', 1, 'x', 1)`).run(bodyPage, ts, body50);
// The largest body a D1 row holds (~1.7 MB of markdown) and the largest single write (200,000 characters).
const body17 = Array.from({ length: 17_000 }, (_, i) => `Satır ${i}: ${'çok uzun gövde '.repeat(6)}`).join('\n').slice(0, 1_700_000);
const bigPage = crypto.randomUUID();
sql.prepare(`INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, search_title, search_body, content_md, content_edited_at, position, created_by, created_at, edited_by, edited_at)
  VALUES (?1, ?2, 'teamspace', 'teamspace', ?2, 't:' || ?2, 'Dolu gövde', 'dolu govde', '', ?3, 1, 'a1', 'x', 1, 'x', 1)`).run(bigPage, ts, body17);
// Plan 7 Task 4: bodies naming pages (a page mention a paragraph, one of a page that does not exist,
// so the reader cannot see it): fetch masks it, reading the part as blocks and writing it again.
const missing = crypto.randomUUID();
const mentions50 = Array.from({ length: 300 }, (_, i) => `Paragraf ${i}: <mention-page id="${dalRoot}">Dal kökü</mention-page> ${'içerik '.repeat(8)}`).join('\n') + `\nSon: <mention-page id="${missing}">Gizli</mention-page>`;
const mentionPage = crypto.randomUUID();
sql.prepare(`INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, search_title, search_body, content_md, content_edited_at, position, created_by, created_at, edited_by, edited_at)
  VALUES (?1, ?2, 'teamspace', 'teamspace', ?2, 't:' || ?2, 'Anan gövde', 'anan govde', '', ?3, 1, 'a3', 'x', 1, 'x', 1)`).run(mentionPage, ts, mentions50);
const hidden17 = `<mention-page id="${missing}">Gizli</mention-page> başta\n` + body17.slice(0, 1_650_000);
const hiddenBigPage = crypto.randomUUID();
sql.prepare(`INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, search_title, search_body, content_md, content_edited_at, position, created_by, created_at, edited_by, edited_at)
  VALUES (?1, ?2, 'teamspace', 'teamspace', ?2, 't:' || ?2, 'Gizli anan dolu gövde', 'gizli anan dolu govde', '', ?3, 1, 'a4', 'x', 1, 'x', 1)`).run(hiddenBigPage, ts, hidden17);
// Dense (P7-R62): a hidden mention on every line and an image every fourth, ~1.7 MB; and a part
// of images only (their file ids never force the masked path when the reader sees the page).
const dense17 = Array.from({ length: 13_000 }, (_, i) =>
  i % 4 === 3 ? `<image src="/api/files/${dalRoot}/${crypto.randomUUID()}" name="resim-${i}.png"/>` : `Satır ${i}: <mention-page id="${missing}">Gizli</mention-page> ${'metin '.repeat(14)}`,
).join('\n').slice(0, 1_700_000);
const densePage = crypto.randomUUID();
sql.prepare(`INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, search_title, search_body, content_md, content_edited_at, position, created_by, created_at, edited_by, edited_at)
  VALUES (?1, ?2, 'teamspace', 'teamspace', ?2, 't:' || ?2, 'Yoğun gizli', 'yogun gizli', '', ?3, 1, 'a5', 'x', 1, 'x', 1)`).run(densePage, ts, dense17);
const images17 = Array.from({ length: 16_000 }, (_, i) => `<image src="/api/files/${dalRoot}/${crypto.randomUUID()}" name="resim-${i}.png"/>\nAçıklama ${i}`).join('\n').slice(0, 1_700_000);
const imagesPage = crypto.randomUUID();
sql.prepare(`INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, search_title, search_body, content_md, content_edited_at, position, created_by, created_at, edited_by, edited_at)
  VALUES (?1, ?2, 'teamspace', 'teamspace', ?2, 't:' || ?2, 'Resimli', 'resimli', '', ?3, 1, 'a6', 'x', 1, 'x', 1)`).run(imagesPage, ts, images17);
const replace200 = Array.from({ length: 2_000 }, (_, i) => `Paragraf ${i} ${'ğüşıöç '.repeat(13)}`).join('\n').slice(0, 200_000);
const body10 = (i) => `# Sayfa ${i}\n` + 'Gövde satırı içerik. '.repeat(476).slice(0, 9_980); // 20 of them: just under 200,000
const append20 = Array.from({ length: 200 }, (_, i) => `- Madde ${i}: ${'ek '.repeat(30)}`).join('\n').slice(0, 20_000);

// A "Görevler" database of 12 properties (a status, options, a relation with a rollup over a
// "Projeler" database, a formula) and the DO's agent-format answers for it.
const projeler = crypto.randomUUID();
const gorevler = crypto.randomUUID();
const opt = (name, i) => ({ id: `o${i}${name.length}`, name, color: 'default' });
const durum = ['Yapılacak', 'Sürüyor', 'Bitti'].map(opt);
const etiket = ['acil', 'sonra', 'müşteri', 'iç', 'hata'].map(opt);
const schema = {
  properties: [
    { id: 'title', name: 'Ad', type: 'title', config: {} },
    { id: 'durum', name: 'Durum', type: 'status', config: { options: durum, groups: [{ id: 'to_do', option_ids: [durum[0].id] }, { id: 'in_progress', option_ids: [durum[1].id] }, { id: 'complete', option_ids: [durum[2].id] }], default: durum[0].id } },
    { id: 'etiket', name: 'Etiketler', type: 'multi_select', config: { options: etiket } },
    { id: 'tarih', name: 'Tarih', type: 'date', config: { date_format: 'full', time_format: '24' } },
    { id: 'kisi', name: 'Sorumlu', type: 'people', config: { limit: null } },
    { id: 'puan', name: 'Puan', type: 'number', config: { format: 'number', decimals: null, show_as: 'number', color: 'green', divide_by: 100 } },
    { id: 'tel', name: 'Telefon', type: 'phone', config: {} },
    { id: 'tamam', name: 'Tamam', type: 'checkbox', config: {} },
    { id: 'no', name: 'No', type: 'unique_id', config: { prefix: 'GOREV' } },
    { id: 'proje', name: 'Proje', type: 'relation', config: { target: projeler, partner: null, limit: null } },
    { id: 'butce', name: 'Bütçe', type: 'rollup', config: { relation: 'proje', target: 'b', function: 'sum' } },
    { id: 'iki', name: 'İki kat', type: 'formula', config: { expression: 'prop("Puan") * 2' } },
  ],
  sub_items: null,
};
const views = [{ id: crypto.randomUUID(), name: '', type: 'table', filter: null, sorts: [], group_by: null, sub_group_by: null, sub_items: 'parents_and_children', hidden: [], widths: {}, order: [], open_in: 'side', calculations: {} }];
for (const [id, title, sch, prefix] of [[projeler, 'Projeler', { properties: [{ id: 'title', name: 'Ad', type: 'title', config: {} }, { id: 'b', name: 'Bütçe', type: 'number', config: {} }], sub_items: null }, null], [gorevler, 'Görevler', schema, 'GOREV']]) {
  sql.prepare(`INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, position, created_by, created_at, edited_by, edited_at)
    VALUES (?1, ?2, 'teamspace', 'database', 'teamspace', ?2, 't:' || ?2, ?3, ?3, '', ?4, 'x', 1, 'x', 1)`).run(id, ts, title, `c${title}`);
  sql.prepare(`INSERT INTO databases (page_id, schema, views, uid_prefix) VALUES (?1, ?2, ?3, ?4)`).run(id, JSON.stringify(sch), JSON.stringify(views), prefix);
}
// One row of Görevler (GOREV-1) for update-page, and a page under it as a move target by its address.
const gorevRow = crypto.randomUUID();
sql.prepare(`INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, position, unique_num, created_by, created_at, edited_by, edited_at)
  VALUES (?1, ?2, 'database', 'row', 'teamspace', ?3, 't:' || ?3, 'Satır', 'satir', '', 'a0', 1, 'x', 1, 'x', 1)`).run(gorevRow, gorevler, ts);
const agentRow = (i) => ({
  id: crypto.randomUUID(), url: `${ORIGIN}/p/${crypto.randomUUID()}`, title: `Görev ${i}: raporu gözden geçir`, icon: null, level: 'full', unique_id: `GOREV-${i + 1}`,
  properties: {
    Ad: `Görev ${i}: raporu gözden geçir`, Durum: durum[i % 3].name, Etiketler: [etiket[i % 5].name, etiket[(i + 2) % 5].name],
    Tarih: { start: '2026-12-0' + ((i % 9) + 1), end: null, tz: null }, Sorumlu: ['owner@bench.test'], Puan: i, Telefon: '+90 555 000 00 00', Tamam: i % 2 === 0,
    No: { prefix: 'GOREV', number: i + 1 }, Proje: [`${ORIGIN}/p/${projeler}`], Bütçe: 1000 + i, 'İki kat': 2 * i,
  },
  properties_edited_at: new Date(1_700_000_000_000 + i).toISOString(),
});
const pageRow = (i) => ({ id: crypto.randomUUID(), title: `Satır ${i}`, icon: null, kind: 'row', level: 'full', parent_id: gorevler, position: `a${i}`, locked: false });
dbAnswers = {
  query: JSON.stringify({ version: 7, total: 250, rows: Array.from({ length: 100 }, (_, i) => agentRow(i)), next_cursor: 'eyJkIjoieCIsIm8iOjEwMCwidiI6N30' }),
  row: JSON.stringify({ database: { id: gorevler, title: 'Görevler', schema }, row: agentRow(1) }),
  created: (n) => JSON.stringify({ rows: Array.from({ length: n }, (_, i) => agentRow(i)), pages: Array.from({ length: n }, (_, i) => pageRow(i)) }),
  written: JSON.stringify({ row: agentRow(3) }),
  // Workspace.duplicatePages' answer: the copy's page JSON and where it is (Plan 4 Task 9).
  duplicated: JSON.stringify({ page: { ...pageRow(1), kind: 'page', parent_id: ts, parent_kind: 'teamspace', cover: null, locked: false }, parent: { kind: 'teamspace', id: ts } }),
  // P5-R85: grouped by the exact title of 10,000 rows, the DO answers its first 1000 groups.
  grouped: JSON.stringify({
    version: 7, total: 1000, rows: Array.from({ length: 100 }, (_, i) => ({ ...agentRow(i), group: `Görev ${i}: raporu gözden geçir` })),
    groups: Array.from({ length: 1000 }, (_, i) => ({ key: `Görev ${i}: raporu gözden geçir`, value: `Görev ${i}: raporu gözden geçir`, count: 1 })),
    groups_truncated: true, groups_total: 10000, note: 'Only the first 1000 of 10000 groups are listed. Their rows are left out; filter the query to reach the others.',
    next_cursor: 'eyJkIjoieCIsIm8iOjEwMCwidiI6N30',
  }),
};
// Plan 7 Task 3: the DO's Notion-shaped answer to POST /v1/data_sources/:id/query, 100 page objects of
// Görevler's 12 properties (as Atlas reads them, every property), recorded from toNotionPage's shapes.
const rich = (t) => [{ type: 'text', text: { content: t, link: null }, annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: 'default' }, plain_text: t, href: null }];
const notionPage = (i) => {
  const id = crypto.randomUUID();
  const at = new Date(1_700_000_000_000 + i * 60_000).toISOString();
  return {
    object: 'page', id, created_time: at, last_edited_time: at, created_by: { object: 'user', id: 'x' }, last_edited_by: { object: 'user', id: 'x' },
    cover: null, icon: null, parent: { type: 'data_source_id', data_source_id: gorevler, database_id: gorevler }, archived: false, in_trash: false, is_locked: false,
    properties: {
      Ad: { id: 'title', type: 'title', title: rich(`Görev ${i}: raporu gözden geçir`) },
      Durum: { id: 'durum', type: 'status', status: { id: durum[i % 3].id, name: durum[i % 3].name, color: 'default' } },
      Etiketler: { id: 'etiket', type: 'multi_select', multi_select: [etiket[i % 5], etiket[(i + 2) % 5]].map((o) => ({ id: o.id, name: o.name, color: o.color })) },
      Tarih: { id: 'tarih', type: 'date', date: { start: `2026-12-0${(i % 9) + 1}`, end: null, time_zone: null } },
      Sorumlu: { id: 'kisi', type: 'people', people: [{ object: 'user', id: 'x', name: 'Sahip' }], has_more: false },
      Puan: { id: 'puan', type: 'number', number: i },
      Telefon: { id: 'tel', type: 'phone_number', phone_number: '+90 555 000 00 00' },
      Tamam: { id: 'tamam', type: 'checkbox', checkbox: i % 2 === 0 },
      No: { id: 'no', type: 'unique_id', unique_id: { prefix: 'GOREV', number: i + 1 } },
      Proje: { id: 'proje', type: 'relation', relation: [{ id: projeler }], has_more: false },
      Bütçe: { id: 'butce', type: 'rollup', rollup: { type: 'number', number: 1000 + i, function: 'sum' } },
      'İki kat': { id: 'iki', type: 'formula', formula: { type: 'number', number: 2 * i } },
    },
    url: `${ORIGIN}/p/${id}`, public_url: null,
  };
};
dbAnswers.notion = JSON.stringify({ object: 'list', results: Array.from({ length: 100 }, (_, i) => notionPage(i)), next_cursor: 'eyJkIjoieCIsImsiOltdLCJpZCI6IngifQ', has_more: true, type: 'page_or_data_source', page_or_data_source: {} });
const v1Headers = () => ({ authorization: `Bearer ${token}`, 'notion-version': '2025-09-03', 'content-type': 'application/json' });

// Export (Plan 6 Task 9): four page bodies of ~480 KB (420,000 characters; a 1.5 MB answer stops
// after three), 1,000 page ids to check, and the DO's answer of 1,000 CSV lines.
const exportBody = (i) => JSON.stringify([{ id: `b${i}`, type: 'paragraph', props: {}, content: [{ type: 'text', text: `Gövde ${i} ${'dışa aktarılan metin '.repeat(25_000)}`.slice(0, 420_000), styles: {} }], children: [] }]);
const exportPages = Array.from({ length: 4 }, () => crypto.randomUUID()).sort();
for (const [i, id] of exportPages.entries()) {
  sql.prepare(`INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, search_title, search_body, content_json, position, created_by, created_at, edited_by, edited_at)
    VALUES (?1, ?2, 'teamspace', 'teamspace', ?2, 't:' || ?2, ?3, '', '', ?4, ?5, 'x', 1, 'x', 1)`).run(id, ts, `Dışa ${i}`, exportBody(i), `e${i}`);
}
const visibleIds = sql.prepare(`SELECT id FROM pages WHERE parent_id = ? LIMIT 1000`).all(ts).map((r) => r.id);
dbAnswers.csv = JSON.stringify({
  header: null,
  csv: Array.from({ length: 1000 }, (_, i) => `"Görev ${i}: raporu gözden geçir",Sürüyor,"acil, iç",2 Aralık 2026,Sahip,${i},+90 555 000 00 00,Evet,GOREV-${i + 1},Proje A,${1000 + i},${2 * i}\r\n`).join(''),
  rows: Array.from({ length: 1000 }, (_, i) => ({ id: crypto.randomUUID(), title: `Görev ${i}: raporu gözden geçir`, has_body: i % 3 === 0 })),
  next_cursor: 'eyJkIjoieCIsIm8iOjEwMDAsInYiOjd9',
});
{
  const first = await (await call('/api/export/pages', json('POST', { ids: exportPages }, { cookie }))).json();
  const bytes = new TextEncoder().encode(JSON.stringify(first)).length;
  if (first.pages.length !== 3 || first.next === null || bytes < 1_000_000 || bytes > 2_000_000) throw new Error(`the export pages case answers ${first.pages.length} bodies, ${bytes} bytes`);
  console.log(`export pages case: ${first.pages.length} bodies, ${bytes} bytes`);
}
// Plan 7 Task 6: a page with 50 comment threads of 4 comments each (200 comments of ~200 characters,
// one in ten mentioning a page), read by get-comments and GET /v1/comments; a database is the data source search's.
const commentPage = crypto.randomUUID();
sql.prepare(`INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, search_title, search_body, position, created_by, created_at, edited_by, edited_at)
  VALUES (?1, ?2, 'teamspace', 'teamspace', ?2, 't:' || ?2, 'Yorumlu sayfa', 'yorumlu sayfa', '', 'a3', 'x', 1, 'x', 1)`).run(commentPage, ts);
const ownerId = sql.prepare(`SELECT id FROM users WHERE email = 'owner@bench.test'`).get().id;
for (let t = 0; t < 50; t++) {
  const tid = crypto.randomUUID();
  sql.prepare(`INSERT INTO comment_threads (id, page_id, anchor, created_by, created_at, updated_at) VALUES (?1, ?2, 'page', ?3, ?4, ?4)`).run(tid, commentPage, ownerId, 1000 + t);
  for (let c = 0; c < 4; c++) {
    const content = [{ type: 'text', text: `Yorum ${t}.${c}: ${'gözden geçirilecek bölüm '.repeat(8)}`, styles: {} }];
    if (c === 0 && t % 5 === 0) content.push({ type: 'mention', props: { kind: 'page', id: bodyPage, label: 'Uzun gövde', date: '' } });
    const body = JSON.stringify([{ id: crypto.randomUUID(), type: 'paragraph', props: { textColor: 'default', backgroundColor: 'default', textAlignment: 'left' }, content, children: [] }]);
    sql.prepare(`INSERT INTO comments (id, page_id, thread_id, author_id, body, body_text, created_at) VALUES (?1, ?2, ?3, ?4, ?5, '', ?6)`)
      .run(crypto.randomUUID(), commentPage, tid, ownerId, body, 2000 + t * 10 + c);
  }
}
const v1 = (method, path, body) => call(path, {
  method,
  headers: { authorization: `Bearer ${token}`, 'notion-version': '2025-09-03', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
  ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
});

const attachment2mb = Buffer.alloc(1024 * 1024, 0x5a).toString('base64'); // the 1 MiB cap, decoded (P7-R89)
const attachmentText = JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'tools/call', params: { name: 'create-attachment', arguments: { page: '@PAGE@', name: 'iki.bin', data_base64: attachment2mb } } });
let attachmentReady = null;
// As bytes: the client encodes the text, not the Worker (the runtime hands the Worker a byte stream).
const attachmentBody = () => (attachmentReady ??= new TextEncoder().encode(attachmentText.replace('@PAGE@', bodyPage)));
// Backup door (Plan 9 Task 1): 12 pages of ~150 KB of Turkish text after the pages above, so one rows answer
// stops at 1,500,000 bytes; and a piece of the 1.7 MB body (500,000 source bytes, 1 MB of hex).
const backupAfter = sql.prepare('SELECT MAX(rid) AS r FROM pages').get().r;
for (let i = 0; i < 12; i++) {
  sql.prepare(`INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, search_title, search_body, content_md, position, created_by, created_at, edited_by, edited_at)
    VALUES (?1, ?2, 'teamspace', 'teamspace', ?2, 't:' || ?2, ?3, '', '', ?4, ?5, 'x', 1, 'x', 1)`).run(crypto.randomUUID(), ts, `Yedek ${i}`, `Yedek ${i} ${'çalışma ğüş öç '.repeat(7_000)}`, `y${i}`);
}
const bigRid = sql.prepare('SELECT rid FROM pages WHERE id = ?').get(bigPage).rid;
const backup = (path) => call(path, { headers: { authorization: `Bearer ${backupKey}` } });
{
  const res = await backup(`/api/backup/rows/pages?after=${backupAfter}`);
  const text = await res.text();
  const bytes = new TextEncoder().encode(text).length;
  const rows = JSON.parse(text).rows.length;
  if (res.status !== 200 || rows < 5 || rows >= 12 || bytes < 1_200_000 || bytes > 1_500_000) throw new Error(`the backup rows case answers ${res.status}, ${rows} rows, ${bytes} bytes`);
  console.log(`backup rows case: ${rows} rows, ${bytes} bytes`);
  const piece = await backup(`/api/backup/cell/pages/content_md?key=${bigRid}&offset=500000`);
  if (piece.status !== 200 || (await piece.text()).length !== 1_000_000) throw new Error('the backup cell case does not answer a 500,000-byte piece');
}
const rowProps = (i) => ({ Durum: 'Sürüyor', Etiketler: ['acil', 'yeni'], Tarih: '2026-12-05', Sorumlu: ['owner@bench.test'], Puan: i, Telefon: '+90 555', Proje: [`${ORIGIN}/p/${projeler}`] });

let rpcId = 1;
const mcpHeaders = { 'content-type': 'application/json', authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' };
const mcp = (method, params = {}) =>
  call('/mcp', json('POST', { jsonrpc: '2.0', id: rpcId++, method, params }, { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' }));
const tool = async (name, args) => {
  const res = await mcp('tools/call', { name, arguments: args });
  const text = await res.text();
  const line = text.split('\n').find((l) => l.startsWith('data:'));
  const result = JSON.parse(line ? line.slice(5) : text).result;
  if (result.isError) throw new Error(`${name}: ${result.content[0].text}`);
  return JSON.parse(result.content[0].text);
};

/** A REST call with the owner's session that must answer 200. */
const rest = async (path, body) => {
  const res = await call(path, json('POST', body, { cookie }));
  if (res.status !== 200) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  return res;
};

/** CPU (ms) of one request: total minus SQLite, and its D1 round trips. */
async function measure(fn) {
  sqliteCpu = 0; roundTrips = 0;
  const t0 = cpu();
  const res = await fn();
  // A refused call would measure the refusal: stop instead.
  if (res?.status >= 400 || (res?.text && /"isError":true/.test(await res.clone().text()))) throw new Error(`the measured call was refused: ${current}: ${res?.status} ${(await res.text()).slice(0, 300)}`);
  const total = cpu() - t0;
  return { worker: (total - sqliteCpu) / 1000, sqlite: sqliteCpu / 1000, d1: roundTrips };
}
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const p90 = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length * 0.9)]; };

const scenarios = [
  ['initialize', () => mcp('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'bench', version: '0' } })],
  ['tools/list', () => mcp('tools/list')],
  ['search "bel" (3,000 matches)', () => mcp('tools/call', { name: 'search', arguments: { query: 'bel' } })],
  // Plan 6 Task 1: POST /api/search (REST shape; the MCP tool above is its 'mcp' shape).
  ['POST /api/search best "bel" (3,000 matches)', () => rest('/api/search', { q: 'bel' })],
  ['POST /api/search edited_desc "bel" (1,000 of 3,000 matches)', () => rest('/api/search', { q: 'bel', sort: 'edited_desc' })],
  ['POST /api/search "belgesi" in a 401-page subtree', () => rest('/api/search', { q: 'belgesi', in: [dalRoot] })],
  ['POST /api/search best "bel", a filter no one matches (1,000 matches read)', () => rest('/api/search', { q: 'bel', created_by: ['00000000-0000-4000-8000-000000000000'] })],
  ['fetch', async () => { const id = (await tool('search', { query: 'belge 17' })).results[0].id; return () => mcp('tools/call', { name: 'fetch', arguments: { id } }); }],
  ['get-teamspace (≤ 100 of 3,000 top pages)', () => mcp('tools/call', { name: 'get-teamspace', arguments: { id: ts } })],
  ['create-pages ×20', () => mcp('tools/call', { name: 'create-pages', arguments: { parent: { type: 'teamspace', id: ts }, pages: Array.from({ length: 20 }, (_, i) => ({ title: `Yeni ${i}` })) } })],
  ['move-pages ×3', 'move'],
  ['update-page', 'update'],
  ['fetch (50 KB body)', () => mcp('tools/call', { name: 'fetch', arguments: { id: bodyPage } })],
  ['update-page append 20 KB', () => mcp('tools/call', { name: 'update-page', arguments: { id: bodyPage, content: { mode: 'append', markdown: append20 } } })],
  ['update-page insert (after an anchor, 20 KB)', () => mcp('tools/call', { name: 'update-page', arguments: { id: bodyPage, content: { mode: 'insert', markdown: append20, after: '## Başlık' }, if_unchanged_since: new Date().toISOString() } })],
  ['update-page update (5 matches)', () => mcp('tools/call', { name: 'update-page', arguments: { id: bodyPage, content: { mode: 'update', updates: Array.from({ length: 5 }, (_, i) => ({ old_str: `eski ${i}`, new_str: `yeni ${i}` })) } } })],
  ['update-page replace 200,000 chars', () => mcp('tools/call', { name: 'update-page', arguments: { id: bodyPage, content: { mode: 'replace', markdown: replace200 }, if_unchanged_since: new Date().toISOString() } })],
  ['create-pages ×20 at the body cap (20 × 10,000 chars)', () => mcp('tools/call', { name: 'create-pages', arguments: { parent: { type: 'page', id: bodyPage }, pages: Array.from({ length: 20 }, (_, i) => ({ title: `Gövdeli ${i}`, content: body10(i) })) } })],
  ['fetch (1.7 MB body, first part)', () => mcp('tools/call', { name: 'fetch', arguments: { id: bigPage } })],
  ['fetch (50 KB body, 300 mentions, one of a page the reader cannot see: masked)', () => mcp('tools/call', { name: 'fetch', arguments: { id: mentionPage } })],
  ['fetch (1.7 MB body with a hidden mention, first part: masked)', () => mcp('tools/call', { name: 'fetch', arguments: { id: hiddenBigPage } })],
  ['fetch (1.7 MB body, a hidden mention on every line and images: masked, budgeted part)', () => mcp('tools/call', { name: 'fetch', arguments: { id: densePage } })],
  ['fetch (1.7 MB body of images the reader sees, first part)', () => mcp('tools/call', { name: 'fetch', arguments: { id: imagesPage } })],
  ['fetch (1.7 MB body, last part)', () => mcp('tools/call', { name: 'fetch', arguments: { id: bigPage, content_offset: 1_600_000 } })],
  // Databases (Plan 4 Task 8); the Workspace DO answers with recorded JSON (its own CPU is db-cpu.mjs's).
  ['fetch database (12 properties, a rollup target)', () => mcp('tools/call', { name: 'fetch', arguments: { id: gorevler } })],
  ['query (100 rows, DO stubbed)', () => mcp('tools/call', { name: 'query', arguments: { database: gorevler, filter: { and: [{ property: 'Durum', condition: 'equals', value: 'Sürüyor' }, { property: 'Tarih', condition: 'this_week' }] }, sorts: [{ property: 'Puan', direction: 'descending' }] } })],
  ['create-pages ×20 rows with properties (DO stubbed)', () => mcp('tools/call', { name: 'create-pages', arguments: { parent: { type: 'database', id: gorevler }, pages: Array.from({ length: 20 }, (_, i) => ({ title: `Satır ${i}`, properties: rowProps(i) })) } })],
  ['update-page properties of a row (DO stubbed)', () => mcp('tools/call', { name: 'update-page', arguments: { id: gorevRow, properties: rowProps(3), properties_if_unchanged_since: new Date().toISOString() } })],
  ['update-page properties of GOREV-1 (address; DO stubbed)', () => mcp('tools/call', { name: 'update-page', arguments: { id: 'GOREV-1', properties: rowProps(3) } })],
  ['move-pages ×3 under GOREV-1 (one address lookup)', 'moveRow'],
  // Plan 4 Task 9: the Worker resolves the id and passes the DO's JSON through.
  ['duplicate-page (DO stubbed)', () => mcp('tools/call', { name: 'duplicate-page', arguments: { id: gorevRow } })],
  // Plan 6 Task 3: a comment write over REST (session, pageAccess, one threadOp RPC; the room stubbed).
  ['POST /api/pages/:id/threads, a short comment (room stubbed)', () => call(`/api/pages/${bodyPage}/threads`, json('POST', {
    initialComment: { body: [{ type: 'paragraph', content: [{ type: 'text', text: 'Bu bölümü gözden geçirelim.', styles: {} }] }] }, metadata: { anchor: 'page' },
  }, { cookie }))],
  ['POST /api/pages/:id/threads, a 16 KB comment (room stubbed)', () => call(`/api/pages/${bodyPage}/threads`, json('POST', {
    initialComment: { body: [{ type: 'paragraph', content: [{ type: 'text', text: 'uzun yorum '.repeat(1450), styles: {} }] }] }, metadata: { anchor: 'page' },
  }, { cookie }))],
  // Plan 7 Task 6: Notion-shaped search and comments (the room stubbed for the write).
  ['POST /v1/search "bel" page_size 100 (50 of 3,000 matches)', () => v1('POST', '/v1/search', { query: 'bel', page_size: 100 })],
  ['POST /v1/search empty query (50 most recent of ~3,500 pages)', () => v1('POST', '/v1/search', { page_size: 100 })],
  ['POST /v1/search filter data_source (2 databases, 12 properties)', () => v1('POST', '/v1/search', { filter: { property: 'object', value: 'data_source' } })],
  ['GET /v1/comments (100 of 200 comments)', () => v1('GET', `/v1/comments?block_id=${commentPage}`)],
  ['POST /v1/comments (room stubbed)', () => v1('POST', '/v1/comments', { parent: { page_id: commentPage }, rich_text: [{ type: 'text', text: { content: 'Ölçülen yorum' } }] })],
  ['get-comments (200 comments)', () => mcp('tools/call', { name: 'get-comments', arguments: { page: commentPage } })],
  ['search "belge 1" titles, bodies and row values (MCP, Task 6 default)', () => mcp('tools/call', { name: 'search', arguments: { query: 'belge 1' } })],
  // Plan 6 Task 9: export through the web session (an access token is refused, F26); D1 builds the JSON.
  ['POST /api/export/pages (1.5 MB answer)', () => call('/api/export/pages', json('POST', { ids: exportPages }, { cookie }))],
  ['POST /api/export/visible (1,000 ids)', () => call('/api/export/visible', json('POST', { ids: visibleIds }, { cookie }))],
  ['POST /api/databases/:id/export (DO stubbed with 1,000 recorded CSV lines)', () => call(`/api/databases/${gorevler}/export`, json('POST', { tz: 'Europe/Istanbul', locale: 'tr', cursor: 'eyJkIjoieCIsIm8iOjEwMDAsInYiOjd9' }, { cookie }))],
  // Plan 9 Task 7: the whole-workspace export's plan (the owner's session): D1 builds the 2,000 pages' JSON, the Worker joins strings.
  ['POST /api/export/workspace/plan (2,000 pages, first call with the count and spaces)', () => call('/api/export/workspace/plan', json('POST', {}, { cookie }))],
  // Plan 7 Task 3: Atlas's query through /v1 (token, pageAccess with the data source lookup, one DO
  // call whose 100 page objects pass through), and a data source read (its schema parsed and masked here).
  ['POST /v1/data_sources/:id/query (100 rows, DO stubbed with recorded text)', () => {
    workspaceStub.query = async () => ({ ok: true, value: dbAnswers.notion });
    return call(`/v1/data_sources/${gorevler}/query?filter_properties=title`, {
      method: 'POST', headers: v1Headers(),
      body: JSON.stringify({ page_size: 100, filter: { timestamp: 'last_edited_time', last_edited_time: { on_or_after: '2026-12-01T10:03:00Z' } }, sorts: [{ timestamp: 'last_edited_time', direction: 'ascending' }] }),
    });
  }],
  ['GET /v1/data_sources/:id (12 properties, a relation and a rollup)', () => call(`/v1/data_sources/${gorevler}`, { headers: v1Headers() })],
  // Plan 7 Task 5: a block walk's call (token, one statement finding the page with the caller's
  // level, one room call whose 100 blocks pass through), and an append of 100 blocks (parsed here).
  ['GET /v1/blocks/:page/children (100 blocks, room stubbed with recorded text)', () => call(`/v1/blocks/${bodyPage}/children`, { headers: v1Headers() })],
  ['PATCH /v1/blocks/:page/children, 100 blocks (34 toggles with 2 children; room stubbed)', () => call(`/v1/blocks/${bodyPage}/children`, {
    method: 'PATCH', headers: v1Headers(),
    body: JSON.stringify({ children: Array.from({ length: 100 }, (_, i) => (i % 3 === 0
      ? { type: 'toggle', toggle: { rich_text: [{ type: 'text', text: { content: `Yeni bölüm ${i}` } }], children: [
        { type: 'paragraph', paragraph: { rich_text: [{ text: { content: 'iç '.repeat(30) } }] } },
        { type: 'to_do', to_do: { rich_text: [{ text: { content: 'yapılacak' } }], checked: false } },
      ] } }
      : { type: 'paragraph', paragraph: { rich_text: [{ type: 'text', text: { content: `Yeni paragraf ${i} ${'metin '.repeat(25)}` }, annotations: { bold: i % 2 === 0 } }] } })) }),
  })],
  ['GET /api/changes?rows=1 (idle)', () => call('/api/changes?since=999999999&rows=1', { headers: { cookie } })],
  // Plan 7 Task 8: SQL mode over two data sources: one D1 read (both sources' access) and one DO call.
  ['query mode sql over 2 data sources (100 rows; DO stubbed)', () => mcp('tools/call', {
    name: 'query',
    arguments: { mode: 'sql', data_sources: [`collection://${gorevler}`, `collection://${projeler}`], query: `SELECT g."Ad", count(*) FROM "collection://${gorevler}" g, json_each(g."Proje") j JOIN "collection://${projeler}" p ON p.url = j.value WHERE g."Durum" = ? GROUP BY 1`, params: ['Sürüyor'] },
  })],
  // Plan 9 Task 1: the backup door; D1 builds the answer, the Worker joins strings (schema lookup + window = 2 D1 calls).
  ['backup rows 1.5 MB', () => backup(`/api/backup/rows/pages?after=${backupAfter}`)],
  ['backup cell piece', () => backup(`/api/backup/cell/pages/content_md?key=${bigRid}&offset=500000`)],
  // P5-R85: the largest grouped answer (1000 groups + 100 rows, ~150 KB) through the JSON-RPC answer.
  // Plan 7 Task 7 review (F3, P7-R81): create-attachment at its 1 MB data_base64 cap (a 1.4 MB JSON-RPC body; P7-R89).
  // The request text is built once, outside the measured call (the client's work, not the Worker's).
  // Workers hand the Worker the client's Content-Length; Node's Request does not set it, so it is given here.
  // The Request is built before the measurement (Node copies its body: the client's work).
  ['create-attachment data_base64 1 MB (Files stubbed)', 'attachment'],
  ['create-attachment data_base64 3 bytes (Files stubbed; the baseline)', () => mcp('tools/call', { name: 'create-attachment', arguments: { page: bodyPage, name: 'kucuk.bin', data_base64: 'YWJj' } })],
  ['query grouped by exact title (1000 of 10,000 groups; DO stubbed)', () => {
    workspaceStub.query = async () => ({ ok: true, value: dbAnswers.grouped });
    return mcp('tools/call', { name: 'query', arguments: { database: gorevler, group_by: { property: 'Ad', by: 'exact' } } });
  }],
];

const rows = [];
let current = '';
for (const [name, make] of scenarios) {
  if (ONLY && !name.includes(ONLY)) continue;
  current = name;
  const samples = [];
  let cold = null;
  for (let i = 0; i < RUNS; i++) {
    let fn = make;
    if (make === 'moveRow') {
      const made = await tool('create-pages', { parent: { type: 'teamspace', id: ts }, pages: [{ title: 'A' }, { title: 'B' }, { title: 'C' }] });
      const [a, b, c] = made.pages.map((p) => p.id);
      fn = () => mcp('tools/call', { name: 'move-pages', arguments: { ids: [a, b, c], parent: { type: 'page', id: 'GOREV-1' } } });
    } else if (make === 'move') {
      const made = await tool('create-pages', { parent: { type: 'teamspace', id: ts }, pages: [{ title: 'A' }, { title: 'B' }, { title: 'C' }, { title: 'Hedef' }] });
      const [a, b, c, target] = made.pages.map((p) => p.id);
      fn = () => mcp('tools/call', { name: 'move-pages', arguments: { ids: [a, b, c], parent: { type: 'page', id: target } } });
    } else if (make === 'update') {
      const id = (await tool('create-pages', { parent: { type: 'teamspace', id: ts }, pages: [{ title: 'Ad' }] })).pages[0].id;
      fn = () => mcp('tools/call', { name: 'update-page', arguments: { id, title: `Ad ${i}` } });
    } else if (make === 'attachment') {
      const req = new Request(ORIGIN + '/mcp', { method: 'POST', headers: { ...mcpHeaders, 'content-length': String(attachmentBody().byteLength) }, body: attachmentBody() });
      fn = () => app.fetch(req, { ...env }, ctx());
    } else if (name === 'fetch') {
      fn = await make();
    }
    const m = await measure(fn);
    if (cold === null) cold = m;
    samples.push(m);
  }
  rows.push({
    request: name,
    'first (ms)': cold.worker.toFixed(2),
    'median (ms)': median(samples.map((s) => s.worker)).toFixed(2),
    'p90 (ms)': p90(samples.map((s) => s.worker)).toFixed(2),
    'D1 round trips': samples[0].d1,
    'estimate on Workers (ms)': (median(samples.map((s) => s.worker)) + samples[0].d1).toFixed(1),
    'SQLite here (ms, not Worker CPU)': median(samples.map((s) => s.sqlite)).toFixed(2),
  });
}
console.table(rows);
