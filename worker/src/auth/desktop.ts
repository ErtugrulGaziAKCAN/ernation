import type { GoogleRefusal } from '@ernation/shared';
import { Hono, type Context } from 'hono';
import { getCookie } from 'hono/cookie';
import type { AppEnv } from '../env';
import { fromBase64url, randomToken, sha256Hex, textEqual } from './crypto';
import { errorBody, jsonBody } from './http';
import { SESSION_INSERT, SESSION_MS, setSessionCookie, userFromSessionCookie } from './session';

// Google sign-in from the desktop app (Plan 2 Task 7). Google refuses sign-in
// inside embedded app windows, so the app opens /auth/google/start?desktop=1
// in the system browser with a random state of its own (dstate). After the
// callback the browser holds a session and lands here: /handoff stores the
// user under a one-time code (only its SHA-256, 60 s) and sends the browser to
// ernation://auth?code=…&state=<dstate>. The app redeems a code only when the
// state is one it asked for, and gets its own desktop session from /redeem;
// the browser keeps its own. The handoff row holds no session token.
//
// A refused desktop Google sign-in (the callback's refusal codes) from a shell
// that says it understands it (start?derror=1) gets a page that opens
// ernation://auth?error=<code>&state=<dstate> instead of the sign-in page: the
// app, still waiting, shows the refusal. The link carries no code and no
// session token; the app acts on it only for a state it issued. Older shells
// send no derror and keep the plain /login?error=<code> redirect.
//
// Only the app's latest attempt may finish. When the app gives an attempt up
// (Vazgeç, Tekrar dene, its wait ran out) it posts the state to /cancel; the
// callback and /handoff then refuse that flow with a page saying the app
// cancelled it, and hand over nothing. /cancel has no session, so it is capped
// per address and per day (register_quota, like sign-up).
//
// /handoff answers only right after a desktop Google callback in this
// browser: the callback leaves the dstate in a 2-minute, single-use cookie
// (ern_desktop). A signed-in browser opened on /handoff by another site or
// another program gets no code.

export const desktop = new Hono<AppEnv>();

const HANDOFF_MS = 60_000;
const MAX_BODY = 1024;
const FLOW_COOKIE = 'ern_desktop';
const FLOW_ATTRS = 'HttpOnly; Secure; SameSite=Lax; Path=/auth/desktop';
const FLOW_MAX_AGE_S = 120;
/** A cancel lasts as long as the browser's Google flow cookie can (ern_oauth, 10 minutes). */
const CANCEL_MS = 600_000;
const CANCEL_PER_IP = 60;
const CANCEL_ALL = 2000;
const dayOf = (now: number) => new Date(now).toISOString().slice(0, 10);

/** Set by the Google callback of a desktop flow: the app's state, for /handoff only. */
export function setDesktopFlowCookie(c: Context, dstate: string) {
  c.header('Set-Cookie', `${FLOW_COOKIE}=${dstate}; ${FLOW_ATTRS}; Max-Age=${FLOW_MAX_AGE_S}`, { append: true });
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * A small page in Turkish then English: no script, no external asset, never
 * cached, never framed. Colours are the web app's theme tokens (AA in both themes).
 */
export function authPage(c: Context, status: 200 | 400 | 401, body: { tr: string; en: string; href: string; link: { tr: string; en: string } }, refresh?: string) {
  const html = `<!doctype html>
<html lang="tr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
${refresh ? `<meta http-equiv="refresh" content="0;url=${esc(refresh)}">\n` : ''}<title>ErNation</title>
<style>
:root { color-scheme: light dark; --bg: #ffffff; --fg: #2c2c2b; --muted: #5a5752; --btn: #2078cf; --btn-fg: #ffffff; }
@media (prefers-color-scheme: dark) { :root { --bg: #191919; --fg: #f0efed; --muted: #c4c1bb; } }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg); color: var(--fg);
  font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
main { max-width: 420px; padding: 24px; text-align: center; }
p { margin: 0 0 8px; }
p[lang="en"] { color: var(--muted); }
a { display: inline-block; margin-top: 16px; padding: 8px 16px; border-radius: 6px; background: var(--btn); color: var(--btn-fg);
  text-decoration: none; font-weight: 600; }
a:focus-visible { outline: 2px solid var(--fg); outline-offset: 2px; }
</style>
</head>
<body>
<main>
<p>${esc(body.tr)}</p>
<p lang="en">${esc(body.en)}</p>
<a href="${esc(body.href)}">${esc(body.link.tr)} / <span lang="en">${esc(body.link.en)}</span></a>
</main>
</body>
</html>
`;
  return c.body(html, status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  });
}

