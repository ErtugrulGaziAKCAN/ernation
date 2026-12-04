import { env, evictDurableObject, runInDurableObject } from 'cloudflare:test';
import { commentMarkKey, FRAGMENT, markdownToBlocks, readBlocks, THREADS_MAP, writeBlocks, type Block } from '@ernation/shared';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { bumpRoomsEpoch } from '../src/changes';
import type { Env } from '../src/env';
import { isEpochGuardFailure } from '../src/rooms/epoch';
import { room, roomStub, type PageRoom } from '../src/rooms/page-room';
import { bootstrapOwner, createTeamspace, insertPage, send, type Who } from './helpers';
import { connectRoom, until } from './room-client';

// Plan 9 Task 2 (P9-R11 as restated by P9-R58, P9-R62, P9-R64, P9-R65): what a room records and does for the
// backup and for a D1 rewind. Every test uses its own page, so its own room.

const e = env as unknown as Env;
const U = '00000000-0000-4000-8000-0000000000b1';
const ALI = '00000000-0000-4000-8000-0000000000b2';

function canonical(blocks: Block[]): Block[] {
  const d = new Y.Doc();
  writeBlocks(d, blocks, 'replace');
  return readBlocks(d);
}
const md = (s: string) => canonical(markdownToBlocks(s, () => crypto.randomUUID()));
const para = (t: string): Block => ({ id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [{ type: 'text', text: t, styles: {} }], children: [] });

async function newPage(blocks: Block[] | null): Promise<string> {
  const id = crypto.randomUUID();
  await e.DB.prepare(
    `INSERT INTO pages (id, parent_kind, kind, space_kind, space_id, acl_id, title, content_json, search_title, search_body,
       created_by, created_at, edited_by, edited_at)
     VALUES (?1, 'teamspace', 'page', 'teamspace', 'ts', 't:ts', 'Oda', ?2, 'oda', '', ?3, 1, ?3, 1)`,
  ).bind(id, blocks ? JSON.stringify(blocks) : null, U).run();
  return id;
}
const pageText = (id: string) => e.DB.prepare('SELECT content_text FROM pages WHERE id = ?').bind(id).first<string>('content_text');
const epochNow = async () => (await e.DB.prepare(`SELECT value FROM meta WHERE key = 'rooms_epoch'`).first<string>('value'))!;
const lagRow = (id: string) => e.DB.prepare('SELECT reason, since FROM room_d1_lag WHERE page_id = ?').bind(id).first<{ reason: string; since: number }>();

const conn = (uid: string) =>
  ({ id: `c-${uid}`, state: { uid, write: true }, readyState: 1, send() {}, close() {}, setState(this: { state: unknown }, v: unknown) { this.state = v; } }) as never;
