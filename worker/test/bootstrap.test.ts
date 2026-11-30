import { env, SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { createPendingUser } from '../src/auth/signup';
import { b64url, BOOT, ORIGIN, sha256Hex } from './helpers';

// Own file: these tests need a database with no users (one DB per test file).

const rand32 = () => b64url(crypto.getRandomValues(new Uint8Array(32)));
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  SELF.fetch(ORIGIN + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const tokenOf = (url: string) => url.slice(url.indexOf('#') + 1);
const join = (token: string, name: string) =>
  post('/auth/join', { token, name, key: rand32(), salt: b64url(crypto.getRandomValues(new Uint8Array(16))) });
async function bootstrapInvite(email: string) {
  const res = await post('/auth/invite', { email, role: 'owner' }, { 'x-bootstrap': BOOT });
  expect(res.status).toBe(200);
  return tokenOf(((await res.json()) as { url: string }).url);
}
/** A bootstrap invite row written directly, as a stale link from before this fix would look. */
async function rawBootstrapInvite(email: string) {
  const token = rand32();
  await env.DB.prepare("INSERT INTO invites (token_hash, email, role, created_by, expires_at) VALUES (?, ?, 'owner', 'bootstrap', ?)")
    .bind(await sha256Hex(token), email, Date.now() + 86_400_000).run();
  return token;
}
const userCount = async () => (await env.DB.prepare('SELECT COUNT(*) AS n FROM users').first<{ n: number }>())!.n;

describe('bootstrap invites', () => {
  it('sign-up is refused while no active owner exists (password and Google), and a bootstrap invite is not a sign-up', async () => {
    const res = await post('/auth/signup', { email: 'early@example.test', name: 'Erken', key: rand32(), salt: b64url(crypto.getRandomValues(new Uint8Array(16))) });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe('signup_closed');
    const viaGoogle = await createPendingUser(env.DB, { email: 'early-g@example.test', name: 'Erken', pwSalt: null, pwHash: null, googleSub: 'sub-early', via: 'google' }, '192.0.2.1');
    expect(viaGoogle).toEqual({ ok: false, reason: 'closed' });
    expect(await userCount()).toBe(0);

    // The first-owner link is used through /join (or Google), never claimed by a password sign-up.
    await bootstrapInvite('boot-signup@example.test');
    const claim = await post('/auth/signup', { email: 'boot-signup@example.test', name: 'X', key: rand32(), salt: b64url(crypto.getRandomValues(new Uint8Array(16))) });
    expect(claim.status).toBe(409);
    expect(((await claim.json()) as { code: string }).code).toBe('invite_use_link');
    expect(await userCount()).toBe(0);
    await env.DB.exec('DELETE FROM invites;');
  });

  it('a pending request left from before setup does not block the bootstrap invite', async () => {
    await env.DB.prepare(`INSERT INTO users (id, email, name, role, created_at, status, signup_via) VALUES (?1, 'squat@example.test', 'x', 'guest', 1, 'pending', 'password')`)
      .bind(crypto.randomUUID()).run();
    const token = await bootstrapInvite('real-owner@example.test');
    const joined = await join(token, 'Sahip');
    expect(joined.status).toBe(200);
    expect(((await joined.json()) as { user: { role: string } }).user.role).toBe('owner');
    // Now an active owner exists: a second bootstrap invite is refused.
    expect((await post('/auth/invite', { email: 'again@example.test' }, { 'x-bootstrap': BOOT })).status).toBe(403);
    await env.DB.exec('DELETE FROM sessions; DELETE FROM teamspace_members; DELETE FROM users; DELETE FROM invites;');
  });

  it('two parallel joins with two live bootstrap invites make one owner', async () => {
    const a = await rawBootstrapInvite('race-a@example.test');
    const b = await rawBootstrapInvite('race-b@example.test');
    const statuses = (await Promise.all([join(a, 'A'), join(b, 'B')])).map((r) => r.status).sort();
    expect(statuses).toEqual([200, 410]);
    expect(await userCount()).toBe(1);
    await env.DB.exec('DELETE FROM sessions; DELETE FROM users; DELETE FROM invites;');
  });

  it('a new bootstrap invite voids the earlier one, and only one owner can join', async () => {
    const a = await bootstrapInvite('first@example.test');
    const b = await bootstrapInvite('second@example.test');
    const rowA = await env.DB.prepare('SELECT used_at FROM invites WHERE token_hash = ?').bind(await sha256Hex(a)).first<{ used_at: number | null }>();
    expect(rowA?.used_at).not.toBeNull();

    const joined = await join(b, 'Sahip');
    expect(joined.status).toBe(200);
    expect(((await joined.json()) as { user: { role: string } }).user.role).toBe('owner');
    const other = await join(a, 'İkinci sahip');
    expect(other.status).toBe(410);
    expect(await userCount()).toBe(1);
  });

  it('after any user exists, a bootstrap invite join is rejected', async () => {
    expect(await userCount()).toBeGreaterThan(0);
    const stale = await rawBootstrapInvite('stale@example.test');
    const res = await join(stale, 'Eski bağlantı');
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual({ error: 'Bu kurulum daveti artık geçerli değil; çalışma alanı kurulmuş.', code: 'bootstrap_invite_stale' });
    expect(await env.DB.prepare('SELECT 1 FROM users WHERE email = ?').bind('stale@example.test').first()).toBeNull();
    expect((await post('/auth/invite', { email: 'stale2@example.test', role: 'owner' }, { 'x-bootstrap': BOOT })).status).toBe(403);
  });

  it('an unexpected error is a JSON 500 without details', async () => {
    await env.DB.exec('DROP TABLE login_attempts');
    const res = await post('/auth/login', { email: 'x@example.test', key: rand32() });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Beklenmeyen bir hata oluştu.', code: 'unexpected' });
  });
});
