import { env } from 'cloudflare:test';
import { FRAGMENT, type Block } from '@ernation/shared';
import * as Y from 'yjs';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { dbHelpers, json, ops, pid, rows } from './db-helpers';
import { bootstrapOwner, createTeamspace, insertPage, newUser, send, type Who } from './helpers';
import { connectRoom, until, updateMessage, type RoomClient } from './room-client';

// P5b-R43 (final review H1): a page body served to the web app (GET /api/pages/:id/content) and to
// the live editor (the page room) never names a sub-page, page link, inline database or page mention
// the reader cannot see: hidden == missing, as export, MCP fetch, /v1 and the version preview mask.
// Two readers: G, a guest who reaches row A only through a row grant (A's sub-pages keep the
// database's ACL, so G never sees them), and M, a member with `view` on page P whose sub-page S has
// its own ACL without M (the case that exists on main without row grants).

const e = env as unknown as Env;
let owner: Who;
let m: Who;
let g: Who;
let ts = '';
const { newDb, pageFor } = dbHelpers(() => ({ owner, teamspace: ts }));

const SECRET_A = 'GIZLI maas notlari';
const SECRET_P = 'KAPALI butce taslagi';
const SECRET_MENTION = 'GIZLI anilan sayfa';

const para = (text: string): Block => ({ id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [{ type: 'text', text, styles: {} }], children: [] });
const subpage = (id: string, label: string): Block => ({ id: crypto.randomUUID(), type: 'subpage', props: { pageId: id, label }, children: [] } as unknown as Block);
const pageLink = (id: string, label: string): Block => ({ id: crypto.randomUUID(), type: 'pageLink', props: { pageId: id, label }, children: [] } as unknown as Block);
const mentionPara = (before: string, id: string, label: string): Block => ({
  id: crypto.randomUUID(), type: 'paragraph', props: {}, children: [],
  content: [{ type: 'text', text: before, styles: {} }, { type: 'mention', props: { kind: 'page', id, label, date: '' } }],
} as unknown as Block);

type Fx = { a: string; sub: string; hiddenPage: string; p: string; s: string };
let fx: Fx;

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@govdemaske.test');
  m = await newUser(owner, 'uye@govdemaske.test', 'member');
  g = await newUser(owner, 'misafir@govdemaske.test', 'guest');
  ts = await createTeamspace(owner, 'Gövde maskesi', 'closed');

  // Row A of D, granted to G through Sorumlu; its sub-page keeps D's ACL (G never sees it).
  const { id: db, schema } = await newDb(owner, 'Görevler', [{ name: 'Sorumlu', type: 'people' }], [[m, 'view']]);
  const sorumlu = pid(schema, 'Sorumlu');
  await ops(owner, db, [{ op: 'update', id: sorumlu, config: { row_access: 'view' } }]);
  const [a] = await rows(owner, db, [{ title: 'Satır A', values: { [sorumlu]: [g.id] } }]);
  const sub = await insertPage({ title: SECRET_A, createdBy: owner.id, parent: a.id });
  // A page only the owner sees, mentioned and linked in both bodies.
  const hiddenPage = await pageFor([[owner, 'full']], SECRET_MENTION);
  const putA = await send('PUT', `/api/pages/${a.id}/content`, owner, {
    mode: 'replace',
    blocks: [para('Görünür satır metni'), subpage(sub, SECRET_A), mentionPara('Bakınız ', hiddenPage, SECRET_MENTION), pageLink(hiddenPage, SECRET_MENTION)],
  });
  expect(putA.status, await putA.clone().text()).toBe(200);

  // Page P (M: view) and its sub-page S with its own ACL without M.
  const p = await pageFor([[owner, 'full'], [m, 'view']], 'Açık sayfa');
  const s = await insertPage({ title: SECRET_P, createdBy: owner.id, parent: p });
  await e.DB.batch([
    e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(s),
    e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?1, ?2, ?3)').bind(`c:${s}`, `u:${owner.id}`, 'full'),
  ]);
  const putP = await send('PUT', `/api/pages/${p}/content`, owner, { mode: 'replace', blocks: [para('Görünür sayfa metni'), subpage(s, SECRET_P)] });
  expect(putP.status, await putP.clone().text()).toBe(200);
  fx = { a: a.id, sub, hiddenPage, p, s };
});

const contentOf = async (who: Who, page: string, format: 'markdown' | 'json') => {
  const res = await send('GET', `/api/pages/${page}/content?format=${format}`, who);
  expect(res.status).toBe(200);
  return (await json(res)).content as string;
};

