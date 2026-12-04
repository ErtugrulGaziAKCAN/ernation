import { env, runInDurableObject } from 'cloudflare:test';
import {
  commentMarkKey, FRAGMENT, MAX_THREADS_MAP_BYTES, MAX_THREADS_PER_PAGE, readBlocks, THREADS_MAP, threadToY, writeBlocks, yToThread,
  type Block, type Level, type ThreadData,
} from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { userFromTokenHash } from '../src/auth/session';
import type { Env } from '../src/env';
import { textRange } from '../src/comments/thread-ops';
import { purgeTrash } from '../src/pages/write';
import type { PageRoom } from '../src/rooms/page-room';
import { dbHelpers, ops, pid, rows } from './db-helpers';
import { bootstrapOwner, createTeamspace, insertPage, mintToken, newUser, NOT_FOUND, send, sha256Hex, type Who } from './helpers';
import { connectRoom, deletionUpdate, duplicateClientUpdate, forgedChildUpdate, gapUpdate, syncStep2Message, until, updateMessage } from './room-client';

// Comment threads (Plan 6 Task 3): REST → PageRoom.threadOp, which writes D1 (comment_threads,
// comments, notifications) first and then the room's `threads` map; the room is the map's only
// writer (F2) and D1 its source of truth (F23).

const e = env as unknown as Env;
let owner: Who;
let ali: Who;
let bea: Who;
let cem: Who;
let dan: Who;
let guest: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@yorum.test');
  ali = await newUser(owner, 'ali@yorum.test', 'member');
  bea = await newUser(owner, 'bea@yorum.test', 'member');
  cem = await newUser(owner, 'cem@yorum.test', 'member');
  dan = await newUser(owner, 'dan@yorum.test', 'member');
  guest = await newUser(owner, 'misafir@yorum.test', 'guest');
  ts = await createTeamspace(owner, 'Yorum alanı', 'closed');
});

const { newDb } = dbHelpers(() => ({ owner, teamspace: ts }));

