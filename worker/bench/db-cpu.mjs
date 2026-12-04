#!/usr/bin/env node
// CPU of the database engine (Plan 4 Task 7, spec §12 "Veritabanı motoru"). Same harness as
// mcp-cpu.mjs: the real Worker bundle (esbuild, the same sources) in Node, whose V8 is the engine
// Workers use, against a D1 stand-in on node:sqlite with every migration applied; the time SQLite
// spends executing statements is taken out (on Cloudflare that runs in D1).
//
// The Workspace DO is instantiated with a fake `ctx` (storage in a Map, no sockets) and called
// directly, as the Worker's RPC would: a DO request was measured ok up to 22 s of CPU, the Worker's
// limit is 10 ms (spec §17).
// Measured over a 3,000-row database ("Görevler": status, number, date, select, a relation to one
// project, a rollup of the project's budget and a formula):
// - a cold query (the cache emptied: rows read in, every touched set evaluated) and a warm one,
//   both with a filter, two sorts and a status group;
// - a value write on the project that cascades the rollup into all 3,000 rows;
// - a formula change that recomputes all 3,000 rows.
// And the Worker's CPU for POST /api/databases/:id/query with the DO call stubbed (it returns a
// recorded 100-row answer): the Worker passes the DO's JSON text through without parsing it.
// Plan 5 Task 1 adds view writes: the DO's PATCH views, the Worker's PATCH views (DO stubbed) and
// GET /api/linked-views/:id (D1 only). Task 2 adds a board query (search, 3 calculations, a status
// group, 25 rows per column), a 500-row ids query, 50-row moves in the DO and the Worker's move and
// linked-view query routes (DO stubbed). P5-R84/R85 add 10,000 rows grouped by the exact title: a
// grouped table (1000 of 10,000 groups) and swimlanes (50 of 10,000), in the DO and through the Worker.
//
// Plan 8 Task 3 adds Notion import batches: the DO applying 13 rows or 13 pages with ~130 KB bodies
// (and the same batch again, all unchanged), and the Worker's POST /api/import/batch with a 1.9 MB
// body and the DO stubbed (the body stream is handed on unread).
//
// Plan 6 Task 10 adds a CSV import: POST …/rows/import with 200 rows in the text-cell form (ten
// typed columns, 49 KB of body) in the DO, and through the Worker with the DO stubbed (the Worker
// parses the body to check its shape and passes it on).
//
// Usage: node worker/bench/db-cpu.mjs [--runs 10]
import { build } from 'esbuild';
import { wasmModules } from './wasm-node.mjs';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const here = dirname(fileURLToPath(import.meta.url));
const worker = join(here, '..');
const RUNS = Number(process.argv[process.argv.indexOf('--runs') + 1]) || 10;
const ROWS = 3000;

// --- bundle the Worker for Node --------------------------------------------
const out = mkdtempSync(join(tmpdir(), 'ernation-db-cpu-'));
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
      b.onLoad({ filter: /.*/, namespace: 'shim' }, () => ({
        contents: 'export class WorkerEntrypoint {} export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export const env = {};',
        loader: 'js',
      }));
    },
  }],
});
if (!crypto.subtle.timingSafeEqual) {
  const { timingSafeEqual } = await import('node:crypto');
  crypto.subtle.timingSafeEqual = (a, b) => timingSafeEqual(new Uint8Array(a.buffer ?? a, a.byteOffset ?? 0, a.byteLength), new Uint8Array(b.buffer ?? b, b.byteOffset ?? 0, b.byteLength));
}
const { default: app, Workspace } = await import(pathToFileURL(join(out, 'worker.mjs')).href);
rmSync(out, { recursive: true, force: true });

// --- D1 on node:sqlite -------------------------------------------------------
const sql = new DatabaseSync(':memory:');
for (const f of readdirSync(join(worker, 'migrations')).filter((f) => f.endsWith('.sql')).sort()) sql.exec(readFileSync(join(worker, 'migrations', f), 'utf8'));
let sqliteCpu = 0;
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
const kvMap = new Map();
const KV = {
  get: async (k) => kvMap.get(k) ?? null,
  getWithMetadata: async (k) => ({ value: kvMap.get(k) ?? null, metadata: null }),
  put: async (k, v) => { kvMap.set(k, v); },
  delete: async (k) => { kvMap.delete(k); },
  list: async () => ({ keys: [], list_complete: true }),
};

