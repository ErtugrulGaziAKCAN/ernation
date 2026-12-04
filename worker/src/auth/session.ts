import { ALL_CAPABILITIES, isCapability, type Capability } from '@ernation/shared';
import type { Context } from 'hono';
import { getCookie } from 'hono/cookie';
import { MAINTENANCE_SQL, maintenanceApplies, maintenanceIn, restoreModeOn } from '../maintenance';
import type { AppEnv } from '../env';
import { apiCapability } from '../v1/api-capability';
import { fromBase64url, randomToken, sha256Hex } from './crypto';
import { fail, type Role } from './http';

export type AccountStatus = 'active' | 'pending';
export type User = { id: string; email: string; name: string; role: Role };
/** A user with the account state the sign-in lookups read. */
export type StatusUser = User & { status: AccountStatus };
/**
 * The connection an agent came through (spec §8): `id` is what the change log
 * stores in changes.via (`t:<api_tokens.id>` or `o:<oauth_grants.id>`), `label`
 * what people read ("Claude Code" for a token, "Claude — OAuth" for a grant).
 */
export type Connection = { id: string; label: string };
/**
 * The caller: `via` says which credential proved it (the web session, an
 * access token or an OAuth connection of the MCP connector); `tokenLabel` names
 * an access token; `connection` is set for both kinds of agent. `inbox_seq`
 * moves with every notification the person gets (Plan 6 Task 3), read with the
 * credential, so a poll learns of new Inbox items without another read.
 * `capabilities` are what the credential may do with the person's rights (Plan 7 Task 1): an
 * access token's own list (api_tokens.capabilities), every capability for the web session and an
 * OAuth connection (spec §8: OAuth stays unscoped).
 */
export type AuthUser = StatusUser & {
  via: 'session' | 'token' | 'oauth';
  tokenLabel?: string;
  connection?: Connection;
  inbox_seq: number;
  capabilities: readonly Capability[];
};

export const hasCapability = (me: AuthUser, cap: Capability): boolean => me.capabilities.includes(cap);

/** A 403 `capability_missing {capability}` unless the caller's credential holds `cap`. */
export function requireCapability(me: AuthUser, cap: Capability): void {
  if (!hasCapability(me, cap)) fail(403, 'capability_missing', { params: { capability: cap } });
}

/** A token's stored capability list (JSON text); anything unreadable holds none. */
function parseCapabilities(text: string): Capability[] {
  try {
    const v: unknown = JSON.parse(text);
    return Array.isArray(v) ? v.filter(isCapability) : [];
  } catch {
    return [];
  }
}

/**
 * An agent: an access token or an OAuth connection. Agents cannot mint or
 * revoke other credentials, invite, reset passwords, change roles or manage
 * the workspace (R11/R12): those routes need the web session.
 */
export const isAgent = (me: Pick<AuthUser, 'via'>) => me.via !== 'session';

export const SESSION_COOKIE = 'ern_session';
export const SESSION_MS = 30 * 86_400_000;
/** A session's expiry moves forward at most once per hour (one D1 write per hour of use). */
const SLIDE_AFTER_MS = 3_600_000;
const COOKIE_ATTRS = 'HttpOnly; Secure; SameSite=Lax; Path=/';

/**
 * The columns a new session row fills, in this order: `INSERT INTO sessions
 * ${SESSION_INSERT} VALUES …` or `… SELECT …`, so every insert stays in step.
 */
export const SESSION_INSERT = '(token_hash, user_id, created_at, expires_at, last_seen_at, client)';

