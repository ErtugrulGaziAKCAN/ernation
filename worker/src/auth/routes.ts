import { Hono, type Context } from 'hono';
import type { AppEnv } from '../env';
import { fromBase64url, sha256Hex, textEqual } from './crypto';
import { cleanName, fail, jsonBody, normalizeEmail, requireJson, ROLES, UUID, type Role } from './http';
import { requireInviteablePage } from '../acl/share';
import { desktop } from './desktop';
import { google } from './google';
import { isPendingEmail } from '../users/signups';
import { createInvite, createReset, inviteUrl, joinInvite, PAGE_LEVELS } from './invites';
import { createPendingUser } from './signup';
import { ownNameSql } from '../import/users';
import { checkLogin, clearAttempts, hashKey, parseKey, parseSalt, saltFor } from './password';
import { clearSessionCookie, hasCapability, isAgent, newSession, requireUser, sessionToken, setSessionCookie } from './session';

export const auth = new Hono<AppEnv>();

const MAX_BODY = 4096;

// Every POST must be a small JSON object. Requiring application/json means a
// cross-site form cannot post here without a CORS preflight (login CSRF).
auth.use('*', async (c, next) => {
  if (c.req.method !== 'POST') return next();
  requireJson(c);
  await next();
});

// Mounted after the middleware above so it covers any POST under /auth/google and /auth/desktop too.
auth.route('/google', google);
auth.route('/desktop', desktop);

const body = (c: Context<AppEnv>) => jsonBody(c, MAX_BODY);

const emailOf = (v: unknown) => normalizeEmail(v) ?? fail(400, 'invalid_email');
const origin = (c: Context) => new URL(c.req.url).origin;

auth.post('/invite', async (c) => {
  const b = await body(c);
  const bootstrap = c.req.header('x-bootstrap');
  if (bootstrap !== undefined) {
    // First owner: allowed only with the Worker secret and only while there are no users.
    const secret = c.env.BOOTSTRAP_SECRET;
    if (!secret || !(await textEqual(bootstrap, secret))) fail(403, 'bootstrap_secret_invalid');
    const email = emailOf(b.email);
    const token = await createInvite(c.env.DB, { email, role: 'owner', pageId: null, level: null, createdBy: 'bootstrap' }, 'bootstrap');
    if (!token) fail(403, 'bootstrap_done');
    return c.json({ url: inviteUrl(origin(c), token) });
  }

  const me = await requireUser(c);
  // R12: a leaked access token must not be able to let new people in.
  if (isAgent(me)) fail(403, 'invite_session_required');
  if (me.role !== 'owner' && me.role !== 'membership_admin') fail(403, 'invite_not_allowed');
  const email = emailOf(b.email);
  const role = b.role as Role;
  if (!ROLES.includes(role)) fail(400, 'invalid_role');
  // A membership admin adds members and guests only (spec §7).
  if (me.role === 'membership_admin' && role !== 'member' && role !== 'guest') fail(403, 'invite_role_owner_only');
  let pageId: string | null = null;
  let level: string | null = null;
  if (b.page_id !== undefined || b.level !== undefined) {
    if (role !== 'guest') fail(400, 'page_invite_guest_only');
    if (typeof b.page_id !== 'string' || !UUID.test(b.page_id)) fail(400, 'invalid_page');
    if (!PAGE_LEVELS.includes(b.level as (typeof PAGE_LEVELS)[number])) fail(400, 'invalid_level');
    pageId = b.page_id;
    level = b.level as string;
    // The inviter must be able to share that page (Task 6 review): 404 / 403 / 409.
    await requireInviteablePage(c.env.DB, me, pageId);
  }
  const token = await createInvite(c.env.DB, { email, role, pageId, level, createdBy: me.id }, 'invite');
  if (!token) fail(409, (await isPendingEmail(c.env.DB, email)) ? 'account_pending_approval' : 'account_exists');
  return c.json({ url: inviteUrl(origin(c), token) });
});

