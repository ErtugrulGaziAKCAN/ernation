import { env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { b64url, bootstrapOwner, cookieOf, send, type Who } from './helpers';

let owner: Who;
let n = 0;
const creds = () => ({ key: b64url(crypto.getRandomValues(new Uint8Array(32))), salt: b64url(crypto.getRandomValues(new Uint8Array(16))) });
const signup = (email: string, headers: Record<string, string> = {}) =>
  send('POST', '/auth/signup', null, { email, name: 'Yeni Kişi', ...creds() }, { 'CF-Connecting-IP': `198.51.100.${++n}`, ...headers });
const row = (email: string) =>
  env.DB.prepare('SELECT role, status, signup_via, pw_hash FROM users WHERE email = ?').bind(email)
    .first<{ role: string; status: string; signup_via: string | null; pw_hash: string | null }>();
const setOpen = (v: string) => env.DB.prepare(`INSERT INTO meta (key, value) VALUES ('signup_open', ?1) ON CONFLICT (key) DO UPDATE SET value = ?1`).bind(v).run();

beforeAll(async () => {
  owner = await bootstrapOwner('owner@example.test');
});

describe('POST /auth/signup', () => {
  it('password sign-up creates a pending account with a session', async () => {
    const res = await signup('pending@example.test');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'pending' });
    expect(await row('pending@example.test')).toMatchObject({ role: 'guest', status: 'pending', signup_via: 'password' });
    const cookie = cookieOf(res);
    expect(cookie).not.toBe('ern_session=');
    const me = await send('GET', '/auth/me', { ...owner, cookie });
    expect(((await me.json()) as { user: { status: string } }).user.status).toBe('pending');
  });

  it('password sign-up with a live member invite (any letter case) → 409 invite_use_link; the invite stays usable', async () => {
    const inv = await send('POST', '/auth/invite', owner, { email: 'New@Example.com', role: 'member' });
    expect(inv.status).toBe(200);
    const res = await signup('new@example.com');
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Bu e-postaya davet gönderildi; davet bağlantısını kullanın.', code: 'invite_use_link' });
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(await row('new@example.com')).toBeNull();
    const used = await env.DB.prepare('SELECT used_at FROM invites WHERE email = ?').bind('new@example.com').first<{ used_at: number | null }>();
    expect(used?.used_at).toBeNull();
  });

  it('an owner invite cannot be claimed by a password sign-up → 409 invite_use_link, no account', async () => {
    const inv = await send('POST', '/auth/invite', owner, { email: 'co-owner@example.test', role: 'owner' });
    expect(inv.status).toBe(200);
    const res = await signup('co-owner@example.test');
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe('invite_use_link');
    expect(await row('co-owner@example.test')).toBeNull();
  });

  it('a pending sign-in with the password answers the account status', async () => {
    const c = creds();
    const res = await send('POST', '/auth/signup', null, { email: 'status@example.test', name: 'Bekleyen', ...c }, { 'CF-Connecting-IP': '198.51.100.250' });
    expect(res.status).toBe(200);
    const login = await send('POST', '/auth/login', null, { email: 'status@example.test', key: c.key });
    expect(login.status).toBe(200);
    expect(((await login.json()) as { user: { status: string } }).user).toMatchObject({ email: 'status@example.test', status: 'pending' });
  });

  it('a sign-up appends a workspace change and moves meta.seq, so admins refetch the request badge', async () => {
    const seq = async () => Number((await env.DB.prepare(`SELECT value FROM meta WHERE key = 'seq'`).first<{ value: string }>())!.value);
    const before = await seq();
    const res = await signup('badge@example.test');
    expect(res.status).toBe(200);
    expect(await seq()).toBe(before + 1);
    const ch = await env.DB.prepare('SELECT page_id, kind, acl_id, actor_id FROM changes WHERE seq = ?').bind(before + 1).first();
    const id = (await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind('badge@example.test').first<{ id: string }>())!.id;
    expect(ch).toEqual({ page_id: '', kind: 'workspace', acl_id: 'w', actor_id: id });
    // A refused sign-up appends nothing.
    expect((await signup('badge@example.test')).status).toBe(409);
    expect(await seq()).toBe(before + 1);
  });

  it('sign-up with an existing account email (case variant) → 409 account_exists', async () => {
    const before = (await env.DB.prepare('SELECT COUNT(*) AS c FROM users').first<{ c: number }>())!.c;
    const res = await signup('Owner@Example.test');
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe('account_exists');
    expect((await env.DB.prepare('SELECT COUNT(*) AS c FROM users').first<{ c: number }>())!.c).toBe(before);
  });

  it('closed sign-up → 403 signup_closed', async () => {
    await setOpen('0');
    const res = await signup('closed@example.test');
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe('signup_closed');
    expect(await row('closed@example.test')).toBeNull();
    await setOpen('1');
  });

  it('sixth sign-up from one address in a day → 429 signup_limited', async () => {
    const h = { 'CF-Connecting-IP': '203.0.113.7' };
    for (let i = 1; i <= 5; i++) expect((await signup(`ip${i}@example.test`, h)).status).toBe(200);
    const res = await signup('ip6@example.test', h);
    expect(res.status).toBe(429);
    expect(((await res.json()) as { code: string }).code).toBe('signup_limited');
    expect(await row('ip6@example.test')).toBeNull();
  });

  it('51st pending request → 429 signup_limited', async () => {
    const have = (await env.DB.prepare(`SELECT COUNT(*) AS c FROM users WHERE status = 'pending'`).first<{ c: number }>())!.c;
    const stmts = [];
    for (let i = have; i < 50; i++) {
      stmts.push(
        env.DB.prepare(`INSERT INTO users (id, email, name, role, created_at, status, signup_via) VALUES (?1, ?2, 'x', 'guest', 1, 'pending', 'password')`)
          .bind(crypto.randomUUID(), `fill${i}@example.test`),
      );
    }
    await env.DB.batch(stmts);
    const res = await signup('fifty-one@example.test');
    expect(res.status).toBe(429);
    expect(((await res.json()) as { code: string }).code).toBe('signup_limited');
  });
});
