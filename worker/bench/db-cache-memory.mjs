#!/usr/bin/env node --expose-gc
// Memory of the Workspace DO's row cache (worker/src/databases/cache.ts, Plan 4 Task 6). The DO
// has 128 MB; the cache evicts least recently used databases once its estimate (`rowBytes`)
// passes MAX_CACHE_BYTES. This loads synthetic databases through the real DbCacheStore (a D1
// stand-in returns the rows) and compares the V8 heap each row really takes with the estimate.
//
// Usage: node --expose-gc worker/bench/db-cache-memory.mjs [--rows 3000]
import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

if (typeof gc !== 'function') {
  console.error('Run with node --expose-gc');
  process.exit(1);
}
const here = dirname(fileURLToPath(import.meta.url));
const ROWS = Number(process.argv[process.argv.indexOf('--rows') + 1]) || 3000;

const out = mkdtempSync(join(tmpdir(), 'ernation-cache-'));
await build({ entryPoints: [join(here, '../src/databases/cache.ts')], bundle: true, platform: 'node', format: 'esm', outfile: join(out, 'cache.mjs'), logLevel: 'error' });
const { DbCacheStore, rowBytes, MAX_CACHE_BYTES } = await import(pathToFileURL(join(out, 'cache.mjs')).href);
rmSync(out, { recursive: true, force: true });

const uuid = () => crypto.randomUUID();
const users = Array.from({ length: 10 }, uuid);
/** A row of a typical task database: title, text, number, select, tags, date, person, two relations, a formula and a rollup. */
function row(i) {
  return {
    id: uuid(), title: `Görev ${i} — kısa bir başlık`, icon: null, position: `a${String(i).padStart(6, '0')}`,
    created_at: 1_764_000_000_000 + i, created_by: users[i % 10], edited_at: 1_764_000_000_000 + i, edited_by: users[i % 10],
    unique_num: i + 1, acl_id: 't:00000000-0000-4000-8000-000000000000', props_edited_at: null, trashed_at: null, dbv: 1,
    props: JSON.stringify({
      metin01: [{ type: 'text', text: 'Bir iki cümlelik açıklama metni, yaklaşık seksen karakter uzunluğunda.', styles: {} }],
      sayi0001: i * 3.5, secim001: 'opt00001', etiket01: ['opt00002', 'opt00003'],
      tarih001: { start: '2026-11-30', end: null, tz: null }, kisi0001: [users[i % 10]],
      iliski01: [uuid(), uuid()], iliski02: [uuid()],
    }),
    computed: JSON.stringify({ formul01: { t: 'number', v: i * 7 }, rollup01: { t: 'number', v: 42 } }),
  };
}
const dbRow = (id) => ({
  id, schema: JSON.stringify({ properties: [{ id: 'title', name: 'Ad', type: 'title', config: {} }], sub_items: null }), views: '[]', version: 1,
  synced: '{}', next_unique_id: ROWS + 1, uid_prefix: null, acl_id: 't:x', space_kind: 'teamspace', space_id: 'x', locked: 0, trashed_at: null, title: 'Görevler',
});

let pending = [];
const d1 = {
  prepare: () => ({ bind: () => ({}) }),
  batch: async () => pending,
};

const store = new DbCacheStore(() => d1, Number.MAX_SAFE_INTEGER);
const dbs = 3;
gc();
const before = process.memoryUsage().heapUsed;
for (let d = 0; d < dbs; d++) {
  // The D1 results are built per database and dropped after: only what the cache keeps is measured.
  const id = uuid();
  pending = [{ results: [dbRow(id)] }, { results: Array.from({ length: ROWS }, (_, i) => row(i)) }];
  await store.ensure([id]);
  pending = [];
}
gc();
const after = process.memoryUsage().heapUsed;
const real = (after - before) / (dbs * ROWS);
const estimate = store.totalBytes() / (dbs * ROWS);
const sample = [...store.get([...store.all()][0].id).rows.values()][0];
console.log(`rows: ${dbs} × ${ROWS}`);
console.log(`heap per row: ${real.toFixed(0)} bytes; estimate (rowBytes): ${estimate.toFixed(0)} bytes (one row: ${rowBytes(sample)})`);
console.log(`estimate / heap: ${(estimate / real).toFixed(2)}; MAX_CACHE_BYTES ${MAX_CACHE_BYTES / 1048576} MB holds ~${Math.floor(MAX_CACHE_BYTES / estimate)} such rows (~${((MAX_CACHE_BYTES / estimate) * real / 1048576).toFixed(0)} MB of heap)`);
