import { env, runInDurableObject } from 'cloudflare:test';
import { FRAGMENT, readBlocks, type Block } from '@ernation/shared';
import * as Y from 'yjs';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import type { PageRoom } from '../src/rooms/page-room';
import { dbHelpers, json, ops, pid, rows } from './db-helpers';
import { bootstrapOwner, createTeamspace, insertPage, newUser, send, type Who } from './helpers';
import { connectRoom, until, type RoomClient } from './room-client';

// P5b-R45 (final review H1, re-review of round 1): a page body names other pages by id only. Every
// reader gets the same Yjs document (no per-connection view, so no reconnect loop and no blanked
// reference on a move); no title of a page it names is in it (sub-page, page link, page mention,
// button template, comment body), the editor draws each reader's titles. Reads outside the editor
// (REST, MCP, /v1, history) mask what their reader cannot see (title and id) and fill in the titles
// of the pages they see. A document stored with titles is stripped when its room loads.
//
// Readers: G, a guest who reaches row A only through a row grant (A's sub-pages keep the database's
// ACL); M, a member with `view` on page P whose sub-page S has its own ACL without M; W, a member
// with `edit` on page Q whose sub-page T is hidden from W the same way.

const e = env as unknown as Env;
let owner: Who;
let m: Who;
let w: Who;
let g: Who;
let ts = '';
const { newDb, pageFor } = dbHelpers(() => ({ owner, teamspace: ts }));

const SECRET_A = 'GIZLI maas notlari';
const SECRET_P = 'KAPALI butce taslagi';
const SECRET_T = 'GIZLI yazar alt sayfasi';
const SECRET_MENTION = 'GIZLI anilan sayfa';

const para = (text: string, inline: unknown[] = []): Block =>
  ({ id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [{ type: 'text', text, styles: {} }, ...inline], children: [] }) as unknown as Block;
const subpage = (id: string, label: string): Block => ({ id: crypto.randomUUID(), type: 'subpage', props: { pageId: id, label }, children: [] }) as unknown as Block;
const pageLink = (id: string, label: string): Block => ({ id: crypto.randomUUID(), type: 'pageLink', props: { pageId: id, label }, children: [] }) as unknown as Block;
const pageMention = (id: string, label: string) => ({ type: 'mention', props: { kind: 'page', id, label, date: '' } });
const button = (template: Block[]): Block =>
  ({ id: crypto.randomUUID(), type: 'button', props: { name: 'Şablon', icon: '', position: 'below', blocks: JSON.stringify(template) }, children: [] }) as unknown as Block;

/** A page `title` under `parent` whose own ACL leaves out everyone but the owner. */
async function hiddenChild(parent: string, title: string): Promise<string> {
  const id = await insertPage({ title, createdBy: owner.id, parent });
  await e.DB.batch([
    e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(id),
    e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?1, ?2, ?3)').bind(`c:${id}`, `u:${owner.id}`, 'full'),
  ]);
  return id;
}