// --- the Workspace DO with a fake ctx ----------------------------------------
const stored = new Map();
let alarm = null;
// The DO's own SQLite (version and duplicate bookkeeping, Plan 4 Task 9) on a second node:sqlite.
const doSql = new DatabaseSync(':memory:');
const state = {
  storage: {
    sql: {
      exec: (text, ...values) => {
        const st = doSql.prepare(text);
        const rows = st.columns().length ? st.all(...values.map(toSql)).map((r) => ({ ...r })) : (st.run(...values.map(toSql)), []);
        return { toArray: () => rows, one: () => rows[0], [Symbol.iterator]: () => rows[Symbol.iterator]() };
      },
    },
    get: async (k) => stored.get(k),
    put: async (k, v) => { stored.set(k, v); },
    delete: async (k) => { for (const x of [k].flat()) stored.delete(x); },
    getAlarm: async () => alarm,
    setAlarm: async (t) => { alarm = t; },
    deleteAlarm: async () => { alarm = null; },
  },
  getWebSockets: () => [],
  acceptWebSocket: () => {},
};
const env = { DB, OAUTH_KV: KV, BOOTSTRAP_SECRET: 'bench-bootstrap', PAGE_ROOM: { idFromName: (n) => n, get: () => ({}) }, WORKSPACE_TZ: 'Europe/Istanbul', BACKFILL_AUTOSTART: 'off' };
const inst = new Workspace(state, env);
env.WORKSPACE = { idFromName: (n) => n, get: () => inst };
const ctx = () => ({ waitUntil() {}, passThroughOnException() {}, props: {} });
const ORIGIN = 'https://ernation.bench';
const call = (path, init = {}, e = env) => app.fetch(new Request(ORIGIN + path, init), { ...e }, ctx());
const json = (method, body, headers = {}) => ({ method, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const ok = (r, what) => { if (!r.ok) throw new Error(`${what}: ${r.code} ${JSON.stringify(r.params ?? {})}`); return r.value; };

// --- a workspace with a 3,000-row database -----------------------------------
const b64 = (n) => Buffer.from(crypto.getRandomValues(new Uint8Array(n))).toString('base64url');
const inv = await (await call('/auth/invite', json('POST', { email: 'owner@bench.test' }, { 'x-bootstrap': 'bench-bootstrap' }))).json();
const joined = await call('/auth/join', json('POST', { token: inv.url.split('#')[1], name: 'Sahip', key: b64(32), salt: b64(16) }));
const cookie = /ern_session=[^;]*/.exec(joined.headers.get('set-cookie'))[0];
const ts = (await (await call('/api/teamspaces', json('POST', { name: 'Genel', access: 'open' }, { cookie }))).json()).teamspace.id;
const caller = { ...sql.prepare(`SELECT id, role FROM users WHERE email = 'owner@bench.test'`).get() };
const newDb = async (title, properties) => {
  const res = await call('/api/databases', json('POST', { parent: { kind: 'teamspace', id: ts }, title, properties }, { cookie }));
  if (res.status !== 201) throw new Error(`database: ${await res.text()}`);
  return (await res.json()).page.id;
};
const pid = (schema, name) => schema.properties.find((p) => p.name === name);
const projeler = await newDb('Projeler', [{ name: 'Bütçe', type: 'number' }]);
const gorevler = await newDb('Görevler', [
  { name: 'Durum', type: 'status' },
  { name: 'Puan', type: 'number' },
  { name: 'Tarih', type: 'date' },
  { name: 'Etiket', type: 'select', config: { options: [{ name: 'Kırmızı', color: 'red' }, { name: 'Mavi', color: 'blue' }, { name: 'Yeşil', color: 'green' }] } },
]);
const ps = JSON.parse(sql.prepare('SELECT schema FROM databases WHERE page_id = ?').get(projeler).schema);
const butce = pid(ps, 'Bütçe').id;
const project = JSON.parse(ok(await inst.createRows(caller, projeler, [{ title: 'Proje', values: { [butce]: 1 } }]), 'project')).rows[0].id;
let gs = ok(await inst.updateSchema(caller, gorevler, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target: projeler } } }]), 'relation').schema;
const proje = pid(gs, 'Proje').id;
gs = ok(await inst.updateSchema(caller, gorevler, [
  { op: 'add', property: { name: 'Bütçesi', type: 'rollup', config: { relation: proje, target: butce, function: 'sum' } } },
  { op: 'add', property: { name: 'İki kat', type: 'formula', config: { expression: 'prop("Puan") * 2' } } },
]), 'computed').schema;
const durum = pid(gs, 'Durum');
const etiket = pid(gs, 'Etiket');
const formula = pid(gs, 'İki kat').id;
const opt = (p, i) => p.config.options[i % p.config.options.length].id;
sql.prepare(
  `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
   INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, position, created_by, created_at, edited_by, edited_at, props)
   SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-a' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
          d.id, 'database', 'row', d.space_kind, d.space_id, d.acl_id, 'Görev ' || i, 'gorev ' || i, '', 'a' || printf('%05d', i), ?3, 1764000000000 + i, ?3, 1764000000000 + i,
          json_object(?4, CASE i % 3 WHEN 0 THEN ?5 WHEN 1 THEN ?6 ELSE ?7 END, ?8, i % 100, ?9, json_object('start', date('2026-01-01', '+' || (i % 365) || ' days'), 'end', NULL, 'tz', NULL),
                      ?10, CASE i % 3 WHEN 0 THEN ?11 WHEN 1 THEN ?12 ELSE ?13 END, ?14, json_array(?15))
   FROM n, pages d WHERE d.id = ?1`,
).run(gorevler, ROWS, caller.id, durum.id, opt(durum, 0), opt(durum, 1), opt(durum, 2), pid(gs, 'Puan').id, pid(gs, 'Tarih').id,
  etiket.id, opt(etiket, 0), opt(etiket, 1), opt(etiket, 2), proje, project);

const input = {
  filter: { property: pid(gs, 'Puan').id, condition: 'greater_than', value: 20 },
  sorts: [{ property: etiket.id, direction: 'ascending' }, { property: pid(gs, 'Tarih').id, direction: 'descending' }],
  group_by: { property: durum.id },
  page_size: 100, tz: 'Europe/Istanbul', locale: 'tr', week_start: 'monday',
};
const query = () => inst.query(caller, gorevler, input, { level: 'full' });
const evictAll = () => { for (const id of [...inst.cache.all()].map((d) => d.id)) inst.cache.evict(id); };

