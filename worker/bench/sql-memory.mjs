#!/usr/bin/env node
// Peak memory of MCP `query` mode `sql` in its worst case, runner and Workspace DO in one isolate
// (Plan 7 Task 8, review rounds 1–2, P7-R96, P7-R106 N5). The real SqlRunner (esbuild bundle of
// src/databases/sql-runner.ts, Node's V8) in a fresh process, next to 48 MB of retained JS objects
// standing for a full Workspace row cache (MAX_CACHE_BYTES), with the Workspace's own copy of the
// tables it built (2 MB of UTF-8 JSON, SQL_MAX_TABLE_BYTES, which RPC copies into the runner): ten
// tables of Turkish text the table cache keeps, then a join over them, a query that fills SQLite's
// 8 MB heap (an in-memory sort of blobs; the WebAssembly memory is capped at 16 MB), the largest answer (1 MB) and a fuel trap. After each
// step (a GC runs before each): the V8 heap and ArrayBuffers (sql.js's memory file system and the
// WebAssembly memory) with nothing of the step collected, an upper bound of its peak; then live.
// Gate (P7-R106): under 100 MB.
//
// Usage: node --expose-gc worker/bench/sql-memory.mjs
import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import v8 from 'node:v8';
import { wasmModules } from './wasm-node.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const out = mkdtempSync(join(tmpdir(), 'ernation-sql-mem-'));
await build({
  entryPoints: [join(here, '../src/databases/sql-runner.ts')], bundle: true, platform: 'node', format: 'esm', outfile: join(out, 'runner.mjs'), logLevel: 'error',
  plugins: [wasmModules, { name: 'shim', setup(b) { b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: 'cf', namespace: 'shim' })); b.onLoad({ filter: /.*/, namespace: 'shim' }, () => ({ contents: 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }', loader: 'js' })); } }],
});
const { SqlRunner, SQL_MAX_TABLE_BYTES, SQL_MEMORY_MAX_BYTES, utf8Bytes, tableText } = await import(pathToFileURL(join(out, 'runner.mjs')).href);
rmSync(out, { recursive: true, force: true });
const runner = new SqlRunner({}, {});
const mb = (n) => (n / 1048576).toFixed(1);
const gc = () => globalThis.gc?.();

gc();
await runner.run([], [], 'SELECT 1', []);
gc();
const base = process.memoryUsage();

// The Workspace DO's row cache, full: 48 MB of live row-like objects (measured after a GC).
const workspaceCache = [];
for (;;) {
  for (let i = 0; i < 5000; i++) workspaceCache.push({ id: `r${workspaceCache.length}`, title: `Görev ${i}: çalışma ağacını gözden geçir`, values: { a: i, b: 'ağaç', c: [i, i + 1] }, computed: {} });
  gc();
  if (process.memoryUsage().heapUsed - base.heapUsed >= 48 * 1048576) break;
}

// The Workspace DO's built tables: 10 tables, ~199 KB of UTF-8 each (just under 2 MB together).
const tables = Array.from({ length: 10 }, (_, t) => {
  const rows = [];
  const json = () => tableText({ name: `collection://t${t}`, create: `CREATE TABLE "collection://t${t}" ("url" TEXT PRIMARY KEY, "createdTime" TEXT, "Ad" TEXT, "Puan" REAL, "Etiketler" TEXT)`, columns: 5 }, rows);
  for (let i = 0; ; i++) {
    rows.push([`https://ernation.bench/p/${t}-${i}`, '2026-12-01T00:00:00.000Z', `Görev ${i}: çalışma ağacını gözden geçir`, i, '["acil","sonra"]']);
    if (i % 50 === 0 && utf8Bytes(json()) > SQL_MAX_TABLE_BYTES / 10 - 2000) break;
  }
  while (utf8Bytes(json()) > SQL_MAX_TABLE_BYTES / 10 - 100) rows.pop();
  return json();
});
const keys = tables.map((_, i) => `bench-${i}`);
const size = tables.reduce((n, t) => n + utf8Bytes(t), 0);

let peak = 0;
let dropped = 0;
const steps = [];
/**
 * After a step: everything it allocated is still counted (a GC ran just before it and none since:
 * an upper bound of the step's peak), then the live memory after a GC.
 */
const note = async (name, answer) => {
  const m = process.memoryUsage();
  const wasm = await SqlRunner.memoryBytes();
  // WebAssembly memory is not in Node's ArrayBuffers: added, with a dropped instance's until it is collected (`dropped`).
  const during = m.heapUsed + m.arrayBuffers + wasm + dropped;
  peak = Math.max(peak, during);
  gc();
  dropped = 0;
  const live = process.memoryUsage();
  steps.push({
    step: name, answer, 'heap + ArrayBuffers + wasm, step uncollected (MB)': mb(during), 'live after GC (MB)': mb(live.heapUsed + live.arrayBuffers + wasm),
    'of which V8 heap (MB)': mb(live.heapUsed), 'of which ArrayBuffers (MB)': mb(live.arrayBuffers), 'of which WebAssembly (MB)': mb(wasm),
  });
};
await note('Workspace cache full, tables built', '');
const cases = {
  // The first call sends the tables (as RPC would: the runner gets its own copies).
  'join of the 10 tables': [`SELECT count(*) FROM ${keys.map((_, i) => `"collection://t${i}" t${i}`).join(' JOIN ')} USING (Puan)`, tables.map((t) => `${t}`)],
  'sort filling the SQLite heap': ['WITH n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n LIMIT 200) SELECT hex(randomblob(400000)) FROM n ORDER BY 1', null],
  'the largest answer (1 MB)': ["WITH c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c LIMIT 100) SELECT printf('%.*c', 30000, 'ğ') FROM c", null],
  'fuel trap (json_patch)': ["WITH n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n LIMIT 40000), o AS (SELECT json_group_object('k' || x, x) j FROM n) SELECT length(json_patch(j, j)) FROM o", null],
  'after the trap, a fresh instance': ['SELECT count(*) FROM "collection://t0"', null],
};
for (const [name, [q, given]] of Object.entries(cases)) {
  gc();
  const before = await SqlRunner.memoryBytes();
  const a = JSON.parse(await runner.run(keys, given ?? tables.map(() => null), q, []));
  // An instance dropped in this step (a trap, a big memory) holds its memory, at most the cap, until a GC.
  if ((await SqlRunner.memoryBytes()) === 0 && before > 0) dropped = SQL_MEMORY_MAX_BYTES;
  await note(name, a.error?.code ?? `${a.rows?.length} rows${a.has_more ? ', has_more' : ''}`);
}
console.log(`tables: ${tables.length}, ${size} UTF-8 bytes (cap ${SQL_MAX_TABLE_BYTES}); baseline after sql.js loaded: V8 heap ${mb(base.heapUsed)} MB, ArrayBuffers ${mb(base.arrayBuffers)} MB; Workspace cache stand-in ${workspaceCache.length} objects`);
console.table(steps);
console.log(`peak (V8 heap + ArrayBuffers, nothing collected during a step): ${mb(peak)} MB — gate < 100 MB: ${peak < 100 * 1048576 ? 'ok' : 'OVER'}; V8 heap limit-style committed now ${mb(v8.getHeapStatistics().total_heap_size)} MB`);
