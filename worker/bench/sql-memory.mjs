#!/usr/bin/env node
// Peak memory of MCP `query` mode `sql`'s runner in its worst case (Plan 7 Task 8, review round 1,
// P7-R96): the real SqlRunner (esbuild bundle of src/databases/sql-runner.ts, Node's V8) in a fresh
// process, given 10 tables of ~395 KB of JSON each (just under SQL_MAX_TABLE_BYTES = 4 MB) that the
// table cache keeps, running a query that fills SQLite's 16 MB heap (an in-memory sort of blobs) and
// a fuel trap. Reports the process's peak RSS over its idle baseline, the V8 heap, ArrayBuffers
// (sql.js's memory file system and the WebAssembly memory) and the WebAssembly memory's size.
//
// Usage: node worker/bench/sql-memory.mjs
import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { wasmModules } from './wasm-node.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const out = mkdtempSync(join(tmpdir(), 'ernation-sql-mem-'));
await build({
  entryPoints: [join(here, '../src/databases/sql-runner.ts')], bundle: true, platform: 'node', format: 'esm', outfile: join(out, 'runner.mjs'), logLevel: 'error',
  plugins: [wasmModules, { name: 'shim', setup(b) { b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: 'cf', namespace: 'shim' })); b.onLoad({ filter: /.*/, namespace: 'shim' }, () => ({ contents: 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }', loader: 'js' })); } }],
});
const { SqlRunner, SQL_MAX_TABLE_BYTES } = await import(pathToFileURL(join(out, 'runner.mjs')).href);
rmSync(out, { recursive: true, force: true });
const runner = new SqlRunner({}, {});
const mb = (n) => (n / 1048576).toFixed(1);
const rss = () => process.resourceUsage().maxRSS * 1024;
globalThis.gc?.();
await runner.run([], [], 'SELECT 1', []);
const base = { rss: rss(), ...process.memoryUsage() };

// 10 tables, 3,000 rows each, ~395 KB of JSON each (Turkish text: 2 bytes a character in UTF-8).
const tables = Array.from({ length: 10 }, (_, t) => {
  const rows = [];
  let json = '';
  for (let i = 0; json.length < SQL_MAX_TABLE_BYTES / 10 - 200; i++) {
    rows.push([`https://ernation.bench/p/${t}-${i}`, '2026-12-01T00:00:00.000Z', `Görev ${i}: çalışma ağacını gözden geçir`, i, '["acil","sonra"]']);
    if (i % 100 === 0) json = JSON.stringify({ rows });
  }
  while (JSON.stringify({ name: `collection://t${t}`, create: '', columns: 5, rows }).length > SQL_MAX_TABLE_BYTES / 10 - 300) rows.pop();
  return JSON.stringify({ name: `collection://t${t}`, create: `CREATE TABLE "collection://t${t}" ("url" TEXT PRIMARY KEY, "createdTime" TEXT, "Ad" TEXT, "Puan" REAL, "Etiketler" TEXT)`, columns: 5, rows });
});
const keys = tables.map((_, i) => `bench-${i}`);
const size = tables.reduce((n, t) => n + t.length, 0);
const cases = {
  'join of 10 tables': `SELECT count(*) FROM ${keys.map((_, i) => `"collection://t${i}" t${i}`).join(' JOIN ')} USING (Puan)`,
  'sort filling the SQLite heap': 'WITH n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n LIMIT 200) SELECT hex(randomblob(400000)) FROM n ORDER BY 1',
  'fuel trap (json_patch)': "WITH n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n LIMIT 40000), o AS (SELECT json_group_object('k' || x, x) j FROM n) SELECT length(json_patch(j, j)) FROM o",
};
const rowsOut = [];
for (const [name, q] of Object.entries(cases)) {
  const answer = JSON.parse(await runner.run(keys, rowsOut.length === 0 ? tables : tables.map(() => null), q, []));
  const m = process.memoryUsage();
  rowsOut.push({
    case: name, answer: answer.error?.code ?? `${answer.rows?.length} rows`,
    'peak RSS over baseline (MB)': mb(rss() - base.rss), 'V8 heap used (MB)': mb(m.heapUsed), 'ArrayBuffers (MB)': mb(m.arrayBuffers), 'WebAssembly memory (MB)': mb(await SqlRunner.memoryBytes()),
  });
}
console.log(`tables: ${tables.length}, ${size} JSON characters (cap ${SQL_MAX_TABLE_BYTES}); baseline after sql.js loaded: RSS ${mb(base.rss)} MB, V8 heap ${mb(base.heapUsed)} MB, ArrayBuffers ${mb(base.arrayBuffers)} MB`);
console.table(rowsOut);