/** CPU (ms) of one call without SQLite, and its D1 round trips. */
async function measure(fn) {
  sqliteCpu = 0; roundTrips = 0;
  const t0 = cpu();
  const r = await fn();
  if (r && r.ok === false) throw new Error(`refused: ${r.code}`);
  const total = cpu() - t0;
  return { ms: (total - sqliteCpu) / 1000, sqlite: sqliteCpu / 1000, d1: roundTrips, r };
}
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const p90 = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length * 0.9)]; };

// The first load computes and stores the formula and rollup of every seeded row.
const first = await measure(query);
const answer = first.r.value;
const parsed = JSON.parse(answer);
if (parsed.total === 0 || parsed.rows.length !== 100) throw new Error(`unexpected answer: total ${parsed.total}, ${parsed.rows.length} rows`);

const rows = [];
const report = (name, samples, note = '') =>
  rows.push({
    case: name, 'first (ms)': samples[0].ms.toFixed(1), 'median (ms)': median(samples.map((s) => s.ms)).toFixed(1), 'p90 (ms)': p90(samples.map((s) => s.ms)).toFixed(1),
    'D1 round trips': samples[0].d1, 'SQLite here (ms)': median(samples.map((s) => s.sqlite)).toFixed(1), note,
  });
report('DO: first load (3,000 rows computed and stored)', [first], `total ${parsed.total}`);

let samples = [];
for (let i = 0; i < RUNS; i++) samples.push(await measure(async () => { evictAll(); return query(); }));
report('DO: cold query (filter + 2 sorts + status group, 3,000 rows)', samples);
samples = [];
for (let i = 0; i < RUNS; i++) samples.push(await measure(query));
report('DO: warm query (same)', samples);
samples = [];
for (let i = 0; i < RUNS; i++) samples.push(await measure(() => inst.writeValues(caller, project, { [butce]: 10 + i })));
report('DO: value write cascading a rollup into 3,000 rows', samples);
const rollupId = pid(gs, 'Bütçesi').id;
const cascaded = sql.prepare(`SELECT COUNT(*) AS n FROM pages WHERE parent_id = ? AND kind = 'row' AND computed ->> ('$.' || ?) ->> '$.v' = ?`).get(gorevler, rollupId, 10 + RUNS - 1).n;
if (cascaded !== ROWS) throw new Error(`the cascade reached ${cascaded} rows, not ${ROWS}`);
samples = [];
for (let i = 0; i < RUNS; i++) {
  samples.push(await measure(() => inst.updateSchema(caller, gorevler, [{ op: 'update', id: formula, config: { expression: `prop("Puan") * ${3 + i}` } }])));
}
report('DO: formula change recomputing 3,000 rows', samples);
const k = 3 + RUNS - 1;
const recomputed = sql.prepare(`SELECT COUNT(*) AS n FROM pages WHERE parent_id = ? AND kind = 'row' AND computed ->> ('$.' || ?) ->> '$.v' = (props ->> ('$.' || ?)) * ?`)
  .get(gorevler, formula, pid(gs, 'Puan').id, k).n;
if (recomputed !== ROWS) throw new Error(`the formula change reached ${recomputed} rows, not ${ROWS}`);

// The Worker's side of POST /api/databases/:id/query, the DO stubbed with the recorded answer.
const stubEnv = { ...env, WORKSPACE: { idFromName: (n) => n, get: () => ({ query: async () => ({ ok: true, value: answer }) }) } };
samples = [];
for (let i = 0; i < Math.max(RUNS, 30); i++) {
  samples.push(await measure(async () => {
    const res = await call(`/api/databases/${gorevler}/query`, json('POST', input, { cookie }), stubEnv);
    if (res.status !== 200) throw new Error(`query: ${res.status}`);
    await res.text();
  }));
}
const w = median(samples.map((s) => s.ms));
report('Worker: POST …/query (DO stubbed, 100-row answer)', samples, `estimate on Workers ${(w + samples[0].d1).toFixed(1)} ms (median + 1 ms per D1 round trip)`);

// Views (Plan 5 Task 1): a view set of 10 views (a board, a chart, a form…), then one rename.
const seed = [{ op: 'add', view: { type: 'board', name: 'Pano' } }, { op: 'add', view: { type: 'chart', name: 'Grafik' } }, { op: 'add', view: { type: 'form', name: 'Form' } },
  ...Array.from({ length: 6 }, (_, i) => ({ op: 'add', view: { type: 'table', name: `Tablo ${i}`, filter: input.filter, sorts: input.sorts } }))];