function varUint(n: number): number[] {
  const out: number[] = [];
  while (n > 0x7f) {
    out.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  out.push(n);
  return out;
}
function updateMessage(update: Uint8Array): Uint8Array {
  const head = [0, 2, ...varUint(update.length)];
  const m = new Uint8Array(head.length + update.length);
  m.set(head);
  m.set(update, head.length);
  return m;
}
function clientEdit(inst: PageRoom, uid: string, change: (d: Y.Doc) => void) {
  const d = new Y.Doc();
  Y.applyUpdate(d, Y.encodeStateAsUpdate(inst.document));
  const before = Y.encodeStateVector(d);
  change(d);
  inst.handleMessage(conn(uid), updateMessage(Y.encodeStateAsUpdate(d, before)));
}

/** Swaps the room's D1 binding for one whose batches of more than `over` statements fail (the copy; a lag row's batch is shorter). */
function failingCopies(inst: PageRoom, over: number) {
  const holder = inst as unknown as { env: Env };
  const real = holder.env;
  const state = { failing: true };
  const db = new Proxy(real.DB, {
    get(target, key) {
      if (key === 'batch') return async (s: D1PreparedStatement[]) => {
        if (state.failing && s.length > over) throw new Error('D1_ERROR: Network connection lost.');
        return target.batch(s);
      };
      const v = Reflect.get(target, key);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  holder.env = { ...real, DB: db };
  return { state, restore: () => (holder.env = real) };
}

let owner: Who;
let ts = '';
beforeAll(async () => {
  owner = await bootstrapOwner('sahip@oda-donem.test');
  ts = await createTeamspace(owner, 'Oda dönemi', 'open');
});

describe('the room-recorded epoch', () => {
  it('seed records the rooms epoch from its existing statement; a stored room without one adopts the value its first hello reads', async () => {
    const id = await insertPage({ title: 'Dönemli', createdBy: owner.id, teamspace: ts });
    const epoch = await epochNow();
    const stub = await room(e, id);
    await runInDurableObject(stub, (inst: PageRoom) => {
      expect(inst.clock.roomsEpoch).toBe(epoch);
      // A room stored before this deploy has no epoch in its clock.
      inst.clock.roomsEpoch = null;
      (inst as unknown as { saveClock(): void }).saveClock();
    });
    await evictDurableObject(stub);
    await runInDurableObject(await room(e, id), (inst: PageRoom) => expect(inst.clock.roomsEpoch).toBeNull());
    const client = await connectRoom(id, { cookie: owner.cookie, query: '?epoch=new' });
    await client.synced;
    await runInDurableObject(await room(e, id), (inst: PageRoom) => expect(inst.clock.roomsEpoch).toBe(epoch));
    client.close();
  });

  it('a stale room’s copy writes nothing and the room resets; its sockets close 4410', async () => {
    const id = await insertPage({ title: 'Bayat', createdBy: owner.id, teamspace: ts });
    await e.DB.prepare('UPDATE pages SET content_json = ?2, content_text = ?3 WHERE id = ?1').bind(id, JSON.stringify(md('Eski metin.')), 'Eski metin.').run();
    const client = await connectRoom(id, { cookie: owner.cookie, query: '?epoch=new' });
    await client.synced;
    const stub = await room(e, id);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await runInDurableObject(stub, async (inst: PageRoom) => {
      clientEdit(inst, ALI, (d) => writeBlocks(d, md('Rewind sonrası eski odanın yazısı.'), 'replace'));
      // D1 is rewound between the edit and the flush: the rooms epoch moved.
      await bumpRoomsEpoch(e.DB).run();
      return inst.runDue(inst.clock.lastEditAt + 30_000, { force: true });
    }).catch((err: unknown) => String(err));
    // The copy wrote nothing: the guard failed the whole batch.
    expect(await pageText(id)).toBe('Eski metin.');
    void result;
    await until(() => client.closed !== null, 3000, 'the stale close');
    expect(client.closed).toMatchObject({ code: 4410, reason: 'stale' });
    expect(warn.mock.calls.some((c) => String(c[0]).includes('ROOM_EPOCH_STALE'))).toBe(true);
    warn.mockRestore();
    // The room's stored state is gone: its next use seeds from the (rewound) D1.
    await until(async () => (await runInDurableObject(await room(e, id), (inst: PageRoom) => blocksText(inst))) === 'Eski metin.', 3000, 'the reseed');
  });
});
const blocksText = (inst: PageRoom) => readBlocks(inst.document).map((b) => (b.content as { text: string }[]).map((c) => c.text).join('')).join('\n');

describe('every room-originated batch is guarded', () => {
  const nested = (t: string): Block => ({ ...para(t), children: [para(`${t} alt`)] });
  const count = async (sql: string, ...binds: unknown[]) => (await e.DB.prepare(sql).bind(...binds).first<number>('n'))!;

  /** A fresh page and room, its rooms epoch then moved (a rewind): the room is stale. */
  async function stale(): Promise<{ id: string; stub: DurableObjectStub<PageRoom> }> {
    const id = await newPage([nested('Eski')]);
    const stub = await room(e, id);
    await bumpRoomsEpoch(e.DB).run();
    return { id, stub };
  }
  const quietly = (fn: () => Promise<unknown>) => fn().catch(() => {});

  it('a stale room writes no pages, page_links, block_index or history row from its copy', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { id, stub } = await stale();
    await quietly(() => runInDurableObject(stub, async (inst: PageRoom) => {
      clientEdit(inst, ALI, (d) => writeBlocks(d, [nested('Yeni')], 'replace'));
      await inst.runDue(inst.clock.lastEditAt + 30_000, { force: true, snapshot: true });
    }));
    expect(await pageText(id)).toBe('');
    expect(await count('SELECT COUNT(*) AS n FROM block_index WHERE page_id = ?', id)).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM history WHERE page_id = ?', id)).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM page_links WHERE from_id = ?', id)).toBe(0);
    vi.restoreAllMocks();
  });

  it('a stale room writes no history row from its snapshot', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { id, stub } = await stale();
    await quietly(() => runInDurableObject(stub, async (inst: PageRoom) => {
      clientEdit(inst, ALI, (d) => writeBlocks(d, [nested('Yeni')], 'replace'));
      inst.clock.d1Dirty = false;
      await inst.runDue(inst.clock.lastEditAt + 11 * 60_000, { snapshot: true });
    }));
    expect(await count('SELECT COUNT(*) AS n FROM history WHERE page_id = ?', id)).toBe(0);
    vi.restoreAllMocks();
  });

  it('a stale room writes no block_index row from its container index and no comment_threads row from the block-id remap', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { id, stub } = await stale();
    const [first] = await runInDurableObject(stub, (inst: PageRoom) => readBlocks(inst.document).map((b) => b.id));
    await e.DB.prepare(
      `INSERT INTO comment_threads (id, page_id, anchor, block_id, quote, reaction_only, created_by, created_at, updated_at) VALUES (?1, ?2, 'block', ?3, NULL, 0, ?4, 1, 1)`,
    ).bind(crypto.randomUUID(), id, first, U).run();
    await quietly(() => runInDurableObject(stub, async (inst: PageRoom) => {
      await (inst as unknown as { ensureIndexed(): Promise<void> }).ensureIndexed();
    }));
    expect(await count('SELECT COUNT(*) AS n FROM block_index WHERE page_id = ?', id)).toBe(0);
    await quietly(() => runInDurableObject(stub, (inst: PageRoom) => (inst as unknown as { renameOwned(ids: string[]): Promise<boolean> }).renameOwned([first!])));
    expect(await count('SELECT COUNT(*) AS n FROM comment_threads WHERE page_id = ? AND block_id = ?', id, first)).toBe(1);
    vi.restoreAllMocks();
  });
});

