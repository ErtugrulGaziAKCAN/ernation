import { env, SELF } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';

const ORIGIN = 'https://ernation.test';
const BOOT = 'test-bootstrap';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TOKEN_SHAPE = /^ern_[A-Za-z0-9_-]{43}$/;

function b64url(bytes: Uint8Array) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function sha256Hex(text: string) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
}
const send = (method: string, path: string, headers: Record<string, string> = {}, body?: unknown) =>
  SELF.fetch(ORIGIN + path, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
const cookieOf = (res: Response) => `ern_session=${/^ern_session=([^;]*)/.exec(res.headers.get('set-cookie') ?? '')?.[1] ?? ''}`;

async function newUser(email: string, role: string): Promise<string> {
  const inv =
    role === 'owner'
      ? await send('POST', '/auth/invite', { 'x-bootstrap': BOOT }, { email, role: 'member' })
      : await send('POST', '/auth/invite', { cookie: owner }, { email, role });
  const { url } = (await inv.json()) as { url: string };
  const res = await send('POST', '/auth/join', {}, {
    token: url.slice(url.indexOf('#') + 1),
    name: `Kişi ${email}`,
    key: b64url(crypto.getRandomValues(new Uint8Array(32))),
    salt: b64url(crypto.getRandomValues(new Uint8Array(16))),
  });
  expect(res.status).toBe(200);
  return cookieOf(res);
}
async function mint(cookie: string, label = 'Ajan') {
  const res = await send('POST', '/api/tokens', { cookie }, { label });
  expect(res.status).toBe(200);
  return (await res.json()) as { token: string; id: string };
}

let owner = '';
beforeAll(async () => {
  owner = await newUser('owner@tokens.test', 'owner');
});

describe('access tokens', () => {
  it('a token authenticates as its user', async () => {
    const { token, id } = await mint(owner, 'Claude Code');
    expect(token).toMatch(TOKEN_SHAPE);
    expect(id).toMatch(UUID);
    const row = await env.DB.prepare('SELECT token_hash, label FROM api_tokens WHERE id = ?').bind(id).first();
    expect(row).toEqual({ token_hash: await sha256Hex(token), label: 'Claude Code' });

    const me = await send('GET', '/auth/me', bearer(token));
    expect(me.status).toBe(200);
    expect(await me.json()).toEqual({ user: { id: expect.stringMatching(UUID), email: 'owner@tokens.test', name: 'Kişi owner@tokens.test', role: 'owner', avatar: null, prefs: {}, has_password: true, has_google: false } });
    expect(me.headers.get('set-cookie')).toBeNull();
  });

  it('rejects malformed, unknown and cookie-fallback Bearer headers', async () => {
    const bad = ['Bearer ern_short', 'Bearer', 'Basic abc', `Bearer ern_${b64url(crypto.getRandomValues(new Uint8Array(32)))}`];
    for (const h of bad) expect((await send('GET', '/auth/me', { authorization: h })).status).toBe(401);
    // A bad Bearer does not fall back to a valid cookie.
    expect((await send('GET', '/auth/me', { cookie: owner, authorization: 'Bearer ern_nope' })).status).toBe(401);
  });

  it('a revoked token gets 401 immediately', async () => {
    const { token, id } = await mint(owner);
    expect((await send('GET', '/auth/me', bearer(token))).status).toBe(200);
    expect((await send('DELETE', `/api/tokens/${id}`, { cookie: owner })).status).toBe(200);
    expect((await send('GET', '/auth/me', bearer(token))).status).toBe(401);
    expect((await send('DELETE', `/api/tokens/${id}`, { cookie: owner })).status).toBe(404);
  });

  it('listing never returns the token or its hash', async () => {
    const { token, id } = await mint(owner, 'Listelenen');
    const res = await send('GET', '/api/tokens', { cookie: owner });
    const text = await res.text();
    expect(text).not.toContain(token);
    expect(text).not.toContain(await sha256Hex(token));
    expect(text).not.toContain('token_hash');
    const list = JSON.parse(text) as { id: string; label: string; created_at: number; last_used_at: number | null }[];
    const mine = list.find((t) => t.id === id);
    expect(mine).toEqual({ id, label: 'Listelenen', created_at: expect.any(Number), last_used_at: null });
    // Revoked tokens are hidden.
    await send('DELETE', `/api/tokens/${id}`, { cookie: owner });
    const after = (await (await send('GET', '/api/tokens', { cookie: owner })).json()) as { id: string }[];
    expect(after.find((t) => t.id === id)).toBeUndefined();
  });

  it('last_used_at updates at most once per minute', async () => {
    const { token, id } = await mint(owner);
    const used = () => env.DB.prepare('SELECT last_used_at FROM api_tokens WHERE id = ?').bind(id).first<{ last_used_at: number | null }>().then((r) => r?.last_used_at ?? null);
    expect(await used()).toBeNull();
    await send('GET', '/auth/me', bearer(token));
    const first = await used();
    expect(first).toBeGreaterThan(0);
    await send('GET', '/auth/me', bearer(token));
    expect(await used()).toBe(first);
    // 61 seconds later it moves again.
    await env.DB.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').bind(first! - 61_000, id).run();
    await send('GET', '/auth/me', bearer(token));
    expect(await used()).toBeGreaterThan(first! - 61_000 + 60_000);
  });

  it('someone else cannot see or revoke my token (404)', async () => {
    const other = await newUser('other@tokens.test', 'member');
    const { id, token } = await mint(owner);
    expect((await send('DELETE', `/api/tokens/${id}`, { cookie: other })).status).toBe(404);
    expect((await send('DELETE', '/api/tokens/not-a-uuid', { cookie: other })).status).toBe(404);
    const list = (await (await send('GET', '/api/tokens', { cookie: other })).json()) as { id: string }[];
    expect(list.find((t) => t.id === id)).toBeUndefined();
    expect((await send('GET', '/auth/me', bearer(token))).status).toBe(200);
    // A token may list its user's tokens (see the R11 test for what it may not do).
    expect((await send('GET', '/api/tokens', bearer(token))).status).toBe(200);
  });

  it('disabled users cannot use their tokens', async () => {
    const guestCookie = await newUser('guest@tokens.test', 'guest');
    const { token } = await mint(guestCookie);
    expect((await send('GET', '/auth/me', bearer(token))).status).toBe(200);
    await env.DB.prepare('UPDATE users SET disabled_at = ? WHERE email = ?').bind(Date.now(), 'guest@tokens.test').run();
    expect((await send('GET', '/auth/me', bearer(token))).status).toBe(401);
  });

  it('validates the label and the request', async () => {
    for (const label of [undefined, '', '   ', '\u0000\u0007', 'x'.repeat(61), 5, null]) {
      expect((await send('POST', '/api/tokens', { cookie: owner }, { label })).status).toBe(400);
    }
    const ok = await mint(owner, '  Ajan\u0000 🧪  ');
    const row = await env.DB.prepare('SELECT label FROM api_tokens WHERE id = ?').bind(ok.id).first();
    expect(row).toEqual({ label: 'Ajan 🧪' });
    expect((await send('POST', '/api/tokens', { cookie: owner }, { label: '🧪'.repeat(60) })).status).toBe(200);
    expect((await SELF.fetch(ORIGIN + '/api/tokens', { method: 'POST', headers: { cookie: owner, 'content-type': 'text/plain' }, body: '{"label":"a"}' })).status).toBe(415);
    expect((await send('POST', '/api/tokens', {}, { label: 'a' })).status).toBe(401);
    expect((await send('POST', '/api/tokens', { cookie: owner }, { label: 'a', pad: 'x'.repeat(2000) })).status).toBe(413);
    expect((await send('GET', '/api/tokens')).status).toBe(401);
  });

  it('a token cannot mint tokens or revoke others, but can list and revoke itself', async () => {
    const c = await newUser('r11@tokens.test', 'member');
    const a = await mint(c, 'A');
    const b = await mint(c, 'B');
    const before = await env.DB.prepare('SELECT COUNT(*) AS n FROM api_tokens').first<{ n: number }>();
    const mintRes = await send('POST', '/api/tokens', bearer(a.token), { label: 'child' });
    expect(mintRes.status).toBe(403);
    expect(await mintRes.json()).toEqual({ error: 'Erişim anahtarı oluşturmak için oturum açın.' });
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM api_tokens').first<{ n: number }>())?.n).toBe(before?.n);
    expect((await send('DELETE', `/api/tokens/${b.id}`, bearer(a.token))).status).toBe(403);
    expect((await send('GET', '/auth/me', bearer(b.token))).status).toBe(200);
    expect((await send('DELETE', `/api/tokens/${crypto.randomUUID()}`, bearer(a.token))).status).toBe(404);
    expect((await send('GET', '/api/tokens', bearer(a.token))).status).toBe(200);
    expect((await send('DELETE', `/api/tokens/${a.id}`, bearer(a.token))).status).toBe(200);
    expect((await send('GET', '/auth/me', bearer(a.token))).status).toBe(401);
    // Sessions keep full control.
    expect((await send('DELETE', `/api/tokens/${b.id}`, { cookie: c })).status).toBe(200);
    expect((await send('GET', '/auth/me', bearer(b.token))).status).toBe(401);
  });

  it('sends no-store on the secret-carrying responses', async () => {
    const res = await send('POST', '/api/tokens', { cookie: owner }, { label: 'ns' });
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect((await send('GET', '/api/tokens', { cookie: owner })).headers.get('cache-control')).toBe('no-store');
  });

  it('accepts the Bearer scheme in any case, the token only exactly', async () => {
    const { token } = await mint(owner);
    expect((await send('GET', '/auth/me', { authorization: `bearer ${token}` })).status).toBe(200);
    expect((await send('GET', '/auth/me', { authorization: `BEARER ${token}` })).status).toBe(200);
    expect((await send('GET', '/auth/me', { authorization: `Bearer ${token.toUpperCase()}` })).status).toBe(401);
  });

  it('strips format characters from labels but keeps ZWJ emoji', async () => {
    const a = await mint(owner, 'a\u202Eb');
    const z = await mint(owner, '👨\u200D👩');
    const rows = await env.DB.prepare('SELECT id, label FROM api_tokens WHERE id IN (?, ?)').bind(a.id, z.id).all<{ id: string; label: string }>();
    expect(rows.results.find((r) => r.id === a.id)?.label).toBe('ab');
    expect(rows.results.find((r) => r.id === z.id)?.label).toBe('👨\u200D👩');
  });

  it('caps active tokens per user', async () => {
    const c = await newUser('many@tokens.test', 'member');
    for (let i = 0; i < 50; i++) await mint(c, `t${i}`);
    const res = await send('POST', '/api/tokens', { cookie: c }, { label: 'one too many' });
    expect(res.status).toBe(409);
  });
});
