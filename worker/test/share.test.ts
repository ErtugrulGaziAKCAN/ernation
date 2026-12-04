import { env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { levelOn } from '../src/acl/acl';
import { dbHelpers, json, ops, pid, rows } from './db-helpers';
import {
  UUID_V4,
  aclOf, bootstrapOwner, createTeamspace, FORBIDDEN, grantsOf, insertPage, joinWith, mintToken, newUser, NOT_FOUND, send, share, type Who,
  aclInvariantViolations,
} from './helpers';


let owner: Who;
let alice: Who;
let bob: Who;
let carol: Who;
let ts = '';

const put = (who: Who, page: string, principal: string, level: string) => send('PUT', `/api/pages/${page}/share`, who, { principal, level });
const del = (who: Who, page: string, principal: string) => send('DELETE', `/api/pages/${page}/share/${encodeURIComponent(principal)}`, who);
const reset = (who: Who, page: string) => send('POST', `/api/pages/${page}/share/reset`, who, {});

beforeAll(async () => {
  owner = await bootstrapOwner('owner@share.test');
  alice = await newUser(owner, 'alice@share.test', 'member');
  bob = await newUser(owner, 'bob@share.test', 'member');
  carol = await newUser(owner, 'carol@share.test', 'member');
  ts = await createTeamspace(alice, 'Ürün', 'closed');
});

describe('sharing', () => {
  it('sharing a page with a person copies inherited grants and adds theirs', async () => {
    const page = await insertPage({ title: 'Yol haritası', createdBy: alice.id, teamspace: ts });
    expect(await share(bob, page)).toEqual({ status: 404, body: NOT_FOUND });
    const before = await share(alice, page);
    expect(before.body).toEqual({
      custom: false,
      inherited_from: { kind: 'teamspace', id: ts, name: 'Ürün' },
      grants: [
        { principal: `tm:${ts}`, level: 'full', name: 'Ürün' },
        { principal: `to:${ts}`, level: 'full', name: 'Ürün' },
        { principal: 'w', level: 'none', name: null },
      ],
      // Only for full callers: the page's teamspace (what the menu may add) and pending guest invites.
      teamspace: { id: ts, name: 'Ürün', access: 'closed' },
      owner: null,
      pending: [],
    });

    expect((await put(alice, page, `u:${bob.id}`, 'edit')).status).toBe(200);
    expect(await aclOf(page)).toEqual({ acl_id: `c:${page}`, perm_custom: 1 });
    expect(await grantsOf(`c:${page}`)).toEqual([
      { principal: `tm:${ts}`, level: 'full' },
      { principal: `to:${ts}`, level: 'full' },
      { principal: `u:${bob.id}`, level: 'edit' },
      { principal: 'w', level: 'none' },
    ]);
    // The teamspace ACL itself is untouched.
    expect((await grantsOf(`t:${ts}`)).map((g) => g.principal)).not.toContain(`u:${bob.id}`);
    expect(await levelOn(env.DB, bob, page)).toBe('edit');
    expect(await levelOn(env.DB, alice, page)).toBe('full');
    const after = await share(alice, page);
    expect(after.body).toMatchObject({ custom: true, inherited_from: null });
    expect(after.body.grants).toContainEqual({ principal: `u:${bob.id}`, level: 'edit', name: 'Kişi bob@share.test' });
    // An email that has an account is the same as its user.
    expect((await put(alice, page, 'Carol@Share.test', 'comment')).status).toBe(200);
    expect(await levelOn(env.DB, carol, page)).toBe('comment');
    // Changing and removing a grant.
    expect((await put(alice, page, `u:${bob.id}`, 'view')).status).toBe(200);
    expect(await levelOn(env.DB, bob, page)).toBe('view');
    expect((await del(alice, page, `u:${bob.id}`)).status).toBe(200);
    expect(await levelOn(env.DB, bob, page)).toBe('none');
    expect((await del(alice, page, `u:${bob.id}`)).status).toBe(404);
    // Bad input.
    expect((await put(alice, page, `u:${crypto.randomUUID()}`, 'view')).status).toBe(400);
    expect((await put(alice, page, `tm:${crypto.randomUUID()}`, 'view')).status).toBe(400);
    expect((await put(alice, page, `u:${bob.id}`, 'admin')).status).toBe(400);
    expect((await put(alice, page, 'w', 'view')).status).toBe(400); // closed teamspace: not to everyone
    // The caller cannot take away their own full access.
    expect((await put(alice, page, `tm:${ts}`, 'view')).status).toBe(200);
    expect((await put(alice, page, `to:${ts}`, 'edit')).status).toBe(409);
    expect(await levelOn(env.DB, alice, page)).toBe('full');
  });

  it('descendants follow a customized parent', async () => {
    const parent = await insertPage({ title: 'Ebeveyn', createdBy: alice.id, teamspace: ts });
    const child = await insertPage({ title: 'Çocuk', createdBy: alice.id, parent });
    const grandchild = await insertPage({ title: 'Torun', createdBy: alice.id, parent: child });
    const unrelated = await insertPage({ title: 'Başka', createdBy: alice.id, teamspace: ts });
    expect((await put(alice, parent, `u:${bob.id}`, 'comment')).status).toBe(200);
    for (const id of [child, grandchild]) {
      expect(await aclOf(id)).toEqual({ acl_id: `c:${parent}`, perm_custom: 0 });
      expect(await levelOn(env.DB, bob, id)).toBe('comment');
    }
    expect(await aclOf(unrelated)).toEqual({ acl_id: `t:${ts}`, perm_custom: 0 });
    expect(await levelOn(env.DB, bob, unrelated)).toBe('none');
    const menu = await share(alice, grandchild);
    expect(menu.body).toMatchObject({ custom: false, inherited_from: { kind: 'page', id: parent, name: 'Ebeveyn' } });
    // A later change on the parent reaches them too.
    expect((await put(alice, parent, `u:${bob.id}`, 'edit')).status).toBe(200);
    expect(await levelOn(env.DB, bob, grandchild)).toBe('edit');
  });

  it('a child with its own grants keeps them when the parent changes', async () => {
    const parent = await insertPage({ title: 'Üst', createdBy: alice.id, teamspace: ts });
    const child = await insertPage({ title: 'Kendi izinli', createdBy: alice.id, parent });
    const below = await insertPage({ title: 'Onun altı', createdBy: alice.id, parent: child });
    expect((await put(alice, child, `u:${carol.id}`, 'view')).status).toBe(200);
    expect(await aclOf(below)).toEqual({ acl_id: `c:${child}`, perm_custom: 0 });

    expect((await put(alice, parent, `u:${bob.id}`, 'edit')).status).toBe(200);
    expect(await aclOf(child)).toEqual({ acl_id: `c:${child}`, perm_custom: 1 });
    expect(await aclOf(below)).toEqual({ acl_id: `c:${child}`, perm_custom: 0 });
    expect(await levelOn(env.DB, bob, parent)).toBe('edit');
    expect(await levelOn(env.DB, bob, child)).toBe('none');
    expect(await levelOn(env.DB, bob, below)).toBe('none');
    expect(await levelOn(env.DB, carol, child)).toBe('view');
    expect(await levelOn(env.DB, carol, parent)).toBe('none');
  });

  it('reset brings back inheritance', async () => {
    const parent = await insertPage({ title: 'Sıfırlanacak', createdBy: alice.id, teamspace: ts });
    const child = await insertPage({ title: 'Alt', createdBy: alice.id, parent });
    expect((await put(alice, parent, `u:${bob.id}`, 'edit')).status).toBe(200);
    expect((await put(alice, child, `u:${carol.id}`, 'view')).status).toBe(200);
    expect(await aclOf(child)).toEqual({ acl_id: `c:${child}`, perm_custom: 1 });

    // The child returns to its parent's ACL.
    expect((await reset(alice, child)).status).toBe(200);
    expect(await aclOf(child)).toEqual({ acl_id: `c:${parent}`, perm_custom: 0 });
    expect(await grantsOf(`c:${child}`)).toEqual([]);
    expect(await levelOn(env.DB, carol, child)).toBe('none');
    expect(await levelOn(env.DB, bob, child)).toBe('edit');

    // The parent returns to the teamspace's ACL, its inheriting child with it.
    expect((await reset(alice, parent)).status).toBe(200);
    for (const id of [parent, child]) expect(await aclOf(id)).toEqual({ acl_id: `t:${ts}`, perm_custom: 0 });
    expect(await levelOn(env.DB, bob, parent)).toBe('none');
    expect(await share(bob, child)).toEqual({ status: 404, body: NOT_FOUND });
    expect((await share(alice, parent)).body).toMatchObject({ custom: false, inherited_from: { kind: 'teamspace', id: ts } });
    // Resetting an inheriting page changes nothing.
    expect((await reset(alice, parent)).status).toBe(200);
  });

  it('can edit cannot share (403)', async () => {
    const page = await insertPage({ title: 'Düzenlenebilir', createdBy: alice.id, teamspace: ts });
    expect((await put(alice, page, `u:${bob.id}`, 'edit')).status).toBe(200);
    for (const res of [await put(bob, page, `u:${carol.id}`, 'view'), await del(bob, page, `u:${bob.id}`), await reset(bob, page)]) {
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual(FORBIDDEN);
    }
    expect(await levelOn(env.DB, carol, page)).toBe('none');
    // Below full, the share menu shows only the caller's own grants.
    const menu = await share(bob, page);
    expect(menu.status).toBe(200);
    expect(menu.body.grants).toEqual([{ principal: `u:${bob.id}`, level: 'edit', name: 'Kişi bob@share.test' }]);
    // Someone who cannot see it gets 404, not 403.
    expect(await (await put(carol, page, `u:${carol.id}`, 'full')).json()).toEqual(NOT_FOUND);
  });

  it('sharing with an unknown email creates a guest invite whose join grants that page', async () => {
    const page = await insertPage({ title: 'Müşteri notları', createdBy: alice.id, teamspace: ts });
    const sibling = await insertPage({ title: 'İç notlar', createdBy: alice.id, teamspace: ts });
    const res = await put(alice, page, 'Musteri@Example.test', 'comment');
    expect(res.status).toBe(200);
    const { url } = (await res.json()) as { url: string };
    expect(url).toMatch(/^https:\/\/ernation\.test\/join#[A-Za-z0-9_-]{43}$/);
    const inv = await env.DB.prepare("SELECT role, page_id, level, created_by FROM invites WHERE email = 'musteri@example.test'").first();
    expect(inv).toEqual({ role: 'guest', page_id: page, level: 'comment', created_by: alice.id });
    // Nothing changes on the page until the guest joins.
    expect(await aclOf(page)).toEqual({ acl_id: `t:${ts}`, perm_custom: 0 });

    const guest = await joinWith(url, 'Müşteri');
    expect(guest.role).toBe('guest');
    expect(await aclOf(page)).toEqual({ acl_id: `c:${page}`, perm_custom: 1 });
    expect(await levelOn(env.DB, guest, page)).toBe('comment');
    expect(await levelOn(env.DB, guest, sibling)).toBe('none');
    expect(await aclOf(sibling)).toEqual({ acl_id: `t:${ts}`, perm_custom: 0 });
    expect((await grantsOf(`t:${ts}`)).map((g) => g.principal)).not.toContain(`u:${guest.id}`);
    // A guest joins no teamspace.
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM teamspace_members WHERE user_id = ?').bind(guest.id).first())?.n).toBe(0);
  });

  it('the share menu lists pending guest invites of the page to full callers only', async () => {
    const page = await insertPage({ title: 'Bekleyen davetler', createdBy: alice.id, teamspace: ts });
    expect((await put(alice, page, `u:${bob.id}`, 'edit')).status).toBe(200);
    expect((await put(alice, page, 'Bekleyen@Example.test', 'comment')).status).toBe(200);
    // A second invite for the same email shows once, with its latest level.
    expect((await put(alice, page, 'bekleyen@example.test', 'view')).status).toBe(200);
    const joiner = (await (await put(alice, page, 'katilan@example.test', 'edit')).json()) as { url: string };
    // An invite for another page and an expired one are not listed.
    const other = await insertPage({ title: 'Başka', createdBy: alice.id, teamspace: ts });
    expect((await put(alice, other, 'baska@example.test', 'view')).status).toBe(200);
    expect((await put(alice, page, 'eski@example.test', 'view')).status).toBe(200);
    await env.DB.prepare("UPDATE invites SET expires_at = 1 WHERE email = 'eski@example.test'").run();

    const full = await share(alice, page);
    expect(full.body.pending).toEqual([
      { id: expect.stringMatching(UUID_V4), email: 'bekleyen@example.test', level: 'view' },
      { id: expect.stringMatching(UUID_V4), email: 'katilan@example.test', level: 'edit' },
    ]);
    // Below full: neither the pending invites nor the teamspace.
    const low = await share(bob, page);
    expect(low.status).toBe(200);
    expect(low.body).not.toHaveProperty('pending');
    expect(low.body).not.toHaveProperty('teamspace');
    expect(low.body).not.toHaveProperty('owner');
    // Once used, an invite is no longer pending; its guest is a grant instead.
    const guest = await joinWith(joiner.url, 'Katılan');
    const after = await share(alice, page);
    expect(after.body.pending).toEqual([{ id: expect.stringMatching(UUID_V4), email: 'bekleyen@example.test', level: 'view' }]);
    expect(after.body.grants).toContainEqual({ principal: `u:${guest.id}`, level: 'edit', name: 'Katılan' });
  });

  it('a guest invite joins without the page when the inviter lost full access', async () => {
    const page = await insertPage({ title: 'Geri alınan', createdBy: alice.id, teamspace: ts });
    expect((await put(alice, page, `u:${bob.id}`, 'full')).status).toBe(200);
    const res = await put(bob, page, 'late-guest@example.test', 'view');
    expect(res.status).toBe(200);
    const { url } = (await res.json()) as { url: string };
    expect((await put(alice, page, `u:${bob.id}`, 'edit')).status).toBe(200);

    const guest = await joinWith(url, 'Geç misafir');
    expect(await levelOn(env.DB, guest, page)).toBe('none');
    expect((await grantsOf(`c:${page}`)).map((g) => g.principal)).not.toContain(`u:${guest.id}`);
  });

  it('a guest invite tied to a page needs full access on it, and a session', async () => {
    const page = await insertPage({ title: 'Davet sayfası', createdBy: alice.id, teamspace: ts });
    const priv = await insertPage({ title: 'Özelim', createdBy: owner.id, privateOf: owner.id });
    const inviteOn = (pageId: string, email: string) => send('POST', '/auth/invite', owner, { email, role: 'guest', page_id: pageId, level: 'view' });
    // The workspace owner is not in the closed teamspace: the page is not found.
    const hidden = await inviteOn(page, 'g1@example.test');
    expect(hidden.status).toBe(404);
    expect(await hidden.json()).toEqual(NOT_FOUND);
    // Visible but below full: 403.
    expect((await put(alice, page, `u:${owner.id}`, 'edit')).status).toBe(200);
    const low = await inviteOn(page, 'g2@example.test');
    expect(low.status).toBe(403);
    expect(await low.json()).toEqual(FORBIDDEN);
    // R13: the owner of a private page may invite a guest to it.
    expect((await inviteOn(priv, 'g3@example.test')).status).toBe(200);
    // Full: the invite is made.
    expect((await put(alice, page, `u:${owner.id}`, 'full')).status).toBe(200);
    expect((await inviteOn(page, 'g4@example.test')).status).toBe(200);
    // An access token cannot create invite links, here or through the share menu.
    const token = await mintToken(alice);
    const viaToken = await send('PUT', `/api/pages/${page}/share`, null, { principal: 'g5@example.test', level: 'view' }, { authorization: `Bearer ${token}` });
    expect(viaToken.status).toBe(403);
    const byToken = await send('PUT', `/api/pages/${page}/share`, null, { principal: `u:${carol.id}`, level: 'view' }, { authorization: `Bearer ${token}` });
    expect(byToken.status).toBe(200);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM invites WHERE email IN ('g1@example.test','g2@example.test','g5@example.test')").first()).toEqual({ n: 0 });
  });
});

describe('share fixes', () => {
  it('a private page shared by its owner with a guest by email', async () => {
    const priv = await insertPage({ title: 'Alice özel', createdBy: alice.id, privateOf: alice.id });
    const below = await insertPage({ title: 'Altı', createdBy: alice.id, parent: priv });
    const res = await put(alice, priv, 'ozel-misafir@example.test', 'comment');
    expect(res.status).toBe(200);
    // Its owner's menu: no teamspace to add, the invite pending until it is used.
    expect((await share(alice, priv)).body).toMatchObject({
      teamspace: null,
      owner: `u:${alice.id}`,
      pending: [{ id: expect.stringMatching(UUID_V4), email: 'ozel-misafir@example.test', level: 'comment' }],
    });
    const guest = await joinWith(((await res.json()) as { url: string }).url, 'Özel misafir');
    expect(await levelOn(env.DB, guest, priv)).toBe('comment');
    expect(await levelOn(env.DB, guest, below)).toBe('comment');
    expect(await grantsOf(`c:${priv}`)).toEqual(expect.arrayContaining([{ principal: `u:${alice.id}`, level: 'full' }]));
    for (const u of [owner, bob]) expect(await share(u, priv)).toEqual({ status: 404, body: NOT_FOUND });
  });

  it('a pending member invite cannot be turned into a guest invite through sharing', async () => {
    const page = await insertPage({ title: 'Düşürme', createdBy: alice.id, teamspace: ts });
    expect((await send('POST', '/auth/invite', owner, { email: 'pending@example.test', role: 'member' })).status).toBe(200);
    const res = await put(alice, page, 'pending@example.test', 'view');
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: expect.any(String), code: expect.any(String) });
    expect(await env.DB.prepare("SELECT role FROM invites WHERE email = 'pending@example.test'").all().then((r) => r.results)).toEqual([{ role: 'member' }]);
  });

  it('leftover rows on c:<page> do not come back when the page is customized', async () => {
    const page = await insertPage({ title: 'Artık', createdBy: alice.id, teamspace: ts });
    await env.DB.prepare("INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, 'full')").bind(`c:${page}`, `u:${bob.id}`).run();
    expect((await put(alice, page, `u:${carol.id}`, 'view')).status).toBe(200);
    expect(await levelOn(env.DB, bob, page)).toBe('none');
    expect((await grantsOf(`c:${page}`)).map((g) => g.principal)).not.toContain(`u:${bob.id}`);
  });

  it('two concurrent self-downgrades leave the caller with full', async () => {
    const page = await insertPage({ title: 'Yarış', createdBy: alice.id, teamspace: ts });
    expect((await put(alice, page, `u:${carol.id}`, 'view')).status).toBe(200);
    const results = await Promise.all([put(alice, page, `tm:${ts}`, 'view'), put(alice, page, `to:${ts}`, 'edit')]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await levelOn(env.DB, alice, page)).toBe('full');
  });

  it('a disabled user cannot be given access', async () => {
    const page = await insertPage({ title: 'Kapalı hesap', createdBy: alice.id, teamspace: ts });
    const dave = await newUser(owner, 'dave@share.test', 'member');
    await env.DB.prepare('UPDATE users SET disabled_at = ? WHERE id = ?').bind(Date.now(), dave.id).run();
    expect((await put(alice, page, `u:${dave.id}`, 'view')).status).toBe(400);
    expect(await grantsOf(`c:${page}`)).toEqual([]);
  });

  it('a trashed page cannot be shared (404), nor can a guest be invited to it', async () => {
    const page = await insertPage({ title: 'Çöpteki', createdBy: alice.id, teamspace: ts });
    await env.DB.prepare('UPDATE pages SET trashed_at = ? WHERE id = ?').bind(Date.now(), page).run();
    expect((await put(alice, page, `u:${bob.id}`, 'view')).status).toBe(404);
    expect(await share(alice, page)).toEqual({ status: 404, body: NOT_FOUND });
    expect((await del(alice, page, `tm:${ts}`)).status).toBe(404);
    expect((await reset(alice, page)).status).toBe(404);
    expect((await put(alice, page, 'new-guest@share.test', 'view')).status).toBe(404);
    expect(await grantsOf(`c:${page}`)).toEqual([]);
    expect(await aclOf(page)).toEqual({ acl_id: `t:${ts}`, perm_custom: 0 });
  });
});

