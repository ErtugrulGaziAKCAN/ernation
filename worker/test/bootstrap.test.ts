import { env, SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

// Own file: these tests need a database with no users (one DB per test file).
const ORIGIN = 'https://ernation.test';
const BOOT = 'test-bootstrap';

function b64url(bytes: Uint8Array) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function sha256Hex(s: string) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
}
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
    expect(await res.json()).toEqual({ error: 'Bu kurulum daveti artık geçerli değil; çalışma alanı kurulmuş.' });
    expect(await env.DB.prepare('SELECT 1 FROM users WHERE email = ?').bind('stale@example.test').first()).toBeNull();
    expect((await post('/auth/invite', { email: 'stale2@example.test', role: 'owner' }, { 'x-bootstrap': BOOT })).status).toBe(403);
  });

  it('an unexpected error is a JSON 500 without details', async () => {
    await env.DB.exec('DROP TABLE login_attempts');
    const res = await post('/auth/login', { email: 'x@example.test', key: rand32() });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Beklenmeyen bir hata oluştu.' });
  });
});