const LOGIN = { tr: 'Giriş yap', en: 'Log in' };
const OPEN_APP = { tr: "ErNation'ı aç", en: 'Open ErNation' };
const BACK = { tr: "ErNation'a dön", en: 'Back to ErNation' };

/** The browser's answer to a desktop attempt the app cancelled (or replaced with a newer one). */
export const cancelledPage = (c: Context) =>
  authPage(c, 400, {
    tr: 'ErNation uygulaması bu girişi iptal etti; uygulamada oturum açılmadı. Gerekirse uygulamadan yeniden dene.',
    en: 'The ErNation app cancelled this sign-in, so the app was not signed in. Start again from the app if you need to.',
    href: '/',
    link: BACK,
  });

/** A live cancel for this desktop state (one row or none): the Google callback reads it in its batch. */
export const cancelLookup = async (db: D1Database, dstate: string, now: number) =>
  db.prepare('SELECT 1 AS cancelled FROM desktop_cancels WHERE state_hash = ? AND expires_at > ?').bind(await sha256Hex(dstate), now);

/**
 * The browser's answer to a refused desktop Google sign-in: it hands the
 * refusal code back to the app (which has the texts) with the app's state.
 * `code` is one of the fixed refusal codes and `dstate` the flow cookie's
 * checked 32-byte state, so both are safe in the link.
 */
export function desktopRefusal(c: Context, code: GoogleRefusal, dstate: string) {
  const url = `ernation://auth?error=${code}&state=${dstate}`;
  return authPage(
    c,
    200,
    {
      tr: 'Google ile giriş tamamlanamadı. Nedenini ErNation uygulaması gösterecek.',
      en: 'Google sign-in did not finish. The ErNation app will show why.',
      href: url,
      link: OPEN_APP,
    },
    url,
  );
}

desktop.get('/handoff', async (c) => {
  // The flow cookie is single-use: every answer from here clears it.
  const state = getCookie(c, FLOW_COOKIE);
  c.header('Set-Cookie', `${FLOW_COOKIE}=; ${FLOW_ATTRS}; Max-Age=0`, { append: true });
  // The browser session only: an access token in an Authorization header is not one.
  const user = await userFromSessionCookie(c);
  if (!user) {
    return authPage(c, 401, { tr: 'Oturumun yok; önce tarayıcıda giriş yap.', en: 'You are not logged in; log in in the browser first.', href: '/login', link: LOGIN });
  }
  // No desktop Google sign-in just finished here (or a state that is not its own): no code.
  const query = c.req.query('dstate');
  if (!fromBase64url(state, 32) || (query !== undefined && !(await textEqual(query, state as string)))) {
    return authPage(c, 400, { tr: 'Bu giriş bağlantısı geçersiz; uygulamadan yeniden dene.', en: 'This sign-in link is not valid; try again from the app.', href: '/', link: BACK });
  }
  const code = randomToken();
  const now = Date.now();
  // No code for an attempt the app cancelled after the callback ran (the callback refuses the earlier ones).
  const r = await c.env.DB.prepare(
    `INSERT INTO desktop_handoffs (code_hash, user_id, expires_at)
     SELECT ?1, ?2, ?3 WHERE NOT EXISTS (SELECT 1 FROM desktop_cancels WHERE state_hash = ?4 AND expires_at > ?5)`,
  )
    .bind(await sha256Hex(code), user.id, now + HANDOFF_MS, await sha256Hex(state as string), now)
    .run();
  if (r.meta.changes !== 1) return cancelledPage(c);
  const url = `ernation://auth?code=${code}&state=${state}`;
  return authPage(
    c,
    200,
    { tr: 'Giriş tamam. ErNation uygulaması açılıyor…', en: 'You’re signed in. Opening the ErNation app…', href: url, link: OPEN_APP },
    url,
  );
});

