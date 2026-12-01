import { createScheduledController, env, SELF } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { errorMessage } from '@ernation/shared';
import worker from '../src/index';
import { b64url, bootstrapOwner, cookieOf, mintToken, newUser, ORIGIN, send, sha256Hex, type Who } from './helpers';

// Google sign-in from the desktop app (Plan 2 Task 7): Google refuses embedded
// windows, so the app opens the flow in the system browser. After the callback
// the browser lands on /auth/desktop/handoff, which hands the app a one-time
// code over ernation://; the app redeems it for its own desktop session.
// The callback leaves the app's state in the ern_desktop cookie (2 minutes,
// single-use); without it /handoff hands out nothing.

let owner: Who;
let n = 0;
const dstate = () => b64url(crypto.getRandomValues(new Uint8Array(32)));
/**
 * /handoff as the browser reaches it after a desktop Google callback: the session cookie, the
 * ern_desktop flow cookie (`flow`, null = none) and the query dstate (`query`, null = none).
 */
function handoff(cookie: string | null, state: string | null = dstate(), headers: Record<string, string> = {}, opts: { flow?: string | null } = {}) {
  const flow = opts.flow === undefined ? state : opts.flow;
  const cookies = [cookie, flow === null ? null : `ern_desktop=${flow}`].filter(Boolean).join('; ');
  return SELF.fetch(`${ORIGIN}/auth/desktop/handoff${state === null ? '' : `?dstate=${encodeURIComponent(state)}`}`, {
    redirect: 'manual',
    headers: { ...(cookies ? { cookie: cookies } : {}), ...headers },
  });
}
const handoffRows = async () => (await env.DB.prepare('SELECT COUNT(*) AS c FROM desktop_handoffs').first<{ c: number }>())!.c;
const CLEARED = 'ern_desktop=; HttpOnly; Secure; SameSite=Lax; Path=/auth/desktop; Max-Age=0';
const redeem = (code: unknown) => send('POST', '/auth/desktop/redeem', null, { code });

/** The code and state of the ernation:// link on a handoff page. */
function linkOf(html: string) {
  const m = /href="ernation:\/\/auth\?code=([A-Za-z0-9_-]{43})&amp;state=([A-Za-z0-9_-]{43})"/.exec(html);
  if (!m) throw new Error('no ernation:// link');
  return { code: m[1]!, state: m[2]! };
}
async function codeFor(cookie: string) {
  const res = await handoff(cookie);
  expect(res.status).toBe(200);
  return linkOf(await res.text()).code;
}
const me = (cookie: string) => SELF.fetch(`${ORIGIN}/auth/me`, { headers: { cookie } });

beforeAll(async () => {
  owner = await bootstrapOwner('owner@desktop.test');
});

