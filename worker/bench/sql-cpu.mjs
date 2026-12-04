#!/usr/bin/env node
// CPU of MCP `query` mode `sql` (Plan 7 Task 8, spec §12): the Workspace DO building the tables of
// the rows a reader sees, and the SqlRunner (sql.js, an in-memory SQLite) running one statement.
// Same harness as db-cpu.mjs: the real Worker bundle (esbuild, the same sources) in Node, whose V8
// is the engine Workers use, against a D1 stand-in on node:sqlite; the time node:sqlite spends
// executing D1 statements is taken out (on Cloudflare that runs in D1). sql.js runs here as in the
// runner (its SQLite is the runner's own CPU, counted). Both objects get a fake `ctx`.
// Databases: "Görevler" with N rows (status, number, date, select, multi-select, people, a
// relation to "Projeler", a rollup of the project's budget, a formula and a rich text), N = 1,000
// and 3,000. Also measured: sql.js's first load in an isolate (the dynamic import, compiling the
// 688 KB wasm, the guard checks) and the bundle's module evaluation with and without it.
//
// Usage: node worker/bench/sql-cpu.mjs [--runs 10]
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

// --- bundle the Worker for Node --------------------------------------------
const out = mkdtempSync(join(tmpdir(), 'ernation-db-cpu-'));
// The main Worker and, since review round 3 (P7-R110), the separate `ernation-sql` Worker (src/sql/index.ts).
await build({
  entryPoints: { worker: join(worker, 'src/index.ts'), sql: join(worker, 'src/sql/index.ts') },
  bundle: true,
  platform: 'node',
  format: 'esm',
  outdir: out,
  outExtension: { '.js': '.mjs' },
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
const { SqlRunner } = await import(pathToFileURL(join(out, 'sql.mjs')).href);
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
  waitUntil: () => {},
};
const env = { DB, OAUTH_KV: KV, BOOTSTRAP_SECRET: 'bench-bootstrap', PAGE_ROOM: { idFromName: (n) => n, get: () => ({}) }, WORKSPACE_TZ: 'Europe/Istanbul', BACKFILL_AUTOSTART: 'off' };
const inst = new Workspace(state, env);
env.WORKSPACE = { idFromName: (n) => n, get: () => inst };
const ctx = () => ({ waitUntil() {}, passThroughOnException() {}, props: {} });
const ORIGIN = 'https://ernation.bench';
const call = (path, init = {}, e = env) => app.fetch(new Request(ORIGIN + path, init), { ...e }, ctx());
const json = (method, body, headers = {}) => ({ method, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const ok = (r, what) => { if (!r.ok) throw new Error(`${what}: ${r.code} ${JSON.stringify(r.params ?? {})}`); return r.value; };

// The caller's SqlRunner: a real instance with a fake ctx (it never touches storage); its own CPU
// is recorded per call (`runnerMs`).
const runnerState = { storage: { sql: { exec: () => { throw new Error('the runner wrote storage'); } } } };
const runner = new SqlRunner(runnerState, env);
let runnerMs = 0;
env.SQL_RUNNER = {
  idFromName: (n) => n,
  get: () => ({
    run: async (...a) => {
      const t0 = cpu();
      try { return await runner.run(...a); } finally { runnerMs += (cpu() - t0) / 1000; }
    },
  }),
};

// sql.js's first load: compile the wasm, start sql.js, check the layout and the guard.
const wasmBytes = readFileSync(join(worker, 'src/sql/metered.wasm'));
let t = cpu();
new WebAssembly.Module(wasmBytes);
const compileMs = (cpu() - t) / 1000;

t = cpu();
const firstAnswer = JSON.parse(await runner.run({ v: 1, keys: [], tables: [], sql: 'SELECT 1', params: [] }));
const loadMs = (cpu() - t) / 1000;
if (firstAnswer.rows?.[0]?.[0] !== 1) throw new Error(`runner: ${JSON.stringify(firstAnswer)}`);

// --- a workspace ----------------------------------------------------------------------------------
const b64 = (n) => Buffer.from(crypto.getRandomValues(new Uint8Array(n))).toString('base64url');
const inv = await (await call('/auth/invite', json('POST', { email: 'owner@bench.test' }, { 'x-bootstrap': 'bench-bootstrap' }))).json();
const joined = await call('/auth/join', json('POST', { token: inv.url.split('#')[1], name: 'Sahip', key: b64(32), salt: b64(16) }));
const cookie = /ern_session=[^;]*/.exec(joined.headers.get('set-cookie'))[0];
const ts = (await (await call('/api/teamspaces', json('POST', { name: 'Genel', access: 'open' }, { cookie }))).json()).teamspace.id;
const caller = { ...sql.prepare(`SELECT id, role FROM users WHERE email = 'owner@bench.test'`).get(), connection: { id: 't:bench' } };
const newDb = async (title, properties) => {
  const res = await call('/api/databases', json('POST', { parent: { kind: 'teamspace', id: ts }, title, properties }, { cookie }));
  if (res.status !== 201) throw new Error(`database: ${await res.text()}`);
  return (await res.json()).page.id;
};
const pid = (schema, name) => schema.properties.find((p) => p.name === name);
const projeler = await newDb('Projeler', [{ name: 'Bütçe', type: 'number' }]);
const ps = JSON.parse(sql.prepare('SELECT schema FROM databases WHERE page_id = ?').get(projeler).schema);
const butce = pid(ps, 'Bütçe').id;
const projects = JSON.parse(ok(await inst.createRows(caller, projeler, Array.from({ length: 20 }, (_, i) => ({ title: `Proje ${i}`, values: { [butce]: 100 * i } }))), 'projects')).rows.map((r) => r.id);

async function tasks(n) {
  const db = await newDb(`Görevler ${n}`, [
    { name: 'Durum', type: 'status' },
    { name: 'Puan', type: 'number' },
    { name: 'Tarih', type: 'date' },
    { name: 'Etiket', type: 'select', config: { options: [{ name: 'Kırmızı', color: 'red' }, { name: 'Mavi', color: 'blue' }, { name: 'Yeşil', color: 'green' }] } },
    { name: 'Konular', type: 'multi_select', config: { options: [{ name: 'arayüz', color: 'red' }, { name: 'veri', color: 'blue' }, { name: 'test', color: 'green' }] } },
    { name: 'Sorumlu', type: 'people' },
    { name: 'Not', type: 'rich_text' },
  ]);
  let gs = ok(await inst.updateSchema(caller, db, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target: projeler } } }]), 'relation').schema;
  const proje = pid(gs, 'Proje').id;
  gs = ok(await inst.updateSchema(caller, db, [
    { op: 'add', property: { name: 'Bütçesi', type: 'rollup', config: { relation: proje, target: butce, function: 'sum' } } },
    { op: 'add', property: { name: 'İki kat', type: 'formula', config: { expression: 'prop("Puan") * 2' } } },
  ]), 'computed').schema;
  const durum = pid(gs, 'Durum');
  const etiket = pid(gs, 'Etiket');
  const konu = pid(gs, 'Konular');
  const opt = (p, i) => p.config.options[i % p.config.options.length].id;
  sql.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
     INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, position, created_by, created_at, edited_by, edited_at, props)
     SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-a' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
            d.id, 'database', 'row', d.space_kind, d.space_id, d.acl_id, 'Görev ' || i || ': raporu gözden geçir', 'gorev ' || i, '', 'a' || printf('%05d', i), ?3, 1764000000000 + i, ?3, 1764000000000 + i,
            json_object(?4, CASE i % 3 WHEN 0 THEN ?5 WHEN 1 THEN ?6 ELSE ?7 END, ?8, i % 100, ?9, json_object('start', date('2026-01-01', '+' || (i % 365) || ' days'), 'end', NULL, 'tz', NULL),
                        ?10, CASE i % 3 WHEN 0 THEN ?11 WHEN 1 THEN ?12 ELSE ?13 END, ?14, json_array(?15, ?16), ?17, json_array(?3),
                        ?18, json_array(json_object('type', 'text', 'text', 'Kısa bir not ' || i, 'styles', json_object())),
                        ?19, json_array(json_extract(?20, '$[' || (i % 20) || ']')))
     FROM n, pages d WHERE d.id = ?1`,
  ).run(db, n, caller.id, durum.id, opt(durum, 0), opt(durum, 1), opt(durum, 2), pid(gs, 'Puan').id, pid(gs, 'Tarih').id,
    etiket.id, opt(etiket, 0), opt(etiket, 1), opt(etiket, 2), konu.id, opt(konu, 0), opt(konu, 1), pid(gs, 'Sorumlu').id, pid(gs, 'Not').id, proje, JSON.stringify(projects));
  // The first load computes and stores the formula and rollup of every seeded row.
  ok(await inst.query(caller, db, { page_size: 1 }, { level: 'full' }), 'first load');
  return db;
}

/** CPU (ms) of one Workspace.sql call without node:sqlite's D1 time, split into the runner's share. */
// The Workspace DO's lock: its share of each call (review round 1, P7-R96: only the snapshots).
let lockMs = 0;
const lockFor = inst.lockFor.bind(inst);
inst.lockFor = async (...a) => {
  const t0 = cpu();
  const s0 = sqliteCpu;
  try { return await lockFor(...a); } finally { lockMs += (cpu() - t0 - (sqliteCpu - s0)) / 1000; }
};
async function measure(fn) {
  sqliteCpu = 0; roundTrips = 0; runnerMs = 0; lockMs = 0;
  const t0 = cpu();
  const r = await fn();
  if (r && r.ok === false) throw new Error(`refused: ${r.code} ${JSON.stringify(r.params ?? {})}`);
  const total = (cpu() - t0 - sqliteCpu) / 1000;
  return { total, runner: runnerMs, workspace: total - runnerMs, lock: lockMs, d1: roundTrips, r };
}
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const p90 = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length * 0.9)]; };
const rows = [];
const report = (name, samples, note = '') =>
  rows.push({
    case: name,
    'Workspace DO median (ms)': median(samples.map((s) => s.workspace)).toFixed(1),
    'of it in the lock (ms)': median(samples.map((s) => s.lock)).toFixed(1),
    'SqlRunner median (ms)': median(samples.map((s) => s.runner)).toFixed(1),
    'SqlRunner p90 (ms)': p90(samples.map((s) => s.runner)).toFixed(1),
    'both median (ms)': median(samples.map((s) => s.total)).toFixed(1),
    'DO D1 round trips': samples[0].d1,
    note,
  });

const queries = {
  'GROUP BY status with a date filter': (t) => [`SELECT "Durum", count(*), sum("Puan"), avg("İki kat") FROM "collection://${t}" WHERE "date:Tarih:start" >= ? GROUP BY 1 ORDER BY 2 DESC`, ['2026-03-01']],
  'join by relation URL': (t) => [`SELECT p."Ad", count(*), sum(g."Puan") FROM "collection://${t}" g, json_each(g."Proje") j JOIN "collection://${projeler}" p ON p.url = j.value GROUP BY 1 ORDER BY 3 DESC LIMIT 10`, []],
  'LIKE search, 100 rows back': (t) => [`SELECT url, "Ad", "Durum", "Konular" FROM "collection://${t}" WHERE "Not" LIKE ? ORDER BY "Puan" DESC`, ['%not 1%']],
};
/** V8 heap a first call (tables built) allocates in the main isolate (snapshot, build, the answer; the runner's share included here). */
const builtHeap = {};
for (const n of [1000, 3000]) {
  const db = await tasks(n);
  const sources = (q) => (q.includes(projeler) ? [db, projeler] : [db]);
  for (const [name, make] of Object.entries(queries)) {
    const [q, params] = make(db);
    const ids = sources(q);
    const run = () => inst.sql(caller, ids, q, params, { levels: ids.map(() => 'full'), origin: ORIGIN });
    // First call: the tables are built and sent; then the runner holds them (keys only).
    inst.sqlSent.forget([...SqlRunner.cachedKeys()]);
    SqlRunner.clearTables();
    // The main isolate's share (review round 3, R6): V8 heap the Workspace's call allocates, nothing collected (node --expose-gc).
    globalThis.gc?.();
    const heap0 = process.memoryUsage().heapUsed;
    const check = await measure(run);
    if (globalThis.gc) builtHeap[`${n.toLocaleString('en')} rows: ${name}`] = `${((process.memoryUsage().heapUsed - heap0) / 1048576).toFixed(1)} MB`;
    const out = JSON.parse(check.r.value);
    if (!out.columns || out.rows.length === 0) throw new Error(`${name}: ${check.r.value.slice(0, 200)}`);
    report(`${n.toLocaleString('en')} rows: ${name} (tables built)`, [check], `${out.rows.length} rows answered`);
    const samples = [];
    for (let i = 0; i < RUNS; i++) samples.push(await measure(run));
    report(`${n.toLocaleString('en')} rows: ${name} (tables held)`, samples, `${out.rows.length} rows answered`);
  }
}

// The worst a statement may cost (P7-R95): each stopped by a budget, SqlRunner CPU, median of 5.
const worst = {};
const big = (k, c) => `printf('%.*c', ${k}, '${c}')`;
const perRow = (expr) => `WITH o AS MATERIALIZED (SELECT ${big(999000, 'a')} j), n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n) SELECT count(${expr}) FROM o, n`;
for (const [name, q] of Object.entries({
  'endless recursive CTE': 'WITH c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c',
  'cartesian join of 4 × 1,000': 'WITH n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n LIMIT 1000) SELECT count(*) FROM n a, n b, n c, n d',
  'sort of 200 × 800 KB (memory)': 'WITH n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n LIMIT 200) SELECT hex(randomblob(400000)) FROM n ORDER BY 1',
  'trim(1 MB, set) per row': perRow("trim(j, 'ab')"),
  'instr(1 MB) per row': perRow("instr(j, 'b')"),
  'replace(1 MB) per row': perRow("replace(j, 'b', 'c')"),
  'length(1 MB) per row': perRow('length(j)'),
  'upper(1 MB) per row': perRow('upper(j)'),
  'LIKE on 1 MB per row': perRow("j LIKE '%b'"),
  'GLOB class of 1,990 on 1 MB': `SELECT ${big(999999, 'a')} GLOB '*[${'b'.repeat(1990)}]'`,
  'json_patch of 40,000 keys': "WITH n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n LIMIT 40000), o AS (SELECT json_group_object('k' || x, x) j FROM n) SELECT length(json_patch(j, j)) FROM o",
  // Review round 2 (N1, N2): the re-review's override cases, once per row.
  "replace(990 KB, 'a', '') per row": perRow("replace(j, 'a', '')"),
  'the re-review\'s trim set (lengths 5…200; R1: refused, > 1 KB)': "SELECT length(trim(replace(printf('%.*c', 199999, 'x'), 'x', cast(X'C080808080' AS text)), (WITH RECURSIVE n(i) AS (SELECT 5 UNION ALL SELECT i + 1 FROM n WHERE i < 200) SELECT group_concat(cast(X'C0' AS text) || replace(printf('%.*c', i - 1, 'x'), 'x', cast(X'80' AS text)), '') FROM n)))",
  'trim with a 1 KB set of malformed 5-byte characters, per row (R1)': "WITH s(v) AS MATERIALIZED (SELECT substr(replace(printf('%.*c', 204, 'x'), 'x', cast(X'F880808080' AS text)), 1, 1020)), o(j) AS MATERIALIZED (SELECT replace(printf('%.*c', 199999, 'x'), 'x', cast(X'C080808080' AS text))), p(y) AS (SELECT 1 UNION ALL SELECT y + 1 FROM p) SELECT count(trim(j, v)) FROM o, s, p",
  'trim with a 1 KB set of 256 4-byte characters, per row (R1)': "WITH s(v) AS MATERIALIZED (SELECT (WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 255) SELECT group_concat(char(0x10000 + i * 7), '') FROM n)), o(j) AS MATERIALIZED (SELECT printf('%.*c', 249000, char(0x10000))), p(y) AS (SELECT 1 UNION ALL SELECT y + 1 FROM p) SELECT count(trim(j, v)) FROM o, s, p",
  'row of twelve 990 KB blobs (N3)': `WITH t(b) AS MATERIALIZED (SELECT randomblob(990000)) SELECT ${Array.from({ length: 12 }, () => 'b').join(', ')} FROM t`,
})) {
  const xs = [];
  for (let i = 0; i < 5; i++) {
    const t0 = cpu();
    const a = JSON.parse(await runner.run({ v: 1, keys: [], tables: [], sql: q, params: [] }));
    xs.push((cpu() - t0) / 1000);
    if (a.error?.code !== 'sql_timeout' && a.error?.code !== 'sql_too_large') throw new Error(`${name}: ${JSON.stringify(a).slice(0, 200)}`);
    worst[name] = a.error.code;
  }
  worst[name] = `${median(xs).toFixed(0)} ms (max ${Math.max(...xs).toFixed(0)}; ${worst[name]})`;
}
// trim, instr and replace at the 1 MB cap answer (linear JS).
const linear = {};
for (const [name, q] of Object.entries({
  "trim(1 MB, 1 KB set)": `SELECT length(trim(${big(999999, 'a')}, ${big(1023, 'b')} || 'a'))`,
  'instr(1 MB, 500 KB)': `SELECT instr(${big(999999, 'a')}, ${big(500000, 'a')} || 'b')`,
  'replace(1 MB, 500 KB)': `SELECT length(replace(${big(999999, 'a')}, ${big(500000, 'a')} || 'b', 'c'))`,
  "replace(990 KB, 'a', '') (N2)": `SELECT length(replace(${big(990000, 'a')}, 'a', ''))`,
  'trim of 199,999 malformed characters, a 1 KB set (N1, R1)': "SELECT length(trim(replace(printf('%.*c', 199999, 'x'), 'x', cast(X'C080808080' AS text)), replace(printf('%.*c', 204, 'x'), 'x', cast(X'C080808080' AS text))))",
})) {
  const xs = [];
  for (let i = 0; i < 5; i++) {
    const t0 = cpu();
    const a = JSON.parse(await runner.run({ v: 1, keys: [], tables: [], sql: q, params: [] }));
    xs.push((cpu() - t0) / 1000);
    if (!a.rows) throw new Error(`${name}: ${JSON.stringify(a).slice(0, 200)}`);
  }
  linear[name] = `${median(xs).toFixed(0)} ms`;
}

console.log(`sql.js first load in an isolate: ${loadMs.toFixed(1)} ms CPU (compiling the 729 KB metered wasm alone: ${compileMs.toFixed(1)} ms)`);
console.table(rows);
console.log('SqlRunner CPU of statements stopped by a budget (median of 5):', worst);
console.log('SqlRunner CPU of the linear overrides at the 1 MB cap (median of 5):', linear);
if (globalThis.gc) console.log('V8 heap a first call allocates (Workspace and runner, nothing collected):', builtHeap);