auth.post('/reset', async (c) => {
  const b = await body(c);
  const me = await requireUser(c);
  if (isAgent(me)) fail(403, 'invite_session_required');
  if (me.role !== 'owner') fail(403, 'reset_owner_only');
  const email = emailOf(b.email);
  const token = await createReset(c.env.DB, email, me.id);
  if (!token) {
    if (await isPendingEmail(c.env.DB, email)) fail(409, 'account_pending_approval');
    fail(404, 'account_not_found');
  }
  return c.json({ url: inviteUrl(origin(c), token) });
});

auth.get('/salt', async (c) => {
  const email = emailOf(c.req.query('email'));
  return c.json({ salt: await saltFor(c.env.DB, email) });
});

auth.post('/join', async (c) => {
  const b = await body(c);
  if (!fromBase64url(b.token, 32)) fail(404, 'invite_invalid');
  const key = parseKey(b.key) ?? fail(400, 'invalid_key');
  const salt = parseSalt(b.salt) ?? fail(400, 'invalid_salt');
  const name = cleanName(b.name);
  const { user, sessionToken: token } = await joinInvite(c.env.DB, { token: b.token as string, name, key, salt });
  setSessionCookie(c, token);
  return c.json({ user });
});

auth.post('/signup', async (c) => {
  const b = await body(c);
  const email = emailOf(b.email);
  const name = cleanName(b.name) ?? fail(400, 'name_required');
  const key = parseKey(b.key) ?? fail(400, 'invalid_key');
  const salt = parseSalt(b.salt) ?? fail(400, 'invalid_salt');
  const r = await createPendingUser(
    c.env.DB,
    { email, name, pwSalt: salt, pwHash: await hashKey(key), googleSub: null, via: 'password' },
    c.req.header('CF-Connecting-IP') ?? 'unknown',
  );
  if (!r.ok) {
    if (r.reason === 'closed') fail(403, 'signup_closed');
    if (r.reason === 'limited') fail(429, 'signup_limited');
    // R10: an invited email joins through the invite link or Google, never by claiming it here.
    if (r.reason === 'invite_link') fail(409, 'invite_use_link');
    fail(409, 'account_exists');
  }
  setSessionCookie(c, r.sessionToken);
  return c.json({ status: r.status });
});