/** The insert for a new session, so callers can batch it with their own writes. */
export async function newSession(db: D1Database, userId: string, client: 'web' | 'desktop', now = Date.now()) {
  const token = randomToken();
  const hash = await sha256Hex(token);
  const expiresAt = now + SESSION_MS;
  const stmt = db
    .prepare(`INSERT INTO sessions ${SESSION_INSERT} VALUES (?, ?, ?, ?, ?, ?)`)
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
 * The user behind the session whose token SHA-256 is `hash`, sliding the session to now + 30
 * days when it was last moved over an hour ago (`slid` then says the cookie must be re-sent).
 * One D1 round trip. Disabled users and expired sessions give null.
 */
async function sessionLookup(db: D1Database, hash: string, withMaintenance = false): Promise<{ user: (StatusUser & { inbox_seq: number }) | null; slid: boolean; maintenance: boolean }> {
  const now = Date.now();
  const [slide, found, flag] = await db.batch([
    db.prepare(
      `UPDATE sessions SET last_seen_at = ?2, expires_at = ?3
       WHERE token_hash = ?1 AND expires_at > ?2 AND last_seen_at < ?4
         AND user_id IN (SELECT id FROM users WHERE disabled_at IS NULL)`,
    ).bind(hash, now, now + SESSION_MS, now - SLIDE_AFTER_MS),
    db.prepare(
      `SELECT u.id, u.email, u.name, u.role, u.status, u.inbox_seq FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?1 AND s.expires_at > ?2 AND u.disabled_at IS NULL`,
    ).bind(hash, now),
    // A write reads the maintenance flag in the same round trip (maintenance.ts, P8-R101).
    ...(withMaintenance ? [db.prepare(MAINTENANCE_SQL)] : []),
  ]);
  const user = (found?.results[0] as (StatusUser & { inbox_seq: number }) | undefined) ?? null;
  return { user, slid: user !== null && (slide?.meta.changes ?? 0) > 0, maintenance: maintenanceIn(flag) };
}

/**
 * The user behind the session whose token SHA-256 is `hash` (the core of the cookie lookup,
 * sliding the session the same way), or null. One D1 round trip.
 */
export async function userFromSessionHash(db: D1Database, hash: string): Promise<StatusUser | null> {
  return (await sessionLookup(db, hash)).user;
}

/** The signed-in user from session token `token`; re-sends the cookie when the session slid. */
async function userFromSession(c: Context<AppEnv>, token: string, withMaintenance = false): Promise<{ user: (StatusUser & { inbox_seq: number }) | null; maintenance: boolean }> {
  const { user, slid, maintenance } = await sessionLookup(c.env.DB, await sha256Hex(token), withMaintenance);
  if (slid) setSessionCookie(c, token);
  return { user, maintenance };
}

/** The signed-in user from the session cookie alone (an Authorization header is ignored), or null. */
export async function userFromSessionCookie(c: Context<AppEnv>): Promise<StatusUser | null> {
  const token = sessionToken(c);
  return token ? (await userFromSession(c, token)).user : null;
}

const BEARER = /^(?:[Bb][Ee][Aa][Rr][Ee][Rr]) (ern_[A-Za-z0-9_-]{43})$/; // scheme case-insensitive (RFC 7235), token exact

/** The access token of a well-formed `Authorization: Bearer ern_…` header, or null. */
export const bearerToken = (header: string | undefined): string | null => (header === undefined ? null : (BEARER.exec(header)?.[1] ?? null));
/** Last use is recorded at most once a minute per token (D1 writes are a quota). */
const USED_AFTER_MS = 60_000;

/**
 * The user behind the access token whose SHA-256 is `hash`, or null (unknown,
 * revoked or disabled user). One D1 round trip; last use is recorded at most
 * once a minute. Shared by the REST API and the MCP connector.
 */
export async function userFromTokenHash(db: D1Database, hash: string): Promise<AuthUser | null> {
  return (await tokenLookup(db, hash, false)).user;
}

/** userFromTokenHash, with the maintenance flag read in the same round trip for a write (P8-R101). */
export async function tokenLookup(db: D1Database, hash: string, withMaintenance: boolean): Promise<{ user: AuthUser | null; maintenance: boolean }> {
  const now = Date.now();
  const [, found, flag] = await db.batch([
    db.prepare(
      `UPDATE api_tokens SET last_used_at = ?2
       WHERE token_hash = ?1 AND revoked_at IS NULL AND (last_used_at IS NULL OR last_used_at < ?3)
         AND user_id IN (SELECT id FROM users WHERE disabled_at IS NULL)`,
    ).bind(hash, now, now - USED_AFTER_MS),
    db.prepare(
      `SELECT u.id, u.email, u.name, u.role, u.status, u.inbox_seq, t.label, t.id AS token_id, t.capabilities FROM api_tokens t JOIN users u ON u.id = t.user_id
       WHERE t.token_hash = ?1 AND t.revoked_at IS NULL AND u.disabled_at IS NULL`,
    ).bind(hash),
    ...(withMaintenance ? [db.prepare(MAINTENANCE_SQL)] : []),
  ]);
  const maintenance = maintenanceIn(flag);
  const row = found?.results[0] as (StatusUser & { inbox_seq: number; label: string; token_id: string | null; capabilities: string }) | undefined;
  if (!row) return { user: null, maintenance };
  const { label, token_id, capabilities, ...user } = row;
  return {
    user: {
      ...user,
      via: 'token',
      tokenLabel: label,
      capabilities: parseCapabilities(capabilities),
      ...(token_id ? { connection: { id: `t:${token_id}`, label } } : {}),
    },
    maintenance,
  };
}

/**
 * An OAuth access token of the MCP connector (`userId:grantId:secret`, issued
 * by @cloudflare/workers-oauth-provider). It is bound to the /mcp resource, so
 * the REST API refuses it (403) instead of reading it as a session.
 */
export const OAUTH_BEARER = /^[Bb][Ee][Aa][Rr][Ee][Rr][\t ]+[^\s:]+:[^\s:]+:[^\s:]+$/;

/**
 * The caller, or a 401. A well-formed `Authorization: Bearer ern_…` header is
 * the only credential then considered (a bad token never falls back to the
 * cookie); a malformed Authorization header is a 401 too. A pending account
 * (waiting for the owner's approval) is a 403 `account_pending` unless the
 * route opts in with `allowPending` (only /auth/me and logout do). An access token on `/api/*`
 * must hold every capability `apiCapability` lists for the route, else 403 `capability_missing`
 * (the first one it lacks; P7-R18).
 */
export async function requireUser(c: Context<AppEnv>, opts: { allowPending?: boolean } = {}): Promise<AuthUser> {
  const cached = c.get('user');
  if (cached) {
    if (cached.status === 'pending' && !opts.allowPending) fail(403, 'account_pending');
    return cached;
  }
  const header = c.req.header('authorization');
  // A write reads the maintenance flag with the credential (one round trip, P8-R101).
  const write = maintenanceApplies(c.req.method, c.req.path);
  let user: AuthUser | null = null;
  let maintenance = false;
  if (header !== undefined) {
    const token = bearerToken(header);
    if (token === null && OAUTH_BEARER.test(header)) fail(403, 'connector_only');
    if (token !== null) ({ user, maintenance } = await tokenLookup(c.env.DB, await sha256Hex(token), write));
  } else {
    const token = sessionToken(c);
    const s = token ? await userFromSession(c, token, write) : null;
    if (s) maintenance = s.maintenance;
    user = s?.user ? { ...s.user, via: 'session', capabilities: ALL_CAPABILITIES } : null;
  }
  if (!user) fail(401, 'session_required');
  if (write && (maintenance || restoreModeOn(c.env))) fail(503, 'maintenance');
  if (user.status === 'pending' && !opts.allowPending) fail(403, 'account_pending');
  // The rate limit may now count this credential as one that authenticates (rate-limit.ts).
  if (user.via === 'token' && user.status === 'active' && c.env.AUTH_PROOF) c.env.AUTH_PROOF.proven = true;
  if (user.via === 'token' && c.req.path.startsWith('/api/')) {
    const granted = user.capabilities;
    const missing = apiCapability(c.req.method, c.req.path).find((cap) => !granted.includes(cap));
    if (missing) fail(403, 'capability_missing', { params: { capability: missing } });
  }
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

/** The shape of an access token: `ern_` and the base64url of 32 random bytes. */
export const ACCESS_TOKEN = /^ern_[A-Za-z0-9_-]{43}$/;
