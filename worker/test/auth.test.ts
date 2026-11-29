import { env, SELF } from 'cloudflare:test';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// The server only ever sees the 32-byte key the browser derives with
// deriveClientKey (PBKDF2, 600000 rounds; tested in shared/test/kdf.test.ts).
// workerd caps PBKDF2 at 100000 rounds, so these tests stand in a SHA-256 of
// the password for the derived key: same shape, same server path.
const ORIGIN = 'https://ernation.test';
const BOOT = 'test-bootstrap';
const DAY = 86_400_000;
const B64URL = /^[A-Za-z0-9_-]+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function b64url(bytes: Uint8Array) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function sha256Hex(data: string | Uint8Array<ArrayBuffer>) {
  const buf = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
}
async function testKey(password: string) {
  return b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`ernation-test:${password}`))));
}
const newSalt = () => b64url(crypto.getRandomValues(new Uint8Array(16)));

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return SELF.fetch(ORIGIN + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}
const get = (path: string, cookie?: string) => SELF.fetch(ORIGIN + path, { headers: cookie ? { cookie } : {} });
const tokenOf = (url: string) => url.slice(url.indexOf('#') + 1);
function cookieOf(res: Response) {
  const m = /^ern_session=([^;]*)/.exec(res.headers.get('set-cookie') ?? '');
  return m ? `ern_session=${m[1]}` : '';
}
async function invite(cookie: string, email: string, role: string, extra: Record<string, unknown> = {}) {
  return post('/auth/invite', { email, role, ...extra }, { cookie });
}
async function join(url: string, name: string, password: string, salt = newSalt()) {
  return post('/auth/join', { token: tokenOf(url), name, key: await testKey(password), salt });
}
async function login(email: string, password: string) {
  return post('/auth/login', { email, key: await testKey(password) });
}
async function makeUser(email: string, role: string, password = 'doğru parola') {
  const inv = await invite(owner, email, role);
  expect(inv.status).toBe(200);
  const res = await join(((await inv.json()) as { url: string }).url, `Kişi ${role}`, password);
  expect(res.status).toBe(200);
  return cookieOf(res);
}
/** Pretend `ms` passed for this email's login backoff state. */
async function waitLogin(email: string, ms: number) {
  await env.DB.prepare(
    'UPDATE login_attempts SET last_failure_at = last_failure_at - ?1, locked_until = MAX(locked_until - ?1, 0) WHERE email = ?2',
  ).bind(ms, email).run();
}

let owner = '';

beforeAll(async () => {
  const wrong = await post('/auth/invite', { email: 'owner@example.test', role: 'owner' }, { 'x-bootstrap': 'not-it' });
  expect(wrong.status).toBe(403);
  const boot = await post('/auth/invite', { email: 'Owner@Example.test ', role: 'member' }, { 'x-bootstrap': BOOT });
  expect(boot.status).toBe(200);
  const res = await join(((await boot.json()) as { url: string }).url, 'Sahip', 'sahip parolası');
  expect(res.status).toBe(200);
  expect(((await res.json()) as { user: { role: string; email: string } }).user).toMatchObject({ role: 'owner', email: 'owner@example.test' });
  owner = cookieOf(res);
});

afterEach(() => vi.restoreAllMocks());

