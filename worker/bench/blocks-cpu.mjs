#!/usr/bin/env node
// CPU of /v1/blocks (Plan 7 Task 5, spec §12) on a large page: what the page room runs for
// `blockChildren` and `blockOps`, and what the Worker runs for an append's input. workerd does not
// report CPU locally, so this runs the same sources (esbuild) in Node, whose V8 is the engine
// Workers use, on a room document holding the largest body the D1 copy takes with an append (~0.7 MB
// of block JSON: its markdown, text and search copies share the 1.8 MB row) with containers:
// - GET children of the page (100 blocks), cold: the room reads its document (readBlocks) once,
//   then a walk's later calls reuse it (warm: only the 100 objects are built);
// - GET children of a toggle deep in the page (warm);
// - an append of 100 blocks after a block (the room's plan, its one Yjs transaction, the D1 copy's
//   statements and the container index's diff), and the Worker's parse of those 100 blocks.
// The D1 calls themselves are not here (the room's visibility read, the copy's batch).
//
// Usage: node worker/bench/blocks-cpu.mjs [--runs 30]
import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const worker = join(here, '..');
const RUNS = Number(process.argv[process.argv.indexOf('--runs') + 1]) || 30;

const out = mkdtempSync(join(tmpdir(), 'ernation-blocks-cpu-'));
await build({
  stdin: {
    contents: `export { planBlockOps } from './src/rooms/block-plan.ts';
      export { flushStatements, copyFits } from './src/rooms/flush.ts';
      export { blockIndexStatements } from './src/rooms/block-index.ts';
      export { writeBlocks, readBlocks, applyBlockOps, containerIds, findBlock, refIdsOf, toNotionBlock, fromNotionBlocks } from '@ernation/shared';
      export * as Y from 'yjs';`,
    resolveDir: worker,
    loader: 'ts',
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  outfile: join(out, 'blocks.mjs'),
  logLevel: 'error',
});
const { planBlockOps, flushStatements, copyFits, blockIndexStatements, writeBlocks, readBlocks, applyBlockOps, containerIds, findBlock, refIdsOf, toNotionBlock, fromNotionBlocks, Y } =
  await import(pathToFileURL(join(out, 'blocks.mjs')).href);
rmSync(out, { recursive: true, force: true });

const ORIGIN = 'https://ernation.test';
const PAGE = crypto.randomUUID();
const text = (t, styles = {}) => ({ type: 'text', text: t, styles });
const para = (t) => ({ id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [text(t), text(' kalın', { bold: true })], children: [] });
const toggle = (t, kids) => ({ id: crypto.randomUUID(), type: 'toggleListItem', props: {}, content: [text(t)], children: kids });
// The largest body the D1 copy still holds after the 100-block append below (its JSON, markdown,
// text and search copies share one 1.8 MB row): paragraphs, a toggle with 10 children every 20 blocks.
const margin = Array.from({ length: 100 }, (_, i) => para(`Yeni paragraf ${i} ${'metin '.repeat(25)}`));
const blocks = [];
for (let i = 0; ; i++) {
  if (i % 20 === 0) blocks.push(toggle(`Bölüm ${i}`, Array.from({ length: 10 }, (_, k) => para(`İç ${i}.${k} ${'metin '.repeat(20)}`))));
  else blocks.push(para(`Paragraf ${i}: ${'içerik metni '.repeat(18)}`));
  if (i % 50 !== 49) continue;
  // As the room holds them (every prop filled in).
  const d = new Y.Doc();
  writeBlocks(d, [...blocks, ...margin, ...margin], 'replace');
  if (!copyFits(readBlocks(d))) break;
}
// A room may hold more than D1 copies (up to 8 MB of Yjs state, ROOM_MAX_DOC_BYTES): a ~2 MB state.
const huge = [];
for (let i = 0; JSON.stringify(huge).length < 1_650_000; i++) {
  if (i % 20 === 0) huge.push(toggle(`Bölüm ${i}`, Array.from({ length: 10 }, (_, k) => para(`İç ${i}.${k} ${'metin '.repeat(20)}`))));
  else huge.push(para(`Paragraf ${i}: ${'içerik metni '.repeat(18)}`));
}
const hugeRoom = new Y.Doc();
writeBlocks(hugeRoom, huge, 'replace');
const deep = blocks[Math.floor(blocks.length / 2 / 20) * 20];
const room = new Y.Doc();
writeBlocks(room, blocks, 'replace');
const stateBytes = Y.encodeStateAsUpdate(room).byteLength;
const fakeDb = { prepare: () => ({ bind: () => ({}) }) };

const cpu = () => { const u = process.cpuUsage(); return u.user + u.system; };
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const p90 = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length * 0.9)]; };
function measure(name, fn, runs = RUNS) {
  const samples = [];
  for (let i = 0; i < runs; i++) {
    const t0 = cpu();
    fn(i);
    samples.push((cpu() - t0) / 1000);
  }
  return { case: name, 'first (ms)': samples[0].toFixed(2), 'median (ms)': median(samples).toFixed(2), 'p90 (ms)': p90(samples).toFixed(2) };
}