ok(await inst.updateViews(caller, { db: gorevler }, seed), 'views');
const firstView = JSON.parse(sql.prepare('SELECT views FROM databases WHERE page_id = ?').get(gorevler).views)[0].id;
samples = [];
for (let i = 0; i < RUNS; i++) samples.push(await measure(() => inst.updateViews(caller, { db: gorevler }, [{ op: 'update', id: firstView, patch: { name: `Ad ${i}` } }])));
report('DO: PATCH views (rename one of 10 views)', samples);
const viewsAnswer = samples.at(-1).r.value;
const viewsEnv = { ...env, WORKSPACE: { idFromName: (n) => n, get: () => ({ updateViews: async () => ({ ok: true, value: viewsAnswer }) }) } };
samples = [];
for (let i = 0; i < Math.max(RUNS, 30); i++) {
  samples.push(await measure(async () => {
    const res = await call(`/api/databases/${gorevler}/views`, json('PATCH', { ops: [{ op: 'update', id: firstView, patch: { name: 'Ad' } }] }, { cookie }), viewsEnv);
    if (res.status !== 200) throw new Error(`views: ${res.status} ${await res.text()}`);
    await res.text();
  }));
}
const wv = median(samples.map((s) => s.ms));
report('Worker: PATCH …/views (DO stubbed, 10 views)', samples, `estimate on Workers ${(wv + samples[0].d1).toFixed(1)} ms`);
const host = (await (await call('/api/pages', json('POST', { parent: { kind: 'teamspace', id: ts }, title: 'Ev sahibi' }, { cookie }))).json()).page.id;
const link = JSON.parse(ok(await inst.createLinkedView(caller, { host, block: 'blok-1', database: gorevler }), 'link')).link.id;
ok(await inst.updateViews(caller, { link }, seed), 'link views');
samples = [];
for (let i = 0; i < Math.max(RUNS, 30); i++) {
  samples.push(await measure(async () => {
    const res = await call(`/api/linked-views/${link}?database=${gorevler}`, { headers: { cookie } });
    if (res.status !== 200) throw new Error(`linked view: ${res.status} ${await res.text()}`);
    await res.text();
  }));
}
const wl = median(samples.map((s) => s.ms));
report('Worker: GET /api/linked-views/:id (no DO; 10 + 10 views)', samples, `estimate on Workers ${(wl + samples[0].d1).toFixed(1)} ms`);

// Query additions (Plan 5 Task 2): in-view search, 3 calculations over the whole kept set and per
// group, a status board's first 25 rows per column; a 500-row ids read; 50 row moves.
const boardInput = {
  ...input, search: 'görev 1', per_group: 25, page_size: 100,
  calculations: { title: 'count', [pid(gs, 'Puan').id]: 'sum', [formula]: 'average' },
};
const board = await measure(() => inst.query(caller, gorevler, boardInput, { level: 'full' }));
const boardAnswer = JSON.parse(board.r.value);
if (!boardAnswer.calculations?.title || boardAnswer.groups.length !== 3 || boardAnswer.rows.length !== 75) throw new Error(`unexpected board answer: ${boardAnswer.rows.length} rows`);
samples = [];
for (let i = 0; i < RUNS; i++) samples.push(await measure(() => inst.query(caller, gorevler, boardInput, { level: 'full' })));
report('DO: warm query (search + 3 calculations + status group, per_group 25)', samples, `kept ${boardAnswer.total} of ${ROWS}`);
const someIds = sql.prepare(`SELECT id FROM pages WHERE parent_id = ? AND kind = 'row' ORDER BY id LIMIT 500`).all(gorevler).map((r) => r.id);
samples = [];
for (let i = 0; i < RUNS; i++) {
  samples.push(await measure(async () => {
    const r = await inst.query(caller, gorevler, { ids: someIds, tz: 'Europe/Istanbul', locale: 'tr' }, { level: 'full' });
    if (JSON.parse(r.value).rows.length !== 500) throw new Error('ids: not 500 rows');
    return r;
  }));
}
report('DO: ids query (500 rows in one answer)', samples);
// A calendar's window (Plan 5 Task 13): one `range` query over a month grid's 42 days, up to 500
// rows in one answer, on the 3,000 rows (8 or 9 a day).
const calendarInput = { range: { property: pid(gs, 'Tarih').id, from: '2026-03-30', to: '2026-05-10' }, group_by: null, page_size: 500, tz: 'Europe/Istanbul', locale: 'tr', week_start: 'monday' };
samples = [];
let windowRows = 0;
for (let i = 0; i < RUNS; i++) {
  samples.push(await measure(async () => {
    const r = await inst.query(caller, gorevler, calendarInput, { level: 'full' });
    windowRows = JSON.parse(ok(r, 'calendar')).rows.length;
    return r;
  }));
}
report('DO: calendar window (range, 42 days, page_size 500)', samples, `${windowRows} rows in the window`);
samples = [];
for (let i = 0; i < RUNS; i++) samples.push(await measure(async () => { evictAll(); return inst.query(caller, gorevler, calendarInput, { level: 'full' }); }));
report('DO: cold calendar window (cache emptied, same window)', samples, 'Task 13 review: cold cost');
// GET /api/databases/:id of a database whose formulas read 10 related databases of 50 properties
// each (Task 13 review M8): the Worker parses the schemas and types the formulas (formula_types).
const targets = [];
for (let t = 0; t < 10; t++) targets.push(await newDb(`Hedef ${t}`, Array.from({ length: 50 }, (_, i) => ({ name: `Alan ${i}`, type: i % 2 ? 'date' : 'number' }))));
const typed = await newDb('Tipli', []);
ok(await inst.updateSchema(caller, typed, targets.map((target, t) => ({ op: 'add', property: { name: `Bağ ${t}`, type: 'relation', config: { target } } }))), 'relations');
ok(await inst.updateSchema(caller, typed, targets.map((_, t) => ({ op: 'add', property: { name: `Teslim ${t}`, type: 'formula', config: { expression: `prop("Bağ ${t}").first().prop("Alan 1")` } } }))), 'formulas');
samples = [];
for (let i = 0; i < Math.max(RUNS, 30); i++) {
  samples.push(await measure(async () => {
    const res = await call(`/api/databases/${typed}`, { headers: { cookie } });
    if (res.status !== 200) throw new Error(`database: ${res.status} ${await res.text()}`);
    const body = await res.json();
    if (Object.keys(body.database.formula_types ?? {}).length !== 10) throw new Error('formula_types missing');
  }));
}
const wt = median(samples.map((s) => s.ms));
report('Worker: GET /api/databases/:id with formula_types (10 related schemas × 50 properties)', samples, `estimate on Workers ${(wt + samples[0].d1).toFixed(1)} ms`);
const movers = someIds.slice(0, 50);
const moves = movers.map((id, i) => ({ id, after: i === 0 ? someIds[100] : movers[i - 1] }));
samples = [];
for (let i = 0; i < RUNS; i++) samples.push(await measure(() => inst.moveRows(caller, gorevler, moves)));
report('DO: moveRows (50 rows, positions only)', samples);
const statusMoves = movers.slice(0, 50).map((id, i) => ({ id, after: i === 0 ? null : movers[i - 1], group: { property: durum.id, from: null, to: opt(durum, i % 3) } }));
samples = [];
for (let i = 0; i < RUNS; i++) samples.push(await measure(() => inst.moveRows(caller, gorevler, statusMoves)));
report('DO: moveRows (50 rows across status columns)', samples);
const moveAnswer = samples.at(-1).r.value;
const moveEnv = { ...env, WORKSPACE: { idFromName: (n) => n, get: () => ({ moveRows: async () => ({ ok: true, value: moveAnswer }) }) } };
samples = [];
for (let i = 0; i < Math.max(RUNS, 30); i++) {
  samples.push(await measure(async () => {
    const res = await call(`/api/databases/${gorevler}/rows/move`, json('POST', { moves: statusMoves }, { cookie }), moveEnv);
    if (res.status !== 200) throw new Error(`move: ${res.status} ${await res.text()}`);
    await res.text();
  }));
}
const wm = median(samples.map((s) => s.ms));
report('Worker: POST …/rows/move (DO stubbed, 50 rows)', samples, `estimate on Workers ${(wm + samples[0].d1).toFixed(1)} ms`);
const linkEnv = { ...env, WORKSPACE: { idFromName: (n) => n, get: () => ({ query: async () => ({ ok: true, value: boardAnswer && JSON.stringify(boardAnswer) }) }) } };
const linkView = JSON.parse(sql.prepare('SELECT views FROM linked_views WHERE id = ?').get(link).views)[0].id;
samples = [];
for (let i = 0; i < Math.max(RUNS, 30); i++) {
  samples.push(await measure(async () => {
    const res = await call(`/api/databases/${gorevler}/query`, json('POST', { ...boardInput, link, view_id: linkView }, { cookie }), linkEnv);
    if (res.status !== 200) throw new Error(`link query: ${res.status} ${await res.text()}`);
    await res.text();
  }));
}
const wq = median(samples.map((s) => s.ms));
report('Worker: POST …/query with link (DO stubbed, board answer)', samples, `estimate on Workers ${(wq + samples[0].d1).toFixed(1)} ms`);