desktop.post('/cancel', async (c) => {
  c.header('Cache-Control', 'no-store');
  const b = await jsonBody(c, MAX_BODY);
  if (!fromBase64url(b.state, 32)) return c.json(errorBody('invalid_request'), 400);
  const db = c.env.DB;
  const now = Date.now();
  const day = dayOf(now);
  const ip = `dcancel:ip:${c.req.header('CF-Connecting-IP') ?? 'unknown'}`;
  const below = 'COALESCE((SELECT n FROM register_quota WHERE day = ?3 AND key = ?4), 0) < ?5 AND COALESCE((SELECT n FROM register_quota WHERE day = ?3 AND key = ?6), 0) < ?7';
  const hash = await sha256Hex(b.state as string);
  const until = now + CANCEL_MS;
  // This request's own row (a cancel always gets a fresh expiry): only a stored cancel counts.
  const mine = 'EXISTS (SELECT 1 FROM desktop_cancels WHERE state_hash = ?1 AND expires_at = ?2)';
  // One batch: the cancel is stored only under both caps.
  const [stored] = await db.batch([
    db.prepare(
      `INSERT INTO desktop_cancels (state_hash, expires_at) SELECT ?1, ?2 WHERE ${below}
       ON CONFLICT (state_hash) DO UPDATE SET expires_at = excluded.expires_at`,
    ).bind(hash, until, day, ip, CANCEL_PER_IP, 'dcancel:all', CANCEL_ALL),
    db.prepare(
      `INSERT INTO register_quota (day, key, n) SELECT ?3, ?4, 1 WHERE ${mine}
       ON CONFLICT (day, key) DO UPDATE SET n = n + 1`,
    ).bind(hash, until, day, ip),
    db.prepare(
      `INSERT INTO register_quota (day, key, n) SELECT ?3, 'dcancel:all', 1 WHERE ${mine}
       ON CONFLICT (day, key) DO UPDATE SET n = n + 1`,
    ).bind(hash, until, day),
  ]);
  if (stored?.meta.changes !== 1) return c.json(errorBody('too_many_attempts'), 429);
  return c.json({ ok: true });
});

desktop.post('/redeem', async (c) => {
  c.header('Cache-Control', 'no-store');
  const b = await jsonBody(c, MAX_BODY);
  const invalid = () => c.json(errorBody('handoff_invalid'), 400);
  if (!fromBase64url(b.code, 32)) return invalid();
  const db = c.env.DB;
  const now = Date.now();
  const hash = await sha256Hex(b.code as string);
  const token = randomToken();
  // One batch (one transaction): the session exists only if the code is live and the
  // account enabled, and the code is gone either way, so a second redeem finds nothing.
  const [inserted] = await db.batch([
    db.prepare(
      `INSERT INTO sessions ${SESSION_INSERT}
       SELECT ?1, h.user_id, ?2, ?3, ?2, 'desktop' FROM desktop_handoffs h JOIN users u ON u.id = h.user_id
       WHERE h.code_hash = ?4 AND h.expires_at > ?2 AND u.disabled_at IS NULL`,
    ).bind(await sha256Hex(token), now, now + SESSION_MS, hash),
    db.prepare('DELETE FROM desktop_handoffs WHERE code_hash = ?').bind(hash),
  ]);
  if (inserted?.meta.changes !== 1) return invalid();
  setSessionCookie(c, token);
  return c.json({ ok: true });
});

/** Daily cron: drop handoff codes past their 60 s and cancels past their 10 minutes (one D1 call). */
export async function purgeDesktopHandoffs(db: D1Database, now: number) {
  const [h, k] = await db.batch([
    db.prepare('DELETE FROM desktop_handoffs WHERE expires_at <= ?').bind(now),
    db.prepare('DELETE FROM desktop_cancels WHERE expires_at <= ?').bind(now),
  ]);
  return { handoffs: h?.meta.changes ?? 0, cancels: k?.meta.changes ?? 0 };
}