/** A teamspace page created by `by` with its own ACL: exactly the given people at the given levels. */
async function pageFor(grants: [Who, Level][], by: Who = owner): Promise<string> {
  const id = await insertPage({ title: 'Yorumlu sayfa', createdBy: by.id, teamspace: ts });
  await e.DB.batch([
    e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(id),
    ...grants.map(([who, level]) => e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${id}`, `u:${who.id}`, level)),
  ]);
  return id;
}

const text = (t: string) => ({ type: 'text', text: t, styles: {} });
const body = (...content: unknown[]) => [{ type: 'paragraph', content }];
const mention = (who: Who | string, label = 'Kişi') => ({ type: 'mention', props: { kind: 'user', id: typeof who === 'string' ? who : who.id, label, date: '' } });
const para = (t: string): Block => ({ id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [{ type: 'text', text: t, styles: {} }], children: [] });

const path = (page: string, rest = '') => `/api/pages/${page}/threads${rest}`;
type Out = { status: number; body: any };
async function call(who: Who, method: string, p: string, b?: unknown, headers: Record<string, string> = {}): Promise<Out> {
  const res = await send(method, p, who, b, headers);
  return { status: res.status, body: await res.json() };
}
/** POST a page thread; ids may be given (a retry). */
const create = (who: Who, page: string, opts: { id?: string; commentId?: string; content?: unknown; metadata?: unknown; reaction?: string } = {}) =>
  call(who, 'POST', path(page), {
    ...(opts.id ? { id: opts.id } : {}),
    initialComment: { ...(opts.commentId ? { id: opts.commentId } : {}), body: opts.content ?? body(text('İlk yorum')) },
    metadata: opts.metadata ?? { anchor: 'page' },
    ...(opts.reaction ? { reaction: opts.reaction } : {}),
  });
async function created(who: Who, page: string, opts: Parameters<typeof create>[2] = {}): Promise<ThreadData & { id: string }> {
  const r = await create(who, page, opts);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body;
}
const reply = (who: Who, page: string, t: string, content: unknown = body(text('Cevap')), id?: string) =>
  call(who, 'POST', path(page, `/${t}/comments`), { ...(id ? { id } : {}), comment: { body: content } });

const roomOf = (page: string) => e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(page));
/** The room's `threads` map as JSON. */
const mapOf = (page: string) =>
  runInDurableObject(roomOf(page), (inst: PageRoom) => inst.document.getMap(THREADS_MAP).toJSON() as Record<string, any>);
const rowsOf = async (sql: string, ...binds: unknown[]) => (await e.DB.prepare(sql).bind(...binds).all<Record<string, any>>()).results;
const count = async (sql: string, ...binds: unknown[]) => (await e.DB.prepare(sql).bind(...binds).first<number>('n'))!;
const noticesOf = (who: Who, page: string) =>
  rowsOf('SELECT kind, actor_id, snippet, thread_id, comment_id FROM notifications WHERE user_id = ? AND page_id = ? ORDER BY created_at', who.id, page);
const seqOf = async (who: Who) => (await e.DB.prepare('SELECT inbox_seq FROM users WHERE id = ?').bind(who.id).first<number>('inbox_seq'))!;
/** Every row D1 holds about a page's comments, for "nothing written" checks. */
const d1State = async (page: string) => ({
  threads: await rowsOf('SELECT * FROM comment_threads WHERE page_id = ? ORDER BY id', page),
  comments: await rowsOf('SELECT * FROM comments WHERE page_id = ? ORDER BY id', page),
  notifications: await rowsOf('SELECT id, user_id, kind FROM notifications WHERE page_id = ? ORDER BY id', page),
  seqs: await rowsOf('SELECT id, inbox_seq FROM users ORDER BY id'),
});

/** Swaps the room's D1 for one whose batches fail (`before`: nothing runs) or are lost after they ran (`after`). */
async function breakD1(page: string, how: 'before' | 'after' | null): Promise<void> {
  await runInDurableObject(roomOf(page), (inst: PageRoom) => {
    const self = inst as unknown as { env: Env; realDb?: D1Database };
    self.realDb ??= self.env.DB;
    const real = self.realDb;
    const db = how === null ? real : new Proxy(real, {
      get(t, k) {
        if (k === 'batch') {
          return async (s: D1PreparedStatement[]) => {
            if (how === 'after') await t.batch(s);
            throw new Error('D1_LOST');
          };
        }
        const v = Reflect.get(t, k);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    self.env = { ...self.env, DB: db };
  });
}

describe('creating, replying and the live room', () => {
  it('a commenter creates a page thread; the room\'s threads map and D1 (comment_threads, comments) both hold it, with the author\'s name in the comment metadata', async () => {
    const page = await pageFor([[ali, 'comment']]);
    const t = await created(ali, page, { content: body(text('Bu bölümü '), { type: 'text', text: 'gözden geçirelim', styles: { bold: true } }) });
    expect(t).toMatchObject({ type: 'thread', resolved: false, metadata: { anchor: 'page' } });
    expect(t.comments).toHaveLength(1);
    expect(t.comments[0]).toMatchObject({ userId: ali.id, metadata: { author: { id: ali.id, name: 'Kişi ali@yorum.test' } } });
    const map = await mapOf(page);
    expect(Object.keys(map)).toEqual([t.id]);
    expect(map[t.id].comments[0]).toMatchObject({ id: t.comments[0]!.id, userId: ali.id, metadata: { author: { id: ali.id, name: 'Kişi ali@yorum.test' } } });
    expect(typeof map[t.id].createdAt).toBe('number');
    const [row] = await rowsOf('SELECT * FROM comment_threads WHERE id = ?', t.id);
    expect(row).toMatchObject({ page_id: page, anchor: 'page', created_by: ali.id, resolved_at: null, deleted_at: null, reaction_only: 0 });
    const [c] = await rowsOf('SELECT * FROM comments WHERE thread_id = ?', t.id);
    expect(c).toMatchObject({ id: t.comments[0]!.id, page_id: page, author_id: ali.id, body_text: 'Bu bölümü gözden geçirelim', reactions: '[]' });
    expect(JSON.parse(c!.body)).toEqual(map[t.id].comments[0].body);
    // The author's id and name, nothing else (no email, F24).
    expect(map[t.id].comments[0].metadata).toEqual({ author: { id: ali.id, name: 'Kişi ali@yorum.test' } });
  });

  it('an open editor socket receives the new thread live', async () => {
    const page = await pageFor([[ali, 'comment'], [bea, 'edit_content']]);
    const client = await connectRoom(page, { cookie: bea.cookie });
    await client.synced;
    try {
      const t = await created(ali, page);
      await until(() => client.doc.getMap(THREADS_MAP).has(t.id), 3000, 'the thread in the editor');
      const r = await reply(ali, page, t.id);
      expect(r.status).toBe(200);
      await until(() => ((client.doc.getMap<Y.Map<unknown>>(THREADS_MAP).get(t.id)!.get('comments')) as Y.Array<unknown>).length === 2, 3000, 'the reply');
      // A comment is not a content edit: the body's edit time did not move.
      const clock = await runInDurableObject(roomOf(page), (inst: PageRoom) => inst.clock);
      expect(clock.d1Dirty).toBe(false);
      expect(clock.snapFirstAt).toBeNull();
    } finally {
      client.close();
    }
  });

  it('an editor socket that adds a thread or deletes a comment is refused; D1 and the map are unchanged', async () => {
    const page = await pageFor([[ali, 'comment'], [bea, 'edit_content']]);
    const t = await created(ali, page);
    const before = { d1: await d1State(page), map: await mapOf(page) };
    // A forged thread.
    const a = await connectRoom(page, { cookie: bea.cookie });
    await a.synced;
    await until(() => a.doc.getMap(THREADS_MAP).has(t.id), 3000, 'the thread');
    a.doc.getMap(THREADS_MAP).set(crypto.randomUUID(), threadToY({ ...(await mapThread(page, t.id)), id: 'sahte' }));
    await until(() => a.closed !== null, 3000, 'the close');
    expect(a.closed!.code).toBe(4400);
    // Deleting someone else's comment over the socket.
    const b = await connectRoom(page, { cookie: bea.cookie });
    await b.synced;
    await until(() => b.doc.getMap(THREADS_MAP).has(t.id), 3000, 'the thread');
    ((b.doc.getMap<Y.Map<unknown>>(THREADS_MAP).get(t.id)!.get('comments')) as Y.Array<unknown>).delete(0, 1);
    await until(() => b.closed !== null, 3000, 'the close');
    expect(b.closed!.code).toBe(4400);
    expect({ d1: await d1State(page), map: await mapOf(page) }).toEqual(before);
    // The body stays writable for a well-behaved editor.
    const c = await connectRoom(page, { cookie: bea.cookie });
    await c.synced;
    const frag = c.doc.getXmlFragment(FRAGMENT);
    c.doc.transact(() => ((((frag.get(0) as Y.XmlElement).get(0) as Y.XmlElement).get(0) as Y.XmlElement)).insert(0, [new Y.XmlText('yazı')]));
    await c.roundTrip();
    expect(c.closed).toBeNull();
    c.close();
  });

  it('addToDocument marks the selected text of one block; a range across two blocks → comment_range_invalid', async () => {
    const page = await pageFor([[ali, 'comment'], [owner, 'full']]);
    expect((await send('PUT', `/api/pages/${page}/content`, owner, { mode: 'replace', blocks: [para('Birinci paragraf metni'), para('İkinci')] })).status).toBe(200);
    const client = await connectRoom(page, { cookie: ali.cookie });
    await client.synced;
    const texts = textsOf(client.doc);
    const rel = (t: Y.XmlText, i: number) => JSON.parse(JSON.stringify(Y.createRelativePositionFromTypeIndex(t, i)));
    const t = await created(ali, page, { metadata: { anchor: 'text', quote: 'istemcinin sözü' } });
    expect(t.metadata).toEqual({ anchor: 'text', quote: '' });
    // Across two blocks: refused, nothing marked.
    const across = await call(ali, 'POST', path(page, `/${t.id}/addToDocument`), { selection: { prosemirror: { head: 1, anchor: 30 }, yjs: { anchor: rel(texts[0]!, 3), head: rel(texts[1]!, 2) } } });
    expect(across).toMatchObject({ status: 400, body: { code: 'comment_range_invalid' } });
    const empty = await call(ali, 'POST', path(page, `/${t.id}/addToDocument`), { selection: { yjs: { anchor: rel(texts[0]!, 3), head: rel(texts[0]!, 3) } } });
    expect(empty).toMatchObject({ status: 400, body: { code: 'comment_range_invalid' } });
    // "paragraf" in the first block (head before anchor: the order does not matter).
    const res = await call(ali, 'POST', path(page, `/${t.id}/addToDocument`), { selection: { yjs: { anchor: rel(texts[0]!, 16), head: rel(texts[0]!, 8) } } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.metadata).toEqual({ anchor: 'text', quote: 'paragraf' });
    const marked = await runInDurableObject(roomOf(page), (inst: PageRoom) => {
      const first = textsOf(inst.document)[0]!;
      return { delta: first.toDelta() as { insert: string; attributes?: Record<string, unknown> }[], blocks: readBlocks(inst.document) };
    });
    expect(marked.delta).toEqual([
      { insert: 'Birinci ' },
      { insert: 'paragraf', attributes: { [commentMarkKey(t.id)]: { orphan: false, threadId: t.id } } },
      { insert: ' metni' },
    ]);
    // The D1 copy of the body has no comment marks; the thread knows its block and quote.
    expect((marked.blocks[0]!.content as unknown[]).length).toBe(1);
    const [row] = await rowsOf('SELECT quote, block_id FROM comment_threads WHERE id = ?', t.id);
    expect(row).toEqual({ quote: 'paragraf', block_id: marked.blocks[0]!.id });
    // Only the thread's author places it, once.
    const other = await call(owner, 'POST', path(page, `/${t.id}/addToDocument`), { selection: { yjs: { anchor: rel(texts[0]!, 0), head: rel(texts[0]!, 4) } } });
    expect(other).toMatchObject({ status: 400, body: { code: 'comment_anchor_invalid' } });
    // Deleting the thread takes its mark out of the body in the same transaction.
    expect((await call(owner, 'DELETE', path(page, `/${t.id}`))).status).toBe(200);
    const after = await runInDurableObject(roomOf(page), (inst: PageRoom) => textsOf(inst.document)[0]!.toDelta());
    expect(after).toEqual([{ insert: 'Birinci paragraf metni' }]);
    await until(() => JSON.stringify(textsOf(client.doc)[0]!.toDelta()) === JSON.stringify(after), 3000, 'the unmarked text in the editor');
    client.close();
  });
});

describe('a room just loaded from storage (Plan 6 Task 4)', () => {
  it('places the first text comment: the body fragment is asked for before the range is walked', () => {
    // A room's document after onLoad: the stored state applied, its body not yet asked for as a
    // fragment (no one has read it). The editor's first comment on the page must still be placed.
    const source = new Y.Doc();
    writeBlocks(source, [para('Yeniden yüklenen odanın metni')], 'replace');
    const loaded = new Y.Doc();
    Y.applyUpdate(loaded, Y.encodeStateAsUpdate(source));
    const text = textsOf(source)[0]!;
    const rel = (i: number) => JSON.parse(JSON.stringify(Y.createRelativePositionFromTypeIndex(text, i)));
    const range = textRange(loaded, { anchor: rel(0), head: rel(7) });
    expect(range?.quote).toBe('Yeniden');
    expect(range?.segments).toHaveLength(1);
  });
});

describe('table cells take text comments (F42; Plan 6 Task 4 I2)', () => {
  it('a selection inside one cell is placed on that cell, anchored to the table; one spanning two cells is refused', async () => {
    const page = await pageFor([[ali, 'comment'], [owner, 'full']]);
    const cell = (t: string) => ({ type: 'tableCell', props: { backgroundColor: 'default', textColor: 'default', textAlignment: 'left', colspan: 1, rowspan: 1 }, content: [{ type: 'text', text: t, styles: {} }] });
    const table = {
      id: crypto.randomUUID(), type: 'table', props: { textColor: 'default' }, children: [],
      content: { type: 'tableContent', columnWidths: [null, null], rows: [{ cells: [cell('Bütçe kalemi'), cell('Tutar')] }] },
    } as unknown as Block;
    expect((await send('PUT', `/api/pages/${page}/content`, owner, { mode: 'replace', blocks: [para('Önce'), table] })).status).toBe(200);
    const rels = await runInDurableObject(roomOf(page), (inst: PageRoom) => {
      const texts = textsOf(inst.document);
      const rel = (t: Y.XmlText, i: number) => JSON.parse(JSON.stringify(Y.createRelativePositionFromTypeIndex(t, i)));
      // [0] is the paragraph's text, [1] and [2] the two cells'.
      return { cellA: [rel(texts[1]!, 0), rel(texts[1]!, 5)], across: [rel(texts[1]!, 2), rel(texts[2]!, 2)] };
    });
    const t = await created(ali, page, { metadata: { anchor: 'text', quote: '' } });
    const across = await call(ali, 'POST', path(page, `/${t.id}/addToDocument`), { selection: { yjs: { anchor: rels.across[0], head: rels.across[1] } } });
    expect(across).toMatchObject({ status: 400, body: { code: 'comment_range_invalid' } });
    const res = await call(ali, 'POST', path(page, `/${t.id}/addToDocument`), { selection: { yjs: { anchor: rels.cellA[0], head: rels.cellA[1] } } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.metadata).toEqual({ anchor: 'text', quote: 'Bütçe' });
    const [row] = await rowsOf('SELECT quote, block_id FROM comment_threads WHERE id = ?', t.id);
    expect(row).toEqual({ quote: 'Bütçe', block_id: table.id });
    const delta = await runInDurableObject(roomOf(page), (inst: PageRoom) => textsOf(inst.document)[1]!.toDelta());
    expect(delta).toEqual([{ insert: 'Bütçe', attributes: { [commentMarkKey(t.id)]: { orphan: false, threadId: t.id } } }, { insert: ' kalemi' }]);
  });
});

describe('the comment mark follows the thread (Plan 6 Task 4, I4)', () => {
  it('resolve marks the text orphaned and re-open unmarks it, in the thread\'s own transaction; a soft-deleted thread is orphaned too', async () => {
    const page = await pageFor([[ali, 'comment'], [owner, 'full']]);
    expect((await send('PUT', `/api/pages/${page}/content`, owner, { mode: 'replace', blocks: [para('Çözülecek metin burada')] })).status).toBe(200);
    const sel = await runInDurableObject(roomOf(page), (inst: PageRoom) => {
      const t = textsOf(inst.document)[0]!;
      const rel = (i: number) => JSON.parse(JSON.stringify(Y.createRelativePositionFromTypeIndex(t, i)));
      return { anchor: rel(0), head: rel(9) };
    });
    const t = await created(ali, page, { metadata: { anchor: 'text', quote: '' } });
    expect((await call(ali, 'POST', path(page, `/${t.id}/addToDocument`), { selection: { yjs: sel } })).status).toBe(200);
    const marks = () =>
      runInDurableObject(roomOf(page), (inst: PageRoom) => {
        const delta = textsOf(inst.document)[0]!.toDelta() as { insert: string; attributes?: Record<string, unknown> }[];
        // One body change per thread op: what a watcher's update would carry.
        return { delta, text: delta.map((d) => d.insert).join('') };
      });
    const mark = (orphan: boolean) => [{ insert: 'Çözülecek', attributes: { [commentMarkKey(t.id, orphan)]: { orphan, threadId: t.id } } }, { insert: ' metin burada' }];
    expect((await marks()).delta).toEqual(mark(false));
    // An editor watching the room gets the resolve as one update holding both the body's mark and the map.
    const client = await connectRoom(page, { cookie: owner.cookie });
    await client.synced;
    let updates = 0;
    client.doc.on('update', () => updates++);
    expect((await call(ali, 'POST', path(page, `/${t.id}/resolve`))).status).toBe(200);
    expect((await marks()).delta).toEqual(mark(true));
    await until(() => JSON.stringify(textsOf(client.doc)[0]!.toDelta()) === JSON.stringify(mark(true)), 3000, 'the orphaned mark in the editor');
    expect(updates).toBe(1);
    expect(((client.doc.getMap(THREADS_MAP).get(t.id) as Y.Map<unknown>).get('resolved'))).toBe(true);
    expect((await call(ali, 'POST', path(page, `/${t.id}/unresolve`))).status).toBe(200);
    expect((await marks()).delta).toEqual(mark(false));
    // A reply changes no mark.
    expect((await reply(ali, page, t.id)).status).toBe(200);
    expect((await marks()).delta).toEqual(mark(false));
    // The last comment deleted softly: the thread is deleted, its text orphaned.
    const first = t.comments[0]!.id;
    const second = ((await mapOf(page))[t.id] as { comments: { id: string }[] }).comments[1]!.id;
    expect((await call(owner, 'DELETE', path(page, `/${t.id}/comments/${second}?soft=true`))).status).toBe(200);
    expect((await call(owner, 'DELETE', path(page, `/${t.id}/comments/${first}?soft=true`))).status).toBe(200);
    expect((await marks()).delta).toEqual(mark(true));
    client.close();
  });
});

describe('marks are never stale (round 2 N5)', () => {
  const place = async (page: string, who: Who, t: string, from: number, to: number, index = 0) => {
    const sel = await runInDurableObject(roomOf(page), (inst: PageRoom) => {
      const text = textsOf(inst.document)[index]!;
      const rel = (i: number) => JSON.parse(JSON.stringify(Y.createRelativePositionFromTypeIndex(text, i)));
      return { anchor: rel(from), head: rel(to) };
    });
    return call(who, 'POST', path(page, `/${t}/addToDocument`), { selection: { yjs: sel } });
  };
  const deltaOf = (page: string) =>
    runInDurableObject(roomOf(page), (inst: PageRoom) => textsOf(inst.document)[0]!.toDelta() as { insert: string; attributes?: Record<string, unknown> }[]);

  it('a thread resolved before it is placed is placed orphaned', async () => {
    const page = await pageFor([[ali, 'comment'], [owner, 'full']]);
    expect((await send('PUT', `/api/pages/${page}/content`, owner, { mode: 'replace', blocks: [para('Çözülmüş yerleşim')] })).status).toBe(200);
    const t = await created(ali, page, { metadata: { anchor: 'text', quote: '' } });
    expect((await call(ali, 'POST', path(page, `/${t.id}/resolve`))).status).toBe(200);
    expect((await place(page, ali, t.id, 0, 8)).status).toBe(200);
    expect(await deltaOf(page)).toEqual([{ insert: 'Çözülmüş', attributes: { [commentMarkKey(t.id, true)]: { orphan: true, threadId: t.id } } }, { insert: ' yerleşim' }]);
  });

  it('a version restore brings marks back as the threads are now: a resolved thread\'s and a deleted thread\'s orphaned', async () => {
    const page = await pageFor([[ali, 'comment'], [owner, 'full']]);
    expect((await send('PUT', `/api/pages/${page}/content`, owner, { mode: 'replace', blocks: [para('Birinci ikinci')] })).status).toBe(200);
    const a = await created(ali, page, { metadata: { anchor: 'text', quote: '' } });
    const b = await created(ali, page, { metadata: { anchor: 'text', quote: '' } });
    expect((await place(page, ali, a.id, 0, 7)).status).toBe(200);
    expect((await place(page, ali, b.id, 8, 14)).status).toBe(200);
    // The version holds both marks open.
    await runInDurableObject(roomOf(page), (inst: PageRoom) => inst.runDue(Date.now(), { snapshot: true }));
    const [version] = await rowsOf('SELECT id FROM history WHERE page_id = ? ORDER BY at DESC LIMIT 1', page);
    expect((await call(ali, 'POST', path(page, `/${a.id}/resolve`))).status).toBe(200);
    expect((await call(owner, 'DELETE', path(page, `/${b.id}`))).status).toBe(200);
    expect((await send('PUT', `/api/pages/${page}/content`, owner, { mode: 'replace', markdown: 'Yeni metin.' })).status).toBe(200);
    const restored = await send('POST', `/api/pages/${page}/history/${version!.id}/restore`, owner, {});
    expect(restored.status, await restored.clone().text()).toBe(200);
    // The deleted thread's mark stays orphaned, drawn as nothing (R2-M1: the map alone cannot tell a deleted thread from one D1 holds).
    expect(await deltaOf(page)).toEqual([
      { insert: 'Birinci', attributes: { [commentMarkKey(a.id, true)]: { orphan: true, threadId: a.id } } },
      { insert: ' ' },
      { insert: 'ikinci', attributes: { [commentMarkKey(b.id, true)]: { orphan: true, threadId: b.id } } },
    ]);
  });
});

describe('restored marks of threads the map lacks (R2-M1) and the undo-back path', () => {
  const place = async (page: string, who: Who, t: string, from: number, to: number) => {
    const sel = await runInDurableObject(roomOf(page), (inst: PageRoom) => {
      const text = textsOf(inst.document)[0]!;
      const rel = (i: number) => JSON.parse(JSON.stringify(Y.createRelativePositionFromTypeIndex(text, i)));
      return { anchor: rel(from), head: rel(to) };
    });
    return call(who, 'POST', path(page, `/${t}/addToDocument`), { selection: { yjs: sel } });
  };
  const deltaOf = (page: string) =>
    runInDurableObject(roomOf(page), (inst: PageRoom) => textsOf(inst.document)[0]!.toDelta() as { insert: string; attributes?: Record<string, unknown> }[]);
  const marked = (id: string, orphan: boolean, text: string, rest: string) => [{ insert: text, attributes: { [commentMarkKey(id, orphan)]: { orphan, threadId: id } } }, { insert: rest }];

  it('a restored mark whose thread D1 holds but the map does not (yet) stays, orphaned; the map\'s repair opens it again', async () => {
    const page = await pageFor([[ali, 'comment'], [owner, 'full']]);
    expect((await send('PUT', `/api/pages/${page}/content`, owner, { mode: 'replace', blocks: [para('Kalıcı vurgu')] })).status).toBe(200);
    const t = await created(ali, page, { metadata: { anchor: 'text', quote: '' } });
    expect((await place(page, ali, t.id, 0, 6)).status).toBe(200);
    await runInDurableObject(roomOf(page), (inst: PageRoom) => inst.runDue(Date.now(), { snapshot: true }));
    const [version] = await rowsOf('SELECT id FROM history WHERE page_id = ? ORDER BY at DESC LIMIT 1', page);
    // The map loses its Yjs half (as after a failure past the D1 write, F23); D1 still holds the thread.
    await runInDurableObject(roomOf(page), (inst: PageRoom) => void inst.document.getMap(THREADS_MAP).delete(t.id));
    const restored = await send('POST', `/api/pages/${page}/history/${version!.id}/restore`, owner, {});
    expect(restored.status, await restored.clone().text()).toBe(200);
    expect(await deltaOf(page)).toEqual(marked(t.id, true, 'Kalıcı', ' vurgu'));
    // A reply repairs the map from D1: the thread is open, and so is its mark.
    expect((await reply(ali, page, t.id)).status).toBe(200);
    expect(Object.keys(await mapOf(page))).toContain(t.id);
    expect(await deltaOf(page)).toEqual(marked(t.id, false, 'Kalıcı', ' vurgu'));
  });

  it('a restore whose row cannot be written puts the page back with its marks as the threads are now', async () => {
    const page = await pageFor([[ali, 'comment'], [owner, 'full']]);
    expect((await send('PUT', `/api/pages/${page}/content`, owner, { mode: 'replace', blocks: [para('Geri dönen metin')] })).status).toBe(200);
    await runInDurableObject(roomOf(page), (inst: PageRoom) => inst.runDue(Date.now(), { snapshot: true }));
    const [version] = await rowsOf('SELECT id FROM history WHERE page_id = ? ORDER BY at DESC LIMIT 1', page);
    const t = await created(ali, page, { metadata: { anchor: 'text', quote: '' } });
    expect((await place(page, ali, t.id, 0, 10)).status).toBe(200);
    // The body's mark is stale (open) for a thread the map holds resolved: what an older page may hold.
    await runInDurableObject(roomOf(page), (inst: PageRoom) => void (inst.document.getMap(THREADS_MAP).get(t.id) as Y.Map<unknown>).set('resolved', true));
    const r = await runInDurableObject(roomOf(page), async (inst: PageRoom) => {
      const holder = inst as unknown as { env: Env };
      const real = holder.env;
      // The restore row's INSERT fails: the room puts the page back as it was.
      const db = new Proxy(real.DB, {
        get(target, key) {
          if (key === 'prepare') {
            return (sql: string) => {
              const st = target.prepare(sql);
              if (!/'restore'/.test(sql)) return st;
              return new Proxy(st, {
                get(ts, k) {
                  if (k === 'bind') return (...v: unknown[]) => ({ run: async () => { throw new Error('D1_ERROR: network'); }, first: ts.bind(...v).first.bind(ts.bind(...v)) });
                  const val = Reflect.get(ts, k);
                  return typeof val === 'function' ? val.bind(ts) : val;
                },
              });
            };
          }
          const val = Reflect.get(target, key);
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
      holder.env = { ...real, DB: db } as Env;
      try {
        return await inst.restore(version!.id, owner.id);
      } finally {
        holder.env = real;
      }
    });
    expect(r).toEqual({ ok: false, code: 'restore_unsaved' });
    expect(await deltaOf(page)).toEqual(marked(t.id, true, 'Geri dönen', ' metin'));
  });
});

describe('rights (BlockNote DefaultThreadStoreAuth, editor = edit_content)', () => {
  it('a viewer cannot comment (403); a commenter replies, reacts and resolves but cannot delete the thread; an edit_content user can', async () => {
    const page = await pageFor([[ali, 'comment'], [bea, 'comment'], [cem, 'view'], [dan, 'edit_content']]);
    expect(await create(cem, page)).toMatchObject({ status: 403, body: { code: 'forbidden' } });
    const t = await created(ali, page);
    expect(await reply(cem, page, t.id)).toMatchObject({ status: 403, body: { code: 'forbidden' } });
    const r = await reply(bea, page, t.id);
    expect(r.status).toBe(200);
    const beaComment = r.body.comments[1].id as string;
    const react = await call(ali, 'POST', path(page, `/${t.id}/comments/${beaComment}/reactions`), { emoji: '👍' });
    expect(react.status).toBe(200);
    expect(react.body.comments[1].reactions).toMatchObject([{ emoji: '👍', userIds: [ali.id] }]);
    expect((await call(bea, 'POST', path(page, `/${t.id}/comments/${beaComment}/reactions`), { emoji: 'kalp' })).body.code).toBe('invalid_reaction');
    // A person removes only their own reaction.
    expect((await call(bea, 'DELETE', path(page, `/${t.id}/comments/${beaComment}/reactions/${encodeURIComponent('👍')}`))).status).toBe(200);
    expect((await mapOf(page))[t.id].comments[1].reactionsByUser).toHaveProperty(`${ali.id}-👍`);
    const un = await call(ali, 'DELETE', path(page, `/${t.id}/comments/${beaComment}/reactions/${encodeURIComponent('👍')}`));
    expect(un.body.comments[1].reactions).toEqual([]);
    expect(await rowsOf('SELECT reactions FROM comments WHERE id = ?', beaComment)).toEqual([{ reactions: '[]' }]);
    const resolved = await call(bea, 'POST', path(page, `/${t.id}/resolve`));
    expect(resolved.body).toMatchObject({ resolved: true, resolvedBy: bea.id });
    expect((await mapOf(page))[t.id]).toMatchObject({ resolved: true, resolvedBy: bea.id });
    const reopened = await call(ali, 'POST', path(page, `/${t.id}/unresolve`));
    expect(reopened.body.resolved).toBe(false);
    expect(await rowsOf('SELECT resolved_at FROM comment_threads WHERE id = ?', t.id)).toEqual([{ resolved_at: null }]);
    expect(await call(bea, 'DELETE', path(page, `/${t.id}`))).toMatchObject({ status: 403, body: { code: 'forbidden' } });
    expect(await call(ali, 'DELETE', path(page, `/${t.id}`))).toMatchObject({ status: 403, body: { code: 'forbidden' } });
    expect((await call(dan, 'DELETE', path(page, `/${t.id}`))).status).toBe(200);
    expect(await mapOf(page)).toEqual({});
    expect(await count('SELECT COUNT(*) AS n FROM comments WHERE thread_id = ?', t.id)).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM comment_threads WHERE id = ?', t.id)).toBe(0);
    expect(await reply(ali, page, t.id)).toMatchObject({ status: 404, body: { code: 'thread_not_found' } });
  });

  it('only the author edits a comment; the author or an editor deletes it; a soft delete keeps the thread', async () => {
    const page = await pageFor([[ali, 'comment'], [bea, 'comment'], [dan, 'edit_content']]);
    const t = await created(ali, page);
    const first = t.comments[0]!.id;
    const second = (await reply(bea, page, t.id)).body.comments[1].id as string;
    const edit = (who: Who, c: string, content: unknown) => call(who, 'PUT', path(page, `/${t.id}/comments/${c}`), { comment: { body: content } });
    expect(await edit(bea, first, body(text('Değiştirdim')))).toMatchObject({ status: 403, body: { code: 'forbidden' } });
    expect(await edit(dan, first, body(text('Değiştirdim')))).toMatchObject({ status: 403, body: { code: 'forbidden' } });
    const ok = await edit(ali, first, body(text('Düzeltilmiş')));
    expect(ok.status).toBe(200);
    expect(ok.body.comments[0].body).toEqual(body(text('Düzeltilmiş')).map((b) => expect.objectContaining({ type: b.type })));
    expect(await rowsOf('SELECT body_text, edited_at IS NOT NULL AS edited FROM comments WHERE id = ?', first)).toEqual([{ body_text: 'Düzeltilmiş', edited: 1 }]);
    // bea cannot delete ali's comment; ali can delete it softly; the thread stays.
    expect((await call(bea, 'DELETE', path(page, `/${t.id}/comments/${first}?soft=true`))).status).toBe(403);
    const soft = await call(ali, 'DELETE', path(page, `/${t.id}/comments/${first}?soft=true`));
    expect(soft.status).toBe(200);
    expect(soft.body.comments[0]).toMatchObject({ id: first, deletedAt: expect.any(String) });
    expect(soft.body.comments[0].body).toBeUndefined();
    expect(soft.body.deletedAt).toBeUndefined();
    expect((await mapOf(page))[t.id].comments[0]).toMatchObject({ deletedAt: expect.any(Number), body: undefined });
    // An editor deletes bea's comment for good: no comment is left alive, so the thread goes too.
    const hard = await call(dan, 'DELETE', path(page, `/${t.id}/comments/${second}?soft=false`));
    expect(hard.status, JSON.stringify(hard.body)).toBe(200);
    expect(await mapOf(page)).toEqual({});
    expect(await count('SELECT COUNT(*) AS n FROM comment_threads WHERE id = ?', t.id)).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM comments WHERE thread_id = ?', t.id)).toBe(0);
    // A soft delete of the last live comment marks the thread deleted and keeps it.
    const t2 = await created(bea, page);
    const gone = await call(bea, 'DELETE', path(page, `/${t2.id}/comments/${t2.comments[0]!.id}?soft=true`));
    expect(gone.body.deletedAt).toEqual(expect.any(String));
    expect((await mapOf(page))[t2.id].deletedAt).toEqual(expect.any(Number));
  });
});

describe('notifications', () => {
  it('a mention in a comment notifies the mentioned member once; a mentioned guest without access gets nothing', async () => {
    const page = await pageFor([[ali, 'comment'], [bea, 'view'], [owner, 'view']]);
    const t = await created(ali, page, { content: body(mention(bea, 'Bea'), text(' ve '), mention(bea, 'Bea'), text(' bir de '), mention(guest, 'Misafir'), text(' bakın')) });
    expect(await noticesOf(bea, page)).toEqual([{ kind: 'mention', actor_id: ali.id, snippet: 'Bea ve Bea bir de Misafir bakın', thread_id: t.id, comment_id: t.comments[0]!.id }]);
    expect(await count('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ?', guest.id)).toBe(0);
    // The page's creator (the owner) is told of the new thread.
    expect((await noticesOf(owner, page)).map((n) => n.kind)).toEqual(['comment']);
  });

  it('a mention of a person outside a guest\'s listable set → invalid_comment, the same answer as an unknown id', async () => {
    const page = await pageFor([[guest, 'comment']]);
    const outside = await create(guest, page, { content: body(mention(dan, 'Dan')) });
    const unknown = await create(guest, page, { content: body(mention(crypto.randomUUID(), 'Kimse')) });
    expect(outside).toEqual({ status: 400, body: { error: 'Yorum geçersiz.', code: 'invalid_comment' } });
    expect(unknown).toEqual(outside);
    expect(await mapOf(page)).toEqual({});
    expect(await count('SELECT COUNT(*) AS n FROM comment_threads WHERE page_id = ?', page)).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM notifications WHERE page_id = ?', page)).toBe(0);
    // The guest may name the people on the page's grants (and themself).
    const shared = await pageFor([[guest, 'comment'], [dan, 'view']]);
    expect((await create(guest, shared, { content: body(mention(dan, 'Dan')) })).status).toBe(200);
  });

  it('a reply notifies earlier authors and the page creator, never the actor', async () => {
    const page = await pageFor([[ali, 'comment'], [bea, 'comment'], [cem, 'comment']], cem);
    const t = await created(ali, page);
    // A new thread: the page's creator (cem); never ali herself.
    expect((await noticesOf(cem, page)).map((n) => n.kind)).toEqual(['comment']);
    expect(await noticesOf(ali, page)).toEqual([]);
    expect((await reply(bea, page, t.id, body(text('Katılıyorum')))).status).toBe(200);
    expect(await noticesOf(ali, page)).toEqual([{ kind: 'reply', actor_id: bea.id, snippet: 'Katılıyorum', thread_id: t.id, comment_id: expect.any(String) }]);
    expect(await noticesOf(bea, page)).toEqual([]);
    // ali answers: bea (an earlier author) hears of it, ali does not.
    expect((await reply(ali, page, t.id)).status).toBe(200);
    expect((await noticesOf(bea, page)).map((n) => n.kind)).toEqual(['reply']);
    expect((await noticesOf(ali, page)).map((n) => n.kind)).toEqual(['reply']);
  });

  it('a pending account and a disabled account are never notified', async () => {
    const page = await pageFor([[ali, 'comment'], [bea, 'comment'], [cem, 'comment']], dan);
    await e.DB.prepare(`INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, 'comment')`).bind(`c:${page}`, `u:${dan.id}`).run();
    const t = await created(cem, page);
    try {
      await e.DB.batch([
        e.DB.prepare(`UPDATE users SET status = 'pending' WHERE id = ?`).bind(cem.id),
        e.DB.prepare(`UPDATE users SET disabled_at = 1 WHERE id = ?`).bind(dan.id),
      ]);
      const before = (await count('SELECT COUNT(*) AS n FROM notifications WHERE user_id IN (?, ?)', cem.id, dan.id));
      expect((await reply(bea, page, t.id)).status).toBe(200); // cem would get a reply
      expect((await created(ali, page)).id).toBeTruthy(); // dan (the creator) would get a comment
      expect(await count('SELECT COUNT(*) AS n FROM notifications WHERE user_id IN (?, ?)', cem.id, dan.id)).toBe(before);
    } finally {
      await e.DB.batch([
        e.DB.prepare(`UPDATE users SET status = 'active' WHERE id = ?`).bind(cem.id),
        e.DB.prepare(`UPDATE users SET disabled_at = NULL WHERE id = ?`).bind(dan.id),
      ]);
    }
  });

  it('inbox_seq moves once for each notified user', async () => {
    const page = await pageFor([[ali, 'comment'], [bea, 'comment'], [cem, 'comment']]);
    const t = await created(ali, page);
    const [a0, b0, c0, o0] = [await seqOf(ali), await seqOf(bea), await seqOf(cem), await seqOf(owner)];
    // bea mentions ali (an earlier author too) and cem: one row each, mention first; the owner (not new) nothing.
    expect((await reply(bea, page, t.id, body(mention(ali), text(' '), mention(cem)))).status).toBe(200);
    expect([await seqOf(ali), await seqOf(bea), await seqOf(cem), await seqOf(owner)]).toEqual([a0 + 1, b0, c0 + 1, o0]);
    expect((await noticesOf(ali, page)).map((n) => n.kind)).toEqual(['mention']);
    // The credential's row carries it (AuthUser.inbox_seq), so a poll needs no other read.
    const token = await mintToken(ali);
    expect((await userFromTokenHash(e.DB, await sha256Hex(token)))?.inbox_seq).toBe(a0 + 1);
  });
});

describe('an edit tells the people it newly mentions (P6-R74)', () => {
  const edit = (who: Who, page: string, t: string, c: string, content: unknown) => call(who, 'PUT', path(page, `/${t}/comments/${c}`), { comment: { body: content } });

  it('adding a mention notifies that person once (with the thread); people mentioned before, a removed and re-added mention, and a no-op edit notify nobody', async () => {
    const page = await pageFor([[ali, 'comment'], [bea, 'view'], [cem, 'view']]);
    const t = await created(ali, page, { content: body(text('Plan '), mention(cem, 'Cem')) });
    const c = t.comments[0]!.id;
    const [b0, c0] = [await seqOf(bea), await seqOf(cem)];
    expect((await edit(ali, page, t.id, c, body(text('Plan '), mention(cem, 'Cem'), text(' ve '), mention(bea, 'Bea')))).status).toBe(200);
    expect(await noticesOf(bea, page)).toEqual([{ kind: 'mention', actor_id: ali.id, snippet: 'Plan Cem ve Bea', thread_id: t.id, comment_id: c }]);
    expect([await seqOf(bea), await seqOf(cem)]).toEqual([b0 + 1, c0]);
    expect((await noticesOf(cem, page)).map((n) => n.kind)).toEqual(['mention']);
    // Bea read it; her mention removed, then added back: no second row.
    await e.DB.prepare('UPDATE notifications SET read_at = 1 WHERE user_id = ?').bind(bea.id).run();
    expect((await edit(ali, page, t.id, c, body(text('Plan '), mention(cem, 'Cem')))).status).toBe(200);
    expect((await edit(ali, page, t.id, c, body(text('Plan yine '), mention(cem, 'Cem'), mention(bea, 'Bea')))).status).toBe(200);
    expect((await noticesOf(bea, page)).length).toBe(1);
    expect(await seqOf(bea)).toBe(b0 + 1);
  });

  it('the dedupe and the hourly budget apply; nobody without access, and nothing for a refused edit', async () => {
    const page = await pageFor([[ali, 'comment'], [bea, 'view'], [cem, 'comment']]);
    // Bea already has an unread mention on this page: an edit naming her adds nothing.
    const first = await created(cem, page, { content: body(mention(bea, 'Bea')) });
    expect((await noticesOf(bea, page)).length).toBe(1);
    const t = await created(ali, page);
    const c = t.comments[0]!.id;
    expect((await edit(ali, page, t.id, c, body(mention(bea, 'Bea')))).status).toBe(200);
    expect((await noticesOf(bea, page)).length).toBe(1);
    // Someone who cannot see the page (dan) is never told.
    expect((await edit(ali, page, t.id, c, body(mention(bea, 'Bea'), mention(dan, 'Dan')))).status).toBe(200);
    expect(await noticesOf(dan, page)).toEqual([]);
    // Another person's comment cannot be edited: nothing written.
    const before = await count('SELECT COUNT(*) AS n FROM notifications WHERE page_id = ?', page);
    expect((await edit(cem, page, t.id, c, body(mention(owner, 'Sahip')))).status).toBe(403);
    expect(await count('SELECT COUNT(*) AS n FROM notifications WHERE page_id = ?', page)).toBe(before);
    // The actor has used up the hour's budget (200 body mentions, assignments and shares): no row.
    await e.DB.prepare('UPDATE notifications SET read_at = 1 WHERE user_id = ?').bind(bea.id).run();
    const now = Date.now();
    await e.DB.prepare(
      `WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < 200)
       INSERT INTO notifications (id, user_id, kind, page_id, actor_id, created_at, read_at)
       SELECT lower(hex(randomblob(16))), ?1, 'share', ?2, ?3, ?4, ?4 FROM k`,
    ).bind(owner.id, page, ali.id, now).run();
    const t2 = await created(ali, page);
    expect((await edit(ali, page, t2.id, t2.comments[0]!.id, body(mention(bea, 'Bea')))).status).toBe(200);
    expect((await noticesOf(bea, page)).map((n) => n.comment_id)).toEqual([first.comments[0]!.id]);
    // With the budget back, the next comment's edit naming her tells her (the budget was the reason).
    await e.DB.prepare('DELETE FROM notifications WHERE actor_id = ? AND kind = ?').bind(ali.id, 'share').run();
    const t3 = await created(ali, page);
    expect((await edit(ali, page, t3.id, t3.comments[0]!.id, body(mention(bea, 'Bea')))).status).toBe(200);
    expect((await noticesOf(bea, page)).map((n) => n.comment_id)).toEqual([first.comments[0]!.id, t3.comments[0]!.id]);
  });
});

describe('the room is the only writer of threads (F2, fix round 1)', () => {
  /** The room document's client id, its next clock and its whole state. */
  const roomDoc = (page: string) =>
    runInDurableObject(roomOf(page), (inst: PageRoom) => ({
      R: inst.document.clientID, S: Y.getState(inst.document.store, inst.document.clientID), state: Y.encodeStateAsUpdate(inst.document),
      pending: [inst.document.store.pendingStructs, inst.document.store.pendingDs],
    }));
  /** Types into the body over `client`'s socket and waits until the room has handled it. */
  async function typeOver(client: Awaited<ReturnType<typeof connectRoom>>, t: string) {
    const frag = client.doc.getXmlFragment(FRAGMENT);
    client.doc.transact(() => ((((frag.get(0) as Y.XmlElement).get(0) as Y.XmlElement).get(0) as Y.XmlElement)).insert(0, [new Y.XmlText(t)]));
    await client.roundTrip();
  }

  it('a forged key hung on the room\'s next thread item is dropped and never lands or reaches anyone', async () => {
    const page = await pageFor([[ali, 'comment'], [bea, 'edit_content'], [dan, 'edit_content']]);
    await created(ali, page); // the room is open
    const watcher = await connectRoom(page, { cookie: ali.cookie });
    const attacker = await connectRoom(page, { cookie: bea.cookie });
    await Promise.all([watcher.synced, attacker.synced]);
    const { R, state } = await roomDoc(page);
    attacker.sendRaw(updateMessage(forgedChildUpdate(state, R, attacker.doc.clientID)));
    // It builds on clocks the room does not hold: dropped (nothing applied), the socket asked to
    // sync again instead of closed (an honest client typing before its offline edits arrive looks
    // the same).
    await attacker.roundTrip();
    expect(attacker.closed).toBeNull();
    // The room's next thread is written at the id the forged key named; honest writers go on.
    const t = await created(ali, page);
    const honest = await connectRoom(page, { cookie: dan.cookie });
    await honest.synced;
    await typeOver(honest, 'dürüst yazı');
    await typeOver(honest, 'bir daha');
    expect(honest.closed).toBeNull();
    const map = await mapOf(page);
    expect(map[t.id]).not.toHaveProperty('evil');
    expect(JSON.stringify(map)).not.toContain('forged');
    expect((await roomDoc(page)).pending).toEqual([null, null]);
    await until(() => watcher.doc.getMap(THREADS_MAP).has(t.id), 3000, 'the thread at the watcher');
    expect(JSON.stringify(watcher.doc.getMap(THREADS_MAP).toJSON())).not.toContain('forged');
    for (const c of [watcher, honest, attacker]) c.close();
  });

  it('a deletion aimed at the room\'s next items is dropped; honest writers keep writing and the thread stays', async () => {
    const page = await pageFor([[ali, 'comment'], [bea, 'edit_content'], [dan, 'edit_content']]);
    await created(ali, page);
    const attacker = await connectRoom(page, { cookie: bea.cookie });
    await attacker.synced;
    const { R, S } = await roomDoc(page);
    attacker.sendRaw(updateMessage(deletionUpdate(R, S, 3)));
    // It builds on clocks the room does not hold: dropped (nothing applied), the socket asked to
    // sync again instead of closed (an honest client typing before its offline edits arrive looks
    // the same).
    await attacker.roundTrip();
    expect(attacker.closed).toBeNull();
    const t = await created(ali, page);
    // A writer who joins now syncs the room's whole state and sends its own back (sync step 2), then types.
    const honest = await connectRoom(page, { cookie: dan.cookie });
    await honest.synced;
    await typeOver(honest, 'yazmaya devam');
    expect(honest.closed).toBeNull();
    expect((await mapOf(page))[t.id].comments).toHaveLength(1);
    expect((await roomDoc(page)).pending).toEqual([null, null]);
    honest.close();
    attacker.close();
  });

  it('items forged as the room at a clock gap, with a deletion they cover, are dropped; the next thread stays whole, also after a reload', async () => {
    const page = await pageFor([[ali, 'comment'], [bea, 'edit_content'], [dan, 'edit_content']]);
    expect((await send('PUT', `/api/pages/${page}/content`, dan, { mode: 'replace', blocks: [para('Gövde metni')] })).status).toBe(200);
    await created(ali, page);
    const attacker = await connectRoom(page, { cookie: bea.cookie });
    await attacker.synced;
    const { R, state } = await roomDoc(page);
    attacker.sendRaw(updateMessage(gapUpdate(state, R)));
    // It builds on clocks the room does not hold: dropped (nothing applied), the socket asked to
    // sync again instead of closed (an honest client typing before its offline edits arrive looks
    // the same).
    await attacker.roundTrip();
    expect(attacker.closed).toBeNull();
    // The room's next thread takes the clocks the forged deletion aimed at.
    const t = await created(ali, page, { content: body(text('Bütün kalmalı')) });
    const whole = (await mapOf(page))[t.id];
    const honest = await connectRoom(page, { cookie: dan.cookie });
    await honest.synced;
    await typeOver(honest, 'yazıyorum');
    await typeOver(honest, 'bir daha');
    const late = await connectRoom(page, { cookie: dan.cookie });
    await late.synced;
    await typeOver(late, 'sonradan gelen');
    expect([honest.closed, late.closed]).toEqual([null, null]);
    expect((await mapOf(page))[t.id]).toEqual(whole);
    expect(whole.comments[0].body[0].content[0].text).toBe('Bütün kalmalı');
    expect((await roomDoc(page)).pending).toEqual([null, null]);
    // A reload applies the stored state: nothing parked, the thread as D1 has it.
    expect(await reloadedThread(page, t.id)).toEqual({ thread: whole, pending: [null, null] });
    for (const c of [honest, late, attacker]) c.close();
  });

  for (const order of ['targets-last', 'filler-last'] as const) {
    it(`the room's client listed twice (${order}) is refused (4400); the next thread stays whole, also after a reload, and writers keep writing`, async () => {
      const page = await pageFor([[ali, 'comment'], [bea, 'edit_content'], [dan, 'edit_content']]);
      expect((await send('PUT', `/api/pages/${page}/content`, dan, { mode: 'replace', blocks: [para('Gövde metni')] })).status).toBe(200);
      await created(ali, page);
      const attacker = await connectRoom(page, { cookie: bea.cookie });
      await attacker.synced;
      const { R, state } = await roomDoc(page);
      attacker.sendRaw(updateMessage(duplicateClientUpdate(state, R, order)));
      await until(() => attacker.closed !== null, 3000, 'the attacker\'s close');
      expect(attacker.closed!.code).toBe(4400);
      const t = await created(ali, page, { content: body(text('Silinmemeli')) });
      const whole = (await mapOf(page))[t.id];
      const honest = await connectRoom(page, { cookie: dan.cookie });
      await honest.synced;
      await typeOver(honest, 'yazıyorum');
      const late = await connectRoom(page, { cookie: dan.cookie });
      await late.synced;
      await typeOver(late, 'sonradan gelen');
      expect([honest.closed, late.closed]).toEqual([null, null]);
      expect((await mapOf(page))[t.id]).toEqual(whole);
      expect((await roomDoc(page)).pending).toEqual([null, null]);
      expect(await reloadedThread(page, t.id)).toEqual({ thread: whole, pending: [null, null] });
      for (const c of [honest, late]) c.close();
    });
  }

  it('backstop: a writer update after which anything is pending (a decoder mismatch, simulated) is cleared at once', async () => {
    const page = await pageFor([[ali, 'comment'], [bea, 'edit_content'], [dan, 'edit_content']]);
    expect((await send('PUT', `/api/pages/${page}/content`, dan, { mode: 'replace', blocks: [para('Gövde metni')] })).status).toBe(200);
    await created(ali, page);
    const sender = await connectRoom(page, { cookie: bea.cookie });
    await sender.synced;
    // What a guard-passing update that Yjs parks would leave: a pending deletion of the room's next clocks.
    await runInDurableObject(roomOf(page), (inst: PageRoom) => {
      const R = inst.document.clientID;
      Y.applyUpdate(inst.document, deletionUpdate(R, Y.getState(inst.document.store, R), 3));
      expect(inst.document.store.pendingDs).not.toBeNull();
    });
    await typeOver(sender, 'sıradan yazı');
    // Cleared at once; the sender is asked to sync again, not closed.
    await sender.roundTrip();
    expect(sender.closed).toBeNull();
    expect((await roomDoc(page)).pending).toEqual([null, null]);
    // The parked deletion never reaches the next thread; honest writers go on.
    const t = await created(ali, page, { content: body(text('Duruyor')) });
    const whole = (await mapOf(page))[t.id];
    const honest = await connectRoom(page, { cookie: dan.cookie });
    await honest.synced;
    await typeOver(honest, 'devam');
    await typeOver(honest, 'bir daha');
    expect(honest.closed).toBeNull();
    expect((await mapOf(page))[t.id]).toEqual(whole);
    honest.close();
    sender.close();
  });

  it('a writer who edited offline and types right after reconnecting, before the offline edits arrive, is asked to resync, not closed, and ends fully synced', async () => {
    const page = await pageFor([[dan, 'edit_content']]);
    expect((await send('PUT', `/api/pages/${page}/content`, dan, { mode: 'replace', blocks: [para('Gövde')] })).status).toBe(200);
    const first = await connectRoom(page, { cookie: dan.cookie });
    await first.synced;
    const doc = first.doc;
    first.close();
    await until(() => first.closed !== null, 3000, 'the first socket\'s close');
    // Offline: the provider sends nothing of these edits until the next sync step 2.
    const text = () => textsOf(doc)[0]!;
    doc.transact(() => text().insert(text().length, ' çevrimdışı'));
    // Reconnect on the same document and type at once: this keystroke reaches the room before the
    // client's sync step 2 (its answer to the room's sync step 1), and builds on the offline text.
    const again = await connectRoom(page, { cookie: dan.cookie }, doc);
    doc.transact(() => text().insert(text().length, '!'));
    const roomText = () => runInDurableObject(roomOf(page), (inst: PageRoom) => (textsOf(inst.document)[0]!.toDelta() as { insert: string }[]).map((d) => d.insert).join(''));
    await until(async () => (await roomText()) === 'Gövde çevrimdışı!', 3000, 'everything in the room');
    await again.roundTrip();
    expect(again.closed).toBeNull();
    expect((await roomDoc(page)).pending).toEqual([null, null]);
    // And the room keeps taking its edits.
    doc.transact(() => text().insert(0, '» '));
    await until(async () => (await roomText()) === '» Gövde çevrimdışı!', 3000, 'the next edit');
    expect(again.closed).toBeNull();
    again.close();
  });

  it('a sync step 2 that still dangles after the room asked for a resync closes the socket (4400)', async () => {
    const page = await pageFor([[ali, 'comment'], [bea, 'edit_content']]);
    expect((await send('PUT', `/api/pages/${page}/content`, bea, { mode: 'replace', blocks: [para('Gövde metni')] })).status).toBe(200);
    await created(ali, page);
    const sender = await connectRoom(page, { cookie: bea.cookie });
    await sender.synced;
    const { R, state } = await roomDoc(page);
    const dangling = gapUpdate(state, R);
    // A dangling update: dropped, the socket asked to resync. Its next "sync step 2" (sent before the
    // client's own answer to that request) still dangles: it cannot converge, so it is closed.
    sender.sendRaw(updateMessage(dangling));
    sender.sendRaw(syncStep2Message(dangling));
    await until(() => sender.closed !== null, 3000, 'the close');
    expect(sender.closed!.code).toBe(4400);
    expect((await roomDoc(page)).pending).toEqual([null, null]);
    // A dangling step 2 from a connection not asked to resync is only dropped (its first resync).
    const other = await connectRoom(page, { cookie: bea.cookie });
    await other.synced;
    other.sendRaw(syncStep2Message(dangling));
    await other.roundTrip();
    expect(other.closed).toBeNull();
    other.close();
  });

  it('a stored state with something pending is cleaned when the room loads; writers are not locked out', async () => {
    const page = await pageFor([[ali, 'comment'], [dan, 'edit_content']]);
    await created(ali, page);
    // A state saved before the guard refused such updates: a forged pending key and a pending deletion.
    await runInDurableObject(roomOf(page), async (inst: PageRoom, ctx) => {
      const R = inst.document.clientID;
      const S = Y.getState(inst.document.store, R);
      const bad = new Y.Doc();
      Y.applyUpdate(bad, Y.encodeStateAsUpdate(inst.document));
      bad.clientID = R;
      Y.applyUpdate(bad, forgedChildUpdate(Y.encodeStateAsUpdate(inst.document), R, 9_999_003));
      Y.applyUpdate(bad, deletionUpdate(R, S, 3));
      const stored = Y.encodeStateAsUpdate(bad);
      ctx.storage.sql.exec('DELETE FROM ydoc');
      ctx.storage.sql.exec('INSERT INTO ydoc (i, data) VALUES (0, ?)', stored.slice().buffer);
      await inst.onLoad();
      expect([inst.document.store.pendingStructs, inst.document.store.pendingDs]).toEqual([null, null]);
    });
    const t = await created(ali, page);
    const honest = await connectRoom(page, { cookie: dan.cookie });
    await honest.synced;
    await typeOver(honest, 'temiz');
    expect(honest.closed).toBeNull();
    const map = await mapOf(page);
    expect(map[t.id].comments).toHaveLength(1);
    expect(JSON.stringify(map)).not.toContain('forged');
    honest.close();
  });
});

