import { Hono, type Context } from 'hono';
import type { AppEnv } from '../env';
import { fromBase64url, sha256Hex, textEqual } from './crypto';
import { fail, normalizeEmail, ROLES, type Role } from './http';
import { createInvite, createReset, inviteUrl, joinInvite, PAGE_LEVELS } from './invites';
import { checkLogin, clearAttempts, parseKey, parseSalt, saltFor } from './password';
import { clearSessionCookie, newSession, requireUser, sessionToken, setSessionCookie } from './session';

export const auth = new Hono<AppEnv>();

const MAX_BODY = 4096;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Every POST must be a small JSON object. Requiring application/json means a
// cross-site form cannot post here without a CORS preflight (login CSRF).
auth.use('*', async (c, next) => {
  if (c.req.method !== 'POST') return next();
  if (!(c.req.header('content-type') ?? '').toLowerCase().startsWith('application/json')) fail(415, 'İstek JSON olmalı.');
  await next();
});

async function body(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  // Refuse by the declared size before reading, then by the real byte size.
  if (Number(c.req.header('content-length') ?? 0) > MAX_BODY) fail(413, 'İstek çok büyük.');
  const text = await c.req.text();
  if (new TextEncoder().encode(text).byteLength > MAX_BODY) fail(413, 'İstek çok büyük.');
  let v: unknown;
  try {
    v = text ? JSON.parse(text) : {};
  } catch {
    fail(400, 'Geçersiz istek.');
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) fail(400, 'Geçersiz istek.');
  return v as Record<string, unknown>;
}

/** A display name without control characters, at most 100 code points (emoji stay whole); null if empty. */
function cleanName(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const n = Array.from(v.replace(/\p{Cc}/gu, '').trim()).slice(0, 100).join('').trim();
  return n || null;
}

const emailOf = (v: unknown) => normalizeEmail(v) ?? fail(400, 'Geçerli bir e-posta adresi yazın.');
const origin = (c: Context) => new URL(c.req.url).origin;

auth.post('/invite', async (c) => {
  const b = await body(c);
  const bootstrap = c.req.header('x-bootstrap');
  if (bootstrap !== undefined) {
    // First owner: allowed only with the Worker secret and only while there are no users.
    const secret = c.env.BOOTSTRAP_SECRET;
    if (!secret || !(await textEqual(bootstrap, secret))) fail(403, 'Kurulum anahtarı geçersiz.');
    const email = emailOf(b.email);
    const token = await createInvite(c.env.DB, { email, role: 'owner', pageId: null, level: null, createdBy: 'bootstrap' }, 'bootstrap');
    if (!token) fail(403, 'Kurulum tamamlanmış; davetleri sahip oluşturur.');
    return c.json({ url: inviteUrl(origin(c), token) });
  }

  const me = await requireUser(c);
  if (me.role !== 'owner' && me.role !== 'membership_admin') fail(403, 'Davet oluşturma yetkiniz yok.');
  const email = emailOf(b.email);
  const role = b.role as Role;
  if (!ROLES.includes(role)) fail(400, 'Geçersiz rol.');
  // A membership admin adds members and guests only (spec §7).
  if (me.role === 'membership_admin' && role !== 'member' && role !== 'guest') fail(403, 'Bu rolle yalnız çalışma alanı sahibi davet edebilir.');
  let pageId: string | null = null;
  let level: string | null = null;
  if (b.page_id !== undefined || b.level !== undefined) {
    if (role !== 'guest') fail(400, 'Sayfa daveti yalnız misafir için olur.');
    if (typeof b.page_id !== 'string' || !UUID.test(b.page_id)) fail(400, 'Geçersiz sayfa.');
    if (!PAGE_LEVELS.includes(b.level as (typeof PAGE_LEVELS)[number])) fail(400, 'Geçersiz izin seviyesi.');
    pageId = b.page_id;
    level = b.level as string;
  }
  const token = await createInvite(c.env.DB, { email, role, pageId, level, createdBy: me.id }, 'invite');
  if (!token) fail(409, 'Bu e-postayla kayıtlı bir hesap zaten var.');
  return c.json({ url: inviteUrl(origin(c), token) });
});

auth.post('/reset', async (c) => {
  const b = await body(c);
  const me = await requireUser(c);
  if (me.role !== 'owner') fail(403, 'Şifre sıfırlama bağlantısını yalnız çalışma alanı sahibi oluşturur.');
  const token = await createReset(c.env.DB, emailOf(b.email), me.id);
  if (!token) fail(404, 'Bu e-postayla kayıtlı bir hesap yok.');
  return c.json({ url: inviteUrl(origin(c), token) });
});

auth.get('/salt', async (c) => {
  const email = emailOf(c.req.query('email'));
  return c.json({ salt: await saltFor(c.env.DB, email) });
});

auth.post('/join', async (c) => {
  const b = await body(c);
  if (!fromBase64url(b.token, 32)) fail(404, 'Davet bağlantısı geçersiz.');
  const key = parseKey(b.key) ?? fail(400, 'Geçersiz şifre anahtarı.');
  const salt = parseSalt(b.salt) ?? fail(400, 'Geçersiz tuz.');
  const name = cleanName(b.name);
  const { user, sessionToken: token } = await joinInvite(c.env.DB, { token: b.token as string, name, key, salt });
  setSessionCookie(c, token);
  return c.json({ user });
});

auth.post('/login', async (c) => {
  const b = await body(c);
  const email = emailOf(b.email);
  const key = parseKey(b.key) ?? fail(400, 'Geçersiz şifre anahtarı.');
  const db = c.env.DB;
  const now = Date.now();
  const r = await checkLogin(db, email, key, now);
  if (!r.ok) {
    if (r.retryAfter !== null) {
      fail(429, 'Çok fazla hatalı deneme. Biraz bekleyip yeniden deneyin.', { 'Retry-After': String(r.retryAfter) });
    }
    fail(401, 'E-posta ya da şifre hatalı.');
  }
  const session = await newSession(db, r.user.id, 'web', now);
  await db.batch([
    clearAttempts(db, email),
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND expires_at <= ?').bind(r.user.id, now),
    session.stmt,
  ]);
  setSessionCookie(c, session.token);
  return c.json({ user: r.user });
});

auth.post('/logout', async (c) => {
  const token = sessionToken(c);
  if (token) await c.env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256Hex(token)).run();
  clearSessionCookie(c);
  return c.json({ ok: true });
});

auth.get('/me', async (c) => c.json({ user: await requireUser(c) }));