type Fx = { a: string; sub: string; hiddenPage: string; p: string; s: string; q: string; t: string; shown: string };
let fx: Fx;

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@govdebaslik.test');
  m = await newUser(owner, 'uye@govdebaslik.test', 'member');
  w = await newUser(owner, 'yazar@govdebaslik.test', 'member');
  g = await newUser(owner, 'misafir@govdebaslik.test', 'guest');
  ts = await createTeamspace(owner, 'Gövde başlıkları', 'closed');

  // Row A of D, granted to G through Sorumlu; its sub-page keeps D's ACL (G never sees it).
  const { id: db, schema } = await newDb(owner, 'Görevler', [{ name: 'Sorumlu', type: 'people' }], [[m, 'view']]);
  const sorumlu = pid(schema, 'Sorumlu');
  await ops(owner, db, [{ op: 'update', id: sorumlu, config: { row_access: 'view' } }]);
  const [a] = await rows(owner, db, [{ title: 'Satır A', values: { [sorumlu]: [g.id] } }]);
  const sub = await insertPage({ title: SECRET_A, createdBy: owner.id, parent: a.id });
  const hiddenPage = await pageFor([[owner, 'full']], SECRET_MENTION);
  // The writes carry titles, as an older client or an agent's markdown would: the room keeps ids only.
  const putA = await send('PUT', `/api/pages/${a.id}/content`, owner, {
    mode: 'replace',
    blocks: [para('Görünür satır metni'), subpage(sub, SECRET_A), para('Bakınız ', [pageMention(hiddenPage, SECRET_MENTION)]), pageLink(hiddenPage, SECRET_MENTION)],
  });
  expect(putA.status, await putA.clone().text()).toBe(200);

  // Page P (M: view) with its hidden sub-page S, a visible page link and a button whose template links S.
  const p = await pageFor([[owner, 'full'], [m, 'view']], 'Açık sayfa');
  const s = await hiddenChild(p, SECRET_P);
  const shown = await pageFor([[owner, 'full'], [m, 'view'], [w, 'view']], 'Görünen hedef');
  const putP = await send('PUT', `/api/pages/${p}/content`, owner, {
    mode: 'replace',
    blocks: [para('Görünür sayfa metni'), subpage(s, SECRET_P), pageLink(shown, 'Eski ad'), button([pageLink(s, SECRET_P), para('ş', [pageMention(s, SECRET_P)])])],
  });
  expect(putP.status, await putP.clone().text()).toBe(200);

  // Page Q (W: edit) with its hidden sub-page T between two paragraphs.
  const q = await pageFor([[owner, 'full'], [w, 'edit']], 'Yazılan sayfa');
  const t = await hiddenChild(q, SECRET_T);
  expect((await send('PUT', `/api/pages/${q}/content`, owner, { mode: 'replace', blocks: [para('Baş'), subpage(t, SECRET_T), para('Son')] })).status).toBe(200);
  fx = { a: a.id, sub, hiddenPage, p, s, q, t, shown };
});

const contentOf = async (who: Who, page: string, format: 'markdown' | 'json') => {
  const res = await send('GET', `/api/pages/${page}/content?format=${format}`, who);
  expect(res.status).toBe(200);
  return (await json(res)).content as string;
};

/** Every byte the client's document holds, as text: a title or id shows in it when the room sent it. */
const docText = (c: RoomClient | Y.Doc) => new TextDecoder().decode(Y.encodeStateAsUpdate(c instanceof Y.Doc ? c : c.doc));

/** The sub-page element of page `id` in `doc`'s body, at any depth. */
function subpageOf(doc: Y.Doc, id: string): Y.XmlElement | undefined {
  const stack: (Y.XmlElement | Y.XmlFragment)[] = [doc.getXmlFragment(FRAGMENT)];
  while (stack.length > 0) {
    const el = stack.pop()!;
    if (el instanceof Y.XmlElement && el.nodeName === 'subpage' && el.getAttribute('pageId') === id) return el;
    for (const c of el.toArray()) if (c instanceof Y.XmlElement) stack.push(c);
  }
  return undefined;
}

/** A body as a room stored it before P5b-R45: the sub-page's and mention's titles in the elements. */
function legacyState(blocks: { sub: string; mention: string }, titles: { sub: string; mention: string }): Uint8Array {
  const doc = new Y.Doc();
  const container = (content: Y.XmlElement) => {
    const c = new Y.XmlElement('blockContainer');
    c.setAttribute('id', crypto.randomUUID());
    c.insert(0, [content]);
    return c;
  };
  const sp = new Y.XmlElement('subpage');
  sp.setAttribute('pageId', blocks.sub);
  sp.setAttribute('label', titles.sub);
  const p = new Y.XmlElement('paragraph');
  const mention = new Y.XmlElement('mention');
  mention.setAttribute('kind', 'page');
  mention.setAttribute('id', blocks.mention);
  mention.setAttribute('label', titles.mention);
  p.insert(0, [new Y.XmlText('Eski gövde '), mention]);
  const group = new Y.XmlElement('blockGroup');
  group.insert(0, [container(p), container(sp)]);
  doc.getXmlFragment(FRAGMENT).insert(0, [group]);
  return Y.encodeStateAsUpdate(doc);
}