describe('version snapshots keep only the body (P6-R66)', () => {
  it('a version has the page body and no comment threads, so a deleted comment is not in history', async () => {
    const page = await pageFor([[ali, 'comment'], [owner, 'full']]);
    const t = await created(ali, page, { content: body(text('Gizli şifre 4711')) });
    expect((await send('PUT', `/api/pages/${page}/content`, owner, { mode: 'replace', blocks: [para('Sürümdeki gövde')] })).status).toBe(200);
    expect((await call(owner, 'DELETE', path(page, `/${t.id}`))).status).toBe(200);
    const done = await runInDurableObject(roomOf(page), (inst: PageRoom) => inst.runDue(Date.now(), { snapshot: true }));
    expect(done.snapshot).toBe(true);
    // And one taken while a thread is still there.
    await created(ali, page, { content: body(text('Duran yorum')) });
    expect((await send('PUT', `/api/pages/${page}/content`, owner, { mode: 'append', blocks: [para('Ek')] })).status).toBe(200);
    await runInDurableObject(roomOf(page), (inst: PageRoom) => inst.runDue(Date.now(), { snapshot: true }));
    const versions = await rowsOf('SELECT snapshot FROM history WHERE page_id = ? ORDER BY at', page);
    expect(versions).toHaveLength(2);
    for (const v of versions) {
      const bytes = new Uint8Array(await new Response(new Response(Uint8Array.from(v.snapshot as number[])).body!.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
      const doc = new Y.Doc();
      Y.applyUpdate(doc, bytes);
      expect(readBlocks(doc).length).toBeGreaterThan(0);
      expect(doc.getMap(THREADS_MAP).size).toBe(0);
      const raw = new TextDecoder().decode(bytes);
      expect(raw).not.toContain('Gizli şifre');
      expect(raw).not.toContain('Duran yorum');
    }
  });
});

describe('D1 is the source of truth (F23)', () => {
  it('a retried create with the same ids answers the stored thread and writes nothing', async () => {
    const page = await pageFor([[ali, 'comment'], [bea, 'view']]);
    const ids = { id: crypto.randomUUID(), commentId: crypto.randomUUID(), content: body(mention(bea)) };
    const first = await created(ali, page, ids);
    const before = { d1: await d1State(page), map: await mapOf(page) };
    const again = await created(ali, page, ids);
    expect(again).toEqual(first);
    expect({ d1: await d1State(page), map: await mapOf(page) }).toEqual(before);
    // A reply retried the same way.
    const rid = crypto.randomUUID();
    expect((await reply(bea, page, first.id, undefined, rid)).status).toBe(403); // a viewer
    expect((await reply(ali, page, first.id, undefined, rid)).status).toBe(200);
    const mid = await d1State(page);
    expect((await reply(ali, page, first.id, undefined, rid)).body.comments).toHaveLength(2);
    expect(await d1State(page)).toEqual(mid);
  });

  it('a failure injected after the D1 batch leaves D1 with the thread and the map without it; the retry adds it to the map and writes nothing to D1', async () => {
    const page = await pageFor([[ali, 'comment'], [bea, 'comment']]);
    const ids = { id: crypto.randomUUID(), commentId: crypto.randomUUID(), content: body(mention(bea)) };
    await created(ali, page); // the room is open
    await breakD1(page, 'after');
    expect(await create(ali, page, ids)).toMatchObject({ status: 503, body: { code: 'comment_save_retry' } });
    await breakD1(page, null);
    expect(await count('SELECT COUNT(*) AS n FROM comment_threads WHERE id = ?', ids.id)).toBe(1);
    expect(await noticesOf(bea, page)).toHaveLength(1);
    expect((await mapOf(page))[ids.id]).toBeUndefined();
    const d1 = await d1State(page);
    const retry = await created(ali, page, ids);
    expect(retry.id).toBe(ids.id);
    expect((await mapOf(page))[ids.id].comments[0].id).toBe(ids.commentId);
    expect(await d1State(page)).toEqual(d1);
    // The same for a resolve whose answer was lost.
    await breakD1(page, 'after');
    expect((await call(bea, 'POST', path(page, `/${ids.id}/resolve`))).status).toBe(503);
    await breakD1(page, null);
    expect((await mapOf(page))[ids.id].resolved).toBe(false);
    expect((await call(bea, 'POST', path(page, `/${ids.id}/resolve`))).body.resolved).toBe(true);
    expect((await mapOf(page))[ids.id].resolved).toBe(true);
  });

  it('in the window where D1 holds a thread the map lacks, a create reusing its id notifies nobody; a reply notifies its earlier authors from D1', async () => {
    const page = await pageFor([[ali, 'comment'], [bea, 'comment'], [cem, 'view']]);
    const ids = { id: crypto.randomUUID(), commentId: crypto.randomUUID() };
    await created(ali, page);
    await breakD1(page, 'after');
    expect((await create(ali, page, ids)).status).toBe(503);
    await breakD1(page, null);
    expect((await mapOf(page))[ids.id]).toBeUndefined();
    const before = await d1State(page);
    // Another comment id under the same thread id: refused, and no notification or inbox_seq moves.
    expect(await create(bea, page, { id: ids.id, commentId: crypto.randomUUID(), content: body(mention(cem)) })).toMatchObject({ status: 400, body: { code: 'invalid_request' } });
    expect(await d1State(page)).toEqual(before);
    // A reply while the map still lacks the thread: ali, its author in D1, is told.
    expect((await reply(bea, page, ids.id, body(text('Gördüm')))).status).toBe(200);
    expect((await noticesOf(ali, page)).map((n) => [n.kind, n.snippet])).toEqual([['reply', 'Gördüm']]);
    expect((await mapOf(page))[ids.id].comments).toHaveLength(2);
  });

  it('a D1 failure applies nothing to the room (comment_save_retry)', async () => {
    const page = await pageFor([[ali, 'comment']]);
    const t = await created(ali, page);
    const before = { d1: await d1State(page), map: await mapOf(page) };
    await breakD1(page, 'before');
    try {
      expect(await create(ali, page)).toMatchObject({ status: 503, body: { code: 'comment_save_retry', error: 'Yorum kaydedilemedi; biraz sonra yeniden deneyin.' } });
      expect(await reply(ali, page, t.id)).toMatchObject({ status: 503, body: { code: 'comment_save_retry' } });
    } finally {
      await breakD1(page, null);
    }
    expect({ d1: await d1State(page), map: await mapOf(page) }).toEqual(before);
  });

  it('a body replace and a history restore leave the threads map untouched', async () => {
    const page = await pageFor([[ali, 'comment'], [owner, 'full']]);
    expect((await send('PUT', `/api/pages/${page}/content`, owner, { mode: 'replace', blocks: [para('Eski sürüm')] })).status).toBe(200);
    await runInDurableObject(roomOf(page), (inst: PageRoom) => inst.runDue(Date.now(), { snapshot: true }));
    const [version] = await rowsOf('SELECT id FROM history WHERE page_id = ? ORDER BY at DESC LIMIT 1', page);
    await created(ali, page);
    const map = await mapOf(page);
    expect((await send('PUT', `/api/pages/${page}/content`, owner, { mode: 'replace', markdown: 'Bütün metin değişti.' })).status).toBe(200);
    expect(await mapOf(page)).toEqual(map);
    const restored = await send('POST', `/api/pages/${page}/history/${version!.id}/restore`, owner, {});
    expect(restored.status, await restored.clone().text()).toBe(200);
    expect(await mapOf(page)).toEqual(map);
  });
});

describe('where comments may go', () => {
  it('a locked page accepts comments; a trashed page refuses them', async () => {
    const page = await pageFor([[ali, 'comment'], [owner, 'full']]);
    expect((await send('PATCH', `/api/pages/${page}`, owner, { locked: true })).status).toBe(200);
    const t = await created(ali, page);
    expect((await send('DELETE', `/api/pages/${page}`, owner)).status).toBe(200);
    expect(await create(ali, page)).toEqual({ status: 404, body: NOT_FOUND });
    expect(await reply(ali, page, t.id)).toEqual({ status: 404, body: NOT_FOUND });
  });

  it('a property thread on a formula property → comment_anchor_invalid; on an empty Durum → comment_anchor_invalid', async () => {
    const { id: db } = await newDb(owner, 'Görevler', [{ name: 'Durum', type: 'status' }, { name: 'Not', type: 'rich_text' }], [[ali, 'comment']]);
    const schema = await ops(owner, db, [{ op: 'add', property: { name: 'Formül', type: 'formula', config: { expression: 'prop("Ad")' } } }]);
    const [row] = await rows<{ id: string }>(owner, db, [{ title: 'Satır' }]);
    const durum = pid(schema, 'Durum');
    const on = (property: string) => create(ali, row!.id, { metadata: { anchor: 'property', property } });
    expect(await on(pid(schema, 'Formül'))).toMatchObject({ status: 400, body: { code: 'comment_anchor_invalid' } });
    expect(await on('title')).toMatchObject({ status: 400, body: { code: 'comment_anchor_invalid' } });
    expect(await on(pid(schema, 'Not'))).toMatchObject({ status: 400, body: { code: 'comment_anchor_invalid' } }); // empty
    expect((await send('PATCH', `/api/pages/${row!.id}/properties`, owner, { values: { [durum]: null } })).status).toBe(200);
    expect(await on(durum)).toMatchObject({ status: 400, body: { code: 'comment_anchor_invalid' } });
    const initial = (schema.properties.find((p) => p.id === durum)!.config as { default: string }).default;
    expect((await send('PATCH', `/api/pages/${row!.id}/properties`, owner, { values: { [durum]: initial } })).status).toBe(200);
    const ok = await on(durum);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.metadata).toEqual({ anchor: 'property', property: durum });
    expect(await rowsOf('SELECT anchor, property_id FROM comment_threads WHERE id = ?', ok.body.id)).toEqual([{ anchor: 'property', property_id: durum }]);
    // A block thread needs the block.
    expect(await create(ali, row!.id, { metadata: { anchor: 'block', block: 'yok-boyle-blok' } })).toMatchObject({ status: 400, body: { code: 'comment_anchor_invalid' } });
  });

  it('a database template and a page under one take comments only with edit (P6-R68)', async () => {
    for (const column of ['template', 'under_template']) {
      const page = await pageFor([[ali, 'comment'], [dan, 'edit']]);
      await e.DB.prepare(`UPDATE pages SET ${column} = 1 WHERE id = ?`).bind(page).run();
      expect(await create(ali, page), column).toMatchObject({ status: 403, body: { code: 'forbidden' } });
      const t = await created(dan, page);
      expect(await reply(ali, page, t.id), column).toMatchObject({ status: 403, body: { code: 'forbidden' } });
      expect((await reply(dan, page, t.id)).status, column).toBe(200);
      // The page detail says so, so the editor hides the comment controls from ali (Plan 6 Task 4, I3).
      const detail = (await call(ali, 'GET', `/api/pages/${page}`)).body.page as { template: boolean; under_template: boolean };
      expect([detail.template, detail.under_template], column).toEqual([column === 'template', column === 'under_template']);
    }
  });

  it('comments are not searched; the body still is (spec §12: "never indexed: comments")', async () => {
    const page = await pageFor([[ali, 'comment'], [owner, 'full']]);
    expect((await send('PUT', `/api/pages/${page}/content`, owner, { mode: 'replace', blocks: [para('Gövdedeki benzersizkelime')] })).status).toBe(200);
    await created(ali, page, { content: body(text('Yorumdaki yorumozelsozcuk')) });
    const search = async (q: string) => ((await call(owner, 'POST', '/api/search', { q })).body as { results: { id: string; hit: string }[] }).results;
    expect((await search('benzersizkelime')).map((r) => [r.id, r.hit])).toEqual([[page, 'body']]);
    expect(await search('yorumozelsozcuk')).toEqual([]);
  });

  it('a database page refuses threads with database_has_no_content', async () => {
    const { id: db } = await newDb(owner, 'Yorumsuz', [], [[ali, 'comment']]);
    expect(await create(ali, db)).toMatchObject({ status: 400, body: { code: 'database_has_no_content' } });
  });

  it("a token's thread write over /api with insert_comments succeeds; without it → 403 capability_missing", async () => {
    const page = await pageFor([[ali, 'comment']]);
    const t = await created(ali, page);
    const asToken = (token: string, method: string, p: string, b?: unknown) => send(method, p, null, b, { authorization: `Bearer ${token}` });
    const token = await mintToken(ali);
    const tokenId = (await e.DB.prepare('SELECT id FROM api_tokens WHERE token_hash = ?').bind(await sha256Hex(token)).first<{ id: string }>())!.id;
    const made = await asToken(token, 'POST', path(page), { initialComment: { body: body(text('Ajandan')) }, metadata: { anchor: 'page' } });
    const thread = (await made.json()) as ThreadData;
    expect(made.status, JSON.stringify(thread)).toBe(200);
    // Attributed to its connection (comments.via, P7-R19/F12); the room's map holds it like any comment.
    expect(await rowsOf('SELECT author_id, via FROM comments WHERE thread_id = ?', thread.id)).toEqual([{ author_id: ali.id, via: `t:${tokenId}` }]);
    expect((await mapOf(page))[thread.id]).toBeTruthy();
    expect((await asToken(token, 'POST', path(page, `/${t.id}/resolve`))).status).toBe(200);
    const got = await asToken(token, 'GET', path(page, `/${t.id}`));
    expect(got.status).toBe(200);
    expect(((await got.json()) as { thread: { id: string } }).thread.id).toBe(t.id);
    // Without insert_comments the capability gate refuses first.
    const reader = (await (await send('POST', '/api/tokens', ali, { label: 'Okur', capabilities: ['read_content', 'read_comments'] })).json()) as { token: string };
    const refused = await asToken(reader.token, 'POST', path(page), { initialComment: { body: body(text('x')) }, metadata: { anchor: 'page' } });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: 'capability_missing', params: { capability: 'insert_comments' } });
    // A writer without read_comments learns nothing of the thread it wrote to but its id.
    const writer = (await (await send('POST', '/api/tokens', ali, { label: 'Yazar', capabilities: ['insert_comments'] })).json()) as { token: string };
    const blind = await asToken(writer.token, 'POST', path(page, `/${t.id}/comments`), { comment: { body: body(text('Kör cevap')) } });
    expect(blind.status).toBe(200);
    expect(await blind.json()).toEqual({ id: t.id });
  });
});