/** Every byte the client's document holds, as text: titles and ids show in it when the room sent them. */
const docText = (c: RoomClient) => new TextDecoder().decode(Y.encodeStateAsUpdate(c.doc));

/** The reference elements (`subpage`, `pageLink`, `mention`) of a client's body, with the attributes it holds. */
function refsIn(c: RoomClient): { node: string; attrs: Record<string, unknown> }[] {
  const out: { node: string; attrs: Record<string, unknown> }[] = [];
  const walk = (t: Y.XmlElement | Y.XmlFragment) => {
    for (const x of t.toArray()) {
      if (!(x instanceof Y.XmlElement)) continue;
      if (['subpage', 'pageLink', 'mention', 'database'].includes(x.nodeName)) out.push({ node: x.nodeName, attrs: x.getAttributes() as Record<string, unknown> });
      walk(x);
    }
  };
  walk(c.doc.getXmlFragment(FRAGMENT));
  return out;
}

describe('GET /api/pages/:id/content masks references the session reader cannot see (P5b-R43)', () => {
  it('a grant-only guest reads row A without its sub-page, the mentioned page or the page link', async () => {
    expect(await send('GET', `/api/pages/${fx.sub}`, g).then((r) => r.status)).toBe(404);
    for (const format of ['markdown', 'json'] as const) {
      const body = await contentOf(g, fx.a, format);
      expect(body).toContain('Görünür satır metni');
      for (const secret of [SECRET_A, SECRET_MENTION, fx.sub, fx.hiddenPage]) expect(body, `${format}: ${secret}`).not.toContain(secret);
    }
    // The owner, who sees them, reads them.
    const full = await contentOf(owner, fx.a, 'markdown');
    for (const secret of [SECRET_A, fx.sub, fx.hiddenPage]) expect(full).toContain(secret);
  });

  it('a member reads page P without its ACL-hidden sub-page (present on main without row grants)', async () => {
    for (const format of ['markdown', 'json'] as const) {
      const body = await contentOf(m, fx.p, format);
      expect(body).toContain('Görünür sayfa metni');
      for (const secret of [SECRET_P, fx.s]) expect(body, `${format}: ${secret}`).not.toContain(secret);
    }
    expect(await contentOf(owner, fx.p, 'json')).toContain(fx.s);
  });
});

