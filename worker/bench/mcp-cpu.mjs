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
// Usage: node worker/bench/mcp-cpu.mjs [--runs 30]
import { build } from 'esbuild';
import { readdirSync, readFileSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const here = dirname(fileURLToPath(import.meta.url));
const worker = join(here, '..');
const RUNS = Number(process.argv[process.argv.indexOf('--runs') + 1]) || 30;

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
  plugins: [{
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
// markdown and copies D1 on its own CPU budget; only the Worker's side is measured here.
const roomStub = { writeContent: async () => ({ ok: true, editedAt: Date.now() }) };
const PAGE_ROOM = { idFromName: (n) => n, get: () => roomStub };
const env = { DB, OAUTH_KV: KV, BOOTSTRAP_SECRET: 'bench-bootstrap', PAGE_ROOM };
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
const replace200 = Array.from({ length: 2_000 }, (_, i) => `Paragraf ${i} ${'ğüşıöç '.repeat(13)}`).join('\n').slice(0, 200_000);
const body10 = (i) => `# Sayfa ${i}\n` + 'Gövde satırı içerik. '.repeat(476).slice(0, 9_980); // 20 of them: just under 200,000
const append20 = Array.from({ length: 200 }, (_, i) => `- Madde ${i}: ${'ek '.repeat(30)}`).join('\n').slice(0, 20_000);

let rpcId = 1;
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

/** CPU (ms) of one request: total minus SQLite, and its D1 round trips. */
async function measure(fn) {
  sqliteCpu = 0; roundTrips = 0;
  const t0 = cpu();
  const res = await fn();
  // A refused call would measure the refusal: stop instead.
  if (res?.text && /"isError":true/.test(await res.text())) throw new Error(`the measured call was refused: ${current}`);
  const total = cpu() - t0;
  return { worker: (total - sqliteCpu) / 1000, sqlite: sqliteCpu / 1000, d1: roundTrips };
}
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const p90 = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length * 0.9)]; };

const scenarios = [
  ['initialize', () => mcp('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'bench', version: '0' } })],
  ['tools/list', () => mcp('tools/list')],
  ['search "bel" (3,000 matches)', () => mcp('tools/call', { name: 'search', arguments: { query: 'bel' } })],
  ['fetch', async () => { const id = (await tool('search', { query: 'belge 17' })).results[0].id; return () => mcp('tools/call', { name: 'fetch', arguments: { id } }); }],
  ['get-teamspace (≤ 100 of 3,000 top pages)', () => mcp('tools/call', { name: 'get-teamspace', arguments: { id: ts } })],
  ['create-pages ×20', () => mcp('tools/call', { name: 'create-pages', arguments: { parent: { type: 'teamspace', id: ts }, pages: Array.from({ length: 20 }, (_, i) => ({ title: `Yeni ${i}` })) } })],
  ['move-pages ×3', 'move'],
  ['update-page', 'update'],
  ['fetch (50 KB body)', () => mcp('tools/call', { name: 'fetch', arguments: { id: bodyPage } })],
  ['update-page append 20 KB', () => mcp('tools/call', { name: 'update-page', arguments: { id: bodyPage, content: { mode: 'append', markdown: append20 } } })],
  ['update-page replace 200,000 chars', () => mcp('tools/call', { name: 'update-page', arguments: { id: bodyPage, content: { mode: 'replace', markdown: replace200 }, if_unchanged_since: new Date().toISOString() } })],
  ['create-pages ×20 at the body cap (20 × 10,000 chars)', () => mcp('tools/call', { name: 'create-pages', arguments: { parent: { type: 'page', id: bodyPage }, pages: Array.from({ length: 20 }, (_, i) => ({ title: `Gövdeli ${i}`, content: body10(i) })) } })],
  ['fetch (1.7 MB body, first 400,000-char part)', () => mcp('tools/call', { name: 'fetch', arguments: { id: bigPage } })],
  ['fetch (1.7 MB body, last part)', () => mcp('tools/call', { name: 'fetch', arguments: { id: bigPage, content_offset: 1_600_000 } })],
];

const rows = [];
let current = '';
for (const [name, make] of scenarios) {
  current = name;
  const samples = [];
  let cold = null;
  for (let i = 0; i < RUNS; i++) {
    let fn = make;
    if (make === 'move') {
      const made = await tool('create-pages', { parent: { type: 'teamspace', id: ts }, pages: [{ title: 'A' }, { title: 'B' }, { title: 'C' }, { title: 'Hedef' }] });
      const [a, b, c, target] = made.pages.map((p) => p.id);
      fn = () => mcp('tools/call', { name: 'move-pages', arguments: { ids: [a, b, c], parent: { type: 'page', id: target } } });
    } else if (make === 'update') {
      const id = (await tool('create-pages', { parent: { type: 'teamspace', id: ts }, pages: [{ title: 'Ad' }] })).pages[0].id;
      fn = () => mcp('tools/call', { name: 'update-page', arguments: { id, title: `Ad ${i}` } });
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