describe('GET /auth/desktop/handoff', () => {
  it('handoff page needs a session (401 → login)', async () => {
    const res = await handoff(null);
    expect(res.status).toBe(401);
    expect(res.headers.get('content-type')).toMatch(/^text\/html/);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const html = await res.text();
    expect(html).toContain('href="/login"');
    expect(html).not.toContain('ernation://');
    expect(await handoffRows()).toBe(0);
    expect(res.headers.getSetCookie()).toContain(CLEARED);
  });

  it('only the browser session counts: an access token is not a session', async () => {
    const token = await mintToken(owner);
    const res = await handoff(null, dstate(), { authorization: `Bearer ${token}` });
    expect(res.status).toBe(401);
  });

  it('answers a small bilingual page that opens ernation://auth with a one-time code and the app’s state', async () => {
    const state = dstate();
    const before = Date.now();
    const res = await handoff(owner.cookie, state);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/html; charset=utf-8/i);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    const html = await res.text();
    const link = linkOf(html);
    expect(link.state).toBe(state);
    expect(html).toContain(`<meta http-equiv="refresh" content="0;url=ernation://auth?code=${link.code}&amp;state=${state}">`);
    expect(html).toContain("ErNation'ı aç");
    expect(html).toContain('Open ErNation');
    expect(html.indexOf("ErNation'ı aç")).toBeLessThan(html.indexOf('Open ErNation'));
    // No external assets: no src= and no http(s) URL at all.
    expect(html).not.toMatch(/\ssrc=|https?:\/\//);
    // Only the hash is stored, with the user and a 60 s expiry.
    const rows = (await env.DB.prepare('SELECT code_hash, user_id, expires_at FROM desktop_handoffs').all<{ code_hash: string; user_id: string; expires_at: number }>()).results;
    const stored = rows.find((r) => r.user_id === owner.id && r.expires_at >= before + 60_000);
    expect(stored).toBeDefined();
    expect(rows.some((r) => r.code_hash === link.code)).toBe(false);
    expect(await env.DB.prepare('SELECT user_id FROM desktop_handoffs WHERE code_hash = ?').bind(await sha256Hex(link.code)).first()).toEqual({ user_id: owner.id });
    expect(stored!.expires_at).toBeLessThanOrEqual(Date.now() + 60_000);
    expect(res.headers.getSetCookie()).toContain(CLEARED);
  });

  it('refuses a missing or malformed desktop state', async () => {
    const before = await handoffRows();
    for (const bad of ['', 'abc', 'A'.repeat(42), 'A'.repeat(44), `${'A'.repeat(42)}+`]) {
      const res = await handoff(owner.cookie, bad);
      expect(res.status, String(bad)).toBe(400);
      expect(await res.text()).not.toContain('ernation://');
    }
    expect(await handoffRows()).toBe(before);
  });

  it('a valid but older browser session without the desktop flow cookie gets no code', async () => {
    const before = await handoffRows();
    for (const query of [dstate(), null]) {
      const res = await handoff(owner.cookie, query, {}, { flow: null });
      expect(res.status).toBe(400);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.text()).not.toContain('ernation://');
    }
    expect(await handoffRows()).toBe(before);
  });

  it('a query state that is not the flow cookie’s is refused', async () => {
    const before = await handoffRows();
    const res = await handoff(owner.cookie, dstate(), {}, { flow: dstate() });
    expect(res.status).toBe(400);
    expect(res.headers.getSetCookie()).toContain(CLEARED);
    expect(await handoffRows()).toBe(before);
  });

  it('with the flow cookie it works once and clears the cookie', async () => {
    const state = dstate();
    const first = await handoff(owner.cookie, null, {}, { flow: state });
    expect(first.status).toBe(200);
    expect(linkOf(await first.text()).state).toBe(state);
    expect(first.headers.getSetCookie()).toContain(CLEARED);
    // The browser has dropped the cookie: the same page again hands out nothing.
    const before = await handoffRows();
    const again = await handoff(owner.cookie, state, {}, { flow: null });
    expect(again.status).toBe(400);
    expect(await handoffRows()).toBe(before);
  });
});