describe('share requests', () => {
  it('writes must be JSON', async () => {
    const page = await insertPage({ title: 'JSON', createdBy: alice.id, teamspace: ts });
    const res = await send('PUT', `/api/pages/${page}/share`, alice, undefined, { 'content-type': 'text/plain' });
    expect(res.status).toBe(415);
    const reset = await send('POST', `/api/pages/${page}/share/reset`, alice, undefined, { 'content-type': 'application/x-www-form-urlencoded' });
    expect(reset.status).toBe(415);
  });
});

// Last in the file, after every write above: the ACL invariant the search `in` walk relies on (P6-R62).
it('leaves every page under a page or database on its parent’s ACL or its own c:<id>', async () => {
  expect(await aclInvariantViolations()).toEqual([]);
});

// Row access in the share menu (Plan 5b Task 8): the share state lists the people properties that
// grant row access (names, not holders), and a reader who sees the row only through a grant learns
// nothing of the database around it (R10/F5, R20/F15).
describe('share state of a row with row access', () => {
  type Fx = { db: string; a: string; b: string; plain: string };
  let fx: Fx;
  let g: Who;
  let viewer: Who;
  const { newDb } = dbHelpers(() => ({ owner, teamspace: ts }));

  beforeAll(async () => {
    g = await newUser(owner, 'misafir@share.test', 'guest');
    viewer = await newUser(owner, 'izleyen@share.test', 'member');
    const { id: db, schema } = await newDb(owner, 'Görevler', [{ name: 'Sorumlu', type: 'people' }, { name: 'Ekip', type: 'people' }], [[viewer, 'view']]);
    const sorumlu = pid(schema, 'Sorumlu');
    await ops(owner, db, [{ op: 'update', id: sorumlu, config: { row_access: 'edit' } }]);
    const [a, b] = await rows(owner, db, [{ title: 'A satırı', values: { [sorumlu]: [g.id] } }, { title: 'B satırı', values: {} }]);
    const plain = await insertPage({ title: 'Düz sayfa', createdBy: owner.id, teamspace: ts });
    fx = { db, a: a.id, b: b.id, plain };
  });

  it('share state lists the row access properties', async () => {
    const row = (await share(owner, fx.a)).body as { row_access?: unknown };
    expect(row.row_access).toEqual([{ property: 'Sorumlu', level: 'edit' }]);
    expect(((await share(owner, fx.b)).body as { row_access?: unknown }).row_access).toEqual([{ property: 'Sorumlu', level: 'edit' }]);
    expect('row_access' in ((await share(owner, fx.plain)).body as object)).toBe(false);
    expect('row_access' in ((await share(owner, fx.db)).body as object)).toBe(false);
  });

  it('share state of a grant-only reader names no teamspace, page or grant', async () => {
    await ops(owner, fx.db, [{ op: 'update', id: (await send('GET', `/api/databases/${fx.db}`, owner).then(json)).database.schema.properties.find((p: any) => p.name === 'Sorumlu').id, config: { row_access: 'full' } }]);
    const expected = { custom: false, inherited_from: null, grants: [], row_access: [{ property: 'Sorumlu', level: 'full' }] };
    expect((await share(g, fx.a)).body).toEqual(expected);
    // The database has its own permissions: the state still names neither it nor its ancestors.
    expect((await put(owner, fx.db, `u:${viewer.id}`, 'edit')).status).toBe(200);
    expect((await share(g, fx.a)).body).toEqual(expected);
    // Hidden is missing: the grant never reaches the database or the other row.
    expect(await share(g, fx.db)).toEqual({ status: 404, body: NOT_FOUND });
    expect(await share(g, fx.b)).toEqual({ status: 404, body: NOT_FOUND });
  });

  it('a reader with a lower ACL level and a full row grant gets no full branch', async () => {
    const sorumlu = (await send('GET', `/api/databases/${fx.db}`, owner).then(json)).database.schema.properties.find((p: any) => p.name === 'Sorumlu').id;
    const [own] = await rows(owner, fx.db, [{ title: 'Viewer satırı', values: { [sorumlu]: [viewer.id] } }]);
    const state = (await share(viewer, own.id)).body as Record<string, unknown>;
    expect(Object.keys(state).sort()).toEqual(['custom', 'grants', 'inherited_from', 'row_access']);
  });

  it('a full grant cannot share, move or trash the row', async () => {
    const before = await grantsOf(`c:${fx.a}`);
    expect((await put(g, fx.a, `u:${g.id}`, 'edit')).status).toBe(403);
    expect((await put(g, fx.a, `u:${viewer.id}`, 'view')).status).toBe(403);
    expect([403, 404]).toContain((await send('POST', `/api/pages/${fx.a}/move`, g, { parent: { kind: 'private', id: g.id } })).status);
    expect([403, 404]).toContain((await send('DELETE', `/api/pages/${fx.a}`, g)).status);
    expect(await grantsOf(`c:${fx.a}`)).toEqual(before);
    expect((await send('GET', `/api/pages/${fx.a}`, g)).status).toBe(200);
    const row = await env.DB.prepare('SELECT trashed_at, parent_id FROM pages WHERE id = ?').bind(fx.a).first<{ trashed_at: number | null; parent_id: string }>();
    expect(row).toEqual({ trashed_at: null, parent_id: fx.db });
  });
});
