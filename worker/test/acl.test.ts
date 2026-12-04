import { env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { levelOn, myAclsSql, principalsOf } from '../src/acl/acl';
import { aclOf, bootstrapOwner, createTeamspace, FORBIDDEN, grantsOf, insertPage, newUser, NOT_FOUND, send, share, type Who } from './helpers';

/** Every ACL id whose pages the caller can see (`myAclsSql` without row grants; the helper it replaces had no callers, Plan 5b). */
async function visibleAclIds(db: D1Database, user: Who): Promise<string[]> {
  const r = await db.prepare(`SELECT acl_id FROM (${myAclsSql('?1', 'none')})`).bind(user.id).all<{ acl_id: string }>();
  return r.results.map((x) => x.acl_id);
}

let owner: Who;
let member: Who;
let other: Who;
let guest: Who;

beforeAll(async () => {
  owner = await bootstrapOwner('owner@acl.test');
  member = await newUser(owner, 'member@acl.test', 'member');
  other = await newUser(owner, 'other@acl.test', 'member');
  guest = await newUser(owner, 'guest@acl.test', 'guest');
});

describe('permission engine', () => {
  it('a private page is full for its owner and not found for everyone else, including the workspace owner', async () => {
    const top = await insertPage({ title: 'Günlüğüm', createdBy: member.id, privateOf: member.id });
    const child = await insertPage({ title: 'Alt not', createdBy: member.id, parent: top });
    for (const id of [top, child]) {
      expect(await levelOn(env.DB, member, id)).toBe('full');
      for (const u of [owner, other, guest]) {
        expect(await levelOn(env.DB, u, id)).toBe('none');
        expect(await share(u, id)).toEqual({ status: 404, body: NOT_FOUND });
      }
      expect((await share(member, id)).status).toBe(200);
    }
    // Even a stray grant row on the private ACL does not open it to anyone else.
    await env.DB.prepare("INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, 'w', 'full'), (?, ?, 'full')")
      .bind(`p:${member.id}`, `p:${member.id}`, `u:${owner.id}`).run();
    expect(await levelOn(env.DB, owner, top)).toBe('none');
    expect(await share(owner, top)).toEqual({ status: 404, body: NOT_FOUND });
    expect(await visibleAclIds(env.DB, owner)).not.toContain(`p:${member.id}`);
    expect(await visibleAclIds(env.DB, member)).toContain(`p:${member.id}`);
    // R13: the owner may share it with specific people; nobody else gets in.
    const sibling = await insertPage({ title: 'Kardeş özel', createdBy: member.id, privateOf: member.id });
    const put = await send('PUT', `/api/pages/${top}/share`, member, { principal: `u:${other.id}`, level: 'view' });
    expect(put.status).toBe(200);
    expect(await aclOf(top)).toEqual({ acl_id: `c:${top}`, perm_custom: 1 });
    expect(await aclOf(child)).toEqual({ acl_id: `c:${top}`, perm_custom: 0 });
    // Seeded with the owner only: the stray p: rows are not copied.
    const seeded = await grantsOf(`c:${top}`);
    expect(seeded).toHaveLength(2);
    expect(seeded).toEqual(expect.arrayContaining([{ principal: `u:${member.id}`, level: 'full' }, { principal: `u:${other.id}`, level: 'view' }]));
    for (const id of [top, child]) {
      expect(await levelOn(env.DB, member, id)).toBe('full');
      expect(await levelOn(env.DB, other, id)).toBe('view');
      expect((await share(other, id)).status).toBe(200);
      for (const u of [owner, guest]) {
        expect(await levelOn(env.DB, u, id)).toBe('none');
        expect(await share(u, id)).toEqual({ status: 404, body: NOT_FOUND });
      }
    }
    expect(await levelOn(env.DB, other, sibling)).toBe('none');
    expect(await share(other, sibling)).toEqual({ status: 404, body: NOT_FOUND });
    expect(await visibleAclIds(env.DB, other)).toContain(`c:${top}`);
    expect(await visibleAclIds(env.DB, other)).not.toContain(`p:${member.id}`);
    expect(await visibleAclIds(env.DB, owner)).not.toContain(`c:${top}`);
    // Only people: everyone, teamspace members/owners and the owner's own access are refused.
    for (const principal of ['w', `tm:${member.id}`, `to:${member.id}`, `u:${member.id}`]) {
      const res = await send('PUT', `/api/pages/${top}/share`, member, { principal, level: 'view' });
      expect(res.status).toBe(400);
    }
    expect(await levelOn(env.DB, owner, top)).toBe('none');
    // Back to the private section: only the owner again.
    expect((await send('POST', `/api/pages/${top}/share/reset`, member, {})).status).toBe(200);
    for (const id of [top, child]) expect(await aclOf(id)).toEqual({ acl_id: `p:${member.id}`, perm_custom: 0 });
    expect(await levelOn(env.DB, other, child)).toBe('none');
    expect(await levelOn(env.DB, member, child)).toBe('full');
    // An unknown or malformed page id is the same 404.
    expect(await share(owner, crypto.randomUUID())).toEqual({ status: 404, body: NOT_FOUND });
    expect(await share(owner, 'not-a-page')).toEqual({ status: 404, body: NOT_FOUND });
  });

  it('a guest with view on one page gets 404 on its sibling', async () => {
    const ts = await createTeamspace(member, 'Mühendislik', 'open');
    const shared = await insertPage({ title: 'Paylaşılan', createdBy: member.id, teamspace: ts });
    const sibling = await insertPage({ title: 'Kardeş', createdBy: member.id, teamspace: ts });
    const res = await send('PUT', `/api/pages/${shared}/share`, member, { principal: `u:${guest.id}`, level: 'view' });
    expect(res.status).toBe(200);
    expect(await levelOn(env.DB, guest, shared)).toBe('view');
    expect(await levelOn(env.DB, guest, sibling)).toBe('none');
    expect(await share(guest, sibling)).toEqual({ status: 404, body: NOT_FOUND });
    // A guest's only principal is u:<id>; it never matches w.
    expect(await principalsOf(env.DB, guest)).toEqual([`u:${guest.id}`]);
    const visible = await visibleAclIds(env.DB, guest);
    expect(visible).toContain(`c:${shared}`);
    expect(visible).not.toContain(`t:${ts}`);
    // The guest sees only its own grant in the share menu.
    const menu = await share(guest, shared);
    expect(menu.status).toBe(200);
    expect(menu.body.grants).toEqual([{ principal: `u:${guest.id}`, level: 'view', name: `Kişi guest@acl.test` }]);
    // A view guest cannot share.
    const again = await send('PUT', `/api/pages/${shared}/share`, guest, { principal: `u:${other.id}`, level: 'view' });
    expect(again.status).toBe(403);
    expect(await again.json()).toEqual(FORBIDDEN);
  });

  it('a closed teamspace page is not found for a non-member', async () => {
    const ts = await createTeamspace(member, 'Kapalı Ekip', 'closed');
    const page = await insertPage({ title: 'Gizli plan', createdBy: member.id, teamspace: ts });
    expect(await levelOn(env.DB, member, page)).toBe('full');
    for (const u of [other, owner, guest]) {
      expect(await levelOn(env.DB, u, page)).toBe('none');
      expect(await share(u, page)).toEqual({ status: 404, body: NOT_FOUND });
      expect(await visibleAclIds(env.DB, u)).not.toContain(`t:${ts}`);
    }
    expect(await principalsOf(env.DB, member)).toEqual(expect.arrayContaining([`u:${member.id}`, 'w', `tm:${ts}`, `to:${ts}`]));
  });

  it('a private teamspace page is not found for the workspace owner who is not a member', async () => {
    const ts = await createTeamspace(member, 'Özel Ekip', 'private');
    const page = await insertPage({ title: 'Çok gizli', createdBy: member.id, teamspace: ts });
    expect(await levelOn(env.DB, owner, page)).toBe('none');
    expect(await share(owner, page)).toEqual({ status: 404, body: NOT_FOUND });
    expect(await visibleAclIds(env.DB, owner)).not.toContain(`t:${ts}`);
  });

  it('an open teamspace page is view for every member and not found for a guest', async () => {
    const ts = await createTeamspace(owner, 'Herkes', 'open');
    const page = await insertPage({ title: 'Duyurular', createdBy: owner.id, teamspace: ts });
    const child = await insertPage({ title: 'Alt duyuru', createdBy: owner.id, parent: page });
    for (const id of [page, child]) {
      expect(await levelOn(env.DB, owner, id)).toBe('full');
      expect(await levelOn(env.DB, member, id)).toBe('view');
      expect(await levelOn(env.DB, other, id)).toBe('view');
      expect(await levelOn(env.DB, guest, id)).toBe('none');
      expect(await share(guest, id)).toEqual({ status: 404, body: NOT_FOUND });
    }
    expect(await visibleAclIds(env.DB, member)).toContain(`t:${ts}`);
    expect(await visibleAclIds(env.DB, guest)).not.toContain(`t:${ts}`);
  });
});
