import { env, SELF } from 'cloudflare:test';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { b64url, BOOT, ORIGIN, sha256Hex } from './helpers';
import { safeNext } from '../src/auth/google';

// A fake Google: the test generates its own RSA key at runtime (no key file is
// ever committed), signs ID tokens with it and serves its JWKS. The Worker's
// outgoing fetch() runs in this isolate, so a spy on globalThis.fetch stands in
// for oauth2.googleapis.com and www.googleapis.com.
// Must match the fake bindings in vitest.config.ts.
const CLIENT_ID = 'test-client.apps.googleusercontent.test';
const CLIENT_SECRET = 'fake-google-secret';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const KID = 'test-kid-1';
const DAY = 86_400_000;

const enc = new TextEncoder();
const b64json = (v: unknown) => b64url(enc.encode(JSON.stringify(v)));
async function sha256(data: string) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(data)));
}
const rsa = () =>
  crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  ) as Promise<CryptoKeyPair>;

let googleKey: CryptoKeyPair;
let otherKey: CryptoKeyPair;
let jwks: { keys: (JsonWebKey & { kid: string })[] };

type Claims = Record<string, unknown>;
type Pending = { claims: Claims; challenge: string; header?: Record<string, unknown>; key?: CryptoKey };
/** Authorization codes the fake Google has handed out, by code. */
const codes = new Map<string, Pending>();
let seq = 0;
let jwksCalls = 0;
let tokenCalls = 0;
let tokenStatus = 200;
let jwksStatus = 200;

async function signJwt(claims: Claims, header: Record<string, unknown> = { alg: 'RS256', kid: KID, typ: 'JWT' }, key = googleKey.privateKey) {
  const input = `${b64json(header)}.${b64json(claims)}`;
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(input)));
  return `${input}.${b64url(sig)}`;
}

async function fakeGoogle(url: string, init?: RequestInit): Promise<Response> {
  if (url === JWKS_URL) {
    jwksCalls++;
    if (jwksStatus !== 200) return new Response('Hizmet geçici olarak kullanılamıyor', { status: jwksStatus });
    return Response.json(jwks, { headers: { 'cache-control': 'public, max-age=20000' } });
  }
  if (url === TOKEN_URL) {
    tokenCalls++;
    expect(init?.method).toBe('POST');
    const form = new URLSearchParams(String(init?.body));
    const p = codes.get(form.get('code') ?? '');
    const ok =
      tokenStatus === 200 &&
      p &&
      form.get('grant_type') === 'authorization_code' &&
      form.get('client_id') === CLIENT_ID &&
      form.get('client_secret') === CLIENT_SECRET &&
      form.get('redirect_uri') === `${ORIGIN}/auth/google/callback` &&
      b64url(await sha256(form.get('code_verifier') ?? '')) === p.challenge;
    if (!ok || !p) return Response.json({ error: 'invalid_grant' }, { status: 400 });
    codes.delete(form.get('code')!);
    return Response.json({ access_token: 'x', token_type: 'Bearer', expires_in: 3599, id_token: await signJwt(p.claims, p.header, p.key) });
  }
  throw new Error(`unexpected fetch ${url}`);
}

const get = (path: string, cookie?: string) => SELF.fetch(ORIGIN + path, { redirect: 'manual', headers: cookie ? { cookie } : {} });
function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return SELF.fetch(ORIGIN + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
}
function cookie(res: Response, name: string) {
  const all = res.headers.getSetCookie();
  return all.find((c) => c.startsWith(`${name}=`)) ?? null;
}
const pair = (setCookie: string | null) => (setCookie ? setCookie.slice(0, setCookie.indexOf(';')) : '');

type Started = { state: string; nonce: string; challenge: string; oauthCookie: string; location: URL };
async function start(next?: string, dstate?: string, errorLink = false): Promise<Started> {
  const query = new URLSearchParams();
  if (dstate !== undefined) query.set('desktop', '1'), query.set('dstate', dstate);
  if (errorLink) query.set('derror', '1');
  if (next !== undefined) query.set('next', next);
  const res = await get(`/auth/google/start${query.size ? `?${query}` : ''}`);
  expect(res.status).toBe(302);
  const location = new URL(res.headers.get('location')!);
  const oauthCookie = pair(cookie(res, 'ern_oauth'));
  expect(oauthCookie).not.toBe('');
  const q = location.searchParams;
  return { state: q.get('state')!, nonce: q.get('nonce')!, challenge: q.get('code_challenge')!, oauthCookie, location };
}

