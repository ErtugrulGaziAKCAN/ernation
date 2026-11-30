import { env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { b64url, bootstrapOwner, cookieOf, createTeamspace, insertPage, joinWith, mintToken, newUser, send, share, tokenOf, type Who } from './helpers';

// GET /api/users (Task 12, read-only; Task 13 extends it): the people the
// share menu and the teamspace member list suggest.

type U = { id: string; name: string; email: string; role: string };

let owner: Who;
let alice: Who;
let bob: Who;
let gone: Who;
let guest: Who;
let loner: Who;
let carol: Who;
let trashable = '';
let ts = '';

const users = async (who: Who) => {
  const res = await send('GET', '/api/users', who);
  expect(res.status).toBe(200);
  return ((await res.json()) as { users: U[] }).users;
};
const put = (who: Who, page: string, principal: string, level: string) => send('PUT', `/api/pages/${page}/share`, who, { principal, level });

beforeAll(async () => {
  owner = await bootstrapOwner('owner@users.test');
  alice = await newUser(owner, 'alice@users.test', 'member');
  bob = await newUser(owner, 'bob@users.test', 'member');
  gone = await newUser(owner, 'gone@users.test', 'member');
  await env.DB.prepare('UPDATE users SET disabled_at = ? WHERE id = ?').bind(Date.now(), gone.id).run();
  ts = await createTeamspace(alice, 'Ürün', 'open');
  // A guest invited to one of alice's pages, and a guest nobody shared anything with.
  const page = await insertPage({ title: 'Misafir sayfası', createdBy: alice.id, teamspace: ts });
  expect((await put(alice, page, `u:${bob.id}`, 'view')).status).toBe(200);
  const res = await put(alice, page, 'misafir@users.test', 'comment');
  guest = await joinWith(((await res.json()) as { url: string }).url, 'Misafir');
  loner = await newUser(owner, 'loner@users.test', 'guest');
  // A second page shares the guest with carol; it is trashed in the test below.
  carol = await newUser(owner, 'carol@users.test', 'member');
  trashable = await insertPage({ title: 'Çöpe gidecek', createdBy: alice.id, teamspace: ts });
  expect((await put(alice, trashable, `u:${carol.id}`, 'view')).status).toBe(200);
  expect((await put(alice, trashable, `u:${guest.id}`, 'view')).status).toBe(200);
});

describe('GET /api/users', () => {
  it('needs a signed-in caller', async () => {
    expect((await send('GET', '/api/users')).status).toBe(401);
  });

  it('a member or the owner sees every active user with id, name, email and role', async () => {
    for (const who of [owner, alice]) {
      const list = await users(who);
      expect(list.map((u) => u.email).sort()).toEqual(
        ['alice@users.test', 'bob@users.test', 'carol@users.test', 'loner@users.test', 'misafir@users.test', 'owner@users.test'].sort(),
      );
      expect(list.find((u) => u.id === alice.id)).toEqual({ id: alice.id, name: 'Kişi alice@users.test', email: 'alice@users.test', role: 'member', avatar: null });
      expect(list.find((u) => u.id === guest.id)?.role).toBe('guest');
      // A disabled account is not suggested.
      expect(list.some((u) => u.id === gone.id)).toBe(false);
    }
  });

  it('a guest sees only the people on the grants of live pages shared with them', async () => {
    // The pages' person grants are bob, carol and the guest; alice reaches them through the teamspace groups, which are not people.
    expect((await users(guest)).map((u) => u.email).sort()).toEqual(['bob@users.test', 'carol@users.test', 'misafir@users.test']);
    // Once the page they share is in the trash, carol is no longer suggested to the guest (R19).
    expect((await send('DELETE', `/api/pages/${trashable}`, alice)).status).toBe(200);
    expect((await users(guest)).map((u) => u.email).sort()).toEqual(['bob@users.test', 'misafir@users.test']);
    // A guest with no shared page sees only themselves.
    expect((await users(loner)).map((u) => u.id)).toEqual([loner.id]);
  });
});

// Task 13: people settings. PATCH /api/users/:id (roles, disabling, own
// profile and preferences), pending invites (GET/DELETE /api/invites),
// POST /auth/logout-all and POST /auth/password.

type Me = { id: string; email: string; name: string; role: string; avatar: string | null; prefs: Record<string, unknown>; has_password: boolean; has_google: boolean };

const keyOf = (seed: string) => b64url(new TextEncoder().encode(seed.padEnd(32, '.').slice(0, 32)));
const freshSalt = () => b64url(crypto.getRandomValues(new Uint8Array(16)));
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
const patch = (who: Who | null, id: string, body: unknown, headers: Record<string, string> = {}) => send('PATCH', `/api/users/${id}`, who, body, headers);
const me = async (who: Who) => ((await (await send('GET', '/auth/me', who)).json()) as { user: Me }).user;
const status = async (who: Who | null, path: string) => (await send('GET', path, who)).status;
const loginCookie = async (email: string, key: string) => {
  const res = await send('POST', '/auth/login', null, { email, key });
  expect(res.status).toBe(200);
  return { cookie: cookieOf(res) };
};
async function inviteUrlFor(by: Who, email: string, role: string) {
  const res = await send('POST', '/auth/invite', by, { email, role });
  expect(res.status).toBe(200);
  return ((await res.json()) as { url: string }).url;
}
/** Join with a known key so the account can sign in again. */
async function joinKnown(url: string, name: string, key: string): Promise<Who> {
  const res = await send('POST', '/auth/join', null, { token: tokenOf(url), name, key, salt: freshSalt() });
  expect(res.status).toBe(200);
  const { user } = (await res.json()) as { user: { id: string; role: Who['role'] } };
  return { id: user.id, role: user.role, cookie: cookieOf(res) };
}
const seqNow = async () => Number((await env.DB.prepare("SELECT value FROM meta WHERE key = 'seq'").first<{ value: string }>())!.value);
const aclRowsFor = async (who: Who, since: number) =>
  ((await (await send('GET', `/api/changes?since=${since}`, who)).json()) as { changes: { kind: string }[] }).changes.filter((c) => c.kind === 'acl');

describe('PATCH /api/users/:id', () => {
  let dana: Who;
  let admin: Who;
  let erin: Who;
  let open = '';
  let openPage = '';
  let closedPage = '';
  let closed = '';

  beforeAll(async () => {
    dana = await newUser(owner, 'dana@users.test', 'member');
    admin = await newUser(owner, 'admin@users.test', 'membership_admin');
    erin = await newUser(owner, 'erin@users.test', 'member');
    // dana sees `open` through "everyone" (w) and `closed` as a member (tm:).
    open = await createTeamspace(alice, 'Açık Alan', 'open');
    openPage = await insertPage({ title: 'Açık sayfa', createdBy: alice.id, teamspace: open });
    closed = await createTeamspace(alice, 'Kapalı Alan', 'closed');
    expect((await send('POST', `/api/teamspaces/${closed}/members`, alice, { user_id: dana.id, role: 'member' })).status).toBe(200);
    closedPage = await insertPage({ title: 'Kapalı sayfa', createdBy: alice.id, teamspace: closed });
  });

  it('owner turns a member into a guest: teamspace and everyone (w) access end on the next request; memberships stay; back to member restores access', async () => {
    expect(await status(dana, `/api/teamspaces/${closed}`)).toBe(200);
    expect((await share(dana, openPage)).status).toBe(200);
    expect((await share(dana, closedPage)).status).toBe(200);
    const since = await seqNow();

    const res = await patch(owner, dana.id, { role: 'guest' });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { user: { role: string } }).user.role).toBe('guest');

    expect((await me(dana)).role).toBe('guest');
    expect((await share(dana, openPage)).status).toBe(404);
    expect((await share(dana, closedPage)).status).toBe(404);
    expect(await status(dana, `/api/teamspaces/${closed}`)).toBe(404);
    const tree = (await (await send('GET', '/api/tree', dana)).json()) as { teamspaces: unknown[]; pages: { id: string }[]; role: string };
    expect(tree.teamspaces).toEqual([]);
    expect(tree.pages.some((p) => p.id === openPage || p.id === closedPage)).toBe(false);
    expect(tree.role).toBe('guest');
    // An `acl` row under u:<dana> tells their open client to refetch.
    expect((await aclRowsFor(dana, since)).length).toBeGreaterThan(0);
    // The membership is kept (inert while a guest).
    const kept = await env.DB.prepare('SELECT role FROM teamspace_members WHERE teamspace_id = ? AND user_id = ?').bind(closed, dana.id).first();
    expect(kept).toEqual({ role: 'member' });

    const back = await patch(owner, dana.id, { role: 'member' });
    expect(back.status).toBe(200);
    expect((await share(dana, closedPage)).status).toBe(200);
    expect((await share(dana, openPage)).status).toBe(200);
    expect(await status(dana, `/api/teamspaces/${closed}`)).toBe(200);
  });

  it('a guest promoted to member joins the default teamspaces', async () => {
    const def = await env.DB.prepare('SELECT id FROM teamspaces WHERE is_default = 1').first<{ id: string }>();
    expect(def).not.toBeNull();
    expect((await patch(owner, loner.id, { role: 'member' })).status).toBe(200);
    const row = await env.DB.prepare('SELECT role FROM teamspace_members WHERE teamspace_id = ? AND user_id = ?').bind(def!.id, loner.id).first();
    expect(row).toEqual({ role: 'member' });
    expect((await patch(owner, loner.id, { role: 'guest' })).status).toBe(200);
  });

  it('disabling a user ends their sessions and access tokens in the same write; they leave /api/users', async () => {
    const token = await mintToken(erin);
    expect((await send('GET', '/auth/me', null, undefined, bearer(token))).status).toBe(200);
    const res = await patch(owner, erin.id, { disabled: true });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { user: { disabled: boolean } }).user.disabled).toBe(true);
    expect(await status(erin, '/auth/me')).toBe(401);
    expect((await send('GET', '/auth/me', null, undefined, bearer(token))).status).toBe(401);
    const left = await env.DB.batch([
      env.DB.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?').bind(erin.id),
      env.DB.prepare('SELECT COUNT(*) AS n FROM api_tokens WHERE user_id = ? AND revoked_at IS NULL').bind(erin.id),
    ]);
    expect(left.map((r) => (r.results[0] as { n: number }).n)).toEqual([0, 0]);
    expect((await users(owner)).some((u) => u.id === erin.id)).toBe(false);
    // Turning the account back on does not bring the old session back.
    expect((await patch(owner, erin.id, { disabled: false })).status).toBe(200);
    expect(await status(erin, '/auth/me')).toBe(401);
    expect((await users(owner)).some((u) => u.id === erin.id)).toBe(true);
  });

  it('the last owner cannot be demoted; nobody disables themselves', async () => {
    const res = await patch(owner, owner.id, { role: 'member' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Çalışma alanının son sahibi rolünü bırakamaz.', code: 'last_owner' });
    expect((await patch(owner, owner.id, { disabled: true })).status).toBe(400);
    // With a second owner the first may step down, and the second is then the last.
    const gail = await newUser(owner, 'gail@users.test', 'member');
    expect((await patch(owner, gail.id, { role: 'owner' })).status).toBe(200);
    expect((await patch(owner, owner.id, { role: 'member' })).status).toBe(200);
    expect((await patch(gail, gail.id, { role: 'member' })).status).toBe(409);
    expect((await patch(gail, gail.id, { disabled: true })).status).toBe(400);
    expect((await patch(gail, owner.id, { role: 'owner' })).status).toBe(200);
    expect((await patch(owner, gail.id, { role: 'member' })).status).toBe(200);
  });

  it('a membership admin switches member and guest and disables non-owners, nothing more (403)', async () => {
    expect((await patch(admin, dana.id, { role: 'owner' })).status).toBe(403);
    expect((await patch(admin, dana.id, { role: 'membership_admin' })).status).toBe(403);
    expect((await patch(admin, owner.id, { role: 'member' })).status).toBe(403);
    expect((await patch(admin, owner.id, { disabled: true })).status).toBe(403);
    expect((await patch(admin, dana.id, { role: 'guest' })).status).toBe(200);
    expect((await patch(admin, dana.id, { role: 'member' })).status).toBe(200);
    expect((await patch(admin, bob.id, { disabled: true })).status).toBe(200);
    expect((await patch(admin, bob.id, { disabled: false })).status).toBe(200);
  });

  it('members, guests and access tokens cannot manage people; bad input is refused', async () => {
    expect((await patch(alice, dana.id, { role: 'guest' })).status).toBe(403);
    expect((await patch(guest, dana.id, { disabled: true })).status).toBe(403);
    // R12: a session is required even for the owner.
    const token = await mintToken(owner);
    expect((await patch(null, dana.id, { role: 'guest' }, bearer(token))).status).toBe(403);
    expect((await patch(null, owner.id, { name: 'Ajan' }, bearer(token))).status).toBe(403);
    expect((await patch(owner, dana.id, { role: 'admin' })).status).toBe(400);
    expect((await patch(owner, dana.id, { disabled: 'yes' })).status).toBe(400);
    expect((await patch(owner, crypto.randomUUID(), { role: 'guest' })).status).toBe(404);
    expect((await patch(owner, 'not-an-id', { role: 'guest' })).status).toBe(404);
    expect((await patch(owner, dana.id, {})).status).toBe(400);
    // Another person's name, avatar or preferences are theirs.
    expect((await patch(owner, dana.id, { name: 'Başka' })).status).toBe(403);
  });

  it('everyone edits their own name, avatar and preferences; /auth/me returns them', async () => {
    const before = await me(dana);
    expect(before).toMatchObject({ avatar: null, prefs: {}, has_password: true });
    const res = await patch(dana, dana.id, { name: '  Dana Yıldız  ', avatar: '🦊', prefs: { theme: 'dark', week_start: 'monday', time_zone: 'Europe/Istanbul', lang: 'en' } });
    expect(res.status).toBe(200);
    expect(await me(dana)).toMatchObject({ name: 'Dana Yıldız', avatar: '🦊', prefs: { theme: 'dark', week_start: 'monday', time_zone: 'Europe/Istanbul', lang: 'en' } });
    // Preferences merge; null takes a key away (time zone back to automatic).
    expect((await patch(dana, dana.id, { prefs: { theme: 'system', time_zone: null, lang: 'tr' } })).status).toBe(200);
    expect((await me(dana)).prefs).toEqual({ theme: 'system', week_start: 'monday', lang: 'tr' });
    expect((await patch(dana, dana.id, { avatar: null })).status).toBe(200);
    expect((await me(dana)).avatar).toBeNull();
    expect((await users(alice)).find((u) => u.id === dana.id)?.name).toBe('Dana Yıldız');
    // Guests edit their own profile too.
    expect((await patch(guest, guest.id, { prefs: { theme: 'light' } })).status).toBe(200);

    for (const bad of [
      { name: '   ' },
      { avatar: 'abc' },
      { avatar: '🦊'.repeat(20) },
      { prefs: { theme: 'blue' } },
      { prefs: { week_start: 'friday' } },
      { prefs: { time_zone: 'Mars/Olympus' } },
      { prefs: { colour: 'red' } },
      { prefs: { lang: 'de' } },
      { prefs: { lang: 'EN' } },
      { prefs: { lang: 1 } },
      { prefs: 'dark' },
    ]) {
      const res = await patch(dana, dana.id, bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
      if ('prefs' in bad) expect(((await res.json()) as { code: string }).code, JSON.stringify(bad)).toBe('time_zone' in Object(bad.prefs) ? 'invalid_time_zone' : 'invalid_prefs');
    }
    expect((await patch(dana, dana.id, { prefs: { time_zone: 'x'.repeat(1100) } })).status).toBe(413);
  });
});

describe('pending invites', () => {
  type Inv = { id: string; email: string; role: string; page_id: string | null; page_title: string | null; level: string | null; created_by: string | null; expires_at: number };
  const list = async (who: Who) => {
    const res = await send('GET', '/api/invites', who);
    expect(res.status).toBe(200);
    return ((await res.json()) as { invites: Inv[] }).invites;
  };
  let admin2: Who;
  let shared = '';
  let secret = '';

  beforeAll(async () => {
    admin2 = await newUser(owner, 'admin2@users.test', 'membership_admin');
    await inviteUrlFor(owner, 'yeni@users.test', 'member');
    await inviteUrlFor(owner, 'patron@users.test', 'owner');
    // alice invites a guest to a teamspace page, and a guest to her own private page (invisible to the owner).
    shared = await insertPage({ title: 'Ortak plan', createdBy: alice.id, teamspace: ts });
    expect((await put(alice, shared, 'konuk@users.test', 'view')).status).toBe(200);
    secret = await insertPage({ title: 'Alice gizli', createdBy: alice.id, privateOf: alice.id });
    expect((await put(alice, secret, 'gizli@users.test', 'comment')).status).toBe(200);
    // Not pending: a used invite, an expired one and a reset link for an existing account.
    await inviteUrlFor(owner, 'eski@users.test', 'member');
    await env.DB.prepare("UPDATE invites SET expires_at = 1 WHERE email = 'eski@users.test'").run();
    expect((await send('POST', '/auth/reset', owner, { email: 'bob@users.test' })).status).toBe(200);
  });

  it('owner and membership admins list unused, unexpired invites with the inviter, page title only when they can see it', async () => {
    for (const who of [owner, admin2]) {
      const invites = await list(who);
      expect(invites.map((i) => i.email).sort()).toEqual(['gizli@users.test', 'konuk@users.test', 'patron@users.test', 'yeni@users.test']);
      const yeni = invites.find((i) => i.email === 'yeni@users.test')!;
      expect(yeni).toMatchObject({ role: 'member', page_id: null, page_title: null, created_by: 'Sahip' });
      expect(yeni.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(yeni.expires_at).toBeGreaterThan(Date.now());
      expect(invites.find((i) => i.email === 'konuk@users.test')).toMatchObject({ role: 'guest', page_id: shared, page_title: 'Ortak plan', level: 'view', created_by: 'Kişi alice@users.test' });
      // alice's private page stays hidden: no id, no title.
      expect(invites.find((i) => i.email === 'gizli@users.test')).toMatchObject({ role: 'guest', page_id: null, page_title: null });
      expect(JSON.stringify(invites)).not.toContain(secret);
    }
    expect((await send('GET', '/api/invites', alice)).status).toBe(403);
    expect((await send('GET', '/api/invites', guest)).status).toBe(403);
  });

  it('revoking an invite makes its link stop working; the share menu lists pending ids and a page`s full user may revoke its guest invite', async () => {
    const url = await inviteUrlFor(owner, 'iptal@users.test', 'member');
    const target = (await list(owner)).find((i) => i.email === 'iptal@users.test')!;
    // A membership admin may not revoke an owner invite, nor may a token.
    const patron = (await list(owner)).find((i) => i.email === 'patron@users.test')!;
    expect((await send('DELETE', `/api/invites/${patron.id}`, admin2)).status).toBe(403);
    const token = await mintToken(owner);
    expect((await send('DELETE', `/api/invites/${target.id}`, null, undefined, bearer(token))).status).toBe(403);
    expect((await send('DELETE', `/api/invites/${target.id}`, alice)).status).toBe(404);

    expect((await send('DELETE', `/api/invites/${target.id}`, owner)).status).toBe(200);
    expect((await list(owner)).some((i) => i.email === 'iptal@users.test')).toBe(false);
    const join = await send('POST', '/auth/join', null, { token: tokenOf(url), name: 'Geç', key: keyOf('x'), salt: freshSalt() });
    expect(join.status).toBe(404);
    expect((await send('DELETE', `/api/invites/${target.id}`, owner)).status).toBe(404);

    // The share menu's pending rows carry ids; alice (full on the page) revokes her guest invite.
    const menu = await share(alice, shared);
    const pending = menu.body.pending as { id: string; email: string; level: string }[];
    expect(pending).toEqual([{ id: expect.stringMatching(/^[0-9a-f-]{36}$/), email: 'konuk@users.test', level: 'view' }]);
    expect((await send('DELETE', `/api/invites/${pending[0]!.id}`, guest)).status).toBe(404);
    expect((await send('DELETE', `/api/invites/${pending[0]!.id}`, alice)).status).toBe(200);
    expect((await share(alice, shared)).body.pending).toEqual([]);
  });
});

describe('POST /auth/logout-all and POST /auth/password', () => {
  let fay: Who;
  const email = 'fay@users.test';

  beforeAll(async () => {
    fay = await joinKnown(await inviteUrlFor(owner, email, 'member'), 'Fay', keyOf('eski'));
  });

  it('logout-all ends every session of the caller (this one too) but keeps access tokens; a token cannot call it', async () => {
    const second = await loginCookie(email, keyOf('eski'));
    const token = await mintToken(fay);
    expect((await send('POST', '/auth/logout-all', null, {}, bearer(token))).status).toBe(403);
    const res = await send('POST', '/auth/logout-all', fay, {});
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toContain('Max-Age=0');
    expect((await send('GET', '/auth/me', fay)).status).toBe(401);
    expect((await send('GET', '/auth/me', second as Who)).status).toBe(401);
    expect((await send('GET', '/auth/me', null, undefined, bearer(token))).status).toBe(200);
    fay = { ...fay, ...(await loginCookie(email, keyOf('eski'))) };
  });

  it('changing the password needs the current key, sets a new salt and ends the other sessions', async () => {
    const other = await loginCookie(email, keyOf('eski'));
    const salt = freshSalt();
    const wrong = await send('POST', '/auth/password', fay, { current_key: keyOf('yanlis'), key: keyOf('yeni'), salt });
    expect(wrong.status).toBe(403);
    expect((await send('POST', '/auth/password', fay, { key: keyOf('yeni'), salt })).status).toBe(400);
    const token = await mintToken(fay);
    expect((await send('POST', '/auth/password', null, { current_key: keyOf('eski'), key: keyOf('yeni'), salt }, bearer(token))).status).toBe(403);

    const ok = await send('POST', '/auth/password', fay, { current_key: keyOf('eski'), key: keyOf('yeni'), salt });
    expect(ok.status).toBe(200);
    expect((await send('GET', '/auth/me', fay)).status).toBe(200);
    expect((await send('GET', '/auth/me', other as Who)).status).toBe(401);
    expect(((await (await send('GET', `/auth/salt?email=${email}`)).json()) as { salt: string }).salt).toBe(salt);
    expect((await send('POST', '/auth/login', null, { email, key: keyOf('eski') })).status).toBe(401);
    expect((await send('POST', '/auth/login', null, { email, key: keyOf('yeni') })).status).toBe(200);
  });

  it('an account without a password (Google only) sets one without a current key', async () => {
    await env.DB.prepare('UPDATE users SET pw_hash = NULL, pw_salt = NULL WHERE id = ?').bind(fay.id).run();
    expect((await me(fay)).has_password).toBe(false);
    const salt = freshSalt();
    expect((await send('POST', '/auth/password', fay, { key: keyOf('ilk'), salt })).status).toBe(200);
    expect((await me(fay)).has_password).toBe(true);
    expect((await send('POST', '/auth/login', null, { email, key: keyOf('ilk') })).status).toBe(200);
  });
});

describe('GET /api/users/manage', () => {
  type Row = { id: string; email: string; role: string; disabled: boolean; pages: { id: string; title: string; level: string }[] };
  it('owner and membership admins see disabled accounts and the pages shared with each guest that they can see too', async () => {
    const hidden = await insertPage({ title: 'Alice özel', createdBy: alice.id, privateOf: alice.id });
    expect((await put(alice, hidden, `u:${guest.id}`, 'view')).status).toBe(200);
    const res = await send('GET', '/api/users/manage', owner);
    expect(res.status).toBe(200);
    const rows = ((await res.json()) as { users: Row[] }).users;
    expect(rows.find((u) => u.id === gone.id)?.disabled).toBe(true);
    const g = rows.find((u) => u.id === guest.id)!;
    // The teamspace page shared with the guest is listed; alice's private page is not (the owner cannot see it).
    expect(g.pages.map((p) => p.title)).toEqual(['Misafir sayfası']);
    expect(g.pages[0]!.level).toBe('comment');
    expect(JSON.stringify(rows)).not.toContain(hidden);
    expect(rows.find((u) => u.id === alice.id)?.pages).toEqual([]);
    expect((await send('GET', '/api/users/manage', alice)).status).toBe(403);
    expect((await send('GET', '/api/users/manage', guest)).status).toBe(403);
  });
});

// Fix round 1 (R20 and review findings).

describe('fix round 1: races, avatar, prefs size, password hardening', () => {
  it('two owners stepping down at once: one 200, one 409, one active owner left', async () => {
    const a = await newUser(owner, 'race-a@users.test', 'member');
    const b = await newUser(owner, 'race-b@users.test', 'member');
    expect((await patch(owner, a.id, { role: 'owner' })).status).toBe(200);
    expect((await patch(owner, b.id, { role: 'owner' })).status).toBe(200);
    // The workspace owner leaves the owners, so a and b are the only two.
    expect((await patch(owner, owner.id, { role: 'member' })).status).toBe(200);
    const statuses = (await Promise.all([patch(a, a.id, { role: 'member' }), patch(b, b.id, { role: 'member' })])).map((r) => r.status).sort();
    expect(statuses).toEqual([200, 409]);
    const owners = await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'owner' AND disabled_at IS NULL").first<{ n: number }>();
    expect(owners?.n).toBe(1);
    // Put the workspace owner back for the tests below.
    const left = (await env.DB.prepare("SELECT id FROM users WHERE role = 'owner' AND disabled_at IS NULL").first<{ id: string }>())!.id;
    const by = left === a.id ? a : b;
    expect((await patch(by, owner.id, { role: 'owner' })).status).toBe(200);
  });

  it('an avatar is exactly one emoji (one grapheme)', async () => {
    for (const ok of ['👨‍👩‍👧', '🇹🇷', '👍🏽', '❤️']) expect((await patch(carol, carol.id, { avatar: ok })).status, ok).toBe(200);
    for (const bad of ['🦊🦊', '🇹🇷🇹🇷', '1', '#']) expect((await patch(carol, carol.id, { avatar: bad })).status, bad).toBe(400);
  });

  it('stored preferences that would grow past 1 KB are refused with 413', async () => {
    await env.DB.prepare('UPDATE users SET prefs = ? WHERE id = ?').bind(JSON.stringify({ legacy: 'x'.repeat(1000) }), carol.id).run();
    expect((await patch(carol, carol.id, { prefs: { theme: 'dark', time_zone: 'America/Argentina/Buenos_Aires' } })).status).toBe(413);
    await env.DB.prepare("UPDATE users SET prefs = '{}' WHERE id = ?").bind(carol.id).run();
  });
});

describe('password hardening and removal', () => {
  let hal: Who;
  const email = 'hal@users.test';

  beforeAll(async () => {
    hal = await joinKnown(await inviteUrlFor(owner, email, 'member'), 'Hal', keyOf('ilk'));
  });

  it('a "new" salt equal to the stored one is refused (400)', async () => {
    const stored = ((await (await send('GET', `/auth/salt?email=${email}`)).json()) as { salt: string }).salt;
    expect((await send('POST', '/auth/password', hal, { current_key: keyOf('ilk'), key: keyOf('ikinci'), salt: stored })).status).toBe(400);
  });

  it('wrong current keys on a password change hit the sign-in lockout (429 + Retry-After)', async () => {
    const salt = freshSalt();
    for (let i = 0; i < 5; i++) {
      expect((await send('POST', '/auth/password', hal, { current_key: keyOf(`yanlis${i}`), key: keyOf('ikinci'), salt })).status).toBe(403);
    }
    const locked = await send('POST', '/auth/password', hal, { current_key: keyOf('yanlis9'), key: keyOf('ikinci'), salt });
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get('retry-after'))).toBeGreaterThan(0);
    await env.DB.prepare('DELETE FROM login_attempts WHERE email = ?').bind(email).run();
  });

  it('removing the password is refused without a linked Google account (409)', async () => {
    expect((await me(hal)).has_google).toBe(false);
    const res = await send('POST', '/auth/password/remove', hal, { current_key: keyOf('ilk') });
    expect(res.status).toBe(409);
    expect((await me(hal)).has_password).toBe(true);
  });

  it('with Google linked, the current key removes the password and ends the other sessions; a token cannot', async () => {
    await env.DB.prepare('UPDATE users SET google_sub = ? WHERE id = ?').bind('google-sub-hal', hal.id).run();
    const other = await loginCookie(email, keyOf('ilk'));
    const token = await mintToken(hal);
    expect((await send('POST', '/auth/password/remove', null, { current_key: keyOf('ilk') }, bearer(token))).status).toBe(403);
    expect((await send('POST', '/auth/password/remove', hal, {})).status).toBe(400);
    expect((await send('POST', '/auth/password/remove', hal, { current_key: keyOf('yanlis') })).status).toBe(403);
    const ok = await send('POST', '/auth/password/remove', hal, { current_key: keyOf('ilk') });
    expect(ok.status).toBe(200);
    expect(await me(hal)).toMatchObject({ has_password: false, has_google: true });
    expect((await send('GET', '/auth/me', other as Who)).status).toBe(401);
    expect((await send('POST', '/auth/login', null, { email, key: keyOf('ilk') })).status).toBe(401);
    const row = await env.DB.prepare('SELECT pw_salt, pw_hash FROM users WHERE id = ?').bind(hal.id).first();
    expect(row).toEqual({ pw_salt: null, pw_hash: null });
    // Nothing left to remove.
    expect((await send('POST', '/auth/password/remove', hal, { current_key: keyOf('ilk') })).status).toBe(409);
  });
});

