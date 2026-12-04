import { createScheduledController, env } from 'cloudflare:test';
import { normalizeForSearch } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { levelOn } from '../src/acl/acl';
import worker from '../src/index';
import { aclOf, bootstrapOwner, createTeamspace, FORBIDDEN, grantsOf, insertPage, newUser, NOT_FOUND, send, aclInvariantViolations, type Who } from './helpers';
import { connectRoom, until } from './room-client';
import { room } from '../src/rooms/page-room';

let owner: Who; // workspace owner
let alice: Who;
let bob: Who;
let carol: Who;
let guest: Who;
let ts = ''; // open; alice owner, bob and carol members
let closedTs = ''; // closed; alice owner, bob member

type PageOut = {
  id: string; parent_id: string; parent_kind: string; kind: string; title: string; icon: string | null; position: string;
  space_kind: string; space_id: string; level: string;
};
type Tree = { teamspaces: { id: string; name: string; access: string; role: string | null }[]; pages: PageOut[]; favorites: string[]; shared: string[] };

const CYCLE = { error: 'Bir sayfa kendi alt sayfasının altına taşınamaz.', code: 'move_cycle' };

async function api(who: Who, method: string, path: string, body?: unknown) {
  const res = await send(method, path, who, body);
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as Record<string, any> };
}
const inTs = (id = ts) => ({ kind: 'teamspace', id });
const inPrivate = (who: Who) => ({ kind: 'private', id: who.id });
const under = (id: string) => ({ kind: 'page', id });
async function create(who: Who, parent: unknown, extra: Record<string, unknown> = {}): Promise<PageOut> {
  const r = await api(who, 'POST', '/api/pages', { parent, ...extra });
  expect(r.status, r.text).toBe(201);
  return r.body.page as PageOut;
}
const move = (who: Who, id: string, parent: unknown, after?: string | null) =>
  api(who, 'POST', `/api/pages/${id}/move`, after === undefined ? { parent } : { parent, after });
const patch = (who: Who, id: string, body: unknown) => api(who, 'PATCH', `/api/pages/${id}`, body);
const trash = (who: Who, id: string) => api(who, 'DELETE', `/api/pages/${id}`);
const restore = (who: Who, id: string) => api(who, 'POST', `/api/pages/${id}/restore`, {});
const shareWith = (who: Who, id: string, principal: string, level: string) => api(who, 'PUT', `/api/pages/${id}/share`, { principal, level });
async function tree(who: Who): Promise<Tree & { text: string }> {
  const r = await api(who, 'GET', '/api/tree');
  expect(r.status).toBe(200);
  const t = r.body as Tree;
  // Pages come in no set order (an ORDER BY costs a row read per page, R23); siblings are
  // sorted by position as the sidebar sorts them (web/src/shell/tree-model.ts).
  t.pages.sort((a, b) => (a.position < b.position ? -1 : a.position > b.position ? 1 : a.id < b.id ? -1 : 1));
  return { ...t, text: r.text };
}
const ids = (t: Tree) => t.pages.map((p) => p.id);
const pageIn = (t: Tree, id: string) => t.pages.find((p) => p.id === id);
/** Grants sorted the way grantsOf sorts them (by principal). */
const sorted = (g: Record<string, unknown>[]) => [...g].sort((a, b) => (String(a.principal) < String(b.principal) ? -1 : 1));
const row = (id: string) =>
  env.DB.prepare('SELECT parent_id, parent_kind, kind, space_kind, space_id, acl_id, perm_custom, trashed_at, title, search_title, search_body FROM pages WHERE id = ?')
    .bind(id).first<Record<string, unknown>>();

beforeAll(async () => {
  owner = await bootstrapOwner('owner@pages.test');
  alice = await newUser(owner, 'alice@pages.test', 'member');
  bob = await newUser(owner, 'bob@pages.test', 'member');
  carol = await newUser(owner, 'carol@pages.test', 'member');
  guest = await newUser(owner, 'guest@pages.test', 'guest');
  ts = await createTeamspace(alice, 'Ürün', 'open');
  closedTs = await createTeamspace(alice, 'Yönetim', 'closed');
  for (const who of [bob, carol]) expect((await send('POST', `/api/teamspaces/${ts}/join`, who, {})).status).toBe(200);
  expect((await send('POST', `/api/teamspaces/${closedTs}/members`, alice, { user_id: bob.id, role: 'member' })).status).toBe(200);
});

/** Makes a page a database with a title-only schema (rows are created through the Workspace DO, which needs the databases row). */
const asDatabase = (id: string) =>
  env.DB.batch([
    env.DB.prepare(`UPDATE pages SET kind = 'database' WHERE id = ?`).bind(id),
    env.DB.prepare(`INSERT INTO databases (page_id, schema) VALUES (?, ?)`).bind(id, JSON.stringify({ properties: [{ id: 'title', name: 'Ad', type: 'title', config: {} }], sub_items: null })),
  ]);