const baseClaims = (s: Started, email: string, sub: string): Claims => {
  const now = Math.floor(Date.now() / 1000);
  return { iss: 'https://accounts.google.com', aud: CLIENT_ID, azp: CLIENT_ID, sub, email, email_verified: true, name: 'Google Kişi', nonce: s.nonce, iat: now, exp: now + 3600 };
};

/** Full round trip: start, Google hands out a code for `claims`, the callback runs. */
async function signIn(
  email: string,
  sub: string,
  opts: { claims?: Claims; header?: Record<string, unknown>; key?: CryptoKey; next?: string; dstate?: string; errorLink?: boolean } = {},
) {
  const s = await start(opts.next, opts.dstate, opts.errorLink);
  const code = `code-${++seq}`;
  codes.set(code, { claims: { ...baseClaims(s, email, sub), ...opts.claims }, challenge: s.challenge, header: opts.header, key: opts.key });
  return get(`/auth/google/callback?code=${code}&state=${s.state}`, s.oauthCookie);
}

async function invite(email: string, role: string) {
  const res = await post('/auth/invite', { email, role }, { cookie: owner });
  expect(res.status).toBe(200);
  return ((await res.json()) as { url: string }).url;
}
const userRow = (email: string) =>
  env.DB.prepare('SELECT id, name, role, google_sub, disabled_at FROM users WHERE email = ?').bind(email).first<{
    id: string; name: string; role: string; google_sub: string | null; disabled_at: number | null;
  }>();
const usedAt = (email: string) =>
  env.DB.prepare('SELECT used_at FROM invites WHERE email = ? ORDER BY expires_at DESC').bind(email).first<{ used_at: number | null }>();
async function me(res: Response) {
  const r = await get('/auth/me', pair(cookie(res, 'ern_session')));
  return { status: r.status, body: (await r.json()) as { user?: Record<string, string> } };
}
function expectRefused(res: Response, code: string) {
  expect(res.status).toBe(302);
  expect(res.headers.get('location')).toBe(`/login?error=${code}`);
  expect(cookie(res, 'ern_session')).toBeNull();
  expect(cookie(res, 'ern_oauth')).toBe('ern_oauth=; HttpOnly; Secure; SameSite=Lax; Path=/auth/google; Max-Age=0');
}

let owner = '';

beforeAll(async () => {
  [googleKey, otherKey] = await Promise.all([rsa(), rsa()]);
  const pub = (await crypto.subtle.exportKey('jwk', googleKey.publicKey)) as JsonWebKey;
  jwks = { keys: [{ kty: 'RSA', n: pub.n, e: pub.e, alg: 'RS256', use: 'sig', kid: KID }] };

  // First owner through the password flow (SHA-256 stands in for the browser's PBKDF2 key).
  const boot = await post('/auth/invite', { email: 'owner@example.test' }, { 'x-bootstrap': BOOT });
  const url = ((await boot.json()) as { url: string }).url;
  const key = b64url(await sha256('ernation-test:sahip'));
  const res = await post('/auth/join', { token: url.slice(url.indexOf('#') + 1), name: 'Sahip', key, salt: b64url(crypto.getRandomValues(new Uint8Array(16))) });
  expect(res.status).toBe(200);
  owner = pair(cookie(res, 'ern_session'));
});

beforeEach(() => {
  tokenStatus = 200;
  jwksStatus = 200;
  const real = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith('https://oauth2.googleapis.com/') || url.startsWith('https://www.googleapis.com/')) {
      if (input instanceof Request) return fakeGoogle(url, { method: input.method, body: await input.text() });
      return fakeGoogle(url, init);
    }
    return real(input, init);
  });
});

afterEach(() => vi.restoreAllMocks());