// P5-R84/R85 group caps on 10,000 rows with distinct titles: a grouped table by the exact title
// (1000 of 10,000 groups, 100 rows), a board by status with swimlanes by the exact title (50 of
// 10,000 lanes, ≤ 500 cards), and the Worker passing the largest answer through.
const BIG = 10_000;
const big = await newDb('On bin', [{ name: 'Durum', type: 'status' }]);
const bigDurum = pid(JSON.parse(sql.prepare('SELECT schema FROM databases WHERE page_id = ?').get(big).schema), 'Durum');
sql.prepare(
  `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
   INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, position, created_by, created_at, edited_by, edited_at, props)
   SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-a' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
          d.id, 'database', 'row', d.space_kind, d.space_id, d.acl_id, 'Kart ' || i, 'kart ' || i, '', 'a' || printf('%05d', i), ?3, 1764000000000 + i, ?3, 1764000000000 + i,
          json_object(?4, CASE i % 3 WHEN 0 THEN ?5 WHEN 1 THEN ?6 ELSE ?7 END)
   FROM n, pages d WHERE d.id = ?1`,
).run(big, BIG, caller.id, bigDurum.id, opt(bigDurum, 0), opt(bigDurum, 1), opt(bigDurum, 2));
const tableInput = { group_by: { property: 'title', by: 'exact' }, page_size: 100, tz: 'Europe/Istanbul', locale: 'tr', week_start: 'monday' };
const lanesInput = { group_by: { property: bigDurum.id }, sub_group_by: { property: 'title', by: 'exact' }, per_group: 25, tz: 'Europe/Istanbul', locale: 'tr', week_start: 'monday' };
const capped = {};
for (const [name, body, check] of [
  ['grouped table by exact title (1000 of 10,000 groups, 100 rows)', tableInput, (a) => a.groups.length === 1000 && a.groups_total === BIG && a.rows.length === 100],
  ['board by status, swimlanes by exact title (50 of 10,000 lanes)', lanesInput, (a) => a.sub_groups.length === 50 && a.sub_groups_total === BIG && a.rows.length <= 500],
]) {
  await inst.query(caller, big, body, { level: 'full' });
  samples = [];
  for (let i = 0; i < RUNS; i++) samples.push(await measure(() => inst.query(caller, big, body, { level: 'full' })));
  const a = JSON.parse(samples[0].r.value);
  if (!check(a)) throw new Error(`unexpected capped answer: ${name}`);
  capped[name] = samples[0].r.value;
  report(`DO: warm ${name}`, samples, `${(samples[0].r.value.length / 1024).toFixed(0)} KB answer`);
  const capEnv = { ...env, WORKSPACE: { idFromName: (n) => n, get: () => ({ query: async () => ({ ok: true, value: capped[name] }) }) } };
  samples = [];
  for (let i = 0; i < Math.max(RUNS, 30); i++) {
    samples.push(await measure(async () => {
      const res = await call(`/api/databases/${big}/query`, json('POST', body, { cookie }), capEnv);
      if (res.status !== 200) throw new Error(`capped query: ${res.status} ${await res.text()}`);
      await res.text();
    }));
  }
  const wc = median(samples.map((s) => s.ms));
  report(`Worker: POST …/query, ${name} (DO stubbed)`, samples, `estimate on Workers ${(wc + samples[0].d1).toFixed(1)} ms`);
}
// CSV import (Plan 6 Task 10): 200 rows of ten typed text cells per call, as the browser sends them.
const aktar = await newDb('Aktarım', [
  { name: 'Durum', type: 'status' }, { name: 'Bitiş', type: 'date' }, { name: 'Not', type: 'rich_text' }, { name: 'Tür', type: 'select' },
  { name: 'Etiketler', type: 'multi_select' }, { name: 'Sorumlu', type: 'people' }, { name: 'Puan', type: 'number' }, { name: 'Bitti', type: 'checkbox' },
  { name: 'Bağlantı', type: 'url' }, { name: 'E-posta', type: 'email' },
]);
const aktarSchema = JSON.parse(sql.prepare('SELECT schema FROM databases WHERE page_id = ?').get(aktar).schema);
const aktarCols = ['title', ...['Durum', 'Bitiş', 'Not', 'Tür', 'Etiketler', 'Sorumlu', 'Puan', 'Bitti', 'Bağlantı', 'E-posta'].map((n) => pid(aktarSchema, n).id)];
const aktarCells = Array.from({ length: 200 }, (_, i) => [
  `Görev ${i + 1} ${'ş'.repeat(30)}`, ['Başlanmadı', 'Sürüyor', 'Tamamlandı'][i % 3], `2026-12-${String((i % 28) + 1).padStart(2, '0')}`,
  `Not ${i}: ${'açıklama '.repeat(8)}`, ['Kitap', 'Dergi', 'Makale'][i % 3], 'a, b, c', 'owner@bench.test', String(i * 3), i % 2 ? 'evet' : 'hayır',
  `https://ornek.test/${i}`, `kisi${i}@ornek.test`,
]);
const aktarBody = JSON.stringify({ columns: aktarCols, cells: aktarCells });
if (aktarBody.length > 60 * 1024) throw new Error(`import body ${aktarBody.length} bytes`);
inst.importRowsPerHour = Number.MAX_SAFE_INTEGER;
samples = [];
for (let i = 0; i < RUNS; i++) {
  samples.push(await measure(async () => {
    const r = await inst.importRows(caller, aktar, { columns: aktarCols, cells: aktarCells });
    if (JSON.parse(ok(r, 'import')).created !== 200) throw new Error('import: not 200 rows');
    return r;
  }));
}
report('DO: import 200 rows, text-cell form (10 typed columns)', samples, `${(aktarBody.length / 1024).toFixed(0)} KB body`);
const importEnv = { ...env, WORKSPACE: { idFromName: (n) => n, get: () => ({ importRows: async () => ({ ok: true, value: '{"created":200,"problems":[]}' }) }) } };
samples = [];
for (let i = 0; i < Math.max(RUNS, 30); i++) {
  samples.push(await measure(async () => {
    const res = await call(`/api/databases/${aktar}/rows/import`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: aktarBody }, importEnv);
    if (res.status !== 201) throw new Error(`import route: ${res.status} ${await res.text()}`);
    await res.text();
  }));
}
const wi = median(samples.map((s) => s.ms));
report('Worker: POST …/rows/import, 200 rows text-cell form (DO stubbed)', samples, `estimate on Workers ${(wi + samples[0].d1).toFixed(1)} ms`);