describe('POST /auth/desktop/cancel', () => {
  const cancel = (state: unknown, headers: Record<string, string> = {}) => send('POST', '/auth/desktop/cancel', null, { state }, headers);
  const cancelled = async (state: string) =>
    (await env.DB.prepare('SELECT expires_at FROM desktop_cancels WHERE state_hash = ?').bind(await sha256Hex(state)).first<{ expires_at: number }>())?.expires_at ?? null;

  it('stores only the hash of the state, for 10 minutes; a repeat is fine', async () => {
    const state = dstate();
    const res = await cancel(state);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(res.headers.get('cache-control')).toBe('no-store');
    const until = await cancelled(state);
    expect(until).toBeGreaterThan(Date.now() + 590_000);
    expect(until).toBeLessThanOrEqual(Date.now() + 600_000);
    expect(await env.DB.prepare('SELECT 1 FROM desktop_cancels WHERE state_hash = ?').bind(state).first()).toBeNull();
    expect((await cancel(state)).status).toBe(200);
  });

  it('refuses a malformed state', async () => {
    for (const bad of ['', 'abc', 'A'.repeat(44), 42, null, undefined]) {
      const res = await cancel(bad);
      expect(res.status, String(bad)).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe('invalid_request');
    }
  });

  it('is capped per address and per day (it writes D1 without a session)', async () => {
    const day = new Date().toISOString().slice(0, 10);
    await env.DB.prepare(`INSERT INTO register_quota (day, key, n) VALUES (?, 'dcancel:ip:203.0.113.9', 60)`).bind(day).run();
    const state = dstate();
    const res = await cancel(state, { 'cf-connecting-ip': '203.0.113.9' });
    expect(res.status).toBe(429);
    expect(await cancelled(state)).toBeNull();
    // Another address still can.
    expect((await cancel(state, { 'cf-connecting-ip': '203.0.113.10' })).status).toBe(200);
    expect(await cancelled(state)).not.toBeNull();
  });

  it('a cancelled attempt that already passed the callback gets no code at /handoff', async () => {
    const state = dstate();
    expect((await cancel(state)).status).toBe(200);
    const before = await handoffRows();
    const res = await handoff(owner.cookie, state);
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain('ErNation uygulaması bu girişi iptal etti');
    expect(html).not.toContain('ernation://');
    expect(res.headers.get('set-cookie')).toBe(CLEARED);
    expect(await handoffRows()).toBe(before);
  });

  it('the daily cron drops expired cancels', async () => {
    const old = dstate();
    const live = dstate();
    await env.DB.batch([
      env.DB.prepare('INSERT INTO desktop_cancels (state_hash, expires_at) VALUES (?, ?)').bind(await sha256Hex(old), Date.now() - 1),
      env.DB.prepare('INSERT INTO desktop_cancels (state_hash, expires_at) VALUES (?, ?)').bind(await sha256Hex(live), Date.now() + 60_000),
    ]);
    await worker.scheduled(createScheduledController({ scheduledTime: Date.now(), cron: '17 3 * * *' }), env as never);
    expect(await cancelled(old)).toBeNull();
    expect(await cancelled(live)).not.toBeNull();
  });
});