const gzip = async (data: Uint8Array) => new Uint8Array(await new Response(new Response(data).body!.pipeThrough(new CompressionStream('gzip'))).arrayBuffer());

describe('reads outside the editor mask what the reader cannot see and show the titles of what they see (P5b-R43, P5b-R45)', () => {
  it('a grant-only guest reads row A without its sub-page, the mentioned page or the page link', async () => {
    expect(await send('GET', `/api/pages/${fx.sub}`, g).then((r) => r.status)).toBe(404);
    for (const format of ['markdown', 'json'] as const) {
      const body = await contentOf(g, fx.a, format);
      expect(body).toContain('Görünür satır metni');
      for (const secret of [SECRET_A, SECRET_MENTION, fx.sub, fx.hiddenPage]) expect(body, `${format}: ${secret}`).not.toContain(secret);
    }
    // The owner, who sees them, reads them with their titles (filled in from the pages, not stored).
    const full = await contentOf(owner, fx.a, 'markdown');
    for (const secret of [SECRET_A, SECRET_MENTION, fx.sub, fx.hiddenPage]) expect(full).toContain(secret);
    const stored = (await e.DB.prepare('SELECT content_md, content_json FROM pages WHERE id = ?1').bind(fx.a).first<{ content_md: string; content_json: string }>())!;
    for (const secret of [SECRET_A, SECRET_MENTION]) expect(stored.content_md + stored.content_json).not.toContain(secret);
  });

  it('a card preview of row A shows the guest no id or title of a page they cannot see', async () => {
    const read = async (who: Who) => {
      const res = await send('POST', '/api/pages/previews', who, { ids: [fx.a] });
      expect(res.status).toBe(200);
      return JSON.stringify(await json(res));
    };
    const guest = await read(g);
    expect(guest).toContain('Görünür satır metni');
    for (const secret of [SECRET_A, SECRET_MENTION, fx.sub, fx.hiddenPage]) expect(guest, secret).not.toContain(secret);
    const own = await read(owner);
    expect(own).toContain(fx.sub);
    expect(own).not.toContain(SECRET_A);
  });

  it('a member reads page P without its ACL-hidden sub-page, in the body and in the button template', async () => {
    for (const format of ['markdown', 'json'] as const) {
      const body = await contentOf(m, fx.p, format);
      expect(body).toContain('Görünür sayfa metni');
      for (const secret of [SECRET_P, fx.s]) expect(body, `${format}: ${secret}`).not.toContain(secret);
    }
  });

  it('a rename of a page the body links reaches its readers: the read shows the current title, never a stored one', async () => {
    expect(await contentOf(m, fx.p, 'markdown')).toContain(`<page-link id="${fx.shown}">Görünen hedef</page-link>`);
    expect((await send('PATCH', `/api/pages/${fx.shown}`, owner, { title: 'Yeni ad' })).status).toBe(200);
    expect(await contentOf(m, fx.p, 'markdown')).toContain(`<page-link id="${fx.shown}">Yeni ad</page-link>`);
    expect(JSON.stringify(JSON.parse(await contentOf(m, fx.p, 'json'))[2])).toContain('Yeni ad');
  });
});

