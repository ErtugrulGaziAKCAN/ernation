import { env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { levelOn } from '../src/acl/acl';
import { bootstrapOwner, createTeamspace, FORBIDDEN, grantsOf, insertPage, joinWith, mintToken, newUser, NOT_FOUND, send, share, type Who } from './helpers';

type Ts = { id: string; name: string; access: string; is_default: number; archived_at: number | null; role: string | null };

let owner: Who;
let alice: Who;
let bob: Who;
let guest: Who;
let general = '';

const list = async (who: Who) => {
  const res = await send('GET', '/api/teamspaces', who);
  expect(res.status).toBe(200);
  return ((await res.json()) as { teamspaces: Ts[] }).teamspaces;
};
const members = async (ts: string) =>
  (await env.DB.prepare('SELECT user_id, role FROM teamspace_members WHERE teamspace_id = ? ORDER BY user_id').bind(ts).all()).results;

beforeAll(async () => {
  owner = await bootstrapOwner('owner@ts.test');
  // The first teamspace is the default one.
  general = await createTeamspace(owner, 'Genel', 'open');
  alice = await newUser(owner, 'alice@ts.test', 'member');
  bob = await newUser(owner, 'bob@ts.test', 'member');
  guest = await newUser(owner, 'guest@ts.test', 'guest');
});

describe('teamspaces', () => {
  it('creating a teamspace makes the creator its owner and writes its default grants', async () => {
    const open = await createTeamspace(alice, 'Açık', 'open');
    const closed = await createTeamspace(alice, 'Kapalı', 'closed');
    const priv = await createTeamspace(alice, 'Özel', 'private');
    expect(await members(open)).toEqual([{ user_id: alice.id, role: 'owner' }]);
    expect(await grantsOf(`t:${open}`)).toEqual([
      { principal: `tm:${open}`, level: 'full' },
      { principal: `to:${open}`, level: 'full' },
      { principal: 'w', level: 'view' },
    ]);
    for (const ts of [closed, priv]) expect((await grantsOf(`t:${ts}`)).find((g) => g.principal === 'w')).toEqual({ principal: 'w', level: 'none' });
    const rows = await env.DB.prepare('SELECT id, is_default FROM teamspaces WHERE id IN (?, ?, ?, ?)').bind(general, open, closed, priv).all();
    expect(rows.results.filter((r) => r.is_default === 1).map((r) => r.id)).toEqual([general]);
    // Guests cannot create teamspaces; names are required; access must be one of the three.
    expect((await send('POST', '/api/teamspaces', guest, { name: 'X', access: 'open' })).status).toBe(403);
    expect((await send('POST', '/api/teamspaces', alice, { name: '  ', access: 'open' })).status).toBe(400);
    expect((await send('POST', '/api/teamspaces', alice, { name: 'X', access: 'secret' })).status).toBe(400);
  });

  it('a private teamspace is missing from the list for non-members', async () => {
    const priv = await createTeamspace(alice, 'Gizli Proje', 'private');
    const closed = await createTeamspace(alice, 'Kapalı Proje', 'closed');
    expect((await list(alice)).map((t) => t.id)).toEqual(expect.arrayContaining([priv, closed, general]));
    for (const u of [bob, owner]) {
      const ids = (await list(u)).map((t) => t.id);
      expect(ids).not.toContain(priv);
      expect(ids).toContain(closed);
      expect(ids).toContain(general);
    }
    expect(await list(guest)).toEqual([]);
    // Every route treats it as missing for a non-member, the workspace owner included.
    for (const [m, p, b] of [
      ['PATCH', '', { name: 'Ele geçirildi' }],
      ['POST', '/join', {}],
      ['POST', '/archive', {}],
      ['POST', '/members', { user_id: bob.id, role: 'member' }],
    ] as const) {
      const res = await send(m, `/api/teamspaces/${priv}${p}`, owner, b);
      expect(res.status).toBe(404);
    }
    expect(await members(priv)).toEqual([{ user_id: alice.id, role: 'owner' }]);
  });

  it('join works for open and is refused (403) for closed', async () => {
    const open = await createTeamspace(alice, 'Açık Kulüp', 'open');
    const closed = await createTeamspace(alice, 'Kapalı Kulüp', 'closed');
    const page = await insertPage({ title: 'Kulüp sayfası', createdBy: alice.id, teamspace: open });
    expect(await levelOn(env.DB, bob, page)).toBe('view');

    const ok = await send('POST', `/api/teamspaces/${open}/join`, bob, {});
    expect(ok.status).toBe(200);
    expect(await members(open)).toContainEqual({ user_id: bob.id, role: 'member' });
    expect(await levelOn(env.DB, bob, page)).toBe('full');
    expect((await send('POST', `/api/teamspaces/${open}/join`, bob, {})).status).toBe(200);

    const no = await send('POST', `/api/teamspaces/${closed}/join`, bob, {});
    expect(no.status).toBe(403);
    expect(await no.json()).toEqual(FORBIDDEN);
    expect((await members(closed)).map((m) => m.user_id)).not.toContain(bob.id);
    // Guests cannot join an open teamspace either.
    expect((await send('POST', `/api/teamspaces/${open}/join`, guest, {})).status).toBe(404);
    expect((await members(open)).map((m) => m.user_id)).not.toContain(guest.id);

    // A teamspace owner adds members to a closed one; a plain member cannot.
    expect((await send('POST', `/api/teamspaces/${closed}/members`, bob, { user_id: bob.id, role: 'member' })).status).toBe(403);
    expect((await send('POST', `/api/teamspaces/${closed}/members`, alice, { user_id: guest.id, role: 'member' })).status).toBe(400);
    expect((await send('POST', `/api/teamspaces/${closed}/members`, alice, { user_id: bob.id, role: 'member' })).status).toBe(200);
    expect(await members(closed)).toContainEqual({ user_id: bob.id, role: 'member' });
    // The last owner can neither leave nor be demoted; a member can leave.
    expect((await send('DELETE', `/api/teamspaces/${closed}/members/${alice.id}`, alice)).status).toBe(409);
    expect((await send('POST', `/api/teamspaces/${closed}/members`, alice, { user_id: alice.id, role: 'member' })).status).toBe(409);
    expect((await send('DELETE', `/api/teamspaces/${closed}/members/${bob.id}`, bob)).status).toBe(200);
    expect((await members(closed)).map((m) => m.user_id)).not.toContain(bob.id);
  });

  it('a teamspace owner or the workspace owner changes settings and levels, a member cannot', async () => {
    const ts = await createTeamspace(alice, 'Ayarlar', 'open');
    const page = await insertPage({ title: 'Ayar sayfası', createdBy: alice.id, teamspace: ts });
    expect((await send('PATCH', `/api/teamspaces/${ts}`, bob, { name: 'Yok' })).status).toBe(403);

    const res = await send('PATCH', `/api/teamspaces/${ts}`, owner, { name: 'Ayarlar 2', description: 'Satır 1\nSatır 2', levels: { everyone: 'comment' } });
    expect(res.status).toBe(200);
    expect(await levelOn(env.DB, bob, page)).toBe('comment');

    // Closing it takes "everyone" down to no access, also on its pages with their own permissions.
    const custom = await insertPage({ title: 'Özel izinli', createdBy: alice.id, teamspace: ts });
    expect((await send('PUT', `/api/pages/${custom}/share`, alice, { principal: `u:${guest.id}`, level: 'view' })).status).toBe(200);
    expect(await levelOn(env.DB, bob, custom)).toBe('comment');
    expect((await send('PATCH', `/api/teamspaces/${ts}`, alice, { access: 'closed' })).status).toBe(200);
    expect(await levelOn(env.DB, bob, page)).toBe('none');
    expect(await levelOn(env.DB, bob, custom)).toBe('none');
    expect(await levelOn(env.DB, guest, custom)).toBe('view');
    // A closed or private teamspace cannot give "everyone" access.
    expect((await send('PATCH', `/api/teamspaces/${ts}`, alice, { levels: { everyone: 'view' } })).status).toBe(400);
    expect((await send('PATCH', `/api/teamspaces/${ts}`, alice, { levels: { members: 'edit' } })).status).toBe(200);
    // Teamspace owners always have full access.
    expect((await send('PATCH', `/api/teamspaces/${ts}`, alice, { levels: { owners: 'edit' } })).status).toBe(400);
    expect((await send('PATCH', `/api/teamspaces/${ts}`, alice, { levels: { owners: 'full' } })).status).toBe(200);
    expect(await levelOn(env.DB, alice, page)).toBe('full'); // still full as an owner
    const row = await env.DB.prepare('SELECT name, description, access FROM teamspaces WHERE id = ?').bind(ts).first();
    expect(row).toEqual({ name: 'Ayarlar 2', description: 'Satır 1\nSatır 2', access: 'closed' });
  });

  it('archiving hides its pages from members but keeps them', async () => {
    const ts = await createTeamspace(alice, 'Eski Proje', 'open');
    await send('POST', `/api/teamspaces/${ts}/join`, bob, {});
    const page = await insertPage({ title: 'Eski sayfa', createdBy: alice.id, teamspace: ts });
    expect((await share(bob, page)).status).toBe(200);
    // A plain member cannot archive.
    expect((await send('POST', `/api/teamspaces/${ts}/archive`, bob, {})).status).toBe(403);

    expect((await send('POST', `/api/teamspaces/${ts}/archive`, alice, {})).status).toBe(200);
    for (const u of [alice, bob, owner]) {
      expect(await levelOn(env.DB, u, page)).toBe('none');
      expect(await share(u, page)).toEqual({ status: 404, body: NOT_FOUND });
    }
    expect(await env.DB.prepare('SELECT title FROM pages WHERE id = ?').bind(page).first()).toEqual({ title: 'Eski sayfa' });
    expect((await list(alice)).find((t) => t.id === ts)?.archived_at).toEqual(expect.any(Number));
    // No members are added while it is archived.
    expect((await send('POST', `/api/teamspaces/${ts}/members`, alice, { user_id: owner.id, role: 'member' })).status).toBe(409);

    // The workspace owner may restore an open/closed teamspace.
    expect((await send('POST', `/api/teamspaces/${ts}/restore`, owner, {})).status).toBe(200);
    expect(await levelOn(env.DB, alice, page)).toBe('full');
    expect(await levelOn(env.DB, bob, page)).toBe('full');
  });

  it('GET /api/teamspaces/:id gives the settings screen its teamspace, members and default levels', async () => {
    const ts = await createTeamspace(alice, 'Ayrıntı', 'closed');
    expect((await send('POST', `/api/teamspaces/${ts}/members`, alice, { user_id: bob.id, role: 'member' })).status).toBe(200);
    expect((await send('PATCH', `/api/teamspaces/${ts}`, alice, { description: 'Ne yaptığımız', levels: { members: 'edit' } })).status).toBe(200);
    const res = await send('GET', `/api/teamspaces/${ts}`, bob);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      teamspace: Ts & { description: string | null; can_manage: boolean };
      members: { id: string; name: string; email: string; role: string }[];
      levels: Record<string, string>;
    };
    expect(body.teamspace).toMatchObject({ id: ts, name: 'Ayrıntı', description: 'Ne yaptığımız', access: 'closed', role: 'member', can_manage: false });
    expect(body.members).toEqual([
      { id: alice.id, name: 'Kişi alice@ts.test', email: 'alice@ts.test', role: 'owner' },
      { id: bob.id, name: 'Kişi bob@ts.test', email: 'bob@ts.test', role: 'member' },
    ]);
    expect(body.levels).toEqual({ owners: 'full', members: 'edit', everyone: 'none' });
    // Its owner and the workspace owner may manage it.
    for (const who of [alice, owner]) {
      const r = (await (await send('GET', `/api/teamspaces/${ts}`, who)).json()) as { teamspace: { can_manage: boolean } };
      expect(r.teamspace.can_manage).toBe(true);
    }
    // A private teamspace is missing for a non-member (the workspace owner too) and for guests; bad ids are 404.
    const priv = await createTeamspace(alice, 'Gizli Ayrıntı', 'private');
    for (const [who, id] of [[owner, priv], [guest, ts], [alice, 'not-a-uuid']] as const) {
      const r = await send('GET', `/api/teamspaces/${id}`, who);
      expect(r.status).toBe(404);
      expect(await r.json()).toEqual({ error: 'Teamspace bulunamadı.', code: 'teamspace_not_found' });
    }
  });

  it('a new member is added to the default teamspace', async () => {
    expect(await members(general)).toEqual(
      expect.arrayContaining([{ user_id: owner.id, role: 'owner' }, { user_id: alice.id, role: 'member' }, { user_id: bob.id, role: 'member' }]),
    );
    expect((await members(general)).map((m) => m.user_id)).not.toContain(guest.id);
    const res = await send('POST', '/auth/invite', owner, { email: 'carol@ts.test', role: 'membership_admin' });
    const carol = await joinWith(((await res.json()) as { url: string }).url, 'Carol');
    expect(await members(general)).toContainEqual({ user_id: carol.id, role: 'member' });
    expect((await list(carol)).find((t) => t.id === general)).toMatchObject({ is_default: 1, role: 'member' });
  });
});