describe('Google sign-in', () => {
  it("a Google account whose verified email has a pending invite joins and gets that invite's role", async () => {
    const url = await invite('ada.google@example.test', 'membership_admin');
    const res = await signIn('Ada.Google@Example.test', 'sub-ada', { claims: { name: ' Ada\u0007 Lovelace ' } });

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(cookie(res, 'ern_session')).toMatch(/^ern_session=[A-Za-z0-9_-]{43}; HttpOnly; Secure; SameSite=Lax; Path=\/; Max-Age=2592000$/);
    expect(cookie(res, 'ern_oauth')).toBe('ern_oauth=; HttpOnly; Secure; SameSite=Lax; Path=/auth/google; Max-Age=0');

    const m = await me(res);
    expect(m.status).toBe(200);
    expect(m.body.user).toMatchObject({ email: 'ada.google@example.test', name: 'Ada Lovelace', role: 'membership_admin' });
    expect(await userRow('ada.google@example.test')).toMatchObject({ google_sub: 'sub-ada', disabled_at: null });
    expect((await usedAt('ada.google@example.test'))?.used_at).not.toBeNull();

    // The same single-use claim as /auth/join: the link no longer works.
    const key = b64url(await sha256('ernation-test:x'));
    const again = await post('/auth/join', { token: url.slice(url.indexOf('#') + 1), name: 'X', key, salt: b64url(new Uint8Array(16)) });
    expect(again.status).toBe(410);
  });

  it('a first Google sign-in joins the default teamspace, and a guest gets the page of its invite', async () => {
    const ts = await post('/api/teamspaces', { name: 'Genel', access: 'open' }, { cookie: owner });
    expect(ts.status).toBe(201);
    const tsId = ((await ts.json()) as { teamspace: { id: string; is_default: number } }).teamspace.id;
    await invite('default.google@example.test', 'member');
    expect((await signIn('default.google@example.test', 'sub-default')).headers.get('location')).toBe('/');
    const member = await userRow('default.google@example.test');
    const m = await env.DB.prepare('SELECT role FROM teamspace_members WHERE teamspace_id = ? AND user_id = ?').bind(tsId, member!.id).first();
    expect(m).toEqual({ role: 'member' });

    const page = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, created_by, created_at, edited_by, edited_at)
       VALUES (?1, ?2, 'teamspace', 'teamspace', ?2, ?3, 'Misafir sayfası', 'x', 0, 'x', 0)`,
    ).bind(page, tsId, `t:${tsId}`).run();
    const inv = await post('/auth/invite', { email: 'guest.google@example.test', role: 'guest', page_id: page, level: 'comment' }, { cookie: owner });
    expect(inv.status).toBe(200);
    expect((await signIn('guest.google@example.test', 'sub-guest')).headers.get('location')).toBe('/');
    const guest = await userRow('guest.google@example.test');
    expect(guest?.role).toBe('guest');
    expect(await env.DB.prepare('SELECT acl_id, perm_custom FROM pages WHERE id = ?').bind(page).first()).toEqual({ acl_id: `c:${page}`, perm_custom: 1 });
    expect(await env.DB.prepare('SELECT level FROM acl_grants WHERE acl_id = ? AND principal = ?').bind(`c:${page}`, `u:${guest!.id}`).first())
      .toEqual({ level: 'comment' });
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM teamspace_members WHERE user_id = ?').bind(guest!.id).first()).toEqual({ n: 0 });
  });

  it('a Google sign-in uses the widest pending invite, not the newest', async () => {
    const ts = await post('/api/teamspaces', { name: 'Geniş', access: 'open' }, { cookie: owner });
    const tsId = ((await ts.json()) as { teamspace: { id: string } }).teamspace.id;
    const page = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, created_by, created_at, edited_by, edited_at)
       VALUES (?1, ?2, 'teamspace', 'teamspace', ?2, ?3, 'Geniş sayfa', 'x', 0, 'x', 0)`,
    ).bind(page, tsId, `t:${tsId}`).run();
    await invite('wide@example.test', 'member');
    const later = await post('/auth/invite', { email: 'wide@example.test', role: 'guest', page_id: page, level: 'view' }, { cookie: owner });
    expect(later.status).toBe(200);
    expect((await signIn('wide@example.test', 'sub-wide')).headers.get('location')).toBe('/');
    expect((await userRow('wide@example.test'))?.role).toBe('member');
  });

  it('a Google account with no invite and no user becomes a pending guest, never an active member', async () => {
    const res = await signIn('nobody@example.test', 'sub-nobody');
    expect(res.headers.get('location')).toBe('/');
    expect(await userRow('nobody@example.test')).toMatchObject({ role: 'guest' });
  });

  it('Google sign-in with no account and no invite creates a pending account (signup_via google)', async () => {
    const res = await signIn('self.google@example.test', 'sub-self');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/');
    const u = await env.DB.prepare('SELECT role, status, signup_via, google_sub, pw_hash FROM users WHERE email = ?')
      .bind('self.google@example.test').first<Record<string, unknown>>();
    expect(u).toMatchObject({ role: 'guest', status: 'pending', signup_via: 'google', google_sub: 'sub-self', pw_hash: null });
    expect((await me(res)).body.user?.status).toBe('pending');
  });

  it('Google sign-in with no account and no invite when sign-up is closed is refused (kayit-kapali)', async () => {
    await env.DB.prepare(`INSERT INTO meta (key, value) VALUES ('signup_open', '0') ON CONFLICT (key) DO UPDATE SET value = '0'`).run();
    try {
      expectRefused(await signIn('closed.google@example.test', 'sub-closed'), 'kayit-kapali');
      expect(await userRow('closed.google@example.test')).toBeNull();
    } finally {
      await env.DB.prepare(`DELETE FROM meta WHERE key = 'signup_open'`).run();
    }
  });

  it('Google sign-in with no account and no invite when limited is refused (kayit-sinirli)', async () => {
    const day = new Date().toISOString().slice(0, 10);
    await env.DB.prepare(`INSERT INTO register_quota (day, key, n) VALUES (?1, 'signup:unknown', 5) ON CONFLICT (day, key) DO UPDATE SET n = 5`).bind(day).run();
    expectRefused(await signIn('limited.google@example.test', 'sub-limited'), 'kayit-sinirli');
    expect(await userRow('limited.google@example.test')).toBeNull();
    await env.DB.prepare(`DELETE FROM register_quota WHERE key = 'signup:unknown'`).run();
  });

  it('a mismatched state is refused', async () => {
    const calls = tokenCalls;
    const s = await start();
    codes.set('code-state', { claims: baseClaims(s, 'x@example.test', 'sub-x'), challenge: s.challenge });
    const other = await start();

    const wrong = await get(`/auth/google/callback?code=code-state&state=${other.state}`, s.oauthCookie);
    expect(wrong.status).toBe(400);
    // A small bilingual page (a stale tab after Tekrar dene lands here), never raw JSON and never an ernation:// link.
    expect(wrong.headers.get('content-type')).toBe('text/html; charset=utf-8');
    const html = await wrong.text();
    expect(html).toContain('Bu Google girişi artık geçerli değil');
    expect(html).not.toContain('ernation://');
    expect(cookie(wrong, 'ern_oauth')).toBe('ern_oauth=; HttpOnly; Secure; SameSite=Lax; Path=/auth/google; Max-Age=0');
    expect(cookie(wrong, 'ern_session')).toBeNull();

    const noState = await get('/auth/google/callback?code=code-state', s.oauthCookie);
    expect(noState.status).toBe(400);
    expect(tokenCalls).toBe(calls);
  });

  it('a missing, expired or unreadable flow cookie sends the browser back to sign-in with a clear message', async () => {
    const calls = tokenCalls;
    const s = await start();
    codes.set('code-expired', { claims: baseClaims(s, 'x@example.test', 'sub-x'), challenge: s.challenge });
    // The browser dropped the cookie after its 10 minutes (or never had it).
    expectRefused(await get(`/auth/google/callback?code=code-expired&state=${s.state}`), 'google-suresi-doldu');
    expectRefused(await get(`/auth/google/callback?code=code-expired&state=${s.state}`, 'ern_oauth=bozuk'), 'google-suresi-doldu');
    expect(tokenCalls).toBe(calls);
  });

  it('Google failures are logged with the status and Google error code only (no body, code or secret)', async () => {
    const logs: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(' ')));
    tokenStatus = 400;
    expectRefused(await signIn('x@example.test', 'sub-logged'), 'google-hata');
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('400');
    expect(logs[0]).toContain('invalid_grant');
    tokenStatus = 200;
    await env.DB.prepare("DELETE FROM meta WHERE key = 'google_jwks'").run();
    jwksStatus = 503;
    await invite('jwks-down@example.test', 'member');
    expectRefused(await signIn('jwks-down@example.test', 'sub-jwks'), 'google-hata');
    jwksStatus = 200;
    expect(logs).toHaveLength(2);
    expect(logs[1]).toContain('503');
    for (const line of logs) {
      expect(line).not.toContain(CLIENT_SECRET);
      expect(line).not.toMatch(/code-\d+/);
      expect(line).not.toContain('Hizmet');
    }
  });

  it('an unverified Google email is refused', async () => {
    await invite('unverified@example.test', 'member');
    expectRefused(await signIn('unverified@example.test', 'sub-unv', { claims: { email_verified: false } }), 'eposta-dogrulanmamis');
    expectRefused(await signIn('unverified@example.test', 'sub-unv', { claims: { email_verified: 'true' } }), 'eposta-dogrulanmamis');
    expect(await userRow('unverified@example.test')).toBeNull();
    expect((await usedAt('unverified@example.test'))?.used_at).toBeNull();
  });

  it('start sends PKCE S256, state and nonce and keeps them in a 10-minute cookie', async () => {
    const res = await get('/auth/google/start?next=%2Fp%2Fabc');
    expect(res.status).toBe(302);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const loc = new URL(res.headers.get('location')!);
    expect(loc.origin + loc.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    const q = loc.searchParams;
    expect(q.get('client_id')).toBe(CLIENT_ID);
    expect(q.get('redirect_uri')).toBe(`${ORIGIN}/auth/google/callback`);
    expect(q.get('response_type')).toBe('code');
    expect(q.get('scope')).toBe('openid email profile');
    expect(q.get('code_challenge_method')).toBe('S256');
    expect(q.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(q.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(q.get('nonce')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(q.get('state')).not.toBe(q.get('nonce'));
    const set = cookie(res, 'ern_oauth')!;
    expect(set).toMatch(/^ern_oauth=[A-Za-z0-9_.-]+; HttpOnly; Secure; SameSite=Lax; Path=\/auth\/google; Max-Age=600$/);
    // Only the browser holds the verifier: the cookie must not contain the challenge.
    expect(set).not.toContain(q.get('code_challenge')!);
  });

  it('after sign-in the browser goes to next, and only to a same-origin path', async () => {
    await invite('next@example.test', 'member');
    const ok = await signIn('next@example.test', 'sub-next', { next: '/p/1f0c?view=a#b' });
    expect(ok.headers.get('location')).toBe('/p/1f0c?view=a#b');
    for (const evil of ['//evil.example/x', '/\\evil.example', 'https://evil.example/', '/\t/evil.example', 'javascript:alert(1)']) {
      const r = await signIn('next@example.test', 'sub-next', { next: evil });
      expect(r.headers.get('location'), evil).toBe('/');
    }
  });

  it('safeNext keeps relative paths and drops everything else', () => {
    expect(safeNext('/')).toBe('/');
    expect(safeNext('/a/b?c=d#e')).toBe('/a/b?c=d#e');
    expect(safeNext('/%2F%2Fevil')).toBe('/%2F%2Fevil');
    for (const bad of [undefined, '', 'a', '//x', '/\\x', '\\\\x', '/x\ny', ' /x', 'https://x/', '/x\u0000', '/' + 'a'.repeat(2048)]) {
      expect(safeNext(bad), JSON.stringify(bad)).toBe('/');
    }
  });

  it('an existing account signs in with Google, links the sub once and refuses a different sub', async () => {
    const url = await invite('grace.google@example.test', 'member');
    const key = b64url(await sha256('ernation-test:grace'));
    const joined = await post('/auth/join', { token: url.slice(url.indexOf('#') + 1), name: 'Grace', key, salt: b64url(new Uint8Array(16)) });
    expect(joined.status).toBe(200);
    expect((await userRow('grace.google@example.test'))?.google_sub).toBeNull();

    const first = await signIn('GRACE.google@example.test', 'sub-grace');
    expect(first.headers.get('location')).toBe('/');
    expect((await me(first)).body.user).toMatchObject({ email: 'grace.google@example.test', name: 'Grace', role: 'member' });
    expect((await userRow('grace.google@example.test'))?.google_sub).toBe('sub-grace');

    expectRefused(await signIn('grace.google@example.test', 'sub-attacker'), 'google-hesap-farkli');
    expect((await userRow('grace.google@example.test'))?.google_sub).toBe('sub-grace');

    const again = await signIn('grace.google@example.test', 'sub-grace');
    expect((await me(again)).status).toBe(200);
  });

  it('a verified Google sign-in takes over a pending password sign-up made for its email (pre-hijack)', async () => {
    // The attacker asks to join with the victim's address and a password they know.
    const key = b64url(await sha256('ernation-test:attacker'));
    const salt = b64url(crypto.getRandomValues(new Uint8Array(16)));
    const squat = await post('/auth/signup', { email: 'victim@example.test', name: 'Saldırgan', key, salt }, { 'CF-Connecting-IP': '198.51.100.77' });
    expect(squat.status).toBe(200);
    const attacker = pair(cookie(squat, 'ern_session'));
    const before = await userRow('victim@example.test');
    expect((await get('/auth/me', attacker)).status).toBe(200);

    // The owner of the address signs in with Google: same row, Google only, the attacker is out.
    const res = await signIn('victim@example.test', 'sub-victim', { claims: { name: 'Gerçek Kişi' } });
    expect(res.headers.get('location')).toBe('/');
    expect((await me(res)).body.user).toMatchObject({ email: 'victim@example.test', name: 'Gerçek Kişi', status: 'pending', has_password: false, has_google: true });
    const after = await env.DB.prepare('SELECT id, status, signup_via, google_sub, pw_hash, pw_salt FROM users WHERE email = ?').bind('victim@example.test').first();
    expect(after).toEqual({ id: before!.id, status: 'pending', signup_via: 'google', google_sub: 'sub-victim', pw_hash: null, pw_salt: null });
    expect((await get('/auth/me', attacker)).status).toBe(401);
    expect((await post('/auth/login', { email: 'victim@example.test', key })).status).toBe(401);
  });

  it('a Google sub already linked to another account cannot join a new invite', async () => {
    await invite('linked-a@example.test', 'member');
    await invite('linked-b@example.test', 'member');
    expect((await signIn('linked-a@example.test', 'sub-linked')).headers.get('location')).toBe('/');
    expectRefused(await signIn('linked-b@example.test', 'sub-linked'), 'google-hesap-farkli');
    expect(await userRow('linked-b@example.test')).toBeNull();
    expect((await usedAt('linked-b@example.test'))?.used_at).toBeNull();
  });

  it('a disabled account is refused', async () => {
    await invite('off@example.test', 'member');
    expect((await signIn('off@example.test', 'sub-off')).headers.get('location')).toBe('/');
    await env.DB.prepare('UPDATE users SET disabled_at = ? WHERE email = ?').bind(Date.now(), 'off@example.test').run();
    expectRefused(await signIn('off@example.test', 'sub-off'), 'hesap-kapali');
  });

  it('an expired invite does not let a Google account in', async () => {
    await invite('late@example.test', 'member');
    await env.DB.prepare('UPDATE invites SET expires_at = expires_at - ? WHERE email = ?').bind(8 * DAY, 'late@example.test').run();
    // The expired invite is ignored: the account is a pending guest, not the invited member.
    expect((await signIn('late@example.test', 'sub-late')).headers.get('location')).toBe('/');
    expect(await userRow('late@example.test')).toMatchObject({ role: 'guest' });
  });

  it('two racing Google sign-ins on one invite create one account', async () => {
    await invite('race.google@example.test', 'member');
    const [a, b] = await Promise.all([signIn('race.google@example.test', 'sub-race-a'), signIn('race.google@example.test', 'sub-race-b')]);
    const homes = [a, b].filter((r) => r.headers.get('location') === '/');
    expect(homes).toHaveLength(1);
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM users WHERE email = ?').bind('race.google@example.test').first<{ n: number }>();
    expect(n?.n).toBe(1);
  });

  const now = () => Math.floor(Date.now() / 1000);
  it.each<[string, { claims?: Claims; header?: Record<string, unknown>; other?: boolean }]>([
    ['a signature from another key', { other: true }],
    ['alg none', { header: { alg: 'none', kid: KID } }],
    ['alg HS256', { header: { alg: 'HS256', kid: KID } }],
    ['an unknown kid', { header: { alg: 'RS256', kid: 'nope' } }],
    ['another audience', { claims: { aud: 'someone-else.apps.googleusercontent.com' } }],
    ['an audience list', { claims: { aud: [CLIENT_ID, 'x'] } }],
    ['another azp', { claims: { azp: 'someone-else' } }],
    ['another issuer', { claims: { iss: 'https://evil.example' } }],
    ['an expired token', { claims: { exp: now() - 10 } }],
    ['an iat in the future', { claims: { iat: now() + 3600 } }],
    ['another nonce', { claims: { nonce: 'x'.repeat(43) } }],
    ['no nonce', { claims: { nonce: undefined } }],
    ['no sub', { claims: { sub: '' } }],
  ])('an ID token with %s is refused', async (_, o) => {
    const email = `tok-${seq + 1}@example.test`;
    await invite(email, 'member');
    const res = await signIn(email, `sub-${email}`, { claims: o.claims, header: o.header, key: o.other ? otherKey.privateKey : undefined });
    expectRefused(res, 'google-hata');
    expect(await userRow(email)).toBeNull();
    expect((await usedAt(email))?.used_at).toBeNull();
  });

  it('a failed code exchange or a cancelled consent is refused', async () => {
    tokenStatus = 400;
    expectRefused(await signIn('x@example.test', 'sub-x'), 'google-hata');
    const s = await start();
    expectRefused(await get(`/auth/google/callback?error=access_denied&state=${s.state}`, s.oauthCookie), 'google-iptal');
  });

  it('JWKS is cached in meta for an hour, then fetched again', async () => {
    await env.DB.prepare("DELETE FROM meta WHERE key = 'google_jwks'").run();
    await invite('cache@example.test', 'member');
    const before = jwksCalls;
    expect((await signIn('cache@example.test', 'sub-cache')).headers.get('location')).toBe('/');
    expect((await signIn('cache@example.test', 'sub-cache')).headers.get('location')).toBe('/');
    expect(jwksCalls - before).toBe(1);
    const row = await env.DB.prepare("SELECT value FROM meta WHERE key = 'google_jwks'").first<{ value: string }>();
    const cached = JSON.parse(row!.value) as { fetched_at: number; keys: { kid: string }[] };
    expect(cached.fetched_at).toBeGreaterThan(Date.now() - 60_000);
    expect(cached.keys.map((k) => k.kid)).toEqual([KID]);

    cached.fetched_at -= 3_600_001;
    await env.DB.prepare("UPDATE meta SET value = ? WHERE key = 'google_jwks'").bind(JSON.stringify(cached)).run();
    expect((await signIn('cache@example.test', 'sub-cache')).headers.get('location')).toBe('/');
    expect(jwksCalls - before).toBe(2);
  });

  it('only the hash of the session token is stored', async () => {
    await invite('hash@example.test', 'member');
    const res = await signIn('hash@example.test', 'sub-hash');
    const token = pair(cookie(res, 'ern_session')).slice('ern_session='.length);
    const row = await env.DB.prepare('SELECT s.token_hash FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.email = ?')
      .bind('hash@example.test').first<{ token_hash: string }>();
    expect(row?.token_hash).toBe(await sha256Hex(token));
  });

  it('desktop=1 carries the app’s state through the flow and the callback hands over to /auth/desktop/handoff', async () => {
    await invite('desk@example.test', 'member');
    const dstate = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const s = await start('/p/abc', dstate);
    // The flow cookie holds the desktop state; Google never sees it.
    expect(s.oauthCookie.split('.')).toHaveLength(5);
    expect(s.oauthCookie.endsWith(`.${dstate}`)).toBe(true);
    expect(s.location.href).not.toContain(dstate);
    const res = await signIn('desk@example.test', 'sub-desk', { dstate, next: '/p/abc' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(`/auth/desktop/handoff?dstate=${dstate}`);
    // The browser's own session (client 'web'), and the 2-minute flow cookie only /handoff reads.
    expect((await me(res)).status).toBe(200);
    expect(cookie(res, 'ern_desktop')).toBe(`ern_desktop=${dstate}; HttpOnly; Secure; SameSite=Lax; Path=/auth/desktop; Max-Age=120`);
    const page = await get(res.headers.get('location')!, `${pair(cookie(res, 'ern_session'))}; ${pair(cookie(res, 'ern_desktop'))}`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain(`&amp;state=${dstate}"`);
  });

  it('a web sign-in sets no desktop flow cookie', async () => {
    await invite('web.only@example.test', 'member');
    const res = await signIn('web.only@example.test', 'sub-web-only');
    expect(res.headers.get('location')).toBe('/');
    expect(cookie(res, 'ern_desktop')).toBeNull();
  });

  it('a pending Google sign-up from the desktop also hands over', async () => {
    const dstate = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const res = await signIn('desk.pending@example.test', 'sub-desk-pending', { dstate });
    expect(res.headers.get('location')).toBe(`/auth/desktop/handoff?dstate=${dstate}`);
    expect(cookie(res, 'ern_desktop')).not.toBeNull();
    expect((await me(res)).body.user?.status).toBe('pending');
  });

  it('a refused desktop sign-in from a new build (derror=1) hands the refusal back to the app over ernation:// (no session, no code)', async () => {
    const dstate = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const handoffs = async () => (await env.DB.prepare('SELECT COUNT(*) AS c FROM desktop_handoffs').first<{ c: number }>())!.c;
    const before = await handoffs();
    const handsBack = async (res: Response, code: string) => {
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
      const html = await res.text();
      const link = `ernation://auth?error=${code}&amp;state=${dstate}`;
      expect(html).toContain(`<meta http-equiv="refresh" content="0;url=${link}">`);
      expect(html).toContain(`href="${link}"`);
      expect(html).toContain('Google ile giriş tamamlanamadı');
      expect(cookie(res, 'ern_session')).toBeNull();
      expect(cookie(res, 'ern_desktop')).toBeNull();
      expect(cookie(res, 'ern_oauth')).toBe('ern_oauth=; HttpOnly; Secure; SameSite=Lax; Path=/auth/google; Max-Age=0');
    };
    tokenStatus = 400;
    await handsBack(await signIn('desk.fail@example.test', 'sub-desk-fail', { dstate, errorLink: true }), 'google-hata');
    tokenStatus = 200;
    const s = await start(undefined, dstate, true);
    await handsBack(await get(`/auth/google/callback?error=access_denied&state=${s.state}`, s.oauthCookie), 'google-iptal');
    await handsBack(await signIn('desk.unverified@example.test', 'sub-desk-unverified', { dstate, errorLink: true, claims: { email_verified: false } }), 'eposta-dogrulanmamis');
    expect(await handoffs()).toBe(before);
    // A state that is not this flow's stays a 400 page, handed to no one.
    const t = await start(undefined, dstate, true);
    const mismatch = await get(`/auth/google/callback?code=x&state=${t.state}x`, t.oauthCookie);
    expect(mismatch.status).toBe(400);
    expect(await mismatch.text()).not.toContain('ernation://');
  });

  it('a refused desktop sign-in from an old build (no derror) goes to the sign-in page with the code, as before', async () => {
    // Shells up to 0.1.2 ignore ernation://auth?error=…; the browser's sign-in page shows the reason instead.
    const dstate = b64url(crypto.getRandomValues(new Uint8Array(32)));
    expect((await start(undefined, dstate)).oauthCookie.split('.')).toHaveLength(5);
    expect((await start(undefined, dstate, true)).oauthCookie.split('.')).toHaveLength(6);
    tokenStatus = 400;
    expectRefused(await signIn('desk.old@example.test', 'sub-desk-old', { dstate }), 'google-hata');
    tokenStatus = 200;
    const s = await start(undefined, dstate);
    expectRefused(await get(`/auth/google/callback?error=access_denied&state=${s.state}`, s.oauthCookie), 'google-iptal');
  });

  it('a desktop flow whose cookie expired goes to the sign-in page (no app state to hand anything back to)', async () => {
    const dstate = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const s = await start(undefined, dstate, true);
    codes.set('code-desk-expired', { claims: baseClaims(s, 'x@example.test', 'sub-x'), challenge: s.challenge });
    expectRefused(await get(`/auth/google/callback?code=code-desk-expired&state=${s.state}`), 'google-suresi-doldu');
  });

  it('a desktop attempt the app cancelled signs nothing in: the browser gets a page saying so (no session, no code)', async () => {
    await invite('desk.cancel@example.test', 'member');
    const handoffs = async () => (await env.DB.prepare('SELECT COUNT(*) AS c FROM desktop_handoffs').first<{ c: number }>())!.c;
    const before = await handoffs();
    const dstate = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const s = await start(undefined, dstate, true);
    const cancel = await post('/auth/desktop/cancel', { state: dstate });
    expect(cancel.status).toBe(200);
    codes.set('code-desk-cancel', { claims: baseClaims(s, 'desk.cancel@example.test', 'sub-desk-cancel'), challenge: s.challenge });
    const res = await get(`/auth/google/callback?code=code-desk-cancel&state=${s.state}`, s.oauthCookie);
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    const html = await res.text();
    expect(html).toContain('ErNation uygulaması bu girişi iptal etti');
    expect(html).not.toContain('ernation://');
    expect(cookie(res, 'ern_session')).toBeNull();
    expect(cookie(res, 'ern_desktop')).toBeNull();
    expect(await handoffs()).toBe(before);
    // Not signed in: the invite is still unused and no account was made.
    expect(await userRow('desk.cancel@example.test')).toBeNull();
    // Another attempt (its own state) is not affected.
    const other = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const ok = await signIn('desk.cancel@example.test', 'sub-desk-cancel', { dstate: other, errorLink: true });
    expect(ok.headers.get('location')).toBe(`/auth/desktop/handoff?dstate=${other}`);
  });

  it('a refused web sign-in still goes to the sign-in page with the code', async () => {
    tokenStatus = 400;
    expectRefused(await signIn('web.fail@example.test', 'sub-web-fail'), 'google-hata');
  });

  it('desktop=1 without a well-formed state goes back to sign-in with a message (it runs in the system browser); a web start ignores dstate', async () => {
    for (const bad of ['', 'abc', 'A'.repeat(42), 'A'.repeat(44), `${'A'.repeat(42)}.`]) {
      const res = await get(`/auth/google/start?desktop=1&dstate=${encodeURIComponent(bad)}`);
      expect(res.status, bad).toBe(302);
      expect(res.headers.get('location')).toBe('/login?error=google-hata');
      expect(cookie(res, 'ern_oauth')).toBeNull();
    }
    expect((await get('/auth/google/start?desktop=1')).headers.get('location')).toBe('/login?error=google-hata');
    const web = await get(`/auth/google/start?dstate=${'A'.repeat(43)}`);
    expect(web.status).toBe(302);
    expect(pair(cookie(web, 'ern_oauth')).split('.')).toHaveLength(4);
  });

  it('a flow cookie with a malformed desktop state is unreadable', async () => {
    const s = await start();
    codes.set('code-bad-dstate', { claims: baseClaims(s, 'x@example.test', 'sub-x'), challenge: s.challenge });
    expectRefused(await get(`/auth/google/callback?code=code-bad-dstate&state=${s.state}`, `${s.oauthCookie}.abc`), 'google-suresi-doldu');
  });
});