describe('the page room holds page references by id only (P5b-R45)', () => {
  it('every reader syncs the same ids-only document: the masked member gets the hidden sub-page by id, nobody gets a title', async () => {
    const member = await connectRoom(fx.p, { cookie: m.cookie });
    const own = await connectRoom(fx.p, { cookie: owner.cookie });
    try {
      await member.synced;
      await own.synced;
      for (const c of [member, own]) {
        const seen = docText(c);
        expect(seen).toContain('Görünür sayfa metni');
        // The reference stays whole, so a move or an undo by anyone keeps it (re-review 4).
        expect(seen).toContain(fx.s);
        // No title: not the sub-page's, not the button template's, not the one the write carried.
        for (const title of [SECRET_P, 'Eski ad', 'Görünen hedef']) expect(seen, title).not.toContain(title);
      }
      expect(subpageOf(member.doc, fx.s)?.getAttribute('label') ?? '').toBe('');
      expect(member.closed).toBeNull();
    } finally {
      member.close();
      own.close();
    }
  });

  it('the grant-only guest syncs row A with no title of its hidden sub-page or mentioned page', async () => {
    const guest = await connectRoom(fx.a, { cookie: g.cookie });
    try {
      await guest.synced;
      const seen = docText(guest);
      expect(seen).toContain('Görünür satır metni');
      for (const secret of [SECRET_A, SECRET_MENTION]) expect(seen, secret).not.toContain(secret);
    } finally {
      guest.close();
    }
  });

  it('a comment mentioning a page keeps only its id, in the room and in D1 (no title the writer sent)', async () => {
    const th = await send('POST', `/api/pages/${fx.p}/threads`, owner, {
      initialComment: { body: [{ type: 'paragraph', content: [{ type: 'text', text: 'Bak ', styles: {} }, pageMention(fx.s, SECRET_P), pageMention(fx.shown, 'Eski yorum adı')] }] },
      metadata: { anchor: 'page' },
    });
    expect(th.status, await th.clone().text()).toBe(200);
    const thread = (await json(th)).id as string;
    const member = await connectRoom(fx.p, { cookie: m.cookie });
    try {
      await member.synced;
      const seen = docText(member);
      expect(seen).toContain(thread);
      for (const title of [SECRET_P, 'Eski yorum adı']) expect(seen, title).not.toContain(title);
    } finally {
      member.close();
    }
    // The session's read is the stored thread (the web draws each mention from the reader's tree): ids only.
    const read = JSON.stringify(await json(await send('GET', `/api/pages/${fx.p}/threads/${thread}`, m)));
    for (const title of [SECRET_P, 'Eski yorum adı']) expect(read, title).not.toContain(title);
    expect(read).toContain(fx.shown);
  });

  it('a title a client writes into a reference is removed by the room at once; other readers and D1 never keep it', async () => {
    const member = await connectRoom(fx.p, { cookie: m.cookie });
    const own = await connectRoom(fx.p, { cookie: owner.cookie });
    try {
      await member.synced;
      await own.synced;
      const leaked = 'YAZILAN baslik';
      own.doc.transact(() => subpageOf(own.doc, fx.s)!.setAttribute('label', leaked));
      await own.roundTrip();
      await until(() => subpageOf(own.doc, fx.s)!.getAttribute('label') === undefined, 5000, 'the room removing the title');
      await member.roundTrip();
      expect(subpageOf(member.doc, fx.s)!.getAttribute('label')).toBeUndefined();
      expect(docText(member)).not.toContain(leaked);
      expect(docText(own)).not.toContain(leaked);
      const roomDoc = await runInDurableObject(e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(fx.p)), (inst: PageRoom) => docText(inst.document));
      expect(roomDoc).not.toContain(leaked);
    } finally {
      member.close();
      own.close();
    }
  });

  it('a writer reconnects with the document it kept, a hidden reference in it: no 4400, no loop, its edits land (re-review 3)', async () => {
    const kept = new Y.Doc();
    const first = await connectRoom(fx.q, { cookie: w.cookie }, kept);
    await first.synced;
    expect(subpageOf(kept, fx.t)).toBeTruthy();
    first.close();
    for (const round of [1, 2]) {
      const again = await connectRoom(fx.q, { cookie: w.cookie }, kept);
      try {
        await again.synced;
        const group = kept.getXmlFragment(FRAGMENT).get(0) as Y.XmlElement;
        const container = new Y.XmlElement('blockContainer');
        container.setAttribute('id', crypto.randomUUID());
        const p = new Y.XmlElement('paragraph');
        p.insert(0, [new Y.XmlText(`Yeniden bağlandı ${round}`)]);
        container.insert(0, [p]);
        kept.transact(() => group.insert(group.length, [container]));
        await again.roundTrip();
        await again.roundTrip();
        expect(again.closed, `round ${round}`).toBeNull();
      } finally {
        again.close();
      }
    }
    const roomDoc = await runInDurableObject(e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(fx.q)), (inst: PageRoom) => docText(inst.document));
    expect(roomDoc).toContain('Yeniden bağlandı 2');
    expect(roomDoc).toContain(fx.t);
  });

  it('a writer who cannot see a sub-page moves and indents its block: the reference stays whole for the owner (re-review 4)', async () => {
    const writer = await connectRoom(fx.q, { cookie: w.cookie });
    const own = await connectRoom(fx.q, { cookie: owner.cookie });
    try {
      await writer.synced;
      await own.synced;
      const group = () => writer.doc.getXmlFragment(FRAGMENT).get(0) as Y.XmlElement;
      const indexOf = () => group().toArray().findIndex((c) => (c as Y.XmlElement).toArray()[0] === subpageOf(writer.doc, fx.t));
      // Move to the end, as y-prosemirror does: the block is deleted and created again from what the client holds.
      writer.doc.transact(() => {
        const at = indexOf();
        const copy = (group().get(at) as Y.XmlElement).clone();
        group().delete(at, 1);
        group().insert(group().length, [copy]);
      });
      // Indent it under the block before it.
      writer.doc.transact(() => {
        const at = indexOf();
        const copy = (group().get(at) as Y.XmlElement).clone();
        group().delete(at, 1);
        const before = group().get(at - 1) as Y.XmlElement;
        const nested = new Y.XmlElement('blockGroup');
        nested.insert(0, [copy]);
        before.insert(before.length, [nested]);
      });
      await writer.roundTrip();
      const nestedIn = () => subpageOf(own.doc, fx.t)?.parent?.parent;
      await until(() => nestedIn() instanceof Y.XmlElement && nestedIn() !== own.doc.getXmlFragment(FRAGMENT).get(0), 5000, 'the indented block');
      expect(writer.closed).toBeNull();
      const blocks = readBlocks(own.doc);
      const holder = blocks.find((b) => b.children.some((c) => c.type === 'subpage'));
      expect(holder?.children.find((c) => c.type === 'subpage')?.props.pageId).toBe(fx.t);
    } finally {
      writer.close();
      own.close();
    }
  });

  it('a room stored with titles strips them once when it loads, stores the stripped document and copies it to D1', async () => {
    const page = await pageFor([[owner, 'full'], [m, 'view']], 'Eski oda');
    const child = await hiddenChild(page, 'ESKI alt sayfa adi');
    // What a room and its D1 copy held before P5b-R45.
    await e.DB.prepare('UPDATE pages SET content_md = ?2, content_json = ?3 WHERE id = ?1')
      .bind(page, `<page id="${child}">ESKI alt sayfa adi</page>`, JSON.stringify([subpage(child, 'ESKI alt sayfa adi')])).run();
    const stub = e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(page));
    const out = await runInDurableObject(stub, async (inst: PageRoom) => {
      const sql = (inst as unknown as { ctx: DurableObjectState }).ctx.storage.sql;
      sql.exec('CREATE TABLE IF NOT EXISTS ydoc (i INTEGER PRIMARY KEY, data BLOB NOT NULL)');
      sql.exec('INSERT INTO ydoc (i, data) VALUES (0, ?)', legacyState({ sub: child, mention: child }, { sub: 'ESKI alt sayfa adi', mention: 'ESKI anilan' }).buffer);
      await inst.onLoad();
      const stored = sql.exec<{ data: ArrayBuffer }>('SELECT data FROM ydoc ORDER BY i').toArray().map((r) => new Uint8Array(r.data));
      const saved = new Y.Doc();
      for (const s of stored) Y.applyUpdate(saved, s);
      await inst.runDue(Date.now() + 3_600_000, { force: true });
      return { live: docText(inst.document), saved: docText(saved) };
    });
    for (const text of [out.live, out.saved]) {
      expect(text).toContain(child);
      expect(text).not.toContain('ESKI alt sayfa adi');
      expect(text).not.toContain('ESKI anilan');
    }
    const d1 = (await e.DB.prepare('SELECT content_md, content_json FROM pages WHERE id = ?1').bind(page).first<{ content_md: string; content_json: string }>())!;
    expect(d1.content_md + d1.content_json).toContain(child);
    expect(d1.content_md + d1.content_json).not.toContain('ESKI');
    // The member connects and gets the stripped document.
    const member = await connectRoom(page, { cookie: m.cookie });
    try {
      await member.synced;
      expect(docText(member)).not.toContain('ESKI');
    } finally {
      member.close();
    }
  });
});

