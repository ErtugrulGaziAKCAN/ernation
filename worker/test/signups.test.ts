import { env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { b64url, bootstrapOwner, cookieOf, createTeamspace, insertPage, mintToken, newUser, send, type Who } from './helpers';

let owner: Who;
let admin: Who;
let member: Who;
let guest: Who;
let general: string;
let n = 0;
const creds = () => ({ key: b64url(crypto.getRandomValues(new Uint8Array(32))), salt: b64url(crypto.getRandomValues(new Uint8Array(16))) });

/** A pending sign-up: its Who (session cookie) and id. */
async function pending(email: string): Promise<Who> {
  const res = await send('POST', '/auth/signup', null, { email, name: 'Aday', ...creds() }, { 'CF-Connecting-IP': `203.0.113.${++n}` });
  expect(res.status).toBe(200);
  const u = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first<{ id: string }>();
  return { id: u!.id, role: 'guest', cookie: cookieOf(res) };
}
const setOpen = (v: string) => env.DB.prepare(`INSERT INTO meta (key, value) VALUES ('signup_open', ?1) ON CONFLICT (key) DO UPDATE SET value = ?1`).bind(v).run();
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

beforeAll(async () => {
  owner = await bootstrapOwner('owner@signups.test');
  admin = await newUser(owner, 'admin@signups.test', 'membership_admin');
  member = await newUser(owner, 'member@signups.test', 'member');
  guest = await newUser(owner, 'guest@signups.test', 'guest');
  general = await createTeamspace(owner, 'Genel', 'open'); // the first teamspace is the default
});

describe('/api/signups', () => {
  it('lists pending requests newest first for admins', async () => {
    await pending('a1@signups.test');
    await pending('a2@signups.test');
    const res = await send('GET', '/api/signups', admin);
    expect(res.status).toBe(200);
    const { signups } = (await res.json()) as { signups: { id: string; email: string; name: string; via: string; created_at: number }[] };
    const emails = signups.map((s) => s.email);
    expect(emails.indexOf('a2@signups.test')).toBeLessThan(emails.indexOf('a1@signups.test'));
    expect(signups[0]).toMatchObject({ name: 'Aday', via: 'password' });
    expect(typeof signups[0]!.created_at).toBe('number');
  });

  it('owner approves as member: same session works and lands in the default teamspace', async () => {
    const p = await pending('ok@signups.test');
    expect((await send('GET', '/api/tree', p)).status).toBe(403);
    const res = await send('POST', `/api/signups/${p.id}/approve`, owner, { role: 'member' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ user: { id: p.id, role: 'member' } });
    const tree = await send('GET', '/api/tree', p);
    expect(tree.status).toBe(200);
    const body = (await tree.json()) as { role: string; teamspaces: { id: string; role: string | null }[] };
    expect(body.role).toBe('member');
    expect(body.teamspaces.find((t) => t.id === general)?.role).toBe('member');
    const q = await pending('gst@signups.test');
    await send('POST', `/api/signups/${q.id}/approve`, owner, { role: 'guest' });
    expect(await env.DB.prepare('SELECT 1 FROM teamspace_members WHERE user_id = ?').bind(q.id).first()).toBeNull();
    // Approving twice finds nothing pending.
    expect((await send('POST', `/api/signups/${p.id}/approve`, owner, { role: 'member' })).status).toBe(404);
  });

  it('approve with two default teamspaces joins both (the changes() = 1 guard holds for a multi-row insert)', async () => {
    const second = await createTeamspace(owner, 'İkinci', 'open');
    await env.DB.prepare('UPDATE teamspaces SET is_default = 1 WHERE id = ?').bind(second).run();
    try {
      const p = await pending('two@signups.test');
      expect((await send('POST', `/api/signups/${p.id}/approve`, owner, { role: 'member' })).status).toBe(200);
      const rows = await env.DB.prepare('SELECT teamspace_id FROM teamspace_members WHERE user_id = ? ORDER BY teamspace_id').bind(p.id).all<{ teamspace_id: string }>();
      expect(rows.results.map((r) => r.teamspace_id)).toEqual([general, second].sort());
      // Both inserts ran: the change rows after them still saw the approval.
      const ch = await env.DB.prepare(`SELECT kind FROM changes WHERE acl_id = ? ORDER BY seq`).bind(`u:${p.id}`).all<{ kind: string }>();
      expect(ch.results.map((r) => r.kind)).toEqual(['acl']);
    } finally {
      await env.DB.prepare('UPDATE teamspaces SET is_default = 0 WHERE id = ?').bind(second).run();
    }
  });

  it('owner may approve as membership_admin; membership_admin cannot → 403 invite_role_owner_only', async () => {
    const p = await pending('adm@signups.test');
    const res = await send('POST', `/api/signups/${p.id}/approve`, admin, { role: 'membership_admin' });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe('invite_role_owner_only');
    expect((await send('POST', `/api/signups/${p.id}/approve`, owner, { role: 'membership_admin' })).status).toBe(200);
    const q = await pending('g@signups.test');
    expect((await send('POST', `/api/signups/${q.id}/approve`, admin, { role: 'guest' })).status).toBe(200);
  });

  it('reject deletes the account and its open session gets 401', async () => {
    const p = await pending('no@signups.test');
    expect((await send('GET', '/auth/me', p)).status).toBe(200);
    const res = await send('POST', `/api/signups/${p.id}/reject`, admin);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(await env.DB.prepare('SELECT 1 FROM users WHERE id = ?').bind(p.id).first()).toBeNull();
    expect((await send('GET', '/auth/me', p)).status).toBe(401);
    expect((await send('POST', `/api/signups/${p.id}/reject`, admin)).status).toBe(404);
  });

  it('a second approve is a 404 and does not re-add a member to a default teamspace they left', async () => {
    const p = await pending('left@signups.test');
    expect((await send('POST', `/api/signups/${p.id}/approve`, owner, { role: 'member' })).status).toBe(200);
    const q = (what: string) => env.DB.prepare(`SELECT 1 FROM teamspace_members WHERE teamspace_id = ? AND user_id = ?`).bind(general, p.id).first().then((r) => [what, r !== null]);
    expect(await q('joined')).toEqual(['joined', true]);
    await env.DB.prepare('DELETE FROM teamspace_members WHERE teamspace_id = ? AND user_id = ?').bind(general, p.id).run();
    expect((await send('POST', `/api/signups/${p.id}/approve`, owner, { role: 'member' })).status).toBe(404);
    expect(await q('after')).toEqual(['after', false]);
  });

  it('a pending target is refused by PATCH /api/users/:id and teamspace member add → 409 account_pending_approval', async () => {
    const p = await pending('pt@signups.test');
    const r1 = await send('PATCH', `/api/users/${p.id}`, owner, { role: 'member' });
    expect(r1.status).toBe(409);
    expect(((await r1.json()) as { code: string }).code).toBe('account_pending_approval');
    const r2 = await send('POST', `/api/teamspaces/${general}/members`, owner, { user_id: p.id, role: 'member' });
    expect(r2.status).toBe(409);
    expect(((await r2.json()) as { code: string }).code).toBe('account_pending_approval');
    expect(await env.DB.prepare('SELECT status, role FROM users WHERE id = ?').bind(p.id).first()).toEqual({ status: 'pending', role: 'guest' });
  });

  it('reject and approve leave active accounts alone', async () => {
    expect((await send('POST', `/api/signups/${member.id}/reject`, owner)).status).toBe(404);
    expect((await send('POST', `/api/signups/${member.id}/approve`, owner, { role: 'guest' })).status).toBe(404);
    expect(await env.DB.prepare('SELECT role FROM users WHERE id = ?').bind(member.id).first()).toEqual({ role: 'member' });
  });

  it('agents cannot list/approve/reject → 403 invite_session_required', async () => {
    const p = await pending('ag@signups.test');
    const h = bearer(await mintToken(owner));
    for (const [m, path, body] of [
      ['GET', '/api/signups', undefined],
      ['POST', `/api/signups/${p.id}/approve`, { role: 'member' }],
      ['POST', `/api/signups/${p.id}/reject`, undefined],
    ] as const) {
      const res = await send(m, path, null, body, h);
      expect(res.status).toBe(403);
      expect(((await res.json()) as { code: string }).code).toBe('invite_session_required');
    }
    expect(await env.DB.prepare('SELECT status FROM users WHERE id = ?').bind(p.id).first()).toEqual({ status: 'pending' });
  });

  it('members and guests get 403 forbidden', async () => {
    const p = await pending('mg@signups.test');
    for (const who of [member, guest]) {
      for (const [m, path, body] of [
        ['GET', '/api/signups', undefined],
        ['POST', `/api/signups/${p.id}/approve`, { role: 'guest' }],
        ['POST', `/api/signups/${p.id}/reject`, undefined],
      ] as const) {
        const res = await send(m, path, who, body);
        expect(res.status).toBe(403);
        expect(((await res.json()) as { code: string }).code).toBe('forbidden');
      }
    }
  });

  it('pending users are not in /api/users or /api/users/manage', async () => {
    await pending('hid@signups.test');
    for (const path of ['/api/users', '/api/users/manage']) {
      const res = await send('GET', path, owner);
      const { users } = (await res.json()) as { users: { email: string }[] };
      expect(users.some((u) => u.email === 'hid@signups.test')).toBe(false);
      expect(users.some((u) => u.email === 'member@signups.test')).toBe(true);
    }
  });

  it('a pending email cannot be shared with, invited or reset → 409 account_pending_approval', async () => {
    await pending('pe@signups.test');
    const pageId = await insertPage({ title: 'Paylaş', createdBy: owner.id, privateOf: owner.id });
    const checks = [
      await send('PUT', `/api/pages/${pageId}/share`, owner, { principal: 'pe@signups.test', level: 'view' }),
      await send('POST', '/auth/invite', owner, { email: 'pe@signups.test', role: 'member' }),
      await send('POST', '/auth/reset', owner, { email: 'pe@signups.test' }),
    ];
    for (const res of checks) {
      expect(res.status).toBe(409);
      expect(((await res.json()) as { code: string }).code).toBe('account_pending_approval');
    }
  });

  it('owner closes sign-up via PATCH /api/workspace {signup_open:false}', async () => {
    const tree = async (who: Who) => ((await (await send('GET', '/api/tree', who)).json()) as { workspace: { signup_open: boolean } }).workspace;
    expect((await tree(owner)).signup_open).toBe(true);
    expect((await send('PATCH', '/api/workspace', admin, { signup_open: false })).status).toBe(403);
    expect((await tree(owner)).signup_open).toBe(true);
    expect((await send('PATCH', '/api/workspace', owner, { signup_open: 'no' })).status).toBe(400);
    const res = await send('PATCH', '/api/workspace', owner, { signup_open: false });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { workspace: { signup_open: boolean } }).workspace.signup_open).toBe(false);
    expect((await tree(owner)).signup_open).toBe(false);
    expect((await tree(member)).signup_open).toBe(false);
    const closed = await send('POST', '/auth/signup', null, { email: 'late@signups.test', name: 'Geç', ...creds() }, { 'CF-Connecting-IP': '203.0.113.250' });
    expect(closed.status).toBe(403);
    // An agent cannot change it.
    const agent = await send('PATCH', '/api/workspace', null, { signup_open: true }, bearer(await mintToken(owner)));
    expect(agent.status).toBe(403);
    expect(((await agent.json()) as { code: string }).code).toBe('workspace_session_required');
    expect((await send('PATCH', '/api/workspace', owner, { signup_open: true })).status).toBe(200);
    expect((await tree(guest)).signup_open).toBe(true);
    await setOpen('1');
  });

  it('tree shows pending_signups to admins only', async () => {
    const count = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM users WHERE status = 'pending'`).first<{ n: number }>())!.n;
    expect(count).toBeGreaterThan(0);
    const ws = async (who: Who) => ((await (await send('GET', '/api/tree', who)).json()) as { workspace: { pending_signups: number | null } }).workspace;
    expect((await ws(owner)).pending_signups).toBe(count);
    expect((await ws(admin)).pending_signups).toBe(count);
    expect((await ws(member)).pending_signups).toBeNull();
    expect((await ws(guest)).pending_signups).toBeNull();
  });
});