// Notion import batches (Plan 8 Task 3): Workspace.importBatch applying records, and the Worker's
// POST /api/import/batch with the DO stubbed (it hands the body stream on unread, F41).
const runId = crypto.randomUUID();
const importKey = `eri_${b64(32)}`;
const keyHash = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(importKey))).toString('hex');
sql.prepare(`INSERT INTO import_runs (id, state, created_by, created_at) VALUES (?1, 'open', ?2, ?3)`).run(runId, caller.id, Date.now());
// The owner is a Notion person the import mapped (Task 2): people values name only such people (P8-R82).
sql.prepare(`UPDATE users SET source = ?2 WHERE id = ?1`).run(caller.id, `notion:${crypto.randomUUID()}`);
sql.prepare(`INSERT INTO import_keys (key_hash, run_id, created_at, expires_at) VALUES (?1, ?2, ?3, ?4)`).run(keyHash, runId, Date.now(), Date.now() + 86_400_000);
const hex64 = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex');
const T = 1_764_000_000_000;
const metaOf = (id, title, i = 0) => ({ id, title, icon: null, cover: null, position: `a${'0123456789ABCDEFGHIJ'[i]}`, created_by: caller.id, created_at: T + i, edited_by: caller.id, edited_at: T + i, locked: false, hash: hex64() });
const ndjson = (records) => records.map((r) => JSON.stringify(r)).join('\n') + '\n';
const streamOf = (text) => new Response(text).body;
const importTs = crypto.randomUUID();
const importDb = crypto.randomUUID();
const ops = [{ id: 'a', name: 'Açık' }, { id: 'b', name: 'Sürüyor' }, { id: 'c', name: 'Bitti' }].map((o) => ({ id: `n${Buffer.from(o.name).toString('hex').padEnd(32, '0').slice(0, 32)}`, name: o.name, color: 'default' }));
const setup = [
  { kind: 'teamspace', id: importTs, source_id: importTs, mode: 'new', name: 'Taşınan', icon: null, access: 'open', is_default: false, members: [{ user: caller.id, role: 'owner' }], hash: hex64() },
  {
    kind: 'database', ...metaOf(importDb, 'Görevler'), parent: { kind: 'teamspace', id: importTs }, acl: 'inherit', data_source_id: crypto.randomUUID(), inline: false,
    schema: { properties: [
      { id: 'title', type: 'title', name: 'Ad' },
      { id: 'durum', type: 'status', name: 'Durum', config: { options: ops, groups: [{ id: 'to_do', option_ids: [ops[0].id] }, { id: 'in_progress', option_ids: [ops[1].id] }, { id: 'complete', option_ids: [ops[2].id] }], default: ops[0].id } },
      { id: 'puan', type: 'number', name: 'Puan' }, { id: 'tarih', type: 'date', name: 'Tarih' }, { id: 'not', type: 'rich_text', name: 'Not' },
      { id: 'kisi', type: 'people', name: 'Sorumlu' }, { id: 'no', type: 'unique_id', name: 'No', config: { prefix: 'IMP' } },
    ], sub_items: null },
    views: [{ id: crypto.randomUUID(), name: '', type: 'table' }], uid_prefix: 'IMP', next_unique_id: 1, content: null,
  },
];
// The cost of a whole batch of up to 2 MB is measured: the production cap (1 MB taken per call, P8-R85) is lifted here.
inst.importTakeBytes = 2_000_000;
const setupAnswer = JSON.parse(ok(await inst.importBatch(runId, streamOf(ndjson(setup))), 'import setup'));
if (setupAnswer.applied !== 2) throw new Error(`import setup: ${JSON.stringify(setupAnswer.results)}`);
let uniq = 0;
const rowBatch = () => Array.from({ length: 13 }, (_, i) => ({
  kind: 'row', ...metaOf(crypto.randomUUID(), `Görev ${++uniq}`, i), db: importDb, unique_num: uniq,
  props: { durum: ops[i % 3].id, puan: i, tarih: { start: '2026-12-01', end: null, tz: null }, not: [{ type: 'text', text: `Not ${i}: ${'açıklama '.repeat(20)}`, styles: {} }], kisi: [caller.id] },
  content: null,
}));
const paragraph = (text) => ({ id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [{ type: 'text', text, styles: {} }], children: [] });
const pageBatch = () => Array.from({ length: 13 }, (_, i) => ({
  kind: 'page', ...metaOf(crypto.randomUUID(), `Sayfa ${++uniq}`, i), parent: { kind: 'teamspace', id: importTs }, acl: 'inherit',
  content: Array.from({ length: 120 }, (_, k) => paragraph(`Paragraf ${k}: ${'içerik metni '.repeat(75)}`)),
}));
const importStats = {};
for (const [name, make] of [['13 rows, 6 values each', rowBatch], ['13 pages, ~130 KB bodies', pageBatch]]) {
  samples = [];
  let text = '';
  for (let i = 0; i < RUNS; i++) {
    text = ndjson(make());
    const body = text;
    samples.push(await measure(async () => {
      const r = await inst.importBatch(runId, streamOf(body));
      const a = JSON.parse(ok(r, 'import'));
      if (a.applied !== 13) throw new Error(`import: ${JSON.stringify(a.results.slice(0, 2))}`);
      importStats[name] = { subrequests: a.subrequests };
      return r;
    }));
  }
  // D1 rows read and written are measured on the real D1 (worker/test/import-batch.test.ts): this stand-in does not count writes.
  report(`DO: import batch, ${name}`, samples, `${(Buffer.byteLength(text) / 1024).toFixed(0)} KB body, ${importStats[name].subrequests} D1 calls`);
  // The same batch again: every record unchanged (hash), nothing written.
  samples = [];
  for (let i = 0; i < RUNS; i++) samples.push(await measure(() => inst.importBatch(runId, streamOf(text))));
  report(`DO: import batch again (all unchanged), ${name}`, samples, `${JSON.parse(samples[0].r.value).unchanged} unchanged, no write batch`);
}
// The Worker: a 1.9 MB batch (the largest a batch holds), DO stubbed.
const bigBatch = ndjson(Array.from({ length: 13 }, (_, i) => ({
  kind: 'page', ...metaOf(crypto.randomUUID(), 'Büyük', i), parent: { kind: 'teamspace', id: importTs }, acl: 'inherit',
  content: Array.from({ length: 145 }, (_, k) => paragraph(`Paragraf ${k}: ${'x'.repeat(900)}`)),
})));
if (Buffer.byteLength(bigBatch) < 1_800_000 || Buffer.byteLength(bigBatch) > 2_000_000) throw new Error(`big batch ${Buffer.byteLength(bigBatch)} bytes`);
const batchEnv = { ...env, WORKSPACE: { idFromName: (n) => n, get: () => ({ importBatch: async () => ({ ok: true, value: '{"applied":13}' }) }) } };
samples = [];
for (let i = 0; i < Math.max(RUNS, 30); i++) {
  samples.push(await measure(async () => {
    const res = await call('/api/import/batch', {
      method: 'POST', headers: { 'content-type': 'application/x-ndjson', authorization: `Bearer ${importKey}`, 'content-length': String(Buffer.byteLength(bigBatch)) }, body: bigBatch, duplex: 'half',
    }, batchEnv);
    if (res.status !== 200) throw new Error(`import route: ${res.status} ${await res.text()}`);
    await res.text();
  }));
}
const wb = median(samples.map((s) => s.ms));
report('Worker: POST /api/import/batch, 1.9 MB body (DO stubbed)', samples, `estimate on Workers ${(wb + samples[0].d1).toFixed(1)} ms`);
// Settle (Plan 8 Task 4): one step of Workspace.importSettle over an imported database. 1,000 rows
// with a light formula (`prop("Puan") * 2`) and a rollup through a relation (the first step computes
// and writes every row; the same step again computes and writes nothing), and 70 rows of a formula
// of ~78,000 steps (the step stops at the 5 M step cap).
const settleDb = crypto.randomUUID();
const heavyDb = crypto.randomUUID();
const dbRecord = (id, title, properties) => ({
  kind: 'database', ...metaOf(id, title), parent: { kind: 'teamspace', id: importTs }, acl: 'inherit', data_source_id: id, inline: false,
  schema: { properties: [{ id: 'title', type: 'title', name: 'Ad' }, ...properties], sub_items: null }, views: [{ id: crypto.randomUUID(), name: '', type: 'table' }],
  uid_prefix: null, next_unique_id: 1, content: null,
});
const heavyExpr = 'repeat("a", 5000).split("").map(current + "b" + "c" + "d" + "e" + "f" + "g" + "h").length()';
ok(await inst.importBatch(runId, streamOf(ndjson([
  dbRecord(settleDb, 'Yerleşim', [{ id: 'puan', type: 'number', name: 'Puan' }, { id: 'iki', type: 'formula', name: 'İki kat', config: { expression: 'prop("Puan") * 2' } }]),
  dbRecord(heavyDb, 'Ağır', [{ id: 'f', type: 'formula', name: 'F', config: { expression: heavyExpr } }]),
]))), 'settle setup');
ok(await inst.importBatch(runId, streamOf(ndjson([{ kind: 'schemas', id: `schemas:${[settleDb, importDb].sort()[0]}`, hash: hex64(), schemas: [
  { db: settleDb, views: [{ id: crypto.randomUUID(), name: '', type: 'table' }], schema: { sub_items: null, properties: [
    { id: 'title', type: 'title', name: 'Ad' }, { id: 'puan', type: 'number', name: 'Puan' }, { id: 'iki', type: 'formula', name: 'İki kat', config: { expression: 'prop("Puan") * 2' } },
    { id: 'gorev', type: 'relation', name: 'Görev', config: { target: importDb } }, { id: 'say', type: 'rollup', name: 'Say', config: { relation: 'gorev', target: 'puan', function: 'sum' } },
  ] } },
  { db: importDb, views: [{ id: crypto.randomUUID(), name: '', type: 'table' }], schema: JSON.parse(sql.prepare('SELECT schema FROM databases WHERE page_id = ?').get(importDb).schema) },
] }]))), 'settle schemas');
const someTasks = sql.prepare(`SELECT id FROM pages WHERE parent_id = ? AND kind = 'row' LIMIT 3`).all(importDb).map((r) => r.id);
for (let b = 0; b < 1000 / 10; b++) {
  ok(await inst.importBatch(runId, streamOf(ndjson(Array.from({ length: 10 }, (_, i) => ({
    kind: 'row', ...metaOf(crypto.randomUUID(), `Satır ${b * 10 + i}`, i), db: settleDb, unique_num: null, props: { puan: b * 10 + i, gorev: someTasks }, content: null,
  }))))), 'settle rows');
}
for (let b = 0; b < 7; b++) {
  ok(await inst.importBatch(runId, streamOf(ndjson(Array.from({ length: 10 }, (_, i) => ({ kind: 'row', ...metaOf(crypto.randomUUID(), `Ağır ${i}`, i), db: heavyDb, unique_num: null, props: {}, content: null }))))), 'heavy rows');
}
const settleRun = async (db) => {
  const r = await inst.importSettle(runId, db, null);
  return r;
};
samples = [await measure(() => settleRun(settleDb))];
const firstSettle = JSON.parse(samples[0].r.value);
for (let i = 1; i < RUNS; i++) samples.push(await measure(() => settleRun(settleDb)));
report('DO: settle step, 1,000 rows (formula + rollup), first = computes and writes all', samples,
  `${firstSettle.done ? 'done' : 'not done'}, ${firstSettle.steps_used} steps; again: ${JSON.parse(samples[1].r.value).rows_written} written`);
samples = [];
let heavyAnswer = null;
for (let i = 0; i < RUNS; i++) samples.push(await measure(async () => { const r = await settleRun(heavyDb); heavyAnswer = JSON.parse(r.value); return r; }));
report('DO: settle step at the 5 M step cap (rows of ~78,000 steps)', samples, `${heavyAnswer.steps_used} steps, done ${heavyAnswer.done}`);
console.table(rows);