describe('page tree', () => {
  it('create, rename, list round-trips a title İş Ağacı 🧪 unchanged', async () => {
    const page = await create(alice, inTs(), { title: 'Taslak', icon: '🌳' });
    expect(page).toEqual({
      id: page.id, parent_id: ts, parent_kind: 'teamspace', kind: 'page', title: 'Taslak', icon: '🌳', position: page.position,
      space_kind: 'teamspace', space_id: ts, level: 'full', cover: null, locked: false,
    });
    const renamed = await patch(alice, page.id, { title: 'İş Ağacı 🧪' });
    expect(renamed.status).toBe(200);
    expect(renamed.body.page.title).toBe('İş Ağacı 🧪');
    const t = await tree(alice);
    expect(Object.keys(JSON.parse(t.text))).toEqual(['teamspaces', 'pages', 'favorites', 'shared', 'epoch', 'seq', 'role', 'workspace']);
    const listed = pageIn(t, page.id)!;
    expect(Object.keys(listed).sort()).toEqual(['icon', 'id', 'kind', 'level', 'parent_id', 'parent_kind', 'position', 'space_id', 'space_kind', 'title']);
    expect(listed.title).toBe('İş Ağacı 🧪');
    expect(t.text).toContain('"title":"İş Ağacı 🧪"');
    // The search copy is written with the title; the new page has an empty body copy.
    expect(await row(page.id)).toMatchObject({ title: 'İş Ağacı 🧪', search_title: normalizeForSearch('İş Ağacı 🧪'), search_body: '' });
    const hits = await env.DB.prepare('SELECT COUNT(*) AS n FROM pages_fts WHERE pages_fts MATCH ?').bind(normalizeForSearch('is agaci')).first<{ n: number }>();
    expect(hits!.n).toBeGreaterThan(0);
    // Members of the open teamspace see it; the guest does not.
    expect(pageIn(await tree(bob), page.id)?.level).toBe('full');
    expect(ids(await tree(guest))).not.toContain(page.id);
    expect((await tree(guest)).teamspaces).toEqual([]);
  });

  it('lists the sidebar teamspaces: joined ones and open ones, never private ones of others', async () => {
    const priv = await createTeamspace(carol, 'Gizli ekip', 'private');
    const t = await tree(owner);
    const listed = t.teamspaces.map((x) => x.id);
    expect(listed).toContain(ts); // open, not a member
    expect(listed).not.toContain(closedTs); // closed, not a member
    expect(listed).not.toContain(priv);
    expect(t.teamspaces.find((x) => x.id === ts)).toMatchObject({ name: 'Ürün', access: 'open', role: null });
    expect((await tree(carol)).teamspaces.find((x) => x.id === priv)).toMatchObject({ role: 'owner', access: 'private' });
  });

  it('orders siblings by position: at the end by default, first with after null, after a sibling', async () => {
    const parent = await create(alice, inTs(), { title: 'Sıra' });
    const a = await create(alice, under(parent.id), { title: 'a' });
    const c = await create(alice, under(parent.id), { title: 'c' });
    const first = await create(alice, under(parent.id), { title: 'first', after: null });
    const b = await create(alice, under(parent.id), { title: 'b', after: a.id });
    const kids = (await tree(alice)).pages.filter((p) => p.parent_id === parent.id).map((p) => p.title);
    expect(kids).toEqual(['first', 'a', 'b', 'c']);
    expect([first.position, a.position, b.position, c.position]).toEqual([first.position, a.position, b.position, c.position].sort());
    // Moving within the parent reorders.
    expect((await move(alice, first.id, under(parent.id), c.id)).status).toBe(200);
    expect((await tree(alice)).pages.filter((p) => p.parent_id === parent.id).map((p) => p.title)).toEqual(['a', 'b', 'c', 'first']);
    // after must be a visible sibling under that parent.
    const bad = await api(alice, 'POST', '/api/pages', { parent: under(parent.id), after: parent.id });
    expect(bad).toMatchObject({ status: 400, body: { error: 'Geçersiz konum.', code: 'invalid_position' } });
  });

  it('two creates with the same after-id both appear, in distinct positions', async () => {
    const parent = await create(alice, inTs(), { title: 'Eşzamanlı' });
    const x = await create(alice, under(parent.id), { title: 'x' });
    const y = await create(alice, under(parent.id), { title: 'y' });
    const [r1, r2] = await Promise.all([
      api(alice, 'POST', '/api/pages', { parent: under(parent.id), title: 'p', after: x.id }),
      api(bob, 'POST', '/api/pages', { parent: under(parent.id), title: 'q', after: x.id }),
    ]);
    expect([r1.status, r2.status]).toEqual([201, 201]);
    const [p, q] = [r1.body.page as PageOut, r2.body.page as PageOut];
    expect(p.position).not.toBe(q.position);
    for (const k of [p.position, q.position]) expect(k > x.position && k < y.position).toBe(true);
    const kids = (await tree(alice)).pages.filter((pg) => pg.parent_id === parent.id);
    expect(kids.map((k) => k.id)).toEqual(expect.arrayContaining([p.id, q.id]));
    expect(new Set(kids.map((k) => k.position)).size).toBe(kids.length);
    expect(kids[0]!.id).toBe(x.id);
    expect(kids.at(-1)!.id).toBe(y.id);
  });

  it('create needs edit on the parent page, membership with edit in a teamspace, or the own private section', async () => {
    const top = await create(alice, inTs(), { title: 'Okunur' });
    expect((await shareWith(alice, top.id, 'tm:' + ts, 'view')).status).toBe(200);
    expect(await api(bob, 'POST', '/api/pages', { parent: under(top.id) })).toMatchObject({ status: 403, body: FORBIDDEN });
    expect((await api(alice, 'POST', '/api/pages', { parent: under(top.id) })).status).toBe(201);
    // A closed teamspace: a non-member gets 403, a private one of others 404 (owner included).
    expect((await api(carol, 'POST', '/api/pages', { parent: inTs(closedTs) })).status).toBe(403);
    const priv = await createTeamspace(carol, 'Kasa', 'private');
    expect(await api(owner, 'POST', '/api/pages', { parent: inTs(priv) })).toMatchObject({ status: 404, body: { error: 'Teamspace bulunamadı.', code: 'teamspace_not_found' } });
    // The workspace owner is not a member of the open teamspace: they can read it, not add to it.
    expect((await api(owner, 'POST', '/api/pages', { parent: inTs(ts) })).status).toBe(403);
    // Someone else's private section is invisible; a guest has none.
    expect(await api(bob, 'POST', '/api/pages', { parent: inPrivate(alice) })).toMatchObject({ status: 404, body: NOT_FOUND });
    expect((await api(guest, 'POST', '/api/pages', { parent: inPrivate(guest) })).status).toBe(403);
    // A page under a database is a row.
    const dbPage = await insertPage({ title: 'Görevler', createdBy: alice.id, teamspace: ts });
    await asDatabase(dbPage);
    const r = await create(alice, under(dbPage), { title: 'Satır 1' });
    expect(r).toMatchObject({ kind: 'row', parent_kind: 'database', parent_id: dbPage });
    // Bad input.
    expect((await api(alice, 'POST', '/api/pages', { parent: { kind: 'galaxy', id: ts } })).status).toBe(400);
    expect((await api(alice, 'POST', '/api/pages', { parent: inTs(), title: 42 })).status).toBe(400);
    expect((await api(alice, 'POST', '/api/pages', { parent: under(crypto.randomUUID()) })).status).toBe(404);
  });

  it('patch needs edit; a locked page takes no rename until it is unlocked', async () => {
    const page = await create(alice, inTs(), { title: 'Kilitli' });
    expect((await shareWith(alice, page.id, `u:${carol.id}`, 'view')).status).toBe(200);
    expect((await shareWith(alice, page.id, 'tm:' + ts, 'none')).status).toBe(200);
    expect(await patch(carol, page.id, { title: 'x' })).toMatchObject({ status: 403, body: FORBIDDEN });
    expect(await patch(bob, page.id, { title: 'x' })).toMatchObject({ status: 403, body: FORBIDDEN }); // everyone: view
    expect(await patch(guest, page.id, { title: 'x' })).toMatchObject({ status: 404, body: NOT_FOUND });
    expect((await patch(alice, page.id, { locked: true })).body.page.locked).toBe(true);
    expect(await patch(alice, page.id, { title: 'Yeni' })).toMatchObject({ status: 409, body: { error: 'Sayfa kilitli; önce kilidi açın.', code: 'page_locked' } });
    const r = await patch(alice, page.id, { locked: false, title: 'Yeni', icon: '📌', cover: 'gradient:1' });
    expect(r.body.page).toMatchObject({ locked: false, title: 'Yeni', icon: '📌', cover: 'gradient:1' });
    expect((await patch(alice, page.id, {})).status).toBe(400);
    expect((await patch(alice, page.id, { locked: 'yes' })).status).toBe(400);
  });

  it('moving a page under its own descendant is refused', async () => {
    const a = await create(alice, inTs(), { title: 'A' });
    const b = await create(alice, under(a.id), { title: 'B' });
    const c = await create(alice, under(b.id), { title: 'C' });
    expect(await move(alice, a.id, under(c.id))).toMatchObject({ status: 409, body: CYCLE });
    expect(await move(alice, a.id, under(a.id))).toMatchObject({ status: 409, body: CYCLE });
    expect(await move(alice, b.id, under(c.id))).toMatchObject({ status: 409, body: CYCLE });
    expect(await row(a.id)).toMatchObject({ parent_id: ts, parent_kind: 'teamspace' });
    // Moving the other way is fine.
    const ok = await move(alice, c.id, inTs());
    expect(ok.status).toBe(200);
    expect(ok.body.page).toMatchObject({ id: c.id, parent_id: ts, parent_kind: 'teamspace' });
  });

  it('moves need full on the page and edit on the target', async () => {
    const page = await create(alice, inTs(), { title: 'Taşınacak' });
    const target = await create(alice, inTs(), { title: 'Hedef' });
    expect((await shareWith(alice, page.id, 'tm:' + ts, 'edit')).status).toBe(200);
    expect(await move(bob, page.id, under(target.id))).toMatchObject({ status: 403, body: FORBIDDEN });
    expect((await shareWith(alice, page.id, `u:${bob.id}`, 'full')).status).toBe(200);
    expect((await shareWith(alice, target.id, 'tm:' + ts, 'view')).status).toBe(200);
    expect(await move(bob, page.id, under(target.id))).toMatchObject({ status: 403, body: FORBIDDEN });
    // An invisible target is a 404, whatever it is.
    const hidden = await create(alice, inPrivate(alice), { title: 'Gizli hedef' });
    expect(await move(bob, page.id, under(hidden.id))).toMatchObject({ status: 404, body: NOT_FOUND });
    expect(await move(bob, page.id, under(crypto.randomUUID()))).toMatchObject({ status: 404, body: NOT_FOUND });
    expect((await shareWith(alice, target.id, `u:${bob.id}`, 'edit')).status).toBe(200);
    expect((await move(bob, page.id, under(target.id))).status).toBe(200);
    expect(await aclOf(page.id)).toEqual({ acl_id: `c:${page.id}`, perm_custom: 1 }); // customized: keeps its own ACL
  });

  it('an inheriting page and its inheriting descendants take the target ACL; a customized child keeps its own', async () => {
    const root = await create(alice, inTs(), { title: 'Kök' });
    const kid = await create(alice, under(root.id), { title: 'Çocuk' });
    const own = await create(alice, under(root.id), { title: 'Kendine özel' });
    expect((await shareWith(alice, own.id, `u:${carol.id}`, 'comment')).status).toBe(200);
    const target = await create(alice, inTs(), { title: 'Kapı' });
    expect((await shareWith(alice, target.id, `u:${owner.id}`, 'view')).status).toBe(200);
    expect((await move(alice, root.id, under(target.id))).status).toBe(200);
    expect((await aclOf(root.id)).acl_id).toBe(`c:${target.id}`);
    expect((await aclOf(kid.id)).acl_id).toBe(`c:${target.id}`);
    expect((await aclOf(own.id)).acl_id).toBe(`c:${own.id}`);
    expect(await levelOn(env.DB, owner, kid.id)).toBe('view');
    // Into the closed teamspace: the subtree changes space, and nobody keeps "everyone" access.
    expect((await shareWith(alice, own.id, 'w', 'edit')).status).toBe(200);
    expect((await move(alice, root.id, inTs(closedTs))).status).toBe(200);
    for (const id of [root.id, kid.id, own.id]) expect(await row(id)).toMatchObject({ space_kind: 'teamspace', space_id: closedTs });
    expect((await aclOf(root.id)).acl_id).toBe(`t:${closedTs}`);
    expect(await grantsOf(`c:${own.id}`)).toContainEqual({ principal: 'w', level: 'none' });
    expect(await levelOn(env.DB, owner, own.id)).toBe('none');
    // Explicit grants travel with the page, the old teamspace's member grant included (it was copied when the page was customized).
    expect(await grantsOf(`c:${own.id}`)).toContainEqual({ principal: `tm:${ts}`, level: 'full' });
    expect(await grantsOf(`c:${own.id}`)).toContainEqual({ principal: `u:${carol.id}`, level: 'comment' });
  });

  it('moving a teamspace page into my private section removes others access on that page only', async () => {
    const root = await create(alice, inTs(), { title: 'Taslaklarım' });
    const kid = await create(alice, under(root.id), { title: 'Alt' });
    const custom = await create(alice, under(root.id), { title: 'Paylaşılmış alt' });
    expect((await shareWith(alice, custom.id, `u:${bob.id}`, 'edit')).status).toBe(200);
    expect((await shareWith(alice, custom.id, 'w', 'view')).status).toBe(200);
    const sibling = await create(alice, inTs(), { title: 'Komşu' });
    const own = await create(alice, inTs(), { title: 'Kendi izinli kök' });
    expect((await shareWith(alice, own.id, `u:${bob.id}`, 'view')).status).toBe(200);

    expect((await move(alice, root.id, inPrivate(alice))).status).toBe(200);
    expect((await move(alice, own.id, inPrivate(alice))).status).toBe(200);
    for (const id of [root.id, kid.id, custom.id, own.id]) expect(await row(id)).toMatchObject({ space_kind: 'private', space_id: alice.id });
    expect((await aclOf(root.id)).acl_id).toBe(`p:${alice.id}`);
    expect((await aclOf(kid.id)).acl_id).toBe(`p:${alice.id}`);
    // The customized root keeps c:<id> with only the owner on it.
    expect(await grantsOf(`c:${own.id}`)).toEqual([{ principal: `u:${alice.id}`, level: 'full' }]);
    // A customized descendant keeps only the people it was shared with (plus the owner).
    expect(await grantsOf(`c:${custom.id}`)).toEqual(sorted([
      { principal: `u:${alice.id}`, level: 'full' },
      { principal: `u:${bob.id}`, level: 'edit' },
    ]));
    const bt = await tree(bob);
    expect(ids(bt)).not.toContain(root.id);
    expect(ids(bt)).not.toContain(kid.id);
    expect(ids(bt)).not.toContain(own.id);
    expect(pageIn(bt, custom.id)?.level).toBe('edit');
    expect(bt.shared).toContain(custom.id);
    expect(ids(bt)).toContain(sibling.id); // only that page
    expect(ids(await tree(carol))).not.toContain(custom.id);
    expect(pageIn(await tree(alice), root.id)).toMatchObject({ parent_kind: 'private', parent_id: alice.id, level: 'full' });
  });

  it('hidden parents and private teamspaces are masked in the tree, the trash and page responses', async () => {
    const vault = await createTeamspace(carol, 'Kasa ekibi', 'private');
    const inVault = await create(carol, inTs(vault), { title: 'Kasa notu' });
    expect((await shareWith(carol, inVault.id, `u:${bob.id}`, 'full')).status).toBe(200);
    const bt = await tree(bob);
    expect(pageIn(bt, inVault.id)).toMatchObject({ parent_id: null, parent_kind: null, space_kind: 'teamspace', space_id: null, level: 'full' });
    expect(bt.shared).toContain(inVault.id);
    expect(bt.text).not.toContain(vault);
    const renamed = await patch(bob, inVault.id, { title: 'Kasa notu 2' });
    expect(renamed.status).toBe(200);
    expect(renamed.text).not.toContain(vault);
    expect(pageIn(await tree(carol), inVault.id)).toMatchObject({ parent_id: vault, parent_kind: 'teamspace', space_id: vault });
    // In the trash too: Bob has full on a page under Alice's private page.
    const top = await create(alice, inPrivate(alice), { title: 'Alice üst' });
    const kid = await create(alice, under(top.id), { title: 'Bob’a tam' });
    expect((await shareWith(alice, kid.id, `u:${bob.id}`, 'full')).status).toBe(200);
    expect((await trash(bob, kid.id)).status).toBe(200);
    expect((await trash(bob, inVault.id)).status).toBe(200);
    const tr = await api(bob, 'GET', '/api/trash');
    const entry = (tr.body.pages as Record<string, unknown>[]).find((p) => p.id === kid.id);
    expect(entry).toMatchObject({ parent_id: null, parent_kind: null, space_id: null });
    expect(tr.text).not.toContain(top.id);
    expect(tr.text).not.toContain(alice.id);
    expect(tr.text).not.toContain(vault);
    const at = (await api(alice, 'GET', '/api/trash')).body.pages as Record<string, unknown>[];
    expect(at.find((p) => p.id === kid.id)).toMatchObject({ parent_id: top.id, parent_kind: 'page', space_id: alice.id });
  });

  it('a page under a trashed page names that parent (trashed_parent) to a reader who can see it; a trash root and a live page have none (Plan 6 Task 13)', async () => {
    const root = await create(alice, inTs(), { title: 'Çöp kökü' });
    const kid = await create(alice, under(root.id), { title: 'Çöp altı' });
    const grandkid = await create(alice, under(kid.id), { title: 'Çöp torunu' });
    const detail = async (who: Who, id: string) => (await api(who, 'GET', `/api/pages/${id}`)).body.page as Record<string, unknown>;
    expect(await detail(alice, kid.id)).not.toHaveProperty('trashed_parent');
    expect((await trash(alice, root.id)).status).toBe(200);
    expect(await detail(alice, root.id)).not.toHaveProperty('trashed_parent');
    expect((await detail(alice, kid.id)).trashed_parent).toBe(root.id);
    expect((await detail(alice, grandkid.id)).trashed_parent).toBe(kid.id);
    // A parent the reader cannot see stays masked: nothing names it.
    const top = await create(alice, inPrivate(alice), { title: 'Alice’in çöpü' });
    const shared = await create(alice, under(top.id), { title: 'Bob’a açık' });
    expect((await shareWith(alice, shared.id, `u:${bob.id}`, 'full')).status).toBe(200);
    expect((await trash(alice, top.id)).status).toBe(200);
    const seen = await api(bob, 'GET', `/api/pages/${shared.id}`);
    expect(seen.status).toBe(200);
    expect(seen.body.page).not.toHaveProperty('trashed_parent');
    expect(seen.text).not.toContain(top.id);
    expect((await detail(alice, shared.id)).trashed_parent).toBe(top.id);
  });

  it('moving a page into my private section is refused while a page below it gives me less than full', async () => {
    const parent = await create(alice, inTs(), { title: 'Bob’un tam erişimli üstü' });
    const restricted = await create(alice, under(parent.id), { title: 'Kısıtlı alt' });
    expect((await shareWith(alice, restricted.id, `u:${carol.id}`, 'view')).status).toBe(200);
    expect((await api(alice, 'DELETE', `/api/pages/${restricted.id}/share/${encodeURIComponent(`tm:${ts}`)}`)).status).toBe(200);
    expect((await api(alice, 'DELETE', `/api/pages/${restricted.id}/share/w`)).status).toBe(200);
    const below = await create(alice, under(restricted.id), { title: 'Kısıtlının altı' });
    const grants = await grantsOf(`c:${restricted.id}`);
    expect(await levelOn(env.DB, bob, parent.id)).toBe('full');
    expect(await levelOn(env.DB, bob, restricted.id)).toBe('none');
    expect(await move(bob, parent.id, inPrivate(bob))).toMatchObject({ status: 403, body: FORBIDDEN });
    // A grant below full is not enough either.
    expect((await shareWith(alice, restricted.id, `u:${bob.id}`, 'edit')).status).toBe(200);
    expect(await move(bob, parent.id, inPrivate(bob))).toMatchObject({ status: 403, body: FORBIDDEN });
    for (const id of [parent.id, restricted.id, below.id]) expect(await row(id)).toMatchObject({ space_kind: 'teamspace', space_id: ts });
    expect(await row(parent.id)).toMatchObject({ parent_id: ts, parent_kind: 'teamspace' });
    expect(await grantsOf(`c:${restricted.id}`)).toEqual(sorted([...grants, { principal: `u:${bob.id}`, level: 'edit' }]));
    expect(await levelOn(env.DB, carol, below.id)).toBe('view');
    expect(await levelOn(env.DB, bob, below.id)).toBe('edit');
    // Moving within the teamspace is still fine: nothing is taken from anyone.
    const elsewhere = await create(bob, inTs(), { title: 'Başka yer' });
    expect((await move(bob, parent.id, under(elsewhere.id))).status).toBe(200);
    // With full on every page below, the move goes through.
    expect((await shareWith(alice, restricted.id, `u:${bob.id}`, 'full')).status).toBe(200);
    expect((await move(bob, parent.id, inPrivate(bob))).status).toBe(200);
    expect(await row(below.id)).toMatchObject({ space_kind: 'private', space_id: bob.id });
    expect(await levelOn(env.DB, carol, below.id)).toBe('view'); // people keep their grants on the page with its own permissions
  });

  it('a position key longer than 1024 characters is refused, never dropped', async () => {
    const parent = await create(alice, inTs(), { title: 'Uzun anahtarlar' });
    const a = await create(alice, under(parent.id), { title: 'a' });
    await env.DB.prepare('UPDATE pages SET position = ? WHERE id = ?').bind('a0' + 'V'.repeat(1100), a.id).run();
    expect(await api(alice, 'POST', '/api/pages', { parent: under(parent.id), after: a.id }))
      .toMatchObject({ status: 400, body: { error: 'Bu konuma daha fazla sayfa eklenemez; başka bir yere ekleyin.', code: 'position_full' } });
    expect(await api(alice, 'POST', '/api/pages', { parent: under(parent.id) }))
      .toMatchObject({ status: 400, body: { error: 'Bu konuma daha fazla sayfa eklenemez; başka bir yere ekleyin.', code: 'position_full' } });
    // A key the slot would need beyond 1024 characters is refused too.
    const other = await create(alice, inTs(), { title: 'Sıkışık' });
    const x = await create(alice, under(other.id), { title: 'x' });
    const y = await create(alice, under(other.id), { title: 'y' });
    const k = 'a0' + 'V'.repeat(1019);
    await env.DB.batch([
      env.DB.prepare('UPDATE pages SET position = ? WHERE id = ?').bind(k, x.id),
      env.DB.prepare('UPDATE pages SET position = ? WHERE id = ?').bind(k + '1', y.id),
    ]);
    expect(await api(alice, 'POST', '/api/pages', { parent: under(other.id), after: x.id }))
      .toMatchObject({ status: 400, body: { error: 'Bu konuma daha fazla sayfa eklenemez; başka bir yere ekleyin.', code: 'position_full' } });
    expect((await api(alice, 'POST', '/api/pages', { parent: under(other.id), after: null })).status).toBe(201);
  });

  it('only the owner moves a private page out of the private section, and nobody into another one', async () => {
    const mine = await create(alice, inPrivate(alice), { title: 'Bana ait' });
    expect((await shareWith(alice, mine.id, `u:${bob.id}`, 'full')).status).toBe(200);
    const bobs = await create(bob, inTs(), { title: 'Bob’un sayfası' });
    expect(await move(bob, mine.id, inTs())).toMatchObject({ status: 403, body: FORBIDDEN });
    expect(await move(bob, mine.id, inPrivate(bob))).toMatchObject({ status: 403, body: FORBIDDEN });
    expect(await move(bob, mine.id, under(bobs.id))).toMatchObject({ status: 403, body: FORBIDDEN });
    // Bob has edit on Alice's shared private page, still cannot drop his teamspace page into her section.
    expect(await move(bob, bobs.id, under(mine.id))).toMatchObject({ status: 403, body: FORBIDDEN });
    expect(await move(bob, bobs.id, inPrivate(alice))).toMatchObject({ status: 404, body: NOT_FOUND });
    expect(await row(mine.id)).toMatchObject({ space_kind: 'private', space_id: alice.id });
    // Her own move out keeps the people she shared it with (and herself).
    expect((await move(alice, mine.id, inTs())).status).toBe(200);
    expect(await row(mine.id)).toMatchObject({ space_kind: 'teamspace', space_id: ts, acl_id: `c:${mine.id}` });
    expect(await grantsOf(`c:${mine.id}`)).toEqual(sorted([
      { principal: `u:${alice.id}`, level: 'full' },
      { principal: `u:${bob.id}`, level: 'full' },
    ]));
    expect(await levelOn(env.DB, carol, mine.id)).toBe('none');
    // An inheriting private page takes the teamspace's ACL.
    const plain = await create(alice, inPrivate(alice), { title: 'Düz' });
    expect((await move(alice, plain.id, inTs())).status).toBe(200);
    expect((await aclOf(plain.id)).acl_id).toBe(`t:${ts}`);
    expect(await levelOn(env.DB, carol, plain.id)).toBe('full');
  });

  it('trashing a page trashes its subtree and restore brings all back', async () => {
    const root = await create(alice, inTs(), { title: 'Proje' });
    const child = await create(alice, under(root.id), { title: 'Not' });
    const earlier = await create(alice, under(root.id), { title: 'Önce silinen' });
    const base = await create(alice, under(root.id), { title: 'Tablo' });
    await asDatabase(base.id);
    const rowA = await create(alice, under(base.id), { title: 'Satır A' });
    const rowB = await create(alice, under(base.id), { title: 'Satır B' });
    const custom = await create(alice, under(root.id), { title: 'Özel izinli' });
    expect((await shareWith(alice, custom.id, `u:${owner.id}`, 'edit')).status).toBe(200);
    const grandchild = await create(alice, under(custom.id), { title: 'Torun' });
    const grants = await grantsOf(`c:${custom.id}`);
    expect(rowA.kind).toBe('row');

    expect((await trash(alice, earlier.id)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 5));
    expect(await trash(bob, root.id)).toMatchObject({ status: 200 }); // members have full on the open teamspace
    const all = [root, child, base, rowA, rowB, custom, grandchild].map((p) => p.id);
    const stamps = new Set<unknown>();
    for (const id of all) stamps.add((await row(id))!.trashed_at);
    expect(stamps.size).toBe(1);
    expect([...stamps][0]).not.toBeNull();
    for (const t of [await tree(alice), await tree(owner)]) for (const id of [...all, earlier.id]) expect(ids(t)).not.toContain(id);
    // The trash lists the top page only; the separately trashed child is under a trashed parent now.
    const tr = await api(alice, 'GET', '/api/trash');
    const listed = (tr.body.pages as { id: string }[]).map((p) => p.id);
    expect(listed).toContain(root.id);
    for (const id of [...all.slice(1), earlier.id]) expect(listed).not.toContain(id);
    // The owner has edit on the customized child, not full: nothing in their trash.
    expect((await api(owner, 'GET', '/api/trash')).body.pages).toEqual([]);
    // A trashed page cannot be changed, moved, shared or restored on its own.
    expect(await patch(alice, child.id, { title: 'x' })).toMatchObject({ status: 404, body: NOT_FOUND });
    expect(await move(alice, child.id, inTs())).toMatchObject({ status: 404, body: NOT_FOUND });
    expect(await shareWith(alice, custom.id, `u:${carol.id}`, 'view')).toMatchObject({ status: 404, body: NOT_FOUND });
    expect((await api(alice, 'GET', `/api/pages/${custom.id}/share`)).status).toBe(404);
    expect(await api(alice, 'POST', '/api/pages', { parent: under(root.id) })).toMatchObject({ status: 404, body: NOT_FOUND });
    expect(await restore(alice, child.id)).toMatchObject({ status: 409, body: { error: 'Üst sayfa çöp kutusunda; önce onu geri yükleyin.', code: 'parent_trashed' } });
    expect(await restore(carol, crypto.randomUUID())).toMatchObject({ status: 404, body: NOT_FOUND });

    expect((await restore(alice, root.id)).status).toBe(200);
    for (const id of all) expect((await row(id))!.trashed_at).toBeNull();
    expect((await row(earlier.id))!.trashed_at).not.toBeNull(); // trashed on its own: stays in the trash
    expect((await api(alice, 'GET', '/api/trash')).body.pages.map((p: { id: string }) => p.id)).toContain(earlier.id);
    expect(await grantsOf(`c:${custom.id}`)).toEqual(grants);
    expect(await aclOf(custom.id)).toEqual({ acl_id: `c:${custom.id}`, perm_custom: 1 });
    expect((await aclOf(grandchild.id)).acl_id).toBe(`c:${custom.id}`);
    expect(await levelOn(env.DB, owner, grandchild.id)).toBe('edit');
    const t = await tree(alice);
    for (const id of all.filter((id) => id !== rowA.id && id !== rowB.id)) expect(ids(t)).toContain(id);
    // Database rows are back too, but never in the sidebar tree: they live in their database's views.
    for (const id of [rowA.id, rowB.id]) expect(ids(t)).not.toContain(id);
    expect((await restore(alice, root.id)).status).toBe(200); // restoring a live page changes nothing
  });

  it('trash and restore need full', async () => {
    const page = await create(alice, inTs(), { title: 'Korunan' });
    expect((await shareWith(alice, page.id, 'tm:' + ts, 'edit')).status).toBe(200);
    expect(await trash(bob, page.id)).toMatchObject({ status: 403, body: FORBIDDEN });
    expect(await trash(guest, page.id)).toMatchObject({ status: 404, body: NOT_FOUND });
    expect((await trash(alice, page.id)).status).toBe(200);
    expect(await trash(alice, page.id)).toMatchObject({ status: 404, body: NOT_FOUND });
    expect(await restore(bob, page.id)).toMatchObject({ status: 403, body: FORBIDDEN });
    expect((await restore(alice, page.id)).status).toBe(200);
  });

  it('the tree, changes and trash of another member never include my private pages or their titles', async () => {
    const secret = await create(alice, inPrivate(alice), { title: 'Gizli günce 🔒' });
    const inner = await create(alice, under(secret.id), { title: 'Gizli alt' });
    expect((await patch(alice, secret.id, { title: 'Gizli günce 🔐' })).status).toBe(200);
    expect((await api(alice, 'PUT', `/api/favorites/${secret.id}`, {})).status).toBe(200);
    const gone = await create(alice, inPrivate(alice), { title: 'Gizli çöp' });
    expect((await trash(alice, gone.id)).status).toBe(200);
    // A teamspace page Bob could see, then moved into Alice's private section.
    const moved = await create(alice, inTs(), { title: 'Görünürken gizlenen' });
    expect(ids(await tree(bob))).toContain(moved.id);
    expect((await move(alice, moved.id, inPrivate(alice))).status).toBe(200);
    expect((await patch(alice, moved.id, { title: 'Artık gizli başlık' })).status).toBe(200);
    const secretIds = [secret.id, inner.id, gone.id, moved.id];

    for (const who of [bob, owner, guest]) {
      const t = await tree(who);
      const ch = await api(who, 'GET', '/api/changes?since=0');
      const tr = await api(who, 'GET', '/api/trash');
      for (const text of [t.text, ch.text, tr.text]) {
        for (const id of secretIds) expect(text).not.toContain(id);
        expect(text).not.toContain('Gizli');
        expect(text).not.toContain('gizli');
      }
      // Guessing the address gives 404 on every route, never 403.
      for (const id of secretIds) {
        expect(await patch(who, id, { title: 'x' })).toMatchObject({ status: 404, body: NOT_FOUND });
        expect(await move(who, id, inTs())).toMatchObject({ status: 404, body: NOT_FOUND });
        expect(await trash(who, id)).toMatchObject({ status: 404, body: NOT_FOUND });
        expect(await restore(who, id)).toMatchObject({ status: 404, body: NOT_FOUND });
        expect(await api(who, 'PUT', `/api/favorites/${id}`, {})).toMatchObject({ status: 404, body: NOT_FOUND });
        expect(await api(who, 'POST', '/api/pages', { parent: under(id) })).toMatchObject({ status: 404, body: NOT_FOUND });
      }
    }
    // Bob still learns that something he saw went away: a change row without the page id.
    const bobChanges = (await api(bob, 'GET', '/api/changes?since=0')).body.changes as { page_id: string; kind: string }[];
    expect(bobChanges).toContainEqual(expect.objectContaining({ kind: 'gone', page_id: '' }));
    // Someone who joins later and reads the whole log does not get those ids either.
    const late = await newUser(owner, 'late@pages.test', 'member');
    expect((await send('POST', `/api/teamspaces/${ts}/join`, late, {})).status).toBe(200);
    const lateText = (await api(late, 'GET', '/api/changes?since=0')).text;
    for (const id of secretIds) expect(lateText).not.toContain(id);
    // Alice sees all of it.
    const at = await tree(alice);
    expect(ids(at)).toEqual(expect.arrayContaining([secret.id, inner.id, moved.id]));
    expect(at.favorites).toContain(secret.id);
    expect((await api(alice, 'GET', '/api/trash')).text).toContain(gone.id);
  });

  it("a page shared with me under someone's private page appears in my shared list", async () => {
    const top = await create(alice, inPrivate(alice), { title: 'Özel üst' });
    const child = await create(alice, under(top.id), { title: 'Bob ile paylaşılan' });
    const grandchild = await create(alice, under(child.id), { title: 'Onun altı' });
    expect((await shareWith(alice, child.id, `u:${bob.id}`, 'view')).status).toBe(200);
    const bt = await tree(bob);
    expect(bt.shared).toContain(child.id);
    expect(bt.shared).not.toContain(grandchild.id); // its parent is in the tree
    // The hidden parent's id never reaches Bob: the page has no parent as far as he can tell.
    expect(pageIn(bt, child.id)).toMatchObject({ level: 'view', parent_id: null, parent_kind: null, space_id: null });
    expect(pageIn(bt, grandchild.id)).toMatchObject({ parent_id: child.id, parent_kind: 'page' });
    expect(bt.text).not.toContain(top.id);
    expect((await patch(bob, child.id, { title: 'x' })).status).toBe(403); // view only
    expect(pageIn(bt, grandchild.id)?.level).toBe('view');
    expect(ids(bt)).not.toContain(top.id);
    expect(bt.text).not.toContain('Özel üst');
    expect(ids(await tree(carol))).not.toContain(child.id);
    const at = await tree(alice);
    expect(at.shared).not.toContain(child.id);
    // A page of a closed teamspace shared with a non-member is in their shared list too.
    const closedPage = await create(alice, inTs(closedTs), { title: 'Yönetim notu' });
    expect((await shareWith(alice, closedPage.id, `u:${carol.id}`, 'comment')).status).toBe(200);
    expect((await tree(carol)).shared).toContain(closedPage.id);
    expect((await tree(bob)).shared).not.toContain(closedPage.id); // a member: it is under the teamspace
    // A guest sees what was shared with them, all of it in the shared list.
    expect((await shareWith(alice, closedPage.id, `u:${guest.id}`, 'view')).status).toBe(200);
    const gt = await tree(guest);
    expect(gt.shared).toContain(closedPage.id);
    expect(ids(gt)).toEqual([closedPage.id]);
    expect(gt.text).not.toContain(closedTs); // guests see no teamspace ids
    expect(gt.shared).toEqual([closedPage.id]);
  });

  it('favorites follow visibility and order', async () => {
    const a = await create(bob, inTs(), { title: 'Fav A' });
    const b = await create(bob, inTs(), { title: 'Fav B' });
    const c = await create(bob, inTs(), { title: 'Fav C' });
    for (const p of [a, b]) expect((await api(bob, 'PUT', `/api/favorites/${p.id}`, {})).status).toBe(200);
    expect((await api(bob, 'PUT', `/api/favorites/${c.id}`, { after: null })).status).toBe(200);
    let favs = (await tree(bob)).favorites.filter((id) => [a.id, b.id, c.id].includes(id));
    expect(favs).toEqual([c.id, a.id, b.id]);
    expect((await api(bob, 'PUT', `/api/favorites/${c.id}`, { after: b.id })).status).toBe(200);
    favs = (await tree(bob)).favorites.filter((id) => [a.id, b.id, c.id].includes(id));
    expect(favs).toEqual([a.id, b.id, c.id]);
    expect((await api(bob, 'PUT', `/api/favorites/${a.id}`, { after: crypto.randomUUID() })).status).toBe(400);
    // A trashed page leaves the favorites and comes back with it.
    expect((await trash(bob, b.id)).status).toBe(200);
    expect((await tree(bob)).favorites).not.toContain(b.id);
    expect((await restore(bob, b.id)).status).toBe(200);
    expect((await tree(bob)).favorites).toContain(b.id);
    expect((await api(bob, 'DELETE', `/api/favorites/${a.id}`)).status).toBe(200);
    expect((await api(bob, 'DELETE', `/api/favorites/${a.id}`)).status).toBe(200);
    expect((await tree(bob)).favorites).not.toContain(a.id);
    // Other people's favorites are their own.
    expect((await tree(carol)).favorites).not.toContain(c.id);
  });

  it('the level in the tree is the level of the permission engine', async () => {
    const pages: string[] = [];
    pages.push((await create(alice, inTs(), { title: 'L1' })).id);
    pages.push((await create(alice, under(pages[0]!), { title: 'L2' })).id);
    expect((await shareWith(alice, pages[1]!, `u:${owner.id}`, 'comment')).status).toBe(200);
    expect((await shareWith(alice, pages[1]!, 'tm:' + ts, 'edit')).status).toBe(200);
    pages.push((await create(alice, inTs(closedTs), { title: 'L3' })).id);
    pages.push((await create(alice, inPrivate(alice), { title: 'L4' })).id);
    pages.push((await create(alice, under(pages[3]!), { title: 'L5' })).id);
    expect((await shareWith(alice, pages[4]!, `u:${carol.id}`, 'edit')).status).toBe(200);
    expect((await shareWith(alice, pages[2]!, `u:${guest.id}`, 'view')).status).toBe(200);
    for (const who of [owner, alice, bob, carol, guest]) {
      const t = await tree(who);
      for (const id of pages) expect(pageIn(t, id)?.level ?? 'none', `${who.id} ${id}`).toBe(await levelOn(env.DB, who, id));
    }
  });

  it('trash older than 30 days is purged by the cron handler', async () => {
    const old = await create(alice, inTs(), { title: 'Eski çöp' });
    const oldKid = await create(alice, under(old.id), { title: 'Eski çöpün altı' });
    expect((await shareWith(alice, oldKid.id, `u:${bob.id}`, 'view')).status).toBe(200);
    expect((await api(bob, 'PUT', `/api/favorites/${oldKid.id}`, {})).status).toBe(200);
    const recent = await create(alice, inTs(), { title: 'Yeni çöp' });
    const live = await create(alice, inTs(), { title: 'Canlı' });
    for (const p of [old, recent]) expect((await trash(alice, p.id)).status).toBe(200);
    const day = 86_400_000;
    await env.DB.prepare('UPDATE pages SET trashed_at = ? WHERE id IN (?, ?)').bind(Date.now() - 31 * day, old.id, oldKid.id).run();
    await env.DB.prepare('UPDATE pages SET trashed_at = ? WHERE id = ?').bind(Date.now() - 29 * day, recent.id).run();
    const rid = (await env.DB.prepare('SELECT rid FROM pages WHERE id = ?').bind(oldKid.id).first<{ rid: number }>())!.rid;

    await worker.scheduled(createScheduledController({ scheduledTime: Date.now(), cron: '17 3 * * *' }), env);

    expect(await row(old.id)).toBeNull();
    expect(await row(oldKid.id)).toBeNull();
    expect(await grantsOf(`c:${oldKid.id}`)).toEqual([]);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM favorites WHERE page_id = ?').bind(oldKid.id).first('n')).toBe(0);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM pages_fts WHERE rowid = ?').bind(rid).first('n')).toBe(0);
    expect((await row(recent.id))!.trashed_at).not.toBeNull();
    expect((await row(live.id))!.trashed_at).toBeNull();
  });

  it('page writes must be JSON', async () => {
    const page = await create(alice, inTs(), { title: 'JSON' });
    const form = { 'content-type': 'application/x-www-form-urlencoded' };
    expect((await send('POST', '/api/pages', alice, undefined, form)).status).toBe(415);
    expect((await send('PATCH', `/api/pages/${page.id}`, alice, undefined, form)).status).toBe(415);
    expect((await send('POST', `/api/pages/${page.id}/move`, alice, undefined, form)).status).toBe(415);
    expect((await send('POST', `/api/pages/${page.id}/restore`, alice, undefined, form)).status).toBe(415);
    expect((await send('PUT', `/api/favorites/${page.id}`, alice, undefined, form)).status).toBe(415);
    expect((await send('GET', '/api/tree', null)).status).toBe(401);
    expect((await send('GET', '/api/changes', null)).status).toBe(401);
  });
});

