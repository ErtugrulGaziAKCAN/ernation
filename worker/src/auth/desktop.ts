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
// A refused desktop Google sign-in (the callback's refusal codes) gets a
// page that opens ernation://auth?error=<code>&state=<dstate> instead of the
// sign-in page: the app, still waiting, shows the refusal. The link carries
// no code and no session token; the app acts on it only for a state it issued.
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

/** Set by the Google callback of a desktop flow: the app's state, for /handoff only. */
export function setDesktopFlowCookie(c: Context, dstate: string) {
  c.header('Set-Cookie', `${FLOW_COOKIE}=${dstate}; ${FLOW_ATTRS}; Max-Age=${FLOW_MAX_AGE_S}`, { append: true });
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * A small page in Turkish then English: no script, no external asset, never
 * cached, never framed. Colours are the web app's theme tokens (AA in both themes).
 */
function page(c: Context, status: 200 | 400 | 401, body: { tr: string; en: string; href: string; link: { tr: string; en: string } }, refresh?: string) {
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

/**
 * The browser's answer to a refused desktop Google sign-in: it hands the
 * refusal code back to the app (which has the texts) with the app's state.
 * `code` is one of the fixed refusal codes and `dstate` the flow cookie's
 * checked 32-byte state, so both are safe in the link.
 */
export function desktopRefusal(c: Context, code: GoogleRefusal, dstate: string) {
  const url = `ernation://auth?error=${code}&state=${dstate}`;
  return page(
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
    return page(c, 401, { tr: 'Oturumun yok; önce tarayıcıda giriş yap.', en: 'You are not logged in; log in in the browser first.', href: '/login', link: LOGIN });
  }
  // No desktop Google sign-in just finished here (or a state that is not its own): no code.
  const query = c.req.query('dstate');
  if (!fromBase64url(state, 32) || (query !== undefined && !(await textEqual(query, state as string)))) {
    return page(c, 400, { tr: 'Bu giriş bağlantısı geçersiz; uygulamadan yeniden dene.', en: 'This sign-in link is not valid; try again from the app.', href: '/', link: { tr: "ErNation'a dön", en: 'Back to ErNation' } });
  }
  const code = randomToken();
  await c.env.DB.prepare('INSERT INTO desktop_handoffs (code_hash, user_id, expires_at) VALUES (?, ?, ?)')
    .bind(await sha256Hex(code), user.id, Date.now() + HANDOFF_MS)
    .run();
  const url = `ernation://auth?code=${code}&state=${state}`;
  return page(
    c,
    200,
    { tr: 'Giriş tamam. ErNation uygulaması açılıyor…', en: 'You’re signed in. Opening the ErNation app…', href: url, link: OPEN_APP },
    url,
  );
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

/** Daily cron: drop handoff codes past their 60 s. */
export async function purgeDesktopHandoffs(db: D1Database, now: number) {
  const r = await db.prepare('DELETE FROM desktop_handoffs WHERE expires_at <= ?').bind(now).run();
  return { handoffs: r.meta.changes ?? 0 };
}