describe('room_d1_lag', () => {
  it('a page over 1.8 MB writes one room_d1_lag too_large row; a later copy that fits deletes it', async () => {
    const id = await newPage(md('Küçük sayfa.'));
    const stub = await room(e, id);
    const line = (i: number) => Array.from({ length: 500 }, (_, k) => `s${i}k${k}abcd`.slice(0, 10)).join('');
    const big = canonical(Array.from({ length: 400 }, (_, i) => markdownToBlocks(line(i), () => crypto.randomUUID())[0]!));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await runInDurableObject(stub, async (inst: PageRoom) => {
      writeBlocks(inst.document, big, 'replace', { uid: ALI });
      await inst.runDue(Date.now() + 30_000, { force: true });
      expect(inst.clock.oversize).toBe(true);
    });
    const first = await lagRow(id);
    expect(first).toMatchObject({ reason: 'too_large' });
    // Written once per state: another refused copy keeps the row (and its time).
    await runInDurableObject(stub, async (inst: PageRoom) => {
      clientEdit(inst, ALI, (d) => d.getXmlFragment(FRAGMENT).get(0));
      writeBlocks(inst.document, big.slice(0, 399), 'replace', { uid: ALI });
      await inst.runDue(Date.now() + 60_000, { force: true });
    });
    expect((await lagRow(id))!.since).toBe(first!.since);
    // The page fits again: the copy lands and the row goes.
    await runInDurableObject(stub, async (inst: PageRoom) => {
      writeBlocks(inst.document, md('Yine küçük.'), 'replace', { uid: ALI });
      expect((await inst.runDue(Date.now() + 90_000, { force: true })).flushed).toBe(true);
    });
    expect(await lagRow(id)).toBeNull();
    vi.restoreAllMocks();
  });

  it('three failed copies in a row write one retrying row; the next successful copy deletes it', async () => {
    const id = await newPage(md('Önce.'));
    const stub = await room(e, id);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await runInDurableObject(stub, async (inst: PageRoom) => {
      clientEdit(inst, ALI, (d) => writeBlocks(d, md('Sonra.'), 'replace'));
      const f = failingCopies(inst, 2);
      let at = inst.clock.lastEditAt + 30_000;
      await inst.runDue(at);
      await inst.runDue((at += 60_000));
      expect(await lagRow(id)).toBeNull();
      await inst.runDue((at += 120_000));
      expect(inst.clock.copyFailures).toBe(3);
      expect(await lagRow(id)).toMatchObject({ reason: 'retrying' });
      const since = (await lagRow(id))!.since;
      await inst.runDue((at += 240_000));
      expect((await lagRow(id))!.since).toBe(since);
      f.state.failing = false;
      expect((await inst.runDue((at += 480_000))).flushed).toBe(true);
      f.restore();
    });
    expect(await lagRow(id)).toBeNull();
    vi.restoreAllMocks();
  });

  it('a room whose seed was rejected writes one unreadable row', async () => {
    const id = await newPage(null);
    await e.DB.prepare('UPDATE pages SET content_json = ?2 WHERE id = ?1').bind(id, '{"kein":"blocks"}').run();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await room(e, id);
    expect(await lagRow(id)).toMatchObject({ reason: 'unreadable' });
    vi.restoreAllMocks();
  });
});

