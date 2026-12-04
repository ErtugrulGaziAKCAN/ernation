#!/usr/bin/env node
// Peak memory of the `ernation-sql` Worker's isolate in its worst case (Plan 7 Task 8, review round 3
// P7-R110: SqlRunner runs in its own script, so the Workspace DO's cache is no longer in this
// isolate). The real SqlRunner (esbuild bundle of src/sql/runner.ts, Node's V8) in a fresh process:
// - a full table cache: 4 MB of UTF-8 (SQL_TABLE_CACHE_BYTES), Turkish text (two-byte strings in V8),
//   left by earlier calls of other keys;
// - one call's tables as RPC delivers them: 2 MB of UTF-8 (SQL_MAX_TABLE_BYTES), each string a copy
//   of the sender's (structured clone), kept by the cache too;
// - then: a join over them, a sort filling SQLite's heap, trim with the largest set (1 KB) once per
//   row, the largest answer (1 MB), a fuel trap (the dropped instance's memory, at its 16 MB cap,
//   held until a GC) and a fresh instance.
// After each step (a GC runs before each): the V8 heap committed and used, ArrayBuffers and the
// WebAssembly memory, nothing of the step collected — an upper bound of the step's peak; then live.
// The figure that counts: committed V8 heap + ArrayBuffers + WebAssembly memory (+ a dropped one).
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
  entryPoints: [join(here, '../src/sql/index.ts')], bundle: true, platform: 'node', format: 'esm', outfile: join(out, 'runner.mjs'), logLevel: 'error',
  plugins: [wasmModules, { name: 'shim', setup(b) { b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: 'cf', namespace: 'shim' })); b.onLoad({ filter: /.*/, namespace: 'shim' }, () => ({ contents: 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }', loader: 'js' })); } }],
});
const { SqlRunner } = await import(pathToFileURL(join(out, 'runner.mjs')).href);
const { SQL_MAX_TABLE_BYTES, SQL_TABLE_CACHE_BYTES, utf8Bytes, tableText } = await import(pathToFileURL(join(out, 'runner.mjs')).href).then(async () => {
  const shared = join(out, 'shared.mjs');
  await build({ entryPoints: [join(here, '../src/sql/shared.ts')], bundle: true, platform: 'node', format: 'esm', outfile: shared, logLevel: 'error' });
  return import(pathToFileURL(shared).href);
});
rmSync(out, { recursive: true, force: true });
const runner = new SqlRunner({}, {});
const mb = (n) => (n / 1048576).toFixed(1);
const gc = () => globalThis.gc?.();
/** A copy of `s` that shares nothing with it (as a structured clone across RPC makes). */
const copy = (s) => Buffer.from(s, 'utf16le').toString('utf16le');

/** Tables of Turkish text, just under `bytes` of UTF-8 in all, `count` of them (each row's line measured once). */
function tables(prefix, count, bytes) {
  return Array.from({ length: count }, (_, t) => {
    const header = { name: `collection://${prefix}${t}`, create: `CREATE TABLE "collection://${prefix}${t}" ("url" TEXT PRIMARY KEY, "createdTime" TEXT, "Ad" TEXT, "Puan" REAL, "Etiketler" TEXT)`, columns: 5 };
    const rows = [];
    let size = utf8Bytes(JSON.stringify(header));
    for (let i = 0; ; i++) {
      const row = [`https://ernation.bench/p/${prefix}${t}-${i}`, '2026-12-01T00:00:00.000Z', `Görev ${i}: çalışma ağacını gözden geçir`, i, '["acil","sonra"]'];
      const n = utf8Bytes(JSON.stringify(row)) + 1;
      if (size + n > bytes / count - 100) break;
      size += n;
      rows.push(row);
    }
    return tableText(header, rows);
  });
}

gc();
await runner.run({ v: 1, keys: [], tables: [], sql: 'SELECT 1', params: [] });
gc();
const base = { ...process.memoryUsage(), committed: v8.getHeapStatistics().total_heap_size };

