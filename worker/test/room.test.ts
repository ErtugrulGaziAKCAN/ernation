import { abortAllDurableObjects, env, evictDurableObject, runInDurableObject } from 'cloudflare:test';
import {
  blocksToMarkdown, blocksToText, EDITOR_SCHEMA_VERSION, FRAGMENT, markdownToBlocks, normalizeForSearch, readBlocks, writeBlocks, type Block,
} from '@ernation/shared';
import { describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import type { Env } from '../src/env';
import { identityHeader, IDENTITY_HEADER } from '../src/rooms/access';
import { flushStatements } from '../src/rooms/flush';
import { room, type PageRoom } from '../src/rooms/page-room';
import { newClock } from '../src/rooms/schedule';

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

/** A connected editor as the room sees it (its `state` holds the identity the Worker route checked). */
const conn = (uid: string) =>
  ({ id: `c-${uid}`, state: { uid, write: true }, readyState: 1, send() {}, close() {}, setState(this: { state: unknown }, v: unknown) { this.state = v; } }) as never;
/** The upgrade request as the Worker route forwards it: with the caller's identity (rooms/access.ts). */
const joinRequest = (uid: string) => new Request('https://ernation.test/', {
  headers: { [IDENTITY_HEADER]: identityHeader({ uid, name: 'Ali', write: true, credential: { kind: 'session', hash: 'h' }, checkedAt: Date.now(), schema: EDITOR_SCHEMA_VERSION }) },
});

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

/** Swaps the room's D1 binding for one whose batches fail with `message` while `failing` is true. */
function failingDb(inst: PageRoom, message: string) {
  const holder = inst as unknown as { env: Env };
  const real = holder.env;
  const state = { failing: true, calls: 0 };
  const db = new Proxy(real.DB, {
    get(target, key) {
      if (key === 'batch') return async (s: D1PreparedStatement[]) => {
        state.calls++;
        if (state.failing) throw new Error(message);
        return target.batch(s);
      };
      const v = Reflect.get(target, key);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  holder.env = { ...real, DB: db };
  return { state, restore: () => (holder.env = real) };
}

describe('PageRoom review fixes', () => {
  it('the D1 copy budgets the whole row: json, markdown, text and search body together', () => {
    // Each column alone is under 1.8 MB; together they are over D1's per-row cap.
    const para = (i: number) => canonical(markdownToBlocks(`p${i} ${'x'.repeat(4_000)}`, () => crypto.randomUUID()))[0]!;
    const blocks = Array.from({ length: 150 }, (_, i) => para(i));
    const json = JSON.stringify(blocks).length;
    expect(json).toBeLessThan(1_800_000);
    // markdown and text are about 4,000 characters a paragraph each; the search body is cut to 100,000.
    expect(json + 2 * 150 * 4_000 + 100_000).toBeGreaterThan(1_800_000);
    expect(flushStatements(env.DB, 'p', blocks, newClock())).toEqual([]);
    // The maintenance guard, then the page's UPDATE (P8-R101).
    expect(flushStatements(env.DB, 'p', blocks.slice(0, 40), newClock())).toHaveLength(2);
  });

  it('a failing D1 copy is its own state: retried by the alarm with a backoff up to 15 min until it lands, never "too large"; snapshots retry on their own', async () => {
    const id = await newPage(md('Önce.'));
    const stub = await room(e, id);
    await runInDurableObject(stub, async (inst: PageRoom, state) => {
      const broadcast = vi.spyOn(inst, 'broadcastCustomMessage');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      clientEdit(inst, ALI, (d) => writeBlocks(d, md('Sonra.'), 'replace'));
      const t = inst.clock.lastEditAt;
      const f = failingDb(inst, 'D1_ERROR: Network connection lost.');
      // 1st failure: still dirty, next try one flush interval later (the alarm says so too); logged at once.
      expect((await inst.runDue(t + 30_000)).flushed).toBe(false);
      expect(inst.clock.d1Dirty).toBe(true);
      expect(warn.mock.calls.filter((c) => c[0] === 'ROOM_COPY_FAILED')).toHaveLength(1);
      expect(await state.storage.getAlarm()).toBe(t + 60_000);
      expect(await inst.runDue(t + 40_000)).toEqual({ flushed: false, snapshot: false });
      expect(f.state.calls).toBe(1);
      // Then 60 s, 120 s, 240 s, 480 s, and 15 min from there on: never given up, never the "too large" state.
      let at = t + 60_000;
      for (const wait of [60_000, 120_000, 240_000, 480_000, 900_000, 900_000]) {
        await inst.runDue(at);
        expect(inst.clock.d1Dirty).toBe(true);
        expect(inst.clock.copyRetryAt).toBe(at + wait);
        // Nothing earlier than the backoff tries the copy again (a snapshot's run included).
        const calls = f.state.calls;
        await inst.runDue(at + wait - 1);
        expect(f.state.calls - calls).toBeLessThanOrEqual(1); // at most the snapshot's own batch
        at += wait;
      }
      expect(inst.clock.oversize).toBe(false);
      expect(broadcast).not.toHaveBeenCalledWith(JSON.stringify({ type: 'too_large' }));
      // The snapshot is its own batch: it fails 3 times and is dropped; the copy keeps its alarm.
      expect(inst.clock.snapFirstAt).toBeNull();
      expect(await state.storage.getAlarm()).toBe(at);
      expect(warn.mock.calls.filter((c) => c[0] === 'ROOM_COPY_FAILED')).toHaveLength(1);
      expect(warn.mock.calls.filter((c) => c[0] === 'ROOM_SNAPSHOT_FAILED')).toHaveLength(1);
      // D1 is back: the alarm's next run lands the copy, with no new edit.
      f.restore();
      expect((await inst.runDue(at)).flushed).toBe(true);
      expect(inst.clock).toMatchObject({ d1Dirty: false, copyFailures: 0, copyRetryAt: null, oversize: false });
      expect(await state.storage.getAlarm()).toBeNull();
      warn.mockRestore();
    });
    expect((await pageRow(id))!.content_text).toBe('Sonra.');
  });

  it('a copy D1 refuses as too big is given up at once, without retries', async () => {
    const id = await newPage(md('Önce.'));
    const stub = await room(e, id);
    await runInDurableObject(stub, async (inst: PageRoom) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      clientEdit(inst, ALI, (d) => writeBlocks(d, md('Sonra.'), 'replace'));
      const f = failingDb(inst, 'D1_ERROR: string or blob too big: SQLITE_TOOBIG');
      expect((await inst.runDue(inst.clock.lastEditAt + 30_000)).flushed).toBe(false);
      expect(inst.clock.d1Dirty).toBe(false);
      expect(inst.clock.oversize).toBe(true);
      f.restore();
      vi.restoreAllMocks();
    });
  });

  it('a forced copy saves the Yjs state first: an eviction right after a server write loses nothing', async () => {
    const id = await newPage(md('Eski.'));
    const stub = await room(e, id);
    const next = md('Sunucudan yazıldı.');
    await runInDurableObject(stub, async (inst: PageRoom) => {
      writeBlocks(inst.document, next, 'replace', { uid: BEA });
      expect((await inst.runDue(Date.now(), { force: true })).flushed).toBe(true);
    });
    // The instance dies before the library's 2 s debounced save (a graceful eviction would wait it out).
    await abortAllDurableObjects();
    await runInDurableObject(await room(e, id), (inst: PageRoom) => {
      expect(readBlocks(inst.document)).toEqual(next);
    });
  });

  it('the D1 copy never moves edited_at back past a later write of the row', async () => {
    const id = await newPage(md('Önce.'));
    const stub = await room(e, id);
    const t = await runInDurableObject(stub, async (inst: PageRoom) => {
      clientEdit(inst, ALI, (d) => writeBlocks(d, md('Sonra.'), 'replace'));
      const at = inst.clock.lastEditAt;
      // A title change (another path) lands after the edit but before the copy.
      await env.DB.prepare('UPDATE pages SET edited_at = ?, edited_by = ? WHERE id = ?').bind(at + 5_000, BEA, id).run();
      expect((await inst.runDue(at + 30_000)).flushed).toBe(true);
      return at;
    });
    const row = (await pageRow(id))!;
    expect(row.content_text).toBe('Sonra.');
    expect([row.edited_at, row.edited_by]).toEqual([t + 5_000, BEA]);
  });

  it('content_json the room cannot read starts an empty, read-only, too-large room that never overwrites D1 or re-reads it', async () => {
    const id = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO pages (id, parent_kind, kind, space_kind, space_id, acl_id, title, content_json, created_by, created_at, edited_by, edited_at)
       VALUES (?1, 'teamspace', 'page', 'teamspace', 'ts', 't:ts', 'Bozuk', ?2, ?3, 1, ?3, 1)`,
    ).bind(id, '[{"type":"paragraph","bozuk":', U).run();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stub = await room(e, id);
    await runInDurableObject(stub, async (inst: PageRoom) => {
      const blocks = readBlocks(inst.document);
      expect(blocks).toHaveLength(1);
      expect(blocks[0]!.type).toBe('paragraph');
      expect(inst.clock.oversize).toBe(true);
      expect(inst.isReadOnly(conn(ALI))).toBe(true);
      // A late joiner is told at once.
      const sent = vi.spyOn(inst, 'sendCustomMessage');
      await inst.onConnect(conn(ALI), { request: joinRequest(ALI) });
      expect(sent).toHaveBeenCalledWith(expect.anything(), JSON.stringify({ type: 'too_large' }));
      // Even a server-side write is not copied over the unreadable D1 value.
      writeBlocks(inst.document, md('Üstüne yazma.'), 'replace', { uid: ALI });
      expect((await inst.runDue(Date.now(), { force: true })).flushed).toBe(false);
    });
    expect(warn.mock.calls.filter((c) => c[0] === 'ROOM_SEED_REJECTED')).toHaveLength(1);
    for (const arg of warn.mock.calls.find((c) => c[0] === 'ROOM_SEED_REJECTED')!) expect(String(arg)).not.toMatch(/bozuk/);
    warn.mockRestore();
    expect(await env.DB.prepare('SELECT content_json FROM pages WHERE id = ?').bind(id).first('content_json')).toBe('[{"type":"paragraph","bozuk":');
    // A later wake loads the room's own state: D1 is not read again.
    await env.DB.prepare('UPDATE pages SET content_json = ? WHERE id = ?').bind(JSON.stringify(md('Düzeltildi.')), id).run();
    await evictDurableObject(stub);
    await runInDurableObject(await room(e, id), (inst: PageRoom) => {
      expect(blocksToText(readBlocks(inst.document))).not.toContain('Düzeltildi');
      expect(inst.isReadOnly(conn(ALI))).toBe(true);
    });
  });

  it('runDue({ snapshot: true }) writes a version now when there are unsnapshotted edits', async () => {
    const id = await newPage(md('Önce.'));
    const stub = await room(e, id);
    await runInDurableObject(stub, async (inst: PageRoom) => {
      clientEdit(inst, ALI, (d) => writeBlocks(d, md('Sonra.'), 'replace'));
      const t = inst.clock.lastEditAt;
      expect((await inst.runDue(t + 1_000, { snapshot: true })).snapshot).toBe(true);
      expect((await inst.runDue(t + 2_000, { snapshot: true })).snapshot).toBe(false);
    });
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM history WHERE page_id = ?').bind(id).first('n')).toBe(1);
  });
});

describe('PageRoom.writeContent (Task 4)', () => {
  it('a server write is one transaction attributed to its actor, copied to D1 with the content time', async () => {
    const id = await newPage(md('Önce.'));
    const stub = await room(e, id);
    const r = await stub.writeContent({ pageId: id, mode: 'append', markdown: 'Sonra.', actor: BEA });
    expect(r.ok).toBe(true);
    const row = await env.DB.prepare('SELECT content_md, content_edited_at, content_edited_by FROM pages WHERE id = ?').bind(id)
      .first<{ content_md: string; content_edited_at: number; content_edited_by: string }>();
    expect(row).toEqual({ content_md: 'Önce.\nSonra.', content_edited_at: (r as { editedAt: number }).editedAt, content_edited_by: BEA });
    expect((await stub.currentMarkdown()).markdown).toBe('Önce.\nSonra.');
  });

  it('a fresh room takes the content time from D1: an older if_unchanged_since conflicts', async () => {
    const id = await newPage(md('Kayıtlı.'));
    await env.DB.prepare('UPDATE pages SET content_edited_at = 5000, content_edited_by = ? WHERE id = ?').bind(ALI, id).run();
    const stub = await room(e, id);
    expect(await stub.writeContent({ pageId: id, mode: 'replace', markdown: 'Eski okuma.', actor: BEA, ifUnchangedSince: 4999 }))
      .toEqual({ ok: false, code: 'page_conflict', editedAt: 5000, markdown: 'Kayıtlı.' });
    expect((await stub.writeContent({ pageId: id, mode: 'replace', markdown: 'Güncel okuma.', actor: BEA, ifUnchangedSince: 5000 })).ok).toBe(true);
  });

  it('a write D1 then refuses as too big is undone and refused: nothing reported written that D1 never gets', async () => {
    const id = await newPage(md('Önce.'));
    const stub = await room(e, id);
    await runInDurableObject(stub, async (inst: PageRoom) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const f = failingDb(inst, 'D1_ERROR: string or blob too big: SQLITE_TOOBIG');
      expect(await inst.writeContent({ pageId: id, mode: 'append', markdown: 'Kayıp.', actor: BEA })).toEqual({ ok: false, code: 'page_content_full' });
      expect(blocksToText(readBlocks(inst.document))).toBe('Önce.');
      f.restore();
      vi.restoreAllMocks();
    });
  });

  it('when D1 refuses the row after someone else edited meanwhile, the write is not undone (their edit stays) but refused', async () => {
    const id = await newPage(md('Önce.'));
    const stub = await room(e, id);
    await runInDurableObject(stub, async (inst: PageRoom) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const holder = inst as unknown as { env: Env };
      const real = holder.env;
      // A person's edit lands while the copy awaits D1, then D1 refuses the row.
      let edited = false;
      holder.env = { ...real, DB: new Proxy(real.DB, {
        get(target, key) {
          if (key === 'batch') return async () => {
            // Once: the room's `room_d1_lag` write after the refused copy goes through the same binding.
            if (!edited) clientEdit(inst, ALI, (d) => writeBlocks(d, [{ id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [{ type: 'text', text: 'Ali araya girdi.', styles: {} }], children: [] }], 'append'));
            edited = true;
            throw new Error('D1_ERROR: string or blob too big: SQLITE_TOOBIG');
          };
          const v = Reflect.get(target, key);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      }) };
      expect(await inst.writeContent({ pageId: id, mode: 'append', markdown: 'Sunucu yazdı.', actor: BEA })).toEqual({ ok: false, code: 'page_content_full' });
      expect(blocksToText(readBlocks(inst.document))).toBe('Önce.\nSunucu yazdı.\nAli araya girdi.');
      holder.env = real;
      vi.restoreAllMocks();
    });
  });

  it('a D1 failure during the forced copy keeps the write and answers the retryable content_save_retry', async () => {
    const id = await newPage(md('Önce.'));
    const stub = await room(e, id);
    await runInDurableObject(stub, async (inst: PageRoom) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const f = failingDb(inst, 'D1_ERROR: network connection lost');
      // A transient failure: retried one flush interval later.
      expect(await inst.writeContent({ pageId: id, mode: 'append', markdown: 'Bir.', actor: BEA })).toEqual({ ok: false, code: 'content_save_retry' });
      expect(inst.clock.d1Dirty).toBe(true);
      // A later failure (the copy keeps failing) answers the same: the write still stays in the room, nothing is "too large".
      inst.clock.copyFailures = 5;
      inst.clock.copyRetryAt = null;
      inst.clock.retryAt = null;
      expect(await inst.writeContent({ pageId: id, mode: 'append', markdown: 'İki.', actor: BEA })).toEqual({ ok: false, code: 'content_save_retry' });
      expect(blocksToText(readBlocks(inst.document))).toBe('Önce.\nBir.\nİki.');
      expect(inst.clock).toMatchObject({ oversize: false, d1Dirty: true });
      f.restore();
      vi.restoreAllMocks();
    });
  });

  /** A D1 binding whose batches answer in turn: the first waits for `release`, later ones follow `plan` ('ok' or a thrown message). */
  function scriptedDb(inst: PageRoom, plan: ('ok' | string)[]) {
    const holder = inst as unknown as { env: Env };
    const real = holder.env;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let n = 0;
    holder.env = { ...real, DB: new Proxy(real.DB, {
      get(target, key) {
        if (key === 'batch') return async (st: D1PreparedStatement[]) => {
          const step = n++;
          if (step === 0) await gate;
          const what = plan[step] ?? 'ok';
          if (what !== 'ok') throw new Error(what);
          return target.batch(st);
        };
        const v = Reflect.get(target, key);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    }) };
    return { release, restore: () => (holder.env = real) };
  }

  it('a forced write whose own run found nothing left to copy succeeds only if an earlier queued run copied it', async () => {
    for (const [plan, expected] of [
      [['ok', 'ok'], { ok: true }],
      [['ok', 'D1_ERROR: string or blob too big: SQLITE_TOOBIG'], { ok: false, code: 'content_save_retry' }],
    ] as const) {
      const id = await newPage(md('Önce.'));
      const stub = await room(e, id);
      await runInDurableObject(stub, async (inst: PageRoom) => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        clientEdit(inst, ALI, (d) => writeBlocks(d, md('Ali.'), 'append'));
        const db = scriptedDb(inst, [...plan]);
        const a = inst.runDue(Date.now(), { force: true }); // in flight, waiting on D1
        const b = inst.runDue(Date.now(), { force: true }); // queued: it will copy the write below
        const w = inst.writeContent({ pageId: id, mode: 'append', markdown: 'Sunucu.', actor: BEA });
        await new Promise((r) => setTimeout(r, 20));
        db.release();
        await Promise.all([a, b]);
        expect(await w).toMatchObject(expected);
        db.restore();
        vi.restoreAllMocks();
      });
    }
  });

  it('writeContent names the room itself: a direct stub works without getServerByName', async () => {
    const id = await newPage(md('Doğrudan.'));
    const direct = e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(id));
    expect((await direct.writeContent({ pageId: id, mode: 'append', markdown: 'Eklendi.', actor: BEA })).ok).toBe(true);
    expect(await env.DB.prepare('SELECT content_md FROM pages WHERE id = ?').bind(id).first('content_md')).toBe('Doğrudan.\nEklendi.');
    // A stub addressed by one page's id never writes another page.
    expect(await direct.writeContent({ pageId: crypto.randomUUID(), mode: 'append', markdown: 'x', actor: BEA })).toEqual({ ok: false, code: 'page_not_found' });
  });

  it('appended blocks whose ids the page already has get new ones', async () => {
    const first = md('Bir.');
    const id = await newPage(first);
    const stub = await room(e, id);
    expect((await stub.writeContent({ pageId: id, mode: 'append', blocks: first, actor: BEA })).ok).toBe(true);
    await runInDurableObject(stub, (inst: PageRoom) => {
      const ids = readBlocks(inst.document).map((b) => b.id);
      expect(ids).toHaveLength(2);
      expect(new Set(ids).size).toBe(2);
    });
  });
});

describe('the container block index (Plan 7 Task 5, migration 0030)', () => {
  const indexRows = async (id: string) =>
    (await env.DB.prepare('SELECT block_id FROM block_index WHERE page_id = ? ORDER BY block_id').bind(id).all<{ block_id: string }>()).results.map((r) => r.block_id);
  const text = (s: string) => [{ type: 'text' as const, text: s, styles: {} }];

  it('a flush that adds a toggle writes 1 block_index row; an edit inside it writes none; deleting it removes the row', async () => {
    const id = await newPage(md('Bir paragraf.'));
    const stub = await room(e, id);
    const toggle = canonical([{ id: crypto.randomUUID(), type: 'toggleListItem', props: {}, content: text('Aç'), children: md('İçerideki.') }])[0]!;
    const measured = await runInDurableObject(stub, async (inst: PageRoom) => {
      const flush = async (change: (d: Y.Doc) => void) => {
        clientEdit(inst, ALI, change);
        const w = countWrites(inst);
        expect((await inst.runDue(Date.now(), { force: true })).flushed).toBe(true);
        w.restore();
        return { written: w.written(), statements: w.batches[0]! };
      };
      // The room's first copy since deploy is the baseline (what D1 should hold): no container here.
      const baseline = await flush((d) => writeBlocks(d, md('Değişti.'), 'replace'));
      const add = await flush((d) => writeBlocks(d, [toggle], 'append'));
      // An edit inside the toggle changes no container: the copy is its one UPDATE again.
      const inside = await flush((d) => {
        const group = d.getXmlFragment(FRAGMENT).get(0) as Y.XmlElement;
        const container = group.get(group.length - 1) as Y.XmlElement;
        const kids = container.get(1) as Y.XmlElement;
        ((kids.get(0) as Y.XmlElement).get(0) as Y.XmlElement).insert(0, [new Y.XmlText('yeni ')]);
      });
      expect(await indexRows(id)).toEqual([toggle.id]);
      const removed = await flush((d) => {
        const group = d.getXmlFragment(FRAGMENT).get(0) as Y.XmlElement;
        group.delete(group.length - 1, 1);
      });
      return { baseline, add, inside, removed };
    });
    console.log(`BLOCK_INDEX_FLUSH ${JSON.stringify(measured)}`);
    // Each copy starts with the epoch guard (Plan 9, P9-R64) and the maintenance guard (P8-R101): two statements more than its writes.
    expect(measured.inside.statements).toBe(3);
    // The two guards, the copy, the insert and the read of ids another page owns (P7-R104: the first owner keeps an id).
    expect(measured.add.statements).toBe(5);
    expect(measured.removed.statements).toBe(4);
    // One row over the copy's own writes: an insert counts the row and its two indexes, a delete the row (measured).
    expect(measured.add.written - measured.inside.written).toBe(BLOCK_INDEX_INSERT_WRITES);
    expect(measured.removed.written - measured.inside.written).toBe(1);
    expect(await indexRows(id)).toEqual([]);
  });

  it('a copy that fails writes no row and keeps the diff due; the next one that lands writes it', async () => {
    const id = await newPage(md('Bir.'));
    const stub = await room(e, id);
    const toggle = canonical([{ id: crypto.randomUUID(), type: 'toggleListItem', props: {}, content: text('T'), children: md('İç.') }])[0]!;
    await runInDurableObject(stub, async (inst: PageRoom) => {
      clientEdit(inst, ALI, (d) => writeBlocks(d, [toggle], 'append'));
      const db = failingDb(inst, 'D1_ERROR: network');
      await inst.runDue(inst.clock.lastEditAt + 30_000);
      db.restore();
      expect(await indexRows(id)).toEqual([]);
      await inst.runDue(Date.now() + 3_600_000);
    });
    expect(await indexRows(id)).toEqual([toggle.id]);
  });
});

/** Rows D1 counts for one block_index row inserted: the row, its primary key's index and block_index_page (measured). */
const BLOCK_INDEX_INSERT_WRITES = 3;