describe('limits (F22)', () => {
  it(`the 1,001st thread → thread_limit {max: 1000}; reaction-only threads count`, async () => {
    const page = await pageFor([[ali, 'comment']]);
    const r = await created(ali, page, { reaction: '👍', metadata: { anchor: 'page', reaction_only: true }, content: [] });
    expect(r.metadata).toEqual({ anchor: 'page', reaction_only: true });
    expect(r.comments[0]).toMatchObject({ reactions: [{ emoji: '👍', userIds: [ali.id] }] });
    await fillMap(page, MAX_THREADS_PER_PAGE - 1, 10);
    expect(await create(ali, page)).toMatchObject({ status: 409, body: { code: 'thread_limit', params: { max: 1000 } } });
    expect(await create(ali, page, { reaction: '🎉', metadata: { anchor: 'page', reaction_only: true }, content: [] })).toMatchObject({ status: 409 });
  });

  it('a write that takes the threads map over 1 MB → comments_full', async () => {
    const page = await pageFor([[ali, 'comment']]);
    const t = await created(ali, page);
    const size = await fillTo(page, MAX_THREADS_MAP_BYTES - 5_000);
    expect(size).toBeLessThan(MAX_THREADS_MAP_BYTES);
    expect(size).toBeGreaterThan(MAX_THREADS_MAP_BYTES - 10_000);
    const big = body(text('y'.repeat(9_000)));
    expect(await create(ali, page, { content: big })).toMatchObject({ status: 413, body: { code: 'comments_full' } });
    expect(await reply(ali, page, t.id, big)).toMatchObject({ status: 413, body: { code: 'comments_full' } });
    // Resolving costs nothing and still works.
    expect((await call(ali, 'POST', path(page, `/${t.id}/resolve`))).status).toBe(200);
  });

  it('a page at the comment budget still takes body edits and writes snapshots', async () => {
    const page = await pageFor([[ali, 'comment'], [owner, 'full']]);
    await created(ali, page);
    await fillTo(page, MAX_THREADS_MAP_BYTES - 5_000);
    expect((await send('PUT', `/api/pages/${page}/content`, owner, { mode: 'replace', blocks: [para('Gövde hâlâ yazılır')] })).status).toBe(200);
    const done = await runInDurableObject(roomOf(page), (inst: PageRoom) => inst.runDue(Date.now(), { snapshot: true }));
    expect(done.snapshot).toBe(true);
    expect(await count('SELECT COUNT(*) AS n FROM history WHERE page_id = ?', page)).toBeGreaterThan(0);
  });
});

