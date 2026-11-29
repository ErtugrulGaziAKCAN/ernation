import type { Context } from 'hono';
import { getCookie } from 'hono/cookie';
import type { AppEnv } from '../env';
import { fromBase64url, randomToken, sha256Hex } from './crypto';
import { fail, SESSION_REQUIRED, type Role } from './http';

export type User = { id: string; email: string; name: string; role: Role };
/** The caller: `via` says which credential proved it; `tokenLabel` names an access token. */
export type AuthUser = User & { via: 'session' | 'token'; tokenLabel?: string };

export const SESSION_COOKIE = 'ern_session';
export const SESSION_MS = 30 * 86_400_000;
/** A session's expiry moves forward at most once per hour (one D1 write per hour of use). */
const SLIDE_AFTER_MS = 3_600_000;
const COOKIE_ATTRS = 'HttpOnly; Secure; SameSite=Lax; Path=/';

/** The insert for a new session, so callers can batch it with their own writes. */
export async function newSession(db: D1Database, userId: string, client: 'web' | 'desktop', now = Date.now()) {
  const token = randomToken();
  const hash = await sha256Hex(token);
  const expiresAt = now + SESSION_MS;
  const stmt = db
    .prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_seen_at, client) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(hash, userId, now, expiresAt, now, client);
  return { token, hash, expiresAt, stmt };
}

/** Create a session and return its raw token; only the token's SHA-256 is stored. */
export async function createSession(db: D1Database, userId: string, client: 'web' | 'desktop'): Promise<string> {
  const { token, stmt } = await newSession(db, userId, client);
  await stmt.run();
  return token;
}

export function setSessionCookie(c: Context, token: string) {
  c.header('Set-Cookie', `${SESSION_COOKIE}=${token}; ${COOKIE_ATTRS}; Max-Age=${SESSION_MS / 1000}`, { append: true });
}

export function clearSessionCookie(c: Context) {
  c.header('Set-Cookie', `${SESSION_COOKIE}=; ${COOKIE_ATTRS}; Max-Age=0`, { append: true });
}

/** The raw session token from the cookie, when it has the token shape. */
export function sessionToken(c: Context): string | null {
  const t = getCookie(c, SESSION_COOKIE);
  return t && fromBase64url(t, 32) ? t : null;
}

/**
 * The signed-in user from the session cookie, sliding the session to now + 30
 * days (and re-sending the cookie) when it was last moved over an hour ago.
 * One D1 round trip. Disabled users and expired sessions give null.
 */
async function userFromSession(c: Context<AppEnv>, token: string): Promise<User | null> {
  const db = c.env.DB;
  const hash = await sha256Hex(token);
  const now = Date.now();
  const [slide, found] = await db.batch([
    db.prepare(
      `UPDATE sessions SET last_seen_at = ?2, expires_at = ?3
       WHERE token_hash = ?1 AND expires_at > ?2 AND last_seen_at < ?4
         AND user_id IN (SELECT id FROM users WHERE disabled_at IS NULL)`,
    ).bind(hash, now, now + SESSION_MS, now - SLIDE_AFTER_MS),
    db.prepare(
      `SELECT u.id, u.email, u.name, u.role FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?1 AND s.expires_at > ?2 AND u.disabled_at IS NULL`,
    ).bind(hash, now),
  ]);
  const user = (found?.results[0] as User | undefined) ?? null;
  if (user && slide?.meta.changes) setSessionCookie(c, token);
  return user;
}

const BEARER = /^(?:[Bb][Ee][Aa][Rr][Ee][Rr]) (ern_[A-Za-z0-9_-]{43})$/; // scheme case-insensitive (RFC 7235), token exact
/** Last use is recorded at most once a minute per token (D1 writes are a quota). */
const USED_AFTER_MS = 60_000;

/** The user behind an access token, or null (unknown, revoked or disabled user). One D1 round trip. */
async function userFromToken(c: Context<AppEnv>, token: string): Promise<AuthUser | null> {
  const db = c.env.DB;
  const hash = await sha256Hex(token);
  const now = Date.now();
  const [, found] = await db.batch([
    db.prepare(
      `UPDATE api_tokens SET last_used_at = ?2
       WHERE token_hash = ?1 AND revoked_at IS NULL AND (last_used_at IS NULL OR last_used_at < ?3)
         AND user_id IN (SELECT id FROM users WHERE disabled_at IS NULL)`,
    ).bind(hash, now, now - USED_AFTER_MS),
    db.prepare(
      `SELECT u.id, u.email, u.name, u.role, t.label FROM api_tokens t JOIN users u ON u.id = t.user_id
       WHERE t.token_hash = ?1 AND t.revoked_at IS NULL AND u.disabled_at IS NULL`,
    ).bind(hash),
  ]);
  const row = found?.results[0] as (User & { label: string }) | undefined;
  if (!row) return null;
  const { label, ...user } = row;
  return { ...user, via: 'token', tokenLabel: label };
}

/**
 * The caller, or a 401. A well-formed `Authorization: Bearer ern_…` header is
 * the only credential then considered (a bad token never falls back to the
 * cookie); a malformed Authorization header is a 401 too.
 */
export async function requireUser(c: Context<AppEnv>): Promise<AuthUser> {
  const cached = c.get('user');
  if (cached) return cached;
  const header = c.req.header('authorization');
  let user: AuthUser | null = null;
  if (header !== undefined) {
    const m = BEARER.exec(header);
    user = m ? await userFromToken(c, m[1]!) : null;
  } else {
    const token = sessionToken(c);
    const s = token ? await userFromSession(c, token) : null;
    user = s && { ...s, via: 'session' };
  }
  if (!user) fail(401, SESSION_REQUIRED);
  c.set('user', user);
  return user;
}

/**
 * Daily cron cleanup of sign-in leftovers: sessions past their expiry, and
 * login backoff rows (login_attempts) whose last failure is over a day old and
 * that hold no running lockout. One batched D1 call.
 */
export async function purgeAuthLeftovers(db: D1Database, now: number) {
  const [sessions, attempts] = await db.batch([
    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now),
    db.prepare('DELETE FROM login_attempts WHERE last_failure_at < ?1 AND locked_until <= ?2').bind(now - 86_400_000, now),
  ]);
  return { sessions: sessions?.meta.changes ?? 0, attempts: attempts?.meta.changes ?? 0 };
}