describe('PATCH /api/workspace', () => {
  type Tree = { workspace: { name: string | null; icon: string | null } };
  const tree = async (who: Who) => (await (await send('GET', '/api/tree', who)).json()) as Tree;

  it('the owner sets the workspace name and icon; /api/tree returns them to everyone, guests too', async () => {
    expect((await tree(alice)).workspace).toEqual({ name: null, icon: null, signup_open: true, max_file_mb: 20, pending_signups: null });
    const res = await send('PATCH', '/api/workspace', owner, { name: '  Ekip Alanı  ', icon: '🚀' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ workspace: { name: 'Ekip Alanı', icon: '🚀', signup_open: true, max_file_mb: 20, pending_signups: 0 } });
    expect((await tree(owner)).workspace).toEqual({ name: 'Ekip Alanı', icon: '🚀', signup_open: true, max_file_mb: 20, pending_signups: 0 });
    for (const who of [alice, guest]) expect((await tree(who)).workspace).toEqual({ name: 'Ekip Alanı', icon: '🚀', signup_open: true, max_file_mb: 20, pending_signups: null });
    expect((await send('PATCH', '/api/workspace', owner, { icon: null })).status).toBe(200);
    expect((await tree(alice)).workspace).toEqual({ name: 'Ekip Alanı', icon: null, signup_open: true, max_file_mb: 20, pending_signups: null });
  });

  it('only the owner, with a session; names and icons are validated like a teamspace', async () => {
    for (const who of [alice, guest]) expect((await send('PATCH', '/api/workspace', who, { name: 'X' })).status).toBe(403);
    const admin = await newUser(owner, 'ws-admin@users.test', 'membership_admin');
    expect((await send('PATCH', '/api/workspace', admin, { name: 'X' })).status).toBe(403);
    const token = await mintToken(owner);
    expect((await send('PATCH', '/api/workspace', null, { name: 'X' }, bearer(token))).status).toBe(403);
    for (const bad of [{}, { name: '   ' }, { name: 'x'.repeat(101) }, { icon: 'x'.repeat(101) }, { name: 5 }, { color: 'red' }]) {
      expect((await send('PATCH', '/api/workspace', owner, bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect((await tree(alice)).workspace.name).toBe('Ekip Alanı');
  });
});

describe('GET /api/workspace/usage (F3: the owner sees D1 and file storage)', () => {
  it('the owner gets the database size against its 500 MB limit (warning at 70 %) and the file storage; nobody else', async () => {
    const res = await send('GET', '/api/workspace/usage', owner);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { d1: { bytes: number; limit: number; warn_at: number }; files: { bytes: number; limit: number } };
    expect(body.d1.bytes).toBeGreaterThan(0);
    expect(body.d1).toMatchObject({ limit: 500_000_000, warn_at: 0.7 });
    expect(body.files).toMatchObject({ bytes: expect.any(Number), limit: 4 * 1024 ** 3 });
    for (const who of [alice, guest]) expect((await send('GET', '/api/workspace/usage', who)).status).toBe(403);
    const admin = await newUser(owner, 'usage-admin@users.test', 'membership_admin');
    expect((await send('GET', '/api/workspace/usage', admin)).status).toBe(403);
  });
});

describe('revoking a guest invite of a trashed page', () => {
  it('a member with full access loses the right once the page is in the trash (404); the owner still revokes', async () => {
    const page = await insertPage({ title: 'Çöpe atılacak davet', createdBy: alice.id, teamspace: ts });
    expect((await put(alice, page, 'copte@users.test', 'view')).status).toBe(200);
    const id = ((await share(alice, page)).body.pending as { id: string }[])[0]!.id;
    expect((await send('DELETE', `/api/pages/${page}`, alice)).status).toBe(200);
    expect((await send('DELETE', `/api/invites/${id}`, alice)).status).toBe(404);
    expect((await send('DELETE', `/api/invites/${id}`, owner)).status).toBe(200);
  });
});