const times = { created_at: 1, edited_at: 2, created_by: 'u', edited_by: 'u' };
const ctx = (parentId) => ({ origin: ORIGIN, now: Date.now(), tz: 'UTC', lang: 'tr', dataSourceOf: (id) => id, visible: () => true, ref: () => null, pageId: PAGE, parentId, times, });
/** The room's GET children: its blocks (read, or the cached ones), the slice, the ids it asks D1 about, the objects. */
function children(cached, parentId, doc = room) {
  const all = cached ?? readBlocks(doc);
  const list = parentId ? findBlock(all, parentId).block.children : all;
  const slice = list.slice(0, 100);
  refIdsOf(slice.map((b) => ({ ...b, children: [] })), ORIGIN);
  return JSON.stringify({ object: 'list', results: slice.map((b) => toNotionBlock(b, ctx(parentId))), next_cursor: '100', has_more: true, type: 'block', block: {} });
}
const cached = readBlocks(room);

// 100 Notion blocks as a client sends them (a third are toggles with two children).
const input = Array.from({ length: 100 }, (_, i) => (i % 3 === 0
  ? { type: 'toggle', toggle: { rich_text: [{ type: 'text', text: { content: `Yeni bölüm ${i}` } }], children: [
    { type: 'paragraph', paragraph: { rich_text: [{ text: { content: 'iç '.repeat(30) } }] } },
    { type: 'to_do', to_do: { rich_text: [{ text: { content: 'yapılacak' } }], checked: false } },
  ] } }
  : { type: 'paragraph', paragraph: { rich_text: [{ type: 'text', text: { content: `Yeni paragraf ${i} ${'metin '.repeat(25)}` }, annotations: { bold: i % 2 === 0 } }] } }));

const view = { visible: () => true, origin: ORIGIN, lang: 'tr' };
console.log(`page: ${blocks.length} top-level blocks, ${JSON.stringify(readBlocks(room)).length} bytes of JSON as the room copies it, Yjs state ${stateBytes} bytes`);
console.table([
  measure('GET children of the page, cold (readBlocks + 100 objects)', () => children(null, null), Math.min(RUNS, 20)),
  measure('GET children of the page, warm (100 objects)', () => children(cached, null)),
  measure(`GET children, cold, a room past what D1 copies (${(Y.encodeStateAsUpdate(hugeRoom).byteLength / 1e6).toFixed(1)} MB of Yjs state)`, () => children(null, null, hugeRoom), Math.min(RUNS, 20)),
  measure('GET children of a toggle mid-page, warm', () => children(cached, deep.id)),
  measure('Worker: fromNotionBlocks of 100 blocks (34 toggles with 2 children)', () => fromNotionBlocks(input, () => crypto.randomUUID(), { origin: ORIGIN })),
]);
// An append of 100 blocks after a block: the room's plan, its Yjs transaction, the blocks read for
// the D1 copy, the copy's statements and the index diff (a fresh copy of the document each run is
// set-up, outside the measured window).
const appendSamples = [];
for (let i = 0; i < Math.min(RUNS, 15); i++) {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(room));
  const current = readBlocks(doc);
  const parsed = fromNotionBlocks(input, () => crypto.randomUUID(), { origin: ORIGIN });
  const t0 = cpu();
  const plan = planBlockOps(current, [{ op: 'append', parent: null, after: current[10].id, blocks: parsed.blocks }], view);
  if (!plan.ok) throw new Error(`append refused: ${plan.code}`);
  applyBlockOps(doc, plan.ops, { uid: 'u' });
  const after = readBlocks(doc);
  flushStatements(fakeDb, PAGE, after, { lastEditAt: 1, lastEditBy: 'u' });
  blockIndexStatements(fakeDb, PAGE, containerIds(after), containerIds(current));
  appendSamples.push((cpu() - t0) / 1000);
}
console.table([{ case: 'room: append 100 blocks, the room\'s work only (cached blocks in, D1 copy statements out)', 'median (ms)': median(appendSamples).toFixed(2), 'p90 (ms)': p90(appendSamples).toFixed(2) }]);

// A text update of a container mid-page (P7-R98 F3): the plan's one-range splice and the D1 copy's statements.
const updateSamples = [];
for (let i = 0; i < Math.min(RUNS, 15); i++) {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(room));
  const current = readBlocks(doc);
  const target = current.find((b) => b.children.length > 0 && b.id !== current[0].id);
  const t0 = cpu();
  const plan = planBlockOps(current, [{ op: 'update', id: target.id, type: 'toggle', block: { props: {}, content: [{ type: 'text', text: `${target.content[0].text} düzeltildi`, styles: {} }] } }], view);
  if (!plan.ok) throw new Error(`update refused: ${plan.code}`);
  applyBlockOps(doc, plan.ops, { uid: 'u' });
  const after = readBlocks(doc);
  flushStatements(fakeDb, PAGE, after, { lastEditAt: 1, lastEditBy: 'u' });
  blockIndexStatements(fakeDb, PAGE, containerIds(after), containerIds(current));
  updateSamples.push((cpu() - t0) / 1000);
}
console.table([{ case: 'room: update a toggle\'s text mid-page (splice + D1 copy statements)', 'median (ms)': median(updateSamples).toFixed(2), 'p90 (ms)': p90(updateSamples).toFixed(2) }]);