describe('reads, purge and page options', () => {
  it('GET /:t returns the thread from D1 to a viewer; an invisible page → 404', async () => {
    const page = await pageFor([[ali, 'comment'], [bea, 'view']]);
    const t = await created(ali, page, { content: body(text('Okunacak')) });
    const r = await reply(ali, page, t.id, body(text('İkinci')));
    await call(ali, 'POST', path(page, `/${t.id}/comments/${r.body.comments[1].id}/reactions`), { emoji: '🎉' });
    await call(ali, 'POST', path(page, `/${t.id}/resolve`));
    const got = await call(bea, 'GET', path(page, `/${t.id}`));
    expect(got.status).toBe(200);
    // The D1 copy reads like the room's answer: the same thread, plus its quote.
    const live = (await call(ali, 'POST', path(page, `/${t.id}/resolve`))).body;
    expect(got.body.thread).toEqual({ ...live, quote: '' });
    expect(got.body.thread.comments.map((c: any) => c.metadata.author.name)).toEqual(['Kişi ali@yorum.test', 'Kişi ali@yorum.test']);
    expect(await call(cem, 'GET', path(page, `/${t.id}`))).toEqual({ status: 404, body: NOT_FOUND });
    expect(await call(bea, 'GET', path(page, `/${crypto.randomUUID()}`))).toMatchObject({ status: 404, body: { code: 'thread_not_found' } });
    // Another page's thread through a visible page: not found.
    const other = await pageFor([[ali, 'comment'], [bea, 'view']]);
    expect(await call(bea, 'GET', path(other, `/${t.id}`))).toMatchObject({ status: 404, body: { code: 'thread_not_found' } });
  });

  it('purging the page deletes its threads, comments and notifications', async () => {
    const count3 = async (page: string) => [
      await count('SELECT COUNT(*) AS n FROM comment_threads WHERE page_id = ?', page),
      await count('SELECT COUNT(*) AS n FROM comments WHERE page_id = ?', page),
      await count('SELECT COUNT(*) AS n FROM notifications WHERE page_id = ?', page),
    ];
    // "Kalıcı olarak sil".
    const page = await pageFor([[ali, 'comment'], [owner, 'full']]);
    await created(ali, page);
    expect(await count3(page)).toEqual([1, 1, 1]);
    expect((await send('DELETE', `/api/pages/${page}`, owner)).status).toBe(200);
    expect((await send('DELETE', `/api/trash/${page}`, owner)).status).toBe(200);
    expect(await count3(page)).toEqual([0, 0, 0]);
    // The daily cron, 30 days after the trash.
    const old = await pageFor([[ali, 'comment'], [owner, 'full']]);
    await created(ali, old);
    expect((await send('DELETE', `/api/pages/${old}`, owner)).status).toBe(200);
    await purgeTrash(e.DB, Date.now() + 31 * 86_400_000);
    expect(await count3(old)).toEqual([0, 0, 0]);
    await e.DB.prepare('DELETE FROM room_purge_queue').run();
  });

  it('PATCH comments_top reaches an open editor as meta; copyPagesSql copies comments_top and comments_inline', async () => {
    const page = await pageFor([[ali, 'edit'], [owner, 'full']]);
    const client = await connectRoom(page, { cookie: ali.cookie });
    await client.synced;
    try {
      const res = await call(ali, 'PATCH', `/api/pages/${page}`, { comments_top: 'off', comments_inline: 'minimal' });
      expect(res.status).toBe(200);
      expect(res.body.page).toMatchObject({ comments_top: 'off', comments_inline: 'minimal' });
      expect(await rowsOf('SELECT COUNT(*) AS n FROM changes WHERE page_id = ?', page)).toEqual([{ n: 0 }]);
      await until(() => client.custom.some((m) => m.type === 'meta'), 3000, 'the meta message');
      expect(client.custom.find((m) => m.type === 'meta')).toMatchObject({ comments_top: 'off', comments_inline: 'minimal' });
    } finally {
      client.close();
    }
    expect((await call(ali, 'PATCH', `/api/pages/${page}`, { comments_top: 'gizli' })).status).toBe(400);
    const dup = await call(owner, 'POST', `/api/pages/${page}/duplicate`, {});
    expect(dup.status, JSON.stringify(dup.body)).toBe(201);
    expect(await rowsOf('SELECT comments_top, comments_inline FROM pages WHERE id = ?', dup.body.page.id)).toEqual([{ comments_top: 'off', comments_inline: 'minimal' }]);
  });
});

