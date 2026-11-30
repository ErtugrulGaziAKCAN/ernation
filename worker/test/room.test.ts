import { env, evictDurableObject, runInDurableObject } from 'cloudflare:test';
import {
  blocksToMarkdown, blocksToText, FRAGMENT, markdownToBlocks, normalizeForSearch, readBlocks, writeBlocks, type Block,
} from '@ernation/shared';
import { describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import type { Env } from '../src/env';
import { room, type PageRoom } from '../src/rooms/page-room';

// PageRoom (spec §4, §9): the live Yjs document of one page in its Durable Object's SQLite,
// copied to D1 at most every 30 s (content only: no changes row, no meta.seq) and saved as
// gzip version snapshots in D1 history. Every test uses its own page, so its own room.

const U = '00000000-0000-4000-8000-0000000000a1';
const ALI = '00000000-0000-4000-8000-0000000000a2';
const BEA = '00000000-0000-4000-8000-0000000000a3';
const e = env as unknown as Env;

/** Blocks as the room reads them back (ids kept, default props filled in). */
function canonical(blocks: Block[]): Block[] {
  const d = new Y.Doc();
  writeBlocks(d, blocks, 'replace');
  return readBlocks(d);
}
const md = (s: string) => canonical(markdownToBlocks(s, () => crypto.randomUUID()));

async function newPage(blocks: Block[] | null): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO pages (id, parent_kind, kind, space_kind, space_id, acl_id, title, content_json, search_title, search_body,
       created_by, created_at, edited_by, edited_at)
     VALUES (?1, 'teamspace', 'page', 'teamspace', 'ts', 't:ts', 'Oda', ?2, 'oda', '', ?3, 1, ?3, 1)`,
  ).bind(id, blocks ? JSON.stringify(blocks) : null, U).run();
  return id;
}

type Row = { content_json: string | null; content_md: string | null; content_text: string; search_body: string | null; edited_at: number; edited_by: string };
const pageRow = (id: string) =>
  env.DB.prepare('SELECT content_json, content_md, content_text, search_body, edited_at, edited_by FROM pages WHERE id = ?').bind(id).first<Row>();

/** A connected editor as the room sees it (Task 3 fills `state` from the identity header). */
const conn = (uid: string) => ({ id: `c-${uid}`, state: { uid }, readyState: 1, send() {}, close() {} }) as never;

function varUint(n: number): number[] {
  const out: number[] = [];
  while (n > 0x7f) {
    out.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  out.push(n);
  return out;
}
/** y-protocols sync message: messageSync (0), messageYjsUpdate (2), the update as a var-length byte array. */
function updateMessage(update: Uint8Array): Uint8Array {
  const head = [0, 2, ...varUint(update.length)];
  const m = new Uint8Array(head.length + update.length);
  m.set(head);
  m.set(update, head.length);
  return m;
}
/** An editor's client changes its copy of the document and sends the update over its socket. */
function clientEdit(inst: PageRoom, uid: string, change: (d: Y.Doc) => void) {
  const d = new Y.Doc();
  Y.applyUpdate(d, Y.encodeStateAsUpdate(inst.document));
  const before = Y.encodeStateVector(d);
  change(d);
  inst.handleMessage(conn(uid), updateMessage(Y.encodeStateAsUpdate(d, before)));
}

/** Swaps the room's D1 binding for one that adds up `meta.rows_written` of its batches. */
function countWrites(inst: PageRoom) {
  const holder = inst as unknown as { env: Env };
  const real = holder.env;
  let written = 0;
  const batches: number[] = [];
  const db = new Proxy(real.DB, {
    get(target, key) {
      if (key === 'batch') return async (s: D1PreparedStatement[]) => {
        const r = await target.batch(s);
        batches.push(s.length);
        for (const x of r) written += x.meta.rows_written ?? 0;
        return r;
      };
      const v = Reflect.get(target, key);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  holder.env = { ...real, DB: db };
  return { written: () => written, batches, restore: () => (holder.env = real) };
}

async function gunzip(data: ArrayBuffer | number[] | Uint8Array): Promise<Uint8Array> {
  const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : Uint8Array.from(data as ArrayLike<number>);
  const stream = new Response(bytes).body!.pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

const tables = (state: DurableObjectState) =>
  state.storage.sql.exec<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('ydoc', 'clock')`).toArray().map((r) => r.name);