describe('exportState and importState', () => {
  const bytesOf = (s: ReadableStream<Uint8Array>) => new Response(s).arrayBuffer().then((b) => new Uint8Array(b));
  const textOfState = (state: Uint8Array) => {
    const d = new Y.Doc();
    Y.applyUpdate(d, state);
    return readBlocks(d).map((b) => (b.content as { text: string }[]).map((c) => c.text).join('')).join('\n');
  };

  it('exportState serves the stored ydoc of a room whose epoch is stale without resetting it', async () => {
    const id = await newPage(md('Saklı metin.'));
    await room(e, id);
    await bumpRoomsEpoch(e.DB).run();
    const bytes = await bytesOf(await roomStub(e, id).exportState());
    expect(textOfState(bytes)).toBe('Saklı metin.');
    // Still there: no reset, no new seed.
    const again = await bytesOf(await roomStub(e, id).exportState());
    expect(again.byteLength).toBe(bytes.byteLength);
  });

  it('exportState of a room, importState into an empty room of another page id, gives the same text and the next run copies it to D1', async () => {
    const a = await newPage(md('Kaynak odanın metni.'));
    const b = await newPage(md('Hedef sayfanın eski D1 metni.'));
    await room(e, a);
    const state = await bytesOf(await roomStub(e, a).exportState());
    const out = await roomStub(e, b).importState(new Response(state).body!, state.byteLength);
    expect(out).toEqual({ ok: true });
    const stub = await room(e, b);
    await runInDurableObject(stub, async (inst: PageRoom) => {
      expect(blocksText(inst)).toBe('Kaynak odanın metni.');
      expect(inst.clock.d1Dirty).toBe(true);
      expect((await inst.runDue(Date.now() + 30_000, { force: true })).flushed).toBe(true);
    });
    expect(await pageText(b)).toBe('Kaynak odanın metni.');
  });

  it('importState clears refs, containers, placements and cursors', async () => {
    const a = await newPage(md('Kaynak.'));
    const b = await newPage(null);
    await room(e, a);
    const state = await bytesOf(await roomStub(e, a).exportState());
    // A room that was woken before (its derived tables exist, with rows from an earlier life).
    await runInDurableObject(roomStub(e, b), (_i: PageRoom, s) => {
      const sql = s.storage.sql;
      sql.exec('CREATE TABLE IF NOT EXISTS refs (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL)');
      sql.exec('CREATE TABLE IF NOT EXISTS containers (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL)');
      sql.exec('CREATE TABLE IF NOT EXISTS placements (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL)');
      sql.exec('CREATE TABLE IF NOT EXISTS cursors (cursor TEXT NOT NULL, parent TEXT NOT NULL, pos INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (cursor, parent))');
      sql.exec(`INSERT OR REPLACE INTO refs (id, json) VALUES (1, '{}')`);
      sql.exec(`INSERT OR REPLACE INTO containers (id, json) VALUES (1, '[]')`);
      sql.exec(`INSERT OR REPLACE INTO placements (id, json) VALUES (1, '[]')`);
      sql.exec(`INSERT OR REPLACE INTO cursors (cursor, parent, pos, at) VALUES ('c', 'p', 0, 1)`);
    });
    expect(await roomStub(e, b).importState(new Response(state).body!, state.byteLength)).toEqual({ ok: true });
    await runInDurableObject(roomStub(e, b), (_i: PageRoom, s) => {
      for (const t of ['refs', 'containers', 'placements', 'cursors']) expect(s.storage.sql.exec(`SELECT COUNT(*) AS n FROM ${t}`).one().n, t).toBe(0);
    });
  });

  it('importState arms the flush: an alarm and a room_d1_lag row, gone once the copy lands (P9-R87)', async () => {
    const a = await newPage(md('Geri yüklenen oda.'));
    const b = await newPage(md('Eski D1 metni.'));
    await room(e, a);
    const state = await bytesOf(await roomStub(e, a).exportState());
    expect(await roomStub(e, b).importState(new Response(state).body!, state.byteLength)).toEqual({ ok: true });
    // Nobody opened the page: the nightly's list names it and the room's alarm is set.
    expect((await lagRow(b))?.reason).toBe('retrying');
    expect(await runInDurableObject(roomStub(e, b), (_i: PageRoom, s) => s.storage.getAlarm())).not.toBeNull();
    const rooms = (await e.DB.prepare('SELECT page_id FROM room_d1_lag').all<{ page_id: string }>()).results.map((r) => r.page_id);
    expect(rooms).toContain(b);
    const stub = await room(e, b);
    await runInDurableObject(stub, async (inst: PageRoom) => {
      expect((await inst.runDue(Date.now() + 30_000, { force: true })).flushed).toBe(true);
    });
    expect(await pageText(b)).toBe('Geri yüklenen oda.');
    expect(await lagRow(b)).toBeNull();
  });

  it('importState into an edited room → room_not_empty', async () => {
    const a = await newPage(md('Kaynak.'));
    const b = await newPage(md('Düzenlenmiş.'));
    await room(e, a);
    const state = await bytesOf(await roomStub(e, a).exportState());
    const stub = await room(e, b);
    await runInDurableObject(stub, (inst: PageRoom) => clientEdit(inst, ALI, (d) => writeBlocks(d, md('Yeni yazı.'), 'replace')));
    expect(await roomStub(e, b).importState(new Response(state).body!, state.byteLength)).toEqual({ ok: false, code: 'room_not_empty' });
  });
});