describe('agents cannot manage teamspaces (R11/R12)', () => {
  it('an access token cannot create, change, archive or restore a teamspace or change its members; reading and joining still work', async () => {
    const ts = await createTeamspace(alice, 'Ajan denemesi', 'open');
    const token = await mintToken(alice);
    const as = { authorization: `Bearer ${token}` };
    const refused = { error: 'Teamspace’leri yönetmek için oturum açın; erişim anahtarı yetmez.', code: 'teamspace_session_required' };
    const attempts: [string, string, unknown?][] = [
      ['POST', '/api/teamspaces', { name: 'Ajanın', access: 'open' }],
      ['PATCH', `/api/teamspaces/${ts}`, { name: 'Değişti' }],
      ['POST', `/api/teamspaces/${ts}/members`, { user_id: bob.id, role: 'owner' }],
      ['DELETE', `/api/teamspaces/${ts}/members/${alice.id}`],
      ['POST', `/api/teamspaces/${ts}/archive`, {}],
      ['POST', `/api/teamspaces/${ts}/restore`, {}],
    ];
    for (const [method, path, body] of attempts) {
      const res = await send(method, path, null, body, as);
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(await res.json()).toEqual(refused);
    }
    expect(await members(ts)).toEqual([{ user_id: alice.id, role: 'owner' }]);
    expect((await send('GET', `/api/teamspaces/${ts}`, null, undefined, as)).status).toBe(200);
    const bobToken = await mintToken(bob);
    expect((await send('POST', `/api/teamspaces/${ts}/join`, null, {}, { authorization: `Bearer ${bobToken}` })).status).toBe(200);
  });
});