describe('version history never gives a hidden page\'s title or id (re-review 1)', () => {
  it('an old version stored with titles reads with none, and without the ids of pages its reader cannot see', async () => {
    const vid = crypto.randomUUID();
    const gz = await gzip(legacyState({ sub: fx.t, mention: fx.shown }, { sub: SECRET_T, mention: 'ESKI gorunen' }));
    await e.DB.prepare(`INSERT INTO history (id, page_id, at, actors, kind, snapshot, bytes) VALUES (?1, ?2, ?3, '[]', 'auto', ?4, ?5)`)
      .bind(vid, fx.q, Date.now(), gz, gz.byteLength).run();
    const read = async (who: Who) => {
      const res = await send('GET', `/api/pages/${fx.q}/history/${vid}`, who);
      expect(res.status).toBe(200);
      const doc = new Y.Doc();
      Y.applyUpdate(doc, new Uint8Array(await res.arrayBuffer()));
      return doc;
    };
    // W (edit on Q) cannot see T: no title, no id; the visible mention keeps its page's id, no title.
    const writer = await read(w);
    expect(docText(writer)).not.toContain(SECRET_T);
    expect(docText(writer)).not.toContain(fx.t);
    expect(docText(writer)).not.toContain('ESKI gorunen');
    expect(docText(writer)).toContain(fx.shown);
    expect(docText(writer)).toContain('Eski gövde');
    // The placeholder is still a sub-page block, with no page (the editor draws "Erişilemeyen sayfa").
    expect(readBlocks(writer).find((b) => b.type === 'subpage')?.props).toMatchObject({ pageId: '', label: '' });
    // The owner sees T: its id, still no stored title.
    const own = await read(owner);
    expect(docText(own)).toContain(fx.t);
    expect(docText(own)).not.toContain(SECRET_T);
  });

  it('a version the room wrote from a body naming a hidden page: the writer reads it without that page\'s id', async () => {
    // A version as the room writes it now: its own document's body.
    await runInDurableObject(e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(fx.q)), (inst: PageRoom) => inst.runDue(Date.now() + 86_400_000, { force: true }));
    const versions = (await json(await send('GET', `/api/pages/${fx.q}/history`, w))).versions as { id: string }[];
    expect(versions.length).toBeGreaterThan(0);
    for (const v of versions) {
      const res = await send('GET', `/api/pages/${fx.q}/history/${v.id}`, w);
      expect(res.status).toBe(200);
      const text = new TextDecoder().decode(new Uint8Array(await res.arrayBuffer()));
      expect(text).not.toContain(fx.t);
      expect(text).not.toContain(SECRET_T);
    }
  });
});