describe('a reseeded room rebuilds its comment threads from D1 (P9-R62)', () => {
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await send(method, path, owner, body);
    return { status: res.status, body: (await res.json()) as any };
  };
  const mapJson = async (id: string) => runInDurableObject(await room(e, id), (inst: PageRoom) => inst.document.getMap(THREADS_MAP).toJSON() as Record<string, any>);
  const roomStubOf = (id: string) => e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(id));
  const resetRoom = async (id: string) => {
    await runInDurableObject(roomStubOf(id), async (inst: PageRoom) => {
      try {
        await inst.purge({ reset: true });
      } catch {
        // the reset's own abort
      }
    }).catch(() => {});
  };
  const textThread = async (id: string, quote: string) => {
    const t = await call('POST', `/api/pages/${id}/threads`, { initialComment: { body: [{ type: 'paragraph', content: [{ type: 'text', text: 'Bu satır?', styles: {} }] }] }, metadata: { anchor: 'text', quote: '' } });
    expect(t.status, JSON.stringify(t.body)).toBe(200);
    const sel = await runInDurableObject(await room(e, id), (inst: PageRoom) => {
      const text = inst.document.getXmlFragment(FRAGMENT).get(0) as Y.XmlElement;
      let x: Y.XmlText | null = null;
      const walk = (n: Y.XmlElement | Y.XmlFragment) => n.toArray().forEach((c) => (c instanceof Y.XmlText ? (x ??= c) : c instanceof Y.XmlElement && walk(c)));
      walk(text);
      const at = x!.toString().indexOf(quote);
      const rel = (i: number) => JSON.parse(JSON.stringify(Y.createRelativePositionFromTypeIndex(x!, i)));
      return { anchor: rel(at), head: rel(at + quote.length) };
    });
    const placed = await call('POST', `/api/pages/${id}/threads/${t.body.id}/addToDocument`, { selection: { yjs: sel } });
    expect(placed.status, JSON.stringify(placed.body)).toBe(200);
    return t.body.id as string;
  };

  it('a reseeded room rebuilds its threads map from D1', async () => {
    const id = await insertPage({ title: 'Yorumlu', createdBy: owner.id, teamspace: ts });
    expect((await send('PUT', `/api/pages/${id}/content`, owner, { mode: 'replace', blocks: [para('Birinci paragraf metni')] })).status).toBe(200);
    const a = await call('POST', `/api/pages/${id}/threads`, { initialComment: { body: [{ type: 'paragraph', content: [{ type: 'text', text: 'İlk yorum', styles: {} }] }] }, metadata: { anchor: 'page' } });
    const b = await call('POST', `/api/pages/${id}/threads`, { initialComment: { body: [{ type: 'paragraph', content: [{ type: 'text', text: 'İkinci başlık', styles: {} }] }] }, metadata: { anchor: 'page' } });
    const r = await call('POST', `/api/pages/${id}/threads/${a.body.id}/comments`, { comment: { body: [{ type: 'paragraph', content: [{ type: 'text', text: 'Cevap', styles: {} }] }] } });
    expect(r.status).toBe(200);
    const withReaction = await call('POST', `/api/pages/${id}/threads/${a.body.id}/comments/${r.body.comments[1].id}/reactions`, { emoji: '👍' });
    expect(withReaction.status).toBe(200);
    const before = await mapJson(id);
    expect(Object.keys(before).sort()).toEqual([a.body.id, b.body.id].sort());
    await resetRoom(id);
    const after = await mapJson(id);
    expect(Object.keys(after).sort()).toEqual([a.body.id, b.body.id].sort());
    expect(after[a.body.id].comments).toHaveLength(2);
    expect(after[a.body.id].comments[1].body).toEqual(before[a.body.id].comments[1].body);
    expect(after[a.body.id].comments[1].reactionsByUser).toHaveProperty(`${owner.id}-👍`);
    expect(after[b.body.id].comments).toHaveLength(1);
  });

  it('a reseeded room re-applies the comment mark of a text-anchored thread', async () => {
    const id = await insertPage({ title: 'İşaretli', createdBy: owner.id, teamspace: ts });
    expect((await send('PUT', `/api/pages/${id}/content`, owner, { mode: 'replace', blocks: [para('Birinci paragraf metni')] })).status).toBe(200);
    const t = await textThread(id, 'paragraf');
    await resetRoom(id);
    const delta = await runInDurableObject(await room(e, id), (inst: PageRoom) => {
      let first: Y.XmlText | null = null;
      const walk = (n: Y.XmlElement | Y.XmlFragment) => n.toArray().forEach((c) => (c instanceof Y.XmlText ? (first ??= c) : c instanceof Y.XmlElement && walk(c)));
      walk(inst.document.getXmlFragment(FRAGMENT));
      return first!.toDelta();
    });
    expect(delta).toEqual([
      { insert: 'Birinci ' },
      { insert: 'paragraf', attributes: { [commentMarkKey(t)]: { orphan: false, threadId: t } } },
      { insert: ' metni' },
    ]);
  });

  it('a reseeded room marks a thread orphan when its quote is gone', async () => {
    const id = await insertPage({ title: 'Yitik alıntı', createdBy: owner.id, teamspace: ts });
    expect((await send('PUT', `/api/pages/${id}/content`, owner, { mode: 'replace', blocks: [para('Birinci paragraf metni')] })).status).toBe(200);
    const t = await textThread(id, 'paragraf');
    // The text changed in D1 (a rewind, an edit made D1-side): the quote is no longer in the block.
    await e.DB.prepare('UPDATE pages SET content_json = ?2 WHERE id = ?1').bind(id, JSON.stringify(canonical([{ ...para('Tamamen başka bir cümle'), id: (await runInDurableObject(await room(e, id), (inst: PageRoom) => readBlocks(inst.document)[0]!.id)) }]))).run();
    await resetRoom(id);
    const out = await runInDurableObject(await room(e, id), (inst: PageRoom) => {
      let marks = 0;
      const walk = (n: Y.XmlElement | Y.XmlFragment) => n.toArray().forEach((c) => {
        if (c instanceof Y.XmlText) for (const d of c.toDelta() as { attributes?: Record<string, unknown> }[]) marks += Object.keys(d.attributes ?? {}).filter((k) => k.startsWith('comment--')).length;
        else if (c instanceof Y.XmlElement) walk(c);
      });
      walk(inst.document.getXmlFragment(FRAGMENT));
      const thread = inst.document.getMap<Y.Map<unknown>>(THREADS_MAP).get(t);
      return { marks, held: thread !== undefined };
    });
    // The thread stays (D1 holds it); no text carries a mark, so nothing is drawn: it is an orphan.
    expect(out).toEqual({ marks: 0, held: true });
  });
});