describe('the page room sends a reader no reference they cannot see (P5b-R43)', () => {
  it('the grant-only guest syncs row A with the hidden references as placeholders (no id, no title); the owner gets them', async () => {
    const guest = await connectRoom(fx.a, { cookie: g.cookie });
    const own = await connectRoom(fx.a, { cookie: owner.cookie });
    try {
      await guest.synced;
      await own.synced;
      const seen = docText(guest);
      expect(seen).toContain('Görünür satır metni');
      for (const secret of [SECRET_A, SECRET_MENTION, fx.sub, fx.hiddenPage]) expect(seen, secret).not.toContain(secret);
      // The blocks and the mention keep their places, without their page id and title: the editor draws "Erişilemeyen sayfa".
      expect(refsIn(guest).map((r) => r.node).sort()).toEqual(['mention', 'pageLink', 'subpage']);
      for (const r of refsIn(guest)) for (const k of ['pageId', 'id', 'label']) expect(r.attrs[k], `${r.node}.${k}`).toBeUndefined();
      const all = docText(own);
      for (const secret of [SECRET_A, SECRET_MENTION, fx.sub, fx.hiddenPage]) expect(all, secret).toContain(secret);
      expect(guest.closed).toBeNull();
    } finally {
      guest.close();
      own.close();
    }
  });

  it('a sub-page created while the guest is connected never reaches them; plain text still does', async () => {
    const guest = await connectRoom(fx.a, { cookie: g.cookie });
    const own = await connectRoom(fx.a, { cookie: owner.cookie });
    try {
      await guest.synced;
      await own.synced;
      const title = 'GIZLI yeni alt sayfa';
      const made = await send('POST', '/api/pages', owner, { parent: { kind: 'page', id: fx.a }, title });
      expect(made.status).toBe(201);
      const id = (await json(made)).page.id as string;
      await until(() => docText(own).includes(id), 5000, "the new sub-page in the owner's document");
      await send('PUT', `/api/pages/${fx.a}/content`, owner, { mode: 'append', blocks: [para('Sonra yazılan metin')] });
      await until(() => docText(guest).includes('Sonra yazılan metin'), 5000, "the plain text in the guest's document");
      const seen = docText(guest);
      expect(seen).not.toContain(title);
      expect(seen).not.toContain(id);
      expect(guest.closed).toBeNull();
    } finally {
      guest.close();
      own.close();
    }
  });

  it('a member syncs page P without its ACL-hidden sub-page (present on main without row grants)', async () => {
    const member = await connectRoom(fx.p, { cookie: m.cookie });
    try {
      await member.synced;
      const seen = docText(member);
      expect(seen).toContain('Görünür sayfa metni');
      expect(seen).not.toContain(SECRET_P);
      expect(seen).not.toContain(fx.s);
    } finally {
      member.close();
    }
  });

  it('a writer who cannot see a block can edit around it but cannot delete it by its id', async () => {
    const p = await pageFor([[owner, 'full'], [m, 'edit']], 'Yazılan sayfa');
    const s = await insertPage({ title: 'GIZLI yazar alt sayfasi', createdBy: owner.id, parent: p });
    await e.DB.batch([
      e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(s),
      e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?1, ?2, ?3)').bind(`c:${s}`, `u:${owner.id}`, 'full'),
    ]);
    expect((await send('PUT', `/api/pages/${p}/content`, owner, { mode: 'replace', blocks: [subpage(s, 'GIZLI yazar alt sayfasi'), para('Baş')] })).status).toBe(200);
    const writer = await connectRoom(p, { cookie: m.cookie });
    const own = await connectRoom(p, { cookie: owner.cookie });
    try {
      await writer.synced;
      await own.synced;
      expect(docText(writer)).not.toContain(s);
      // The hidden block is there for the writer, with no page id.
      expect(refsIn(writer)).toEqual([{ node: 'subpage', attrs: {} }]);
      // Honest edits: a paragraph before everything (its right neighbour is the hidden block) and one at the end reach the owner.
      const group = writer.doc.getXmlFragment(FRAGMENT).get(0) as Y.XmlElement;
      const block = (text: string) => {
        const container = new Y.XmlElement('blockContainer');
        container.setAttribute('id', crypto.randomUUID());
        const p2 = new Y.XmlElement('paragraph');
        p2.insert(0, [new Y.XmlText(text)]);
        container.insert(0, [p2]);
        return container;
      };
      writer.doc.transact(() => group.insert(0, [block('Yazarın başı')]));
      writer.doc.transact(() => group.insert(group.length, [block('Yazarın eki')]));
      await until(() => docText(own).includes('Yazarın eki') && docText(own).includes('Yazarın başı'), 5000, "the writer's edits in the owner's document");
      expect(docText(writer)).toContain('Baş');
      expect(writer.closed).toBeNull();
      // A forged rewrite of the hidden block's page id (built on the room's own state) is refused: it would change a reference the writer never saw.
      const forged = new Y.Doc();
      Y.applyUpdate(forged, Y.encodeStateAsUpdate(own.doc));
      const before = Y.encodeStateVector(forged);
      const findRef = (doc: Y.Doc) => {
        const group = doc.getXmlFragment(FRAGMENT).get(0) as Y.XmlElement;
        return group.toArray().map((c) => (c as Y.XmlElement).toArray()[0]).find((x) => x instanceof Y.XmlElement && x.getAttribute('pageId') === s) as Y.XmlElement;
      };
      findRef(forged).setAttribute('pageId', '');
      writer.sendRaw(updateMessage(Y.encodeStateAsUpdate(forged, before)));
      await until(() => writer.closed !== null, 5000, 'the refusal');
      expect(writer.closed?.code).toBe(4400);
      await own.roundTrip();
      expect(findRef(own.doc)).toBeTruthy();

      // Deleting the block it sees (as the editor's delete key does) stays allowed.
      const again = await connectRoom(p, { cookie: m.cookie });
      try {
        await again.synced;
        const g2 = again.doc.getXmlFragment(FRAGMENT).get(0) as Y.XmlElement;
        const at = g2.toArray().findIndex((c) => ((c as Y.XmlElement).toArray()[0] as Y.XmlElement | undefined)?.nodeName === 'subpage');
        expect(at).toBeGreaterThanOrEqual(0);
        again.doc.transact(() => g2.delete(at, 1));
        await until(() => findRef(own.doc) === undefined, 5000, 'the deletion in the owner\'s document');
        expect(again.closed).toBeNull();
      } finally {
        again.close();
      }
    } finally {
      writer.close();
      own.close();
    }
  });
});
