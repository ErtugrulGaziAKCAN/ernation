import type { Context } from 'hono';
import { getCookie } from 'hono/cookie';
import type { AppEnv } from '../env';
import { fromBase64url, randomToken, sha256Hex } from './crypto';
import { fail, type Role } from './http';

export type User = { id: string; email: string; name: string; role: Role };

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

/**
 * The signed-in user, or a 401. Each credential kind is one resolver; Task 8
 * adds `Authorization: Bearer ern_…` as another one ahead of the cookie.
 */
export async function requireUser(c: Context<AppEnv>): Promise<User> {
  const cached = c.get('user');
  if (cached) return cached;
  const token = sessionToken(c);
  const user = token ? await userFromSession(c, token) : null;
  if (!user) fail(401, 'Oturum açmanız gerekiyor.');
  c.set('user', user);
  return user;
}