auth.post('/login', async (c) => {
  const b = await body(c);
  const email = emailOf(b.email);
  const key = parseKey(b.key) ?? fail(400, 'invalid_key');
  const db = c.env.DB;
  const now = Date.now();
  const r = await checkLogin(db, email, key, now);
  if (!r.ok) {
    if (r.retryAfter !== null) {
      fail(429, 'too_many_attempts', { headers: { 'Retry-After': String(r.retryAfter) } });
    }
    fail(401, 'wrong_credentials');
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

// The caller with what the settings window shows (avatar, preferences,
// whether a password is set). D1 builds the JSON; prefs is stored JSON text.
auth.get('/me', async (c) => {
  const me = await requireUser(c, { allowPending: true });
  const row = await c.env.DB.prepare(
    // The email only for a credential holding read_user_email (a token may lack it; P7-R51).
    // A pending request of an imported row sees its own address's name, not the imported person's (ownNameSql).
    `SELECT json_object('id', id,${hasCapability(me, 'read_user_email') ? " 'email', email," : ''} 'name', ${ownNameSql('users')}, 'role', ?2, 'status', ?3, 'avatar', avatar, 'prefs', json(prefs),
       'has_password', json(CASE WHEN pw_hash IS NULL THEN 'false' ELSE 'true' END),
       'has_google', json(CASE WHEN google_sub IS NULL THEN 'false' ELSE 'true' END)) AS user FROM users WHERE id = ?1`,
  ).bind(me.id, me.role, me.status).first<{ user: string }>();
  if (!row) fail(401, 'session_required');
  return c.body(`{"user":${row.user}}`, 200, { 'content-type': 'application/json; charset=UTF-8' });
});

// "Tüm cihazlardan çıkış": every session of the caller ends, this one too.
// Access tokens are left alone (Erişim anahtarları manages them).
auth.post('/logout-all', async (c) => {
  const me = await requireUser(c, { allowPending: true });
  if (isAgent(me)) fail(403, 'account_session_required');
  await c.env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(me.id).run();
  clearSessionCookie(c);
  return c.json({ ok: true });
});

// Password change (parity: set or change). The browser sends the key derived
// from the current password with the stored salt, and a new key with a new
// salt. An account without a password (Google only) sets one without a
// current key. A wrong current key counts as a failed sign-in (same backoff).
// The other sessions and unused reset links end; this session stays.
auth.post('/password', async (c) => {
  const b = await body(c);
  const me = await requireUser(c);
  if (isAgent(me)) fail(403, 'account_session_required');
  const key = parseKey(b.key) ?? fail(400, 'invalid_key');
  const salt = parseSalt(b.salt) ?? fail(400, 'invalid_salt');
  const db = c.env.DB;
  const now = Date.now();
  const row = await db.prepare('SELECT pw_hash, pw_salt FROM users WHERE id = ?').bind(me.id).first<{ pw_hash: string | null; pw_salt: string | null }>();
  const old = row?.pw_hash ?? null;
  // A new password gets a new salt.
  if (row?.pw_salt === salt) fail(400, 'salt_reused');
  if (old !== null) await requireCurrentKey(c, me, b.current_key, now);
  const token = sessionToken(c);
  const current = token ? await sha256Hex(token) : '';
  const [update] = await db.batch([
    // Only while the stored hash is still the one checked above (no lost update).
    db.prepare('UPDATE users SET pw_salt = ?2, pw_hash = ?3 WHERE id = ?1 AND pw_hash IS ?4').bind(me.id, salt, await hashKey(key), old),
    db.prepare('DELETE FROM sessions WHERE user_id = ?1 AND token_hash <> ?2 AND (SELECT pw_salt FROM users WHERE id = ?1) = ?3').bind(me.id, current, salt),
    db.prepare('UPDATE invites SET used_at = ?2 WHERE email = ?1 AND used_at IS NULL AND (SELECT pw_salt FROM users WHERE id = ?3) = ?4')
      .bind(me.email, now, me.id, salt),
    clearAttempts(db, me.email),
  ]);
  if (!update?.meta.changes) fail(409, 'password_conflict');
  return c.json({ ok: true });
});

/**
 * The current password's key, checked like a sign-in (same backoff): 400
 * when missing, 403 when wrong, 429 + Retry-After while locked.
 */
async function requireCurrentKey(c: Context<AppEnv>, me: { id: string; email: string }, raw: unknown, now: number) {
  const current = parseKey(raw) ?? fail(400, 'current_password_required');
  const r = await checkLogin(c.env.DB, me.email, current, now);
  if (!r.ok) {
    if (r.retryAfter !== null) fail(429, 'too_many_attempts', { headers: { 'Retry-After': String(r.retryAfter) } });
    fail(403, 'wrong_current_password');
  }
  if (r.user.id !== me.id) fail(403, 'wrong_current_password');
}

// Remove the password (parity "Hesap: şifre … kaldırma"): only while a Google
// account is linked, so the account keeps a way in; needs the current key.
// The other sessions end; this one stays.
auth.post('/password/remove', async (c) => {
  const b = await body(c);
  const me = await requireUser(c);
  if (isAgent(me)) fail(403, 'account_session_required');
  const db = c.env.DB;
  const now = Date.now();
  const row = await db.prepare('SELECT pw_hash, google_sub FROM users WHERE id = ?').bind(me.id).first<{ pw_hash: string | null; google_sub: string | null }>();
  if (!row?.pw_hash) fail(409, 'no_password');
  if (!row.google_sub) fail(409, 'google_required');
  await requireCurrentKey(c, me, b.current_key, now);
  const token = sessionToken(c);
  const current = token ? await sha256Hex(token) : '';
  const [update] = await db.batch([
    db.prepare('UPDATE users SET pw_salt = NULL, pw_hash = NULL WHERE id = ?1 AND pw_hash = ?2 AND google_sub IS NOT NULL').bind(me.id, row.pw_hash),
    db.prepare('DELETE FROM sessions WHERE user_id = ?1 AND token_hash <> ?2 AND (SELECT pw_hash FROM users WHERE id = ?1) IS NULL').bind(me.id, current),
    clearAttempts(db, me.email),
  ]);
  if (!update?.meta.changes) fail(409, 'password_conflict');
  return c.json({ ok: true });
});