describe('PageRoom', () => {
  it('a fresh room seeds its document from content_json', async () => {
    const blocks = md('# Toplantı notları\n\nİlk paragraf **kalın** yazı.\n\n- bir madde');
    const id = await newPage(blocks);
    const stub = await room(e, id);
    await runInDurableObject(stub, (inst: PageRoom, state) => {
      expect(readBlocks(inst.document)).toEqual(blocks);
      // The seed is not an edit: nothing is due for D1 or history.
      expect(inst.clock.d1Dirty).toBe(false);
      expect(inst.clock.snapFirstAt).toBeNull();
      // It is kept in the room, so a later wake loads the same Yjs items instead of seeding new ones.
      expect(state.storage.sql.exec('SELECT COUNT(*) AS n FROM ydoc').one().n).toBe(1);
    });
  });

  it('onLoad twice leaves the same document (idempotent wake)', async () => {
    const blocks = md('Bir paragraf.\n\nİkinci paragraf.');
    const id = await newPage(blocks);
    const stub = await room(e, id);
    const first = await runInDurableObject(stub, async (inst: PageRoom) => {
      await inst.onLoad();
      await inst.onLoad();
      expect(readBlocks(inst.document)).toEqual(blocks);
      return Y.encodeStateAsUpdate(inst.document);
    });
    // A real wake: a new instance loads the stored state, not a second seed.
    await evictDurableObject(stub);
    await runInDurableObject(await room(e, id), (inst: PageRoom) => {
      expect(readBlocks(inst.document)).toEqual(blocks);
      expect(Y.encodeStateVector(inst.document)).toEqual(Y.encodeStateVector((() => { const d = new Y.Doc(); Y.applyUpdate(d, first); return d; })()));
    });
  });

  it('an edit followed by runDue(+30 s) writes content_json, content_md, content_text and a folded search_body', async () => {
    const id = await newPage(md('Eski metin.'));
    const stub = await room(e, id);
    const next = md('# Yeni Başlık\n\nKırmızı İğne ve ışık.\n\n1. sıralı');
    await runInDurableObject(stub, async (inst: PageRoom) => {
      clientEdit(inst, ALI, (d) => writeBlocks(d, next, 'replace'));
      const at = inst.clock.lastEditAt;
      expect(inst.clock.d1Dirty).toBe(true);
      expect(await inst.runDue(at + 30_000)).toEqual({ flushed: true, snapshot: false });
      const row = (await pageRow(id))!;
      const blocks = readBlocks(inst.document);
      expect(blocks).toEqual(next);
      expect(row.content_json).toBe(JSON.stringify(blocks));
      expect(row.content_md).toBe(blocksToMarkdown(blocks));
      expect(row.content_text).toBe(blocksToText(blocks));
      expect(row.search_body).toBe(normalizeForSearch(blocksToText(blocks)));
      expect(row.search_body).toContain('kirmizi igne ve isik');
      expect(row.edited_at).toBe(at);
      expect(row.edited_by).toBe(ALI);
      expect(inst.clock.d1Dirty).toBe(false);
    });
    // The search index follows the flush.
    const hits = await env.DB.prepare('SELECT COUNT(*) AS n FROM pages_fts WHERE pages_fts MATCH ?').bind('igne').first('n');
    expect(hits).toBe(1);
  });

  it('a content flush writes no changes row and leaves meta.seq unchanged', async () => {
    const id = await newPage(md('Başlangıç.'));
    const stub = await room(e, id);
    const count = async () => [
      await env.DB.prepare('SELECT COUNT(*) AS n FROM changes').first('n'),
      await env.DB.prepare(`SELECT value FROM meta WHERE key = 'seq'`).first('value'),
    ];
    const before = await count();
    await runInDurableObject(stub, async (inst: PageRoom) => {
      clientEdit(inst, ALI, (d) => writeBlocks(d, md('Değişti.'), 'replace'));
      expect((await inst.runDue(inst.clock.lastEditAt + 30_000)).flushed).toBe(true);
    });
    expect((await pageRow(id))!.content_text).toBe('Değişti.');
    expect(await count()).toEqual(before);
  });

  it('two edits within 30 s flush D1 once', async () => {
    const id = await newPage(md('Sıfır.'));
    const stub = await room(e, id);
    await runInDurableObject(stub, async (inst: PageRoom) => {
      clientEdit(inst, ALI, (d) => writeBlocks(d, md('Bir.'), 'replace'));
      const t = inst.clock.lastEditAt;
      // The first change after a quiet room goes out at once (no flush in the last 30 s).
      expect((await inst.runDue(t)).flushed).toBe(true);
      const w = countWrites(inst);
      clientEdit(inst, ALI, (d) => writeBlocks(d, md('İki.'), 'replace'));
      clientEdit(inst, BEA, (d) => writeBlocks(d, md('Üç.'), 'replace'));
      expect((await inst.runDue(t + 10_000)).flushed).toBe(false);
      expect((await inst.runDue(t + 29_999)).flushed).toBe(false);
      expect((await pageRow(id))!.content_text).toBe('Bir.');
      expect((await inst.runDue(t + 30_000)).flushed).toBe(true);
      expect(w.batches).toHaveLength(1);
      expect((await inst.runDue(t + 90_000)).flushed).toBe(false); // nothing new
      w.restore();
    });
    const row = (await pageRow(id))!;
    expect(row.content_text).toBe('Üç.');
    expect(row.edited_by).toBe(BEA);
  });

  it('a flush writes at most 12 D1 rows', async () => {
    const id = await newPage(md('Kısa bir sayfa.'));
    const stub = await room(e, id);
    const measured = await runInDurableObject(stub, async (inst: PageRoom) => {
      clientEdit(inst, ALI, (d) => writeBlocks(d, md('# Başlık\n\nBiraz daha uzun bir metin, arama için kelimeler.\n\n- bir\n- iki'), 'replace'));
      const w = countWrites(inst);
      expect((await inst.runDue(inst.clock.lastEditAt + 30_000)).flushed).toBe(true);
      w.restore();
      return w.written();
    });
    console.log(`ROOM_FLUSH_ROWS_WRITTEN ${measured}`);
    expect(measured).toBeGreaterThan(0);
    expect(measured).toBeLessThanOrEqual(12);
  });

  it('a snapshot row appears 2 min after the last edit: gzip state decodes to the same blocks; actors are the editors', async () => {
    const id = await newPage(md('Taslak.'));
    const stub = await room(e, id);
    const expected = await runInDurableObject(stub, async (inst: PageRoom) => {
      clientEdit(inst, ALI, (d) => writeBlocks(d, md('Ali yazdı.'), 'replace'));
      // A server-side write (REST/MCP, Task 4) names its actor in the transaction origin.
      writeBlocks(inst.document, md('Ali yazdı.\n\nBea ekledi.'), 'replace', { uid: BEA });
      const last = inst.clock.lastEditAt;
      expect(await inst.runDue(last + 60_000)).toEqual({ flushed: true, snapshot: false });
      expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM history WHERE page_id = ?').bind(id).first('n')).toBe(0);
      expect(await inst.runDue(last + 120_000)).toEqual({ flushed: false, snapshot: true });
      expect(inst.clock.snapFirstAt).toBeNull();
      expect(inst.clock.snapActors).toEqual([]);
      expect(await inst.runDue(last + 240_000)).toEqual({ flushed: false, snapshot: false });
      return { blocks: readBlocks(inst.document), at: last + 120_000 };
    });
    const rows = (await env.DB.prepare('SELECT * FROM history WHERE page_id = ?').bind(id).all<{
      id: string; at: number; actors: string; kind: string; restored_from: string | null; snapshot: ArrayBuffer | number[]; bytes: number;
    }>()).results;
    expect(rows).toHaveLength(1);
    const r = rows[0]!;
    expect(r.kind).toBe('auto');
    expect(r.restored_from).toBeNull();
    expect(r.at).toBe(expected.at);
    expect(JSON.parse(r.actors)).toEqual([ALI, BEA]);
    const raw = r.snapshot instanceof ArrayBuffer ? r.snapshot.byteLength : r.snapshot.length;
    expect(r.bytes).toBe(raw);
    const d = new Y.Doc();
    Y.applyUpdate(d, await gunzip(r.snapshot));
    expect(readBlocks(d)).toEqual(expected.blocks);
  });

  it('a page over 1.8 MB of JSON keeps its Yjs state in several DO chunks, skips the D1 copy and broadcasts too_large', async () => {
    const small = md('Küçük sayfa.');
    const id = await newPage(small);
    const stub = await room(e, id);
    // 400 paragraphs of 5,000 different characters: about 2 MB of JSON.
    const line = (i: number) => Array.from({ length: 500 }, (_, k) => `s${i}k${k}abcd`.slice(0, 10)).join('');
    const big = canonical(Array.from({ length: 400 }, (_, i) => markdownToBlocks(line(i), () => crypto.randomUUID())[0]!));
    expect(JSON.stringify(big).length).toBeGreaterThan(1_800_000);
    await runInDurableObject(stub, async (inst: PageRoom, state) => {
      const broadcast = vi.spyOn(inst, 'broadcastCustomMessage');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      writeBlocks(inst.document, big, 'replace', { uid: ALI });
      await inst.onSave();
      const chunks = state.storage.sql.exec<{ i: number; n: number }>('SELECT i, length(data) AS n FROM ydoc ORDER BY i').toArray();
      expect(chunks.length).toBeGreaterThanOrEqual(2);
      for (const c of chunks) expect(c.n).toBeLessThanOrEqual(1_048_576);
      const r = await inst.runDue(Date.now() + 30_000);
      expect(r.flushed).toBe(false);
      expect(inst.clock.oversize).toBe(true);
      expect(broadcast).toHaveBeenCalledWith(JSON.stringify({ type: 'too_large' }));
      expect(warn).toHaveBeenCalledWith('ROOM_OVERSIZE', id);
      warn.mockRestore();
      // Not stuck on the D1 copy: nothing more is due until the next edit.
      expect(inst.clock.d1Dirty).toBe(false);
    });
    // D1 keeps the last version that fit.
    expect((await pageRow(id))!.content_json).toBe(JSON.stringify(small));
    // A new instance rebuilds the document from its chunks.
    await evictDurableObject(stub);
    await runInDurableObject(await room(e, id), (inst: PageRoom) => {
      expect(readBlocks(inst.document)).toHaveLength(400);
      expect(inst.clock.oversize).toBe(true);
    });
  });

  it('an over-deep fragment keeps the last good D1 copy, sets the too-large state and logs once per wake', async () => {
    const good = md('Sağlam içerik.');
    const id = await newPage(good);
    const stub = await room(e, id);
    await runInDurableObject(stub, async (inst: PageRoom) => {
      // A hostile client nests 20,000 elements inside the block group: reading it overflows the stack.
      clientEdit(inst, ALI, (d) => {
        d.transact(() => {
          let parent = d.getXmlFragment(FRAGMENT).get(0) as Y.XmlElement;
          for (let i = 0; i < 20_000; i++) {
            const el = new Y.XmlElement('blockContainer');
            parent.insert(parent.length, [el]);
            parent = el;
          }
        });
      });
      expect(() => readBlocks(inst.document)).toThrow();
      const broadcast = vi.spyOn(inst, 'broadcastCustomMessage');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const t = inst.clock.lastEditAt;
      expect((await inst.runDue(t + 30_000)).flushed).toBe(false);
      expect(inst.clock.oversize).toBe(true);
      expect(broadcast).toHaveBeenCalledWith(JSON.stringify({ type: 'too_large' }));
      // The last-close save takes the same path.
      clientEdit(inst, ALI, (d) => (d.getXmlFragment(FRAGMENT).get(0) as Y.XmlElement).insert(0, [new Y.XmlElement('blockContainer')]));
      expect((await inst.runDue(t + 31_000, { force: true })).flushed).toBe(false);
      const logs = warn.mock.calls.filter((c) => c[0] === 'ROOM_INVALID');
      expect(logs).toHaveLength(1);
      // The log names the room and the error kind, never content.
      for (const arg of logs[0]!) expect(String(arg)).not.toMatch(/Sağlam|blockContainer/);
      // A snapshot still keeps the room's real state (gzip of the Yjs update, no conversion).
      expect((await inst.runDue(t + 31_000 + 120_000)).snapshot).toBe(true);
      warn.mockRestore();
    });
    expect((await pageRow(id))!.content_json).toBe(JSON.stringify(good));
  });

  it('purge empties room storage and clears its alarm', async () => {
    const id = await newPage(md('Silinecek.'));
    const stub = await room(e, id);
    await runInDurableObject(stub, async (inst: PageRoom, state) => {
      writeBlocks(inst.document, md('Silinecek, değişti.'), 'replace', { uid: ALI });
      await inst.onSave();
      expect(await state.storage.getAlarm()).not.toBeNull();
      expect(tables(state)).toEqual(expect.arrayContaining(['ydoc', 'clock']));
    });
    await stub.purge();
    await runInDurableObject(stub, async (inst: PageRoom, state) => {
      expect(await state.storage.getAlarm()).toBeNull();
      expect(tables(state)).toEqual([]);
      // A late debounced save does not bring the storage back.
      await inst.onSave();
      expect(tables(state)).toEqual([]);
    });
  });
});