// A full cache from earlier calls: two other callers' tables (2 MB each), sent and kept.
for (const p of ['a', 'b']) {
  const old = tables(p, 5, SQL_TABLE_CACHE_BYTES / 2);
  await runner.run({ v: 1, keys: old.map((_, i) => `old-${p}-${i}`), tables: old.map(copy), sql: 'SELECT 1', params: [] });
}
// This call's tables, as the Workspace sends them (the cache then drops the oldest to stay at 4 MB).
const mine = tables('t', 10, SQL_MAX_TABLE_BYTES).map(copy);
const keys = mine.map((_, i) => `mine-${i}`);
const size = mine.reduce((n, t) => n + utf8Bytes(t), 0);

let peak = 0;
let peakUsed = 0;
let dropped = 0;
const steps = [];
const note = async (name, answer) => {
  const m = process.memoryUsage();
  const committed = v8.getHeapStatistics().total_heap_size;
  const wasm = await SqlRunner.memoryBytes();
  const during = committed + m.arrayBuffers + wasm + dropped;
  const used = m.heapUsed + m.arrayBuffers + wasm + dropped;
  peak = Math.max(peak, during);
  peakUsed = Math.max(peakUsed, used);
  gc();
  dropped = 0;
  const live = process.memoryUsage();
  steps.push({
    step: name, answer, 'committed + ArrayBuffers + wasm (MB)': mb(during), 'used + ArrayBuffers + wasm (MB)': mb(used),
    'live after GC (MB)': mb(live.heapUsed + live.arrayBuffers + wasm), 'WebAssembly (MB)': mb(wasm), 'cached tables': SqlRunner.cachedKeys().length,
  });
};
const perRow = (expr) => `WITH o AS MATERIALIZED (SELECT printf('%.*c', 999000, 'a') j), n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n) SELECT count(${expr}) FROM o, n`;
const cases = {
  'join of the 10 tables (sent now)': [`SELECT count(*) FROM ${keys.map((_, i) => `"collection://t${i}" t${i}`).join(' JOIN ')} USING (Puan)`, mine],
  'sort filling the SQLite heap': ['WITH n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n LIMIT 200) SELECT hex(randomblob(400000)) FROM n ORDER BY 1', null],
  'trim with a 1 KB set, per row (R1)': ["WITH s(v) AS MATERIALIZED (SELECT substr(replace(printf('%.*c', 204, 'x'), 'x', cast(X'F880808080' AS text)), 1, 1020)), o(j) AS MATERIALIZED (SELECT replace(printf('%.*c', 199999, 'x'), 'x', cast(X'C080808080' AS text))), p(y) AS (SELECT 1 UNION ALL SELECT y + 1 FROM p) SELECT count(trim(j, v)) FROM o, s, p", null],
  "replace(990 KB, 'a', '') per row": [perRow("replace(j, 'a', '')"), null],
  'the largest answer (1 MB)': ["WITH c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c LIMIT 100) SELECT printf('%.*c', 30000, 'ğ') FROM c", null],
  'fuel trap (json_patch)': ["WITH n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n LIMIT 40000), o AS (SELECT json_group_object('k' || x, x) j FROM n) SELECT length(json_patch(j, j)) FROM o", null],
  'after the trap, a fresh instance': ['SELECT count(*) FROM "collection://t0"', null],
};
for (const [name, [q, given]] of Object.entries(cases)) {
  gc();
  const before = await SqlRunner.memoryBytes();
  const a = JSON.parse(await runner.run({ v: 1, keys, tables: given ?? mine.map(() => null), sql: q, params: [] }));
  // An instance dropped in this step (a trap, a big memory) holds its memory, at most the 16 MB cap, until a GC.
  if ((await SqlRunner.memoryBytes()) === 0 && before > 0) dropped = 16 * 1048576;
  await note(name, a.error?.code ?? (a.missing ? 'missing' : `${a.rows?.length} rows${a.has_more ? ', has_more' : ''}`));
}
console.log(`this call's tables: ${mine.length}, ${size} UTF-8 bytes (cap ${SQL_MAX_TABLE_BYTES}); cache cap ${SQL_TABLE_CACHE_BYTES} UTF-8 bytes; baseline after sql.js loaded: V8 used ${mb(base.heapUsed)} MB, committed ${mb(base.committed)} MB`);
console.table(steps);
console.log(`SQL isolate peak: committed V8 heap + ArrayBuffers + wasm ${mb(peak)} MB (used: ${mb(peakUsed)} MB); nothing collected during a step`);
