#!/usr/bin/env node
// CPU of the page room's check of every socket update (Plan 6 Task 3, F2; spec §12):
// `threadsWriteRefused` decodes the update (Y.decodeUpdate) and looks for new items or deletions
// under the `threads` root before the room applies it. workerd does not report CPU locally, so this
// runs the same source (esbuild) in Node, whose V8 is the engine Workers use, on a room document
// with a ~150 KB body and 50 comment threads (a ~200 KB state):
// - a 4 KB typing update (one paragraph's text, as a client sends it);
// - a 200 KB sync update (a client's whole state after a reconnect: everything the room holds,
//   threads and deletions included, so every item and deletion is looked up and passes).
//
// Usage: node worker/bench/room-cpu.mjs [--runs 200]
import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const worker = join(here, '..');
const RUNS = Number(process.argv[process.argv.indexOf('--runs') + 1]) || 200;

const out = mkdtempSync(join(tmpdir(), 'ernation-room-cpu-'));
await build({
  stdin: {
    contents: `export { threadsWriteRefused } from './src/rooms/threads-guard.ts';
      export { threadsMapBytes } from './src/comments/thread-ops.ts';
      export { writeBlocks, readBlocks, threadToY, THREADS_MAP, FRAGMENT } from '@ernation/shared';
      export * as Y from 'yjs';`,
    resolveDir: worker,
    loader: 'ts',
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  outfile: join(out, 'room.mjs'),
  logLevel: 'error',
});
const { threadsWriteRefused, threadsMapBytes, writeBlocks, threadToY, THREADS_MAP, FRAGMENT, Y } = await import(pathToFileURL(join(out, 'room.mjs')).href);
rmSync(out, { recursive: true, force: true });

// --- a room document: ~150 KB of body, 50 threads (some comments deleted), and a client of it --
const para = (text) => ({ id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [{ type: 'text', text, styles: {} }], children: [] });
const room = new Y.Doc();
writeBlocks(room, Array.from({ length: 330 }, (_, i) => para(`Paragraf ${i}: ${'içerik metni '.repeat(14)}`)), 'replace');
const at = new Date();
room.transact(() => {
  const map = room.getMap(THREADS_MAP);
  for (let t = 0; t < 50; t++) {
    const id = crypto.randomUUID();
    map.set(id, threadToY({
      type: 'thread', id, createdAt: at, updatedAt: at, resolved: false, metadata: { anchor: 'page' },
      comments: Array.from({ length: 4 }, (_, c) => ({
        type: 'comment', id: crypto.randomUUID(), userId: 'u', createdAt: at, updatedAt: at, reactions: [],
        metadata: { author: { id: 'u', name: 'Ölçüm' } }, body: [para(`Yorum ${t}.${c} ${'kısa metin '.repeat(5)}`)],
      })),
    }));
  }
});
// Edits that leave deletions behind, in the body and in the threads (the room's own).
room.transact(() => {
  const map = room.getMap(THREADS_MAP);
  let n = 0;
  for (const t of map.values()) if (n++ % 3 === 0) t.get('comments').delete(0, 1);
});
const client = new Y.Doc();
Y.applyUpdate(client, Y.encodeStateAsUpdate(room));

/** The client's next update: 4 KB typed into a paragraph. */
function typing() {
  const before = Y.encodeStateVector(client);
  const texts = [];
  const walk = (el) => { for (const c of el.toArray()) { if (c instanceof Y.XmlText) texts.push(c); else if (c instanceof Y.XmlElement) walk(c); } };
  walk(client.getXmlFragment(FRAGMENT));
  texts[Math.floor(texts.length / 2)].insert(5, 'yazılan metin '.repeat(4096 / 14));
  return Y.encodeStateAsUpdate(client, before);
}
const typed = typing();
const sync = Y.encodeStateAsUpdate(client);

const cpu = () => { const u = process.cpuUsage(); return u.user + u.system; };
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const p90 = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length * 0.9)]; };
function measure(name, update, expect) {
  const samples = [];
  for (let i = 0; i < RUNS; i++) {
    const t0 = cpu();
    const refused = threadsWriteRefused(room, update);
    samples.push((cpu() - t0) / 1000);
    if (refused !== expect) throw new Error(`${name}: refused ${refused}`);
  }
  return { update: name, bytes: update.byteLength, 'first (ms)': samples[0].toFixed(3), 'median (ms)': median(samples).toFixed(3), 'p90 (ms)': p90(samples).toFixed(3) };
}
console.table([
  measure('4 KB typing update', typed, false),
  measure('sync update (the whole state)', sync, false),
]);

// A version snapshot (P6-R66): the whole state, as before, against the body alone (a scratch doc
// the state copied with its threads deleted: Yjs collects their content), each then gzipped as the room does.
async function gzip(data) {
  return new Response(new Response(data).body.pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
}
function bodyState(doc) {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  const threads = copy.getMap(THREADS_MAP);
  copy.transact(() => { for (const k of [...threads.keys()]) threads.delete(k); });
  const state = Y.encodeStateAsUpdate(copy);
  copy.destroy();
  return state;
}
async function timed(name, fn) {
  const samples = [];
  let bytes = 0;
  for (let i = 0; i < Math.min(RUNS, 100); i++) {
    const t0 = cpu();
    bytes = (await fn()).byteLength;
    samples.push((cpu() - t0) / 1000);
  }
  return { case: name, 'gzip bytes': bytes, 'median (ms)': median(samples).toFixed(3), 'p90 (ms)': p90(samples).toFixed(3) };
}
// The threads budget (F22) measures the map's JSON on every write that adds to it: a map near 1 MB.
const full = new Y.Doc();
Y.applyUpdate(full, Y.encodeStateAsUpdate(room));
full.transact(() => {
  const map = full.getMap(THREADS_MAP);
  for (let t = 0; t < 95; t++) {
    const id = crypto.randomUUID();
    map.set(id, threadToY({
      type: 'thread', id, createdAt: at, updatedAt: at, resolved: false, metadata: { anchor: 'page' },
      comments: [{ type: 'comment', id: crypto.randomUUID(), userId: 'u', createdAt: at, updatedAt: at, reactions: [], metadata: { author: { id: 'u', name: 'Ölçüm' } }, body: [para('d'.repeat(10_000))] }],
    }));
  }
});
console.table([
  await timed('snapshot: whole state (before)', () => gzip(Y.encodeStateAsUpdate(room))),
  await timed('snapshot: body only (now)', () => gzip(bodyState(room))),
  await timed('snapshot, ~1 MB of threads: whole state (before)', () => gzip(Y.encodeStateAsUpdate(full))),
  await timed('snapshot, ~1 MB of threads: body only (now)', () => gzip(bodyState(full))),
  await timed(`threadsMapBytes (${(threadsMapBytes(full) / 1024).toFixed(0)} KB map)`, async () => new Uint8Array(threadsMapBytes(full))),
]);