/** Every Y.XmlText of a body's paragraphs, in order. */
function textsOf(doc: Y.Doc): Y.XmlText[] {
  const out: Y.XmlText[] = [];
  const walk = (el: Y.XmlElement | Y.XmlFragment) => {
    for (const c of el.toArray()) {
      if (c instanceof Y.XmlText) out.push(c);
      else if (c instanceof Y.XmlElement) walk(c);
    }
  };
  walk(doc.getXmlFragment(FRAGMENT));
  return out;
}

/** The thread `id` as the room's map holds it (ThreadData). */
async function mapThread(page: string, id: string): Promise<ThreadData> {
  return runInDurableObject(roomOf(page), (inst: PageRoom) => yToThread(inst.document.getMap<Y.Map<unknown>>(THREADS_MAP).get(id)!));
}

/** `n` more threads put straight into the room's map, each with a comment of `chars` characters. */
async function fillMap(page: string, n: number, chars: number): Promise<void> {
  await runInDurableObject(roomOf(page), (inst: PageRoom) => {
    const at = new Date();
    inst.document.transact(() => {
      const map = inst.document.getMap(THREADS_MAP);
      for (let i = 0; i < n; i++) {
        const id = crypto.randomUUID();
        map.set(id, threadToY({
          type: 'thread', id, createdAt: at, updatedAt: at, resolved: false, metadata: { anchor: 'page' },
          comments: [{ type: 'comment', id: crypto.randomUUID(), userId: 'u', createdAt: at, updatedAt: at, reactions: [], metadata: { author: { id: 'u', name: 'Dolgu' } }, body: [{ type: 'paragraph', content: [{ type: 'text', text: 'd'.repeat(chars), styles: {} }] }] }],
        }));
      }
    });
  });
}