describe('auth', () => {
  it('owner invites, invitee joins with a password and is signed in', async () => {
    const inv = await invite(owner, 'ada@example.test', 'member');
    expect(inv.status).toBe(200);
    const { url } = (await inv.json()) as { url: string };
    expect(url).toMatch(/^https:\/\/ernation\.test\/join#[A-Za-z0-9_-]{43}$/);
    const token = tokenOf(url);
    const stored = await env.DB.prepare('SELECT token_hash FROM invites WHERE email = ?').bind('ada@example.test').first<{ token_hash: string }>();
    expect(stored?.token_hash).toBe(await sha256Hex(token));

    const salt = newSalt();
    const res = await join(url, 'Ada', 'parola 1', salt);
    expect(res.status).toBe(200);
    const sessionToken = /^ern_session=([^;]*)/.exec(res.headers.get('set-cookie') ?? '')?.[1] ?? '';
    expect(sessionToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(res.headers.get('set-cookie')).toBe(`ern_session=${sessionToken}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000`);
    const { user } = (await res.json()) as { user: Record<string, string> };
    expect(user).toEqual({ id: expect.stringMatching(UUID), email: 'ada@example.test', name: 'Ada', role: 'member' });

    const me = await get('/auth/me', cookieOf(res));
    expect(me.status).toBe(200);
    // /auth/me adds what the settings window shows (Task 13).
    expect(await me.json()).toEqual({ user: { ...user, avatar: null, prefs: {}, has_password: true, has_google: false } });

    const row = await env.DB.prepare('SELECT pw_salt, pw_hash FROM users WHERE id = ?').bind(user.id).first<{ pw_salt: string; pw_hash: string }>();
    expect(row?.pw_salt).toBe(salt);
    const keyBytes = Uint8Array.from(atob((await testKey('parola 1')).replace(/-/g, '+').replace(/_/g, '/') + '='), (c) => c.charCodeAt(0));
    expect(row?.pw_hash).toBe(await sha256Hex(keyBytes));
    const sess = await env.DB.prepare('SELECT token_hash, client FROM sessions WHERE user_id = ?').bind(user.id).first<{ token_hash: string; client: string }>();
    expect(sess).toEqual({ token_hash: await sha256Hex(sessionToken), client: 'web' });

    const s = await get('/auth/salt?email=ADA@example.test');
    expect(await s.json()).toEqual({ salt });
    expect((await get('/auth/me')).status).toBe(401);
  });

  it('login with the right key works, wrong key gives 401 after constant-time compare', async () => {
    await makeUser('grace@example.test', 'member', 'doğru');
    const spy = vi.spyOn(crypto.subtle, 'timingSafeEqual');

    const ok = await login(' Grace@Example.test', 'doğru');
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { user: { email: string } }).user.email).toBe('grace@example.test');
    expect((await get('/auth/me', cookieOf(ok))).status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);

    const bad = await login('grace@example.test', 'yanlış');
    expect(bad.status).toBe(401);
    expect(await bad.json()).toEqual({ error: 'E-posta ya da şifre hatalı.' });
    expect(bad.headers.get('set-cookie')).toBeNull();
    expect(spy).toHaveBeenCalledTimes(2);

    const unknown = await login('nobody@example.test', 'yanlış');
    expect(unknown.status).toBe(401);
    expect(await unknown.json()).toEqual({ error: 'E-posta ya da şifre hatalı.' });
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it('an invite cannot be used twice', async () => {
    const { url } = (await (await invite(owner, 'twice@example.test', 'member')).json()) as { url: string };
    expect((await join(url, 'İlk', 'p')).status).toBe(200);
    const again = await join(url, 'İkinci', 'q');
    expect(again.status).toBe(410);
    expect(await again.json()).toEqual({ error: 'Bu davet bağlantısı kullanılmış.' });
    expect((await login('twice@example.test', 'q')).status).toBe(401);
  });

  it('two racing joins with one invite: only one wins', async () => {
    const { url } = (await (await invite(owner, 'race@example.test', 'member')).json()) as { url: string };
    const statuses = (await Promise.all([join(url, 'A', 'a'), join(url, 'B', 'b'), join(url, 'C', 'c')])).map((r) => r.status).sort();
    expect(statuses).toEqual([200, 410, 410]);
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.email = ?').bind('race@example.test').first<{ n: number }>();
    expect(n?.n).toBe(1);
  });

  it('an invite older than 7 days is rejected', async () => {
    const { url } = (await (await invite(owner, 'late@example.test', 'member')).json()) as { url: string };
    const hash = await sha256Hex(tokenOf(url));
    const row = await env.DB.prepare('SELECT expires_at FROM invites WHERE token_hash = ?').bind(hash).first<{ expires_at: number }>();
    expect(row!.expires_at - Date.now()).toBeGreaterThan(7 * DAY - 60_000);
    expect(row!.expires_at - Date.now()).toBeLessThanOrEqual(7 * DAY);
    await env.DB.prepare('UPDATE invites SET expires_at = expires_at - ? WHERE token_hash = ?').bind(7 * DAY + 1, hash).run();
    const res = await join(url, 'Geç', 'p');
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual({ error: 'Bu davetin süresi dolmuş.' });
    expect(await env.DB.prepare('SELECT 1 FROM users WHERE email = ?').bind('late@example.test').first()).toBeNull();
  });

  it('an unknown invite token is rejected', async () => {
    const res = await post('/auth/join', { token: b64url(new Uint8Array(32)), name: 'X', key: await testKey('p'), salt: newSalt() });
    expect(res.status).toBe(404);
  });

  it('salt for an unknown email looks like a real one', async () => {
    await makeUser('real@example.test', 'member');
    const salt = async (e: string) => ((await (await get(`/auth/salt?email=${encodeURIComponent(e)}`)).json()) as { salt: string }).salt;
    const real = await salt('real@example.test');
    const fake1 = await salt('ghost@example.test');
    const fake2 = await salt(' GHOST@example.test');
    expect(fake1).toBe(fake2);
    expect(fake1).toHaveLength(real.length);
    expect(fake1).toMatch(B64URL);
    expect(atob(fake1.replace(/-/g, '+').replace(/_/g, '/') + '==')).toHaveLength(16);
    expect(await salt('other-ghost@example.test')).not.toBe(fake1);
    const secret = await env.DB.prepare("SELECT value FROM meta WHERE key = 'salt_secret'").first<{ value: string }>();
    expect(secret?.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('members and guests cannot invite', async () => {
    const member = await makeUser('member-inviter@example.test', 'member');
    const guest = await makeUser('guest-inviter@example.test', 'guest');
    expect((await invite(member, 'x1@example.test', 'member')).status).toBe(403);
    expect((await invite(guest, 'x2@example.test', 'guest')).status).toBe(403);
    expect((await post('/auth/invite', { email: 'x3@example.test', role: 'member' })).status).toBe(401);
  });

  it('a membership_admin cannot invite an owner', async () => {
    const admin = await makeUser('admin@example.test', 'membership_admin');
    const res = await invite(admin, 'boss@example.test', 'owner');
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: expect.any(String) });
    expect((await invite(admin, 'helper@example.test', 'member')).status).toBe(200);
    expect((await invite(admin, 'visitor@example.test', 'guest')).status).toBe(200);
  });

  it('a guest invite keeps its page and level', async () => {
    const ts = await post('/api/teamspaces', { name: 'Davet', access: 'open' }, { cookie: owner });
    expect(ts.status).toBe(201);
    const tsId = ((await ts.json()) as { teamspace: { id: string } }).teamspace.id;
    const page = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, created_by, created_at, edited_by, edited_at)
       VALUES (?1, ?2, 'teamspace', 'teamspace', ?2, ?3, 'Davet sayfası', 'x', 0, 'x', 0)`,
    ).bind(page, tsId, `t:${tsId}`).run();
    const { url } = (await (await invite(owner, 'pageguest@example.test', 'guest', { page_id: page, level: 'comment' })).json()) as { url: string };
    const row = await env.DB.prepare('SELECT role, page_id, level FROM invites WHERE token_hash = ?').bind(await sha256Hex(tokenOf(url))).first();
    expect(row).toEqual({ role: 'guest', page_id: page, level: 'comment' });
    expect((await invite(owner, 'pagemember@example.test', 'member', { page_id: page, level: 'view' })).status).toBe(400);
  });

  it('invite and reset links need a session, not an access token (R12)', async () => {
    const minted = await post('/api/tokens', { label: 'Ajan' }, { cookie: owner });
    expect(minted.status).toBe(200);
    const { token } = (await minted.json()) as { token: string };
    const auth = { authorization: `Bearer ${token}` };
    const inv = await post('/auth/invite', { email: 'via-token@example.test', role: 'member' }, auth);
    expect(inv.status).toBe(403);
    expect(await inv.json()).toEqual({ error: expect.any(String) });
    const count = () => env.DB.prepare("SELECT COUNT(*) AS n FROM invites WHERE email IN ('via-token@example.test', 'owner@example.test')").first();
    const before = await count();
    expect((await post('/auth/reset', { email: 'owner@example.test' }, auth)).status).toBe(403);
    expect(await count()).toEqual(before);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM invites WHERE email = 'via-token@example.test'").first()).toEqual({ n: 0 });
    // The same requests with the session work.
    expect((await invite(owner, 'via-session@example.test', 'member')).status).toBe(200);
  });

  it('bootstrap is refused once a user exists', async () => {
    const res = await post('/auth/invite', { email: 'second-owner@example.test', role: 'owner' }, { 'x-bootstrap': BOOT });
    expect(res.status).toBe(403);
  });

  it('repeated wrong logins slow down', async () => {
    const email = 'slow@example.test';
    await makeUser(email, 'member', 'doğru');
    for (let i = 1; i <= 5; i++) expect((await login(email, `yanlış ${i}`)).status, `miss ${i}`).toBe(401);

    const sixth = await login(email, 'yanlış 6');
    expect(sixth.status).toBe(429);
    expect(Number(sixth.headers.get('retry-after'))).toBeGreaterThanOrEqual(30);
    expect(await sixth.json()).toEqual({ error: expect.any(String) });
    // While locked even the right key is refused without being checked.
    const locked = await login(email, 'doğru');
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get('retry-after'))).toBeLessThanOrEqual(30);

    let wait = 30;
    for (const expected of [60, 120, 240, 480, 900, 900]) {
      await waitLogin(email, wait * 1000);
      const miss = await login(email, 'yine yanlış');
      expect(miss.status).toBe(429);
      expect(Number(miss.headers.get('retry-after'))).toBe(expected);
      wait = expected;
    }
    await waitLogin(email, wait * 1000);
    const ok = await login(email, 'doğru');
    expect(ok.status).toBe(200);
    expect(await env.DB.prepare('SELECT 1 FROM login_attempts WHERE email = ?').bind(email).first()).toBeNull();
    expect((await login(email, 'yanlış')).status).toBe(401);
  });

  it('parallel wrong logins past the limit are counted once', async () => {
    const email = 'burst@example.test';
    await makeUser(email, 'member', 'doğru');
    for (let i = 1; i <= 5; i++) expect((await login(email, 'x')).status).toBe(401);
    const burst = await Promise.all(Array.from({ length: 8 }, () => login(email, 'x')));
    expect(burst.map((r) => r.status)).toEqual(Array(8).fill(429));
    const row = await env.DB.prepare('SELECT failures FROM login_attempts WHERE email = ?').bind(email).first<{ failures: number }>();
    expect(row?.failures).toBe(6);
  });

  it('wrong logins for an unknown email slow down the same way', async () => {
    const email = 'nobody-slow@example.test';
    for (let i = 1; i <= 5; i++) expect((await login(email, 'x')).status).toBe(401);
    const sixth = await login(email, 'x');
    expect(sixth.status).toBe(429);
    expect(sixth.headers.get('retry-after')).toBe('30');
  });

  it('misses are forgotten after 15 quiet minutes', async () => {
    const email = 'forgetful@example.test';
    await makeUser(email, 'member', 'doğru');
    for (let i = 1; i <= 5; i++) expect((await login(email, 'x')).status).toBe(401);
    await waitLogin(email, 15 * 60_000);
    expect((await login(email, 'x')).status).toBe(401);
  });

  it('session slides: a request after 29 days extends expiry to now + 30 days', async () => {
    const cookie = await makeUser('slider@example.test', 'member');
    const hash = await sha256Hex(cookie.slice('ern_session='.length));
    const before = await env.DB.prepare('SELECT expires_at FROM sessions WHERE token_hash = ?').bind(hash).first<{ expires_at: number }>();
    expect(before!.expires_at - Date.now()).toBeGreaterThan(30 * DAY - 60_000);
    await env.DB.prepare(
      'UPDATE sessions SET created_at = created_at - ?1, last_seen_at = last_seen_at - ?1, expires_at = expires_at - ?1 WHERE token_hash = ?2',
    ).bind(29 * DAY, hash).run();

    const res = await get('/auth/me', cookie);
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toBe(`${cookie}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000`);
    const after = await env.DB.prepare('SELECT expires_at, last_seen_at FROM sessions WHERE token_hash = ?').bind(hash).first<{ expires_at: number; last_seen_at: number }>();
    expect(Math.abs(after!.expires_at - (Date.now() + 30 * DAY))).toBeLessThan(60_000);
    expect(Math.abs(after!.last_seen_at - Date.now())).toBeLessThan(60_000);

    await env.DB.prepare('UPDATE sessions SET last_seen_at = last_seen_at - ?1, expires_at = expires_at - ?1 WHERE token_hash = ?2')
      .bind(30 * DAY + 1, hash).run();
    expect((await get('/auth/me', cookie)).status).toBe(401);
  });

  it('logout ends the session', async () => {
    const cookie = await makeUser('leaver@example.test', 'member');
    const out = await post('/auth/logout', {}, { cookie });
    expect(out.status).toBe(200);
    expect(out.headers.get('set-cookie')).toBe('ern_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0');
    expect((await get('/auth/me', cookie)).status).toBe(401);
  });

  it('owner reset sets a new password and ends old sessions', async () => {
    const email = 'forgot@example.test';
    const old = await makeUser(email, 'membership_admin', 'eski');
    const admin = await makeUser('reset-admin@example.test', 'membership_admin');
    expect((await post('/auth/reset', { email }, { cookie: admin })).status).toBe(403);
    expect((await post('/auth/reset', { email: 'nobody-reset@example.test' }, { cookie: owner })).status).toBe(404);

    const r = await post('/auth/reset', { email }, { cookie: owner });
    expect(r.status).toBe(200);
    const { url } = (await r.json()) as { url: string };
    const salt = newSalt();
    const res = await post('/auth/join', { token: tokenOf(url), key: await testKey('yeni'), salt });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { user: Record<string, string> }).user).toMatchObject({ email, role: 'membership_admin', name: 'Kişi membership_admin' });
    expect((await get('/auth/me', old)).status).toBe(401);
    expect((await login(email, 'eski')).status).toBe(401);
    expect((await login(email, 'yeni')).status).toBe(200);
    expect(((await (await get(`/auth/salt?email=${email}`)).json()) as { salt: string }).salt).toBe(salt);
  });

  it('a disabled user cannot log in or use a session', async () => {
    const email = 'gone@example.test';
    const cookie = await makeUser(email, 'member', 'doğru');
    await env.DB.prepare('UPDATE users SET disabled_at = ? WHERE email = ?').bind(Date.now(), email).run();
    expect((await get('/auth/me', cookie)).status).toBe(401);
    const res = await login(email, 'doğru');
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'E-posta ya da şifre hatalı.' });
  });

  it('a name loses control characters and keeps an emoji whole at the 100-character limit', async () => {
    const { url } = (await (await invite(owner, 'long-name@example.test', 'member')).json()) as { url: string };
    const name = `\u0007${'a'.repeat(98)}\u0000b🧪cd`;
    const res = await join(url, name, 'p');
    expect(res.status).toBe(200);
    const got = ((await res.json()) as { user: { name: string } }).user.name;
    expect(got).toBe(`${'a'.repeat(98)}b🧪`);
    expect(Array.from(got)).toHaveLength(100);

    const { url: url2 } = (await (await invite(owner, 'blank-name@example.test', 'member')).json()) as { url: string };
    expect((await join(url2, '\u0000\u0001 \u001f', 'p')).status).toBe(400);
  });

  it('bodies over 4096 bytes are refused before and after reading', async () => {
    const big = JSON.stringify({ email: 'grace@example.test', key: 'x', pad: 'y'.repeat(5000) });
    expect((await SELF.fetch(`${ORIGIN}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: big })).status).toBe(413);
    // 2100 two-byte letters: under 4096 characters, over 4096 bytes, sent without Content-Length.
    const wide = new TextEncoder().encode(JSON.stringify({ email: 'grace@example.test', pad: 'ş'.repeat(2100) }));
    const stream = new ReadableStream({ start(ctl) { ctl.enqueue(wide); ctl.close(); } });
    const req = new Request(`${ORIGIN}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: stream });
    expect(req.headers.get('content-length')).toBeNull();
    expect((await SELF.fetch(req)).status).toBe(413);
  });

  it('auth posts must be JSON', async () => {
    const res = await SELF.fetch(`${ORIGIN}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ email: 'grace@example.test', key: await testKey('doğru') }),
    });
    expect(res.status).toBe(415);
  });
});