describe('page options (Plan 3 Task 5)', () => {
  type Detail = PageOut & {
    cover: string | null; locked: boolean; font: string; small_text: boolean; full_width: boolean;
    comments_top: string; comments_inline: string; edited_at: number; edited_by: string | null; trashed_at: number | null;
  };
  const changeCount = async () => (await env.DB.prepare('SELECT COUNT(*) AS n FROM changes').first<{ n: number }>())!.n;
  const seq = async () => (await env.DB.prepare(`SELECT value FROM meta WHERE key = 'seq'`).first<{ value: string }>())!.value;

  it('GET /api/pages/:id returns cover, lock and page options', async () => {
    const page = await create(alice, inTs(), { title: 'Seçenekli', icon: '🎨' });
    expect((await patch(alice, page.id, { cover: 'gradient:2', locked: true })).status).toBe(200);
    const r = await api(bob, 'GET', `/api/pages/${page.id}`);
    expect(r.status, r.text).toBe(200);
    const d = r.body.page as Detail;
    expect(d).toEqual({
      ...page, level: 'full', cover: 'gradient:2', locked: true, font: 'default', small_text: false, full_width: false,
      comments_top: 'show', comments_inline: 'margin', edited_at: expect.any(Number), edited_by: alice.id, trashed_at: null, template: false, under_template: false,
      backlinks: { mode: 'popover', count: 0, first: [] },
    });
    // edited_at is the body's own edit time: a page whose body was never edited shows its creation.
    const created = await env.DB.prepare('SELECT created_at FROM pages WHERE id = ?').bind(page.id).first<{ created_at: number }>();
    expect(d.edited_at).toBe(created!.created_at);
    expect(await api(guest, 'GET', `/api/pages/${page.id}`)).toMatchObject({ status: 404, body: NOT_FOUND });
    expect(await api(alice, 'GET', '/api/pages/not-a-page')).toMatchObject({ status: 404, body: NOT_FOUND });
    expect((await send('GET', `/api/pages/${page.id}`, null)).status).toBe(401);
  });

  it('PATCH font/small_text/full_width writes no changes row', async () => {
    const page = await create(alice, inTs(), { title: 'Stil' });
    const before = [await changeCount(), await seq()];
    const r = await patch(alice, page.id, { font: 'serif', small_text: true, full_width: true });
    expect(r.status, r.text).toBe(200);
    expect(r.body.page).toMatchObject({ font: 'serif', small_text: true, full_width: true });
    expect([await changeCount(), await seq()]).toEqual(before);
    expect((await api(bob, 'GET', `/api/pages/${page.id}`)).body.page).toMatchObject({ font: 'serif', small_text: true, full_width: true });
    expect((await patch(alice, page.id, { font: 'mono', small_text: false })).body.page).toMatchObject({ font: 'mono', small_text: false, full_width: true });
    expect([await changeCount(), await seq()]).toEqual(before);
    // A tree-visible field in the same body still writes its row.
    expect((await patch(alice, page.id, { font: 'default', title: 'Stil 2' })).status).toBe(200);
    expect(await changeCount()).toBe(before[0] as number + 1);
    // A locked page takes options (they are view settings, not content), like Notion.
    expect((await patch(alice, page.id, { locked: true })).status).toBe(200);
    expect((await patch(alice, page.id, { full_width: false })).body.page).toMatchObject({ full_width: false, locked: true });
  });

  it("PATCH font:'comic' → 400 invalid_font", async () => {
    const page = await create(alice, inTs(), { title: 'Yazı tipi' });
    expect(await patch(alice, page.id, { font: 'comic' })).toMatchObject({ status: 400, body: { error: 'Geçersiz yazı tipi.', code: 'invalid_font' } });
    expect((await patch(alice, page.id, { small_text: 'yes' })).status).toBe(400);
    expect((await patch(alice, page.id, { full_width: 1 })).status).toBe(400);
  });

  it('viewer cannot PATCH options → 403', async () => {
    const page = await create(alice, inTs(), { title: 'Salt okunur' });
    expect((await shareWith(alice, page.id, `u:${carol.id}`, 'view')).status).toBe(200);
    expect((await shareWith(alice, page.id, `u:${bob.id}`, 'edit_content')).status).toBe(200);
    expect((await shareWith(alice, page.id, 'tm:' + ts, 'none')).status).toBe(200);
    expect(await patch(carol, page.id, { font: 'serif' })).toMatchObject({ status: 403, body: FORBIDDEN });
    expect(await patch(bob, page.id, { full_width: true })).toMatchObject({ status: 403, body: FORBIDDEN });
    expect((await api(carol, 'GET', `/api/pages/${page.id}`)).body.page).toMatchObject({ level: 'view', font: 'default' });
  });

  it('a client that joins after a change gets the latest meta on connect (no reread of the page needed)', async () => {
    const page = await create(alice, inTs(), { title: 'Geç katılan' });
    // No meta change yet: a joining client gets none.
    const first = await connectRoom(page.id, { cookie: bob.cookie });
    await first.synced;
    await first.roundTrip();
    expect(first.custom.filter((m) => m.type === 'meta')).toEqual([]);
    first.close();
    expect((await patch(alice, page.id, { full_width: true, cover: 'gradient:4' })).status).toBe(200);
    // The waitUntil broadcast has landed once a listener got it.
    const witness = await connectRoom(page.id, { cookie: alice.cookie });
    await witness.synced;
    await until(async () => {
      const late = await connectRoom(page.id, { cookie: bob.cookie });
      await late.synced;
      await late.roundTrip();
      const got = late.custom.filter((m) => m.type === 'meta');
      late.close();
      return got.length === 1 && (got[0] as { full_width?: boolean }).full_width === true;
    }, 5000, 'the stored meta on connect');
    witness.close();
  });

  it('an older meta (a reordered waitUntil) never replaces a newer one', async () => {
    const page = await create(alice, inTs(), { title: 'Sıra' });
    const stub = await room(env as never, page.id);
    const meta = (font: string) => ({
      cover: null, locked: false, font, small_text: false, full_width: false, comments_top: 'show' as const, comments_inline: 'margin' as const, backlinks: 'popover' as const,
    });
    await stub.pageMeta({ ...meta('serif'), at: 200 });
    await stub.pageMeta({ ...meta('mono'), at: 100 });
    const late = await connectRoom(page.id, { cookie: bob.cookie });
    await late.synced;
    await late.roundTrip();
    expect(late.custom.filter((m) => m.type === 'meta')).toEqual([{ type: 'meta', ...meta('serif') }]);
    late.close();
  });

  it('a lock or option change reaches the open room as one meta message', async () => {
    const page = await create(alice, inTs(), { title: 'Canlı seçenek' });
    const client = await connectRoom(page.id, { cookie: bob.cookie });
    await client.synced;
    try {
      expect((await patch(alice, page.id, { font: 'serif', small_text: true })).status).toBe(200);
      await until(() => client.custom.some((m) => m.type === 'meta'), 3000, 'the meta message');
      expect(client.custom.filter((m) => m.type === 'meta')).toEqual([
        { type: 'meta', cover: null, locked: false, font: 'serif', small_text: true, full_width: false, comments_top: 'show', comments_inline: 'margin', backlinks: 'popover' },
      ]);
      expect((await patch(alice, page.id, { title: 'Yalnız başlık' })).status).toBe(200);
      expect((await patch(alice, page.id, { locked: true })).status).toBe(200);
      await until(() => client.custom.filter((m) => m.type === 'meta').length === 2, 3000, 'the second meta message');
      expect(client.custom.filter((m) => m.type === 'meta').at(-1)).toMatchObject({ locked: true, font: 'serif' });
    } finally {
      client.close();
    }
  });
});