/** Fills the room's map up to about `bytes` of JSON (threads of 10,000-character comments, then one to fit); its size then. */
async function fillTo(page: string, bytes: number): Promise<number> {
  return runInDurableObject(roomOf(page), (inst: PageRoom) => {
    const map = inst.document.getMap(THREADS_MAP);
    const size = () => new TextEncoder().encode(JSON.stringify(map.toJSON())).byteLength;
    const at = new Date();
    const add = (chars: number) => {
      const id = crypto.randomUUID();
      map.set(id, threadToY({
        type: 'thread', id, createdAt: at, updatedAt: at, resolved: false, metadata: { anchor: 'page' },
        comments: [{ type: 'comment', id: crypto.randomUUID(), userId: 'u', createdAt: at, updatedAt: at, reactions: [], metadata: { author: { id: 'u', name: 'Dolgu' } }, body: [{ type: 'paragraph', content: [{ type: 'text', text: 'd'.repeat(chars), styles: {} }] }] }],
      }));
    };
    const one = size();
    add(10_000);
    const per = size() - one; // one thread of 10,000 characters
    const overhead = per - 10_000;
    inst.document.transact(() => {
      let now = one + per;
      while (now + per <= bytes) {
        add(10_000);
        now += per;
      }
      if (bytes - now > overhead) add(bytes - now - overhead);
    });
    return size();
  });
}

/** Thread `id` in a document rebuilt from the room's stored state (what a reload applies), and what it leaves pending. */
async function reloadedThread(page: string, id: string) {
  return runInDurableObject(roomOf(page), async (inst: PageRoom, ctx) => {
    await inst.onSave();
    const chunks = ctx.storage.sql.exec<{ data: ArrayBuffer }>('SELECT data FROM ydoc ORDER BY i').toArray();
    const state = new Uint8Array(chunks.reduce((n, c) => n + c.data.byteLength, 0));
    let at = 0;
    for (const c of chunks) {
      state.set(new Uint8Array(c.data), at);
      at += c.data.byteLength;
    }
    const doc = new Y.Doc();
    Y.applyUpdate(doc, state);
    return { thread: doc.getMap(THREADS_MAP).toJSON()[id], pending: [doc.store.pendingStructs, doc.store.pendingDs] };
  });
}