describe('POST /auth/desktop/redeem', () => {
  it('redeem sets a working desktop session', async () => {
    const code = await codeFor(owner.cookie);
    const res = await redeem(code);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('set-cookie')).toMatch(/^ern_session=[A-Za-z0-9_-]{43}; HttpOnly; Secure; SameSite=Lax; Path=\/; Max-Age=2592000$/);
    const cookie = cookieOf(res);
    expect(cookie).not.toBe(owner.cookie);
    const m = await me(cookie);
    expect(m.status).toBe(200);
    expect(((await m.json()) as { user: { id: string } }).user.id).toBe(owner.id);
    const token = cookie.slice('ern_session='.length);
    expect(await env.DB.prepare('SELECT user_id, client FROM sessions WHERE token_hash = ?').bind(await sha256Hex(token)).first())
      .toEqual({ user_id: owner.id, client: 'desktop' });
    // The browser keeps its own session.
    expect((await me(owner.cookie)).status).toBe(200);
  });

  it('code is single-use', async () => {
    const code = await codeFor(owner.cookie);
    expect((await redeem(code)).status).toBe(200);
    const again = await redeem(code);
    expect(again.status).toBe(400);
    expect(again.headers.get('set-cookie')).toBeNull();
    expect(await again.json()).toEqual({ error: errorMessage('handoff_invalid'), code: 'handoff_invalid' });
    expect(errorMessage('handoff_invalid')).toBe('Giriş bağlantısının süresi doldu; yeniden deneyin.');
    expect(await env.DB.prepare('SELECT 1 FROM desktop_handoffs WHERE code_hash = ?').bind(await sha256Hex(code)).first()).toBeNull();
  });

  it('two racing redeems of one code make one session', async () => {
    const code = await codeFor(owner.cookie);
    const results = await Promise.all([redeem(code), redeem(code), redeem(code)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 400, 400]);
  });

  it('code expires after 60 s', async () => {
    const code = await codeFor(owner.cookie);
    await env.DB.prepare('UPDATE desktop_handoffs SET expires_at = ? WHERE code_hash = ?').bind(Date.now() - 1, await sha256Hex(code)).run();
    const res = await redeem(code);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('handoff_invalid');
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  it('an unknown or malformed code is handoff_invalid; a non-JSON post is refused', async () => {
    for (const bad of [b64url(crypto.getRandomValues(new Uint8Array(32))), 'abc', '', 42, null, undefined, 'A'.repeat(44)]) {
      const res = await redeem(bad);
      expect(res.status, String(bad)).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe('handoff_invalid');
    }
    const form = await SELF.fetch(`${ORIGIN}/auth/desktop/redeem`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'code=x' });
    expect(form.status).toBe(415);
  });

  it('a disabled account cannot redeem', async () => {
    const who = await newUser(owner, `kapali-${++n}@desktop.test`, 'member');
    const code = await codeFor(who.cookie);
    await env.DB.prepare('UPDATE users SET disabled_at = ? WHERE id = ?').bind(Date.now(), who.id).run();
    const res = await redeem(code);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('handoff_invalid');
    expect((await env.DB.prepare(`SELECT COUNT(*) AS c FROM sessions WHERE user_id = ? AND client = 'desktop'`).bind(who.id).first<{ c: number }>())!.c).toBe(0);
  });

  it('pending accounts get a pending desktop session', async () => {
    const signup = await send('POST', '/auth/signup', null, {
      email: 'bekleyen@desktop.test',
      name: 'Bekleyen',
      key: b64url(crypto.getRandomValues(new Uint8Array(32))),
      salt: b64url(crypto.getRandomValues(new Uint8Array(16))),
    }, { 'CF-Connecting-IP': '198.51.100.7' });
    expect(await signup.json()).toEqual({ status: 'pending' });
    const code = await codeFor(cookieOf(signup));
    const res = await redeem(code);
    expect(res.status).toBe(200);
    const cookie = cookieOf(res);
    const m = await me(cookie);
    expect(m.status).toBe(200);
    expect(((await m.json()) as { user: { status: string } }).user.status).toBe('pending');
    // The same lock-out as a pending web session.
    const tree = await SELF.fetch(`${ORIGIN}/api/tree`, { headers: { cookie } });
    expect(tree.status).toBe(403);
    expect(((await tree.json()) as { code: string }).code).toBe('account_pending');
  });
});

describe('cron', () => {
  it('cron purges expired handoffs', async () => {
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare('INSERT INTO desktop_handoffs (code_hash, user_id, expires_at) VALUES (?, ?, ?)').bind('gone-handoff', owner.id, now - 1),
      env.DB.prepare('INSERT INTO desktop_handoffs (code_hash, user_id, expires_at) VALUES (?, ?, ?)').bind('live-handoff', owner.id, now + 60_000),
    ]);
    await worker.scheduled(createScheduledController({ scheduledTime: now, cron: '17 3 * * *' }), env as never);
    const hashes = (await env.DB.prepare('SELECT code_hash FROM desktop_handoffs').all<{ code_hash: string }>()).results.map((r) => r.code_hash);
    expect(hashes).toContain('live-handoff');
    expect(hashes).not.toContain('gone-handoff');
  });

  it('a deleted user takes its handoff rows along', async () => {
    const who = await newUser(owner, `silinen-${++n}@desktop.test`, 'guest');
    await codeFor(who.cookie);
    await env.DB.batch([
      env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(who.id),
      env.DB.prepare('DELETE FROM users WHERE id = ?').bind(who.id),
    ]);
    expect((await env.DB.prepare('SELECT COUNT(*) AS c FROM desktop_handoffs WHERE user_id = ?').bind(who.id).first<{ c: number }>())!.c).toBe(0);
  });
});