describe('page icons and covers (Plan 3 Task 9)', () => {
  const P = '0b6f1c84-7d3a-4c1e-9a52-3f8e2d1b6c70';
  const F = '9e2d4a17-5b6c-4f80-8d13-7a0c2e9f4b61';
  const INVALID_ICON = { error: 'Geçersiz simge.', code: 'invalid_icon' };
  const INVALID_COVER = { error: 'Geçersiz kapak.', code: 'invalid_cover' };

  it('icon url: over 100 chars accepted, http: refused', async () => {
    const page = await create(alice, inTs(), { title: 'Simgeli' });
    const long = `url:https://cdn.example.test/${'a'.repeat(200)}.png`;
    expect((await patch(alice, page.id, { icon: long })).body.page.icon).toBe(long);
    const file = `file:${P}/${F}`;
    expect((await patch(alice, page.id, { icon: file })).body.page.icon).toBe(file);
    expect((await patch(alice, page.id, { icon: 'icon:rocket:blue' })).body.page.icon).toBe('icon:rocket:blue');
    expect((await patch(alice, page.id, { icon: '🌳' })).body.page.icon).toBe('🌳');
    for (const icon of [
      'url:http://cdn.example.test/a.png',
      'url:javascript:alert(1)',
      'url:https://',
      `url:https://cdn.example.test/${'a'.repeat(2048)}.png`,
      'file:x/y',
      `file:${P}/../${F}`,
      'icon:rocket:teal',
      'icon:Rocket:blue',
      'icon:rocket',
      'x'.repeat(101),
    ]) {
      expect(await patch(alice, page.id, { icon }), icon.slice(0, 40)).toMatchObject({ status: 400, body: INVALID_ICON });
    }
    // A new page takes the same values.
    expect((await create(alice, inTs(), { title: 'Bağlantı simgesi', icon: long })).icon).toBe(long);
    expect((await api(alice, 'POST', '/api/pages', { parent: inTs(), title: 'x', icon: 'url:http://a.test/b.png' }))).toMatchObject({ status: 400, body: INVALID_ICON });
    expect((await patch(alice, page.id, { icon: null })).body.page.icon).toBeNull();
  });

  it('cover file: accepted', async () => {
    const page = await create(alice, inTs(), { title: 'Kapaklı' });
    for (const cover of [`file:${P}/${F}`, 'url:https://images.example.test/kapak.jpg', 'color:teal', 'gradient:6']) {
      expect((await patch(alice, page.id, { cover })).body.page.cover).toBe(cover);
    }
    for (const cover of ['url:http://images.example.test/kapak.jpg', 'https://images.example.test/kapak.jpg', 'file:x/y', 'color:nope', 'gradient:0', 'gradient:7', 'resim', `url:https://images.example.test/${'a'.repeat(2048)}`]) {
      expect(await patch(alice, page.id, { cover }), cover.slice(0, 40)).toMatchObject({ status: 400, body: INVALID_COVER });
    }
    expect((await patch(alice, page.id, { cover: null })).body.page.cover).toBeNull();
  });
});

// Last in the file, after every write above: the ACL invariant the search `in` walk relies on (P6-R62).
it('leaves every page under a page or database on its parent’s ACL or its own c:<id>', async () => {
  expect(await aclInvariantViolations()).toEqual([]);
});