describe('a lagging room is not reset by an epoch bump', () => {
  const guardEvents = () => vi.spyOn(console, 'warn').mockImplementation(() => {});

  it('three failed copies, then the epoch moves: the room keeps its content, adopts the epoch and the next copy lands', async () => {
    const id = await newPage(md('Önce.'));
    const stub = await room(e, id);
    const warn = guardEvents();
    await runInDurableObject(stub, async (inst: PageRoom) => {
      clientEdit(inst, ALI, (d) => writeBlocks(d, md('Gecikmiş içerik.'), 'replace'));
      const f = failingCopies(inst, 2);
      let at = inst.clock.lastEditAt + 30_000;
      for (const gap of [0, 60_000, 120_000]) await inst.runDue((at += gap));
      expect(await lagRow(id)).toMatchObject({ reason: 'retrying' });
      f.state.failing = false;
      f.restore();
      await bumpRoomsEpoch(e.DB).run();
      await inst.runDue((at += 240_000)).catch(() => {});
      expect(blocksText(inst)).toBe('Gecikmiş içerik.');
      expect(inst.clock.roomsEpoch).toBe(await epochNow());
      await inst.runDue((at += 480_000), { force: true });
    });
    expect(await pageText(id)).toBe('Gecikmiş içerik.');
    expect(warn.mock.calls.some((c) => String(c[0]).includes('ROOM_EPOCH_STALE'))).toBe(false);
    warn.mockRestore();
  });

  it('an oversize room keeps its stored state through an import-style epoch bump', async () => {
    const id = await newPage(md('Küçük.'));
    const stub = await room(e, id);
    const line = (i: number) => Array.from({ length: 500 }, (_, k) => `s${i}k${k}abcd`.slice(0, 10)).join('');
    const big = canonical(Array.from({ length: 400 }, (_, i) => markdownToBlocks(line(i), () => crypto.randomUUID())[0]!));
    const warn = guardEvents();
    await runInDurableObject(stub, async (inst: PageRoom) => {
      writeBlocks(inst.document, big, 'replace', { uid: ALI });
      await inst.runDue(Date.now() + 30_000, { force: true });
      expect(inst.clock.oversize).toBe(true);
      await bumpRoomsEpoch(e.DB).run();
      // The page shrinks below the limit: its copy is tried, hits the guard, and must not reset the room.
      writeBlocks(inst.document, md('Sığdı, yeni içerik.'), 'replace', { uid: ALI });
      await inst.runDue(Date.now() + 60_000, { force: true }).catch(() => {});
      await inst.runDue(Date.now() + 90_000, { force: true });
      await new Promise((r) => setTimeout(r, 200));
      // Kept in memory and in storage: no stale reset, the epoch is D1's now.
      expect(blocksText(inst)).toBe('Sığdı, yeni içerik.');
      expect(inst.clock.roomsEpoch).toBe(await epochNow());
    });
    expect(warn.mock.calls.some((c) => String(c[0]).includes('ROOM_EPOCH_STALE'))).toBe(false);
    warn.mockRestore();
  });

  it('a reset or a purge deletes the room_d1_lag row', async () => {
    for (const reset of [true, false]) {
      const id = await newPage(null);
      await e.DB.prepare('UPDATE pages SET content_json = ?2 WHERE id = ?1').bind(id, '{"kein":"blocks"}').run();
      const warn = guardEvents();
      await room(e, id);
      expect(await lagRow(id)).toMatchObject({ reason: 'unreadable' });
      await roomStub(e, id).purge({ reset, stale: reset }).catch(() => {});
      expect(await lagRow(id)).toBeNull();
      warn.mockRestore();
    }
  });
});

describe('isEpochGuardFailure', () => {
  it('matches the guard constraint by its own name, whatever D1 wraps around it', () => {
    expect(isEpochGuardFailure(new Error('D1_ERROR: CHECK constraint failed: rooms_epoch_stale_guard: SQLITE_CONSTRAINT'))).toBe(true);
    expect(isEpochGuardFailure(new Error('x', { cause: 'CHECK constraint failed: rooms_epoch_stale_guard' }))).toBe(true);
    expect(isEpochGuardFailure(new Error('CHECK constraint failed: ok = 1'))).toBe(false);
  });
  it('a real stale batch fails with that name', async () => {
    const err = await e.DB.batch([e.DB.prepare('INSERT INTO epoch_guard (ok) VALUES (0)')]).catch((x: unknown) => x);
    expect(isEpochGuardFailure(err)).toBe(true);
  });
});
