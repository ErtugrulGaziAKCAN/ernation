import { Hono } from 'hono';
import { ALL_CAPABILITIES } from '@ernation/shared';
import { cleanLabel, fail } from '../auth/http';
import { isAgent, requireUser, type AuthUser, type StatusUser, type User } from '../auth/session';
import type { AppEnv } from '../env';

// OAuth connections ("Bağlı uygulamalar", Settings › Connections; spec §8).
// The provider keeps the grant and its tokens in KV; D1's oauth_grants row is
// the source of truth for whether the connection still works: every /mcp call
// reads it (with the user, so a disabled account is refused too), a refresh
// checks it, and revoking marks it here first (D1 is consistent at once; KV
// may lag), then asks the provider to delete the grant's KV records.

/** Last use is recorded at most once a minute per connection (D1 writes are a quota). */
const USED_AFTER_MS = 60_000;
/** A connection idle this long has expired at the provider (refreshTokenIdleTTL) and is no longer listed. */
export const CONNECTION_IDLE_MS = 30 * 86_400_000;
const MAX_CLIENT_NAME = 60;
/** Revoked connection rows are kept this long (for the change log's labels), then purged. */
const REVOKED_KEEP_MS = 30 * 86_400_000;

/** How a connection reads in the change log and get-self: "Claude — OAuth". */
export const connectionLabel = (clientName: string) => `${clientName} — OAuth`;

/** A client's self-chosen name, cleaned for display (it is still escaped wherever HTML shows it). */
export const clientNameOf = (name: unknown, fallback: string) =>
  cleanLabel(typeof name === 'string' ? Array.from(name.trim()).slice(0, MAX_CLIENT_NAME).join('') : '', MAX_CLIENT_NAME) ?? fallback;

/**
 * The person behind OAuth grant `grantId` of user `userId`, or null when the
 * grant was revoked or the account is disabled. One D1 round trip (last use
 * moves at most once a minute).
 */
export async function userFromGrant(db: D1Database, userId: string, grantId: string): Promise<AuthUser | null> {
  if (!grantId) return null;
  const now = Date.now();
  const [, found] = await db.batch([
    db.prepare(
      `UPDATE oauth_grants SET last_used_at = ?3
       WHERE id = ?1 AND user_id = ?2 AND revoked_at IS NULL AND (last_used_at IS NULL OR last_used_at < ?4)
         AND user_id IN (SELECT id FROM users WHERE disabled_at IS NULL)`,
    ).bind(grantId, userId, now, now - USED_AFTER_MS),
    db.prepare(
      `SELECT u.id, u.email, u.name, u.role, u.status, u.inbox_seq, g.client_name FROM oauth_grants g JOIN users u ON u.id = g.user_id
       WHERE g.id = ?1 AND g.user_id = ?2 AND g.revoked_at IS NULL AND u.disabled_at IS NULL`,
    ).bind(grantId, userId),
  ]);
  const row = found?.results[0] as (StatusUser & { inbox_seq: number; client_name: string }) | undefined;
  if (!row) return null;
  const { client_name, ...user } = row;
  return { ...user, via: 'oauth', capabilities: ALL_CAPABILITIES, connection: { id: `o:${grantId}`, label: connectionLabel(client_name) } };
}

/**
 * True while grant `grantId` of `userId` may still be refreshed (not revoked,
 * account enabled). A code exchange or refresh counts as use: it moves
 * last_used_at, so a connection the provider keeps alive by refreshing stays
 * listed in Settings › Connections (and revocable) even when it calls no
 * tool. One D1 round trip, about once a day per connection (8-hour tokens).
 */
export async function grantAlive(db: D1Database, userId: string, grantId: string, now = Date.now()): Promise<boolean> {
  const r = await db.prepare(
    `UPDATE oauth_grants SET last_used_at = ?3
     WHERE id = ?1 AND user_id = ?2 AND revoked_at IS NULL AND user_id IN (SELECT id FROM users WHERE disabled_at IS NULL)`,
  ).bind(grantId, userId, now).run();
  return r.meta.changes > 0;
}

/**
 * The daily cron: connection rows revoked over 30 days ago, and rows idle for
 * twice the provider's idle lifetime (long dead there). changes.via keeps
 * `o:<id>` for their writes; a history view shows such a row as an OAuth
 * connection without its name.
 */
export const purgeOldGrants = (db: D1Database, now: number) =>
  db.prepare(
    `DELETE FROM oauth_grants WHERE revoked_at < ?1 OR (revoked_at IS NULL AND COALESCE(last_used_at, created_at) < ?2)`,
  ).bind(now - REVOKED_KEEP_MS, now - 2 * CONNECTION_IDLE_MS).run();

/**
 * The statements recording a grant the person just allowed: the new row, and
 * the end of their earlier connections of the same client (the provider
 * revokes those grants when it stores the new one).
 */
export function recordGrant(db: D1Database, g: { id: string; userId: string; clientId: string; clientName: string }, now = Date.now()) {
  return db.batch([
    db.prepare(`UPDATE oauth_grants SET revoked_at = ?3 WHERE user_id = ?1 AND client_id = ?2 AND revoked_at IS NULL`).bind(g.userId, g.clientId, now),
    db.prepare(`INSERT INTO oauth_grants (id, user_id, client_id, client_name, created_at) VALUES (?1, ?2, ?3, ?4, ?5)`)
      .bind(g.id, g.userId, g.clientId, g.clientName, now),
  ]);
}

/** Mounted at /api/connections: the caller's connected apps; managing them needs the web session. */
export const connections = new Hono<AppEnv>();

connections.use('*', async (c, next) => {
  await next();
  c.header('Cache-Control', 'no-store');
});

connections.get('/', async (c) => {
  const me = await requireUser(c);
  if (isAgent(me)) fail(403, 'connection_session_required');
  const { results } = await c.env.DB.prepare(
    `SELECT id, client_name AS name, created_at, last_used_at FROM oauth_grants
     WHERE user_id = ?1 AND revoked_at IS NULL AND COALESCE(last_used_at, created_at) > ?2
     ORDER BY created_at DESC`,
  ).bind(me.id, Date.now() - CONNECTION_IDLE_MS).all();
  return c.json(results);
});

connections.delete('/:id', async (c) => {
  const me = await requireUser(c);
  if (isAgent(me)) fail(403, 'connection_session_required');
  const id = c.req.param('id');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) fail(404, 'connection_not_found');
  const r = await c.env.DB.prepare('UPDATE oauth_grants SET revoked_at = ?3 WHERE id = ?1 AND user_id = ?2 AND revoked_at IS NULL')
    .bind(id, me.id, Date.now()).run();
  if (!r.meta.changes) fail(404, 'connection_not_found');
  // D1 already refuses it; the provider's KV records go too (best effort: a failure here changes nothing for access).
  try {
    await c.env.OAUTH_PROVIDER?.revokeGrant(id, me.id);
  } catch (e) {
    console.error(e);
  }
  return c.json({ ok: true });
});
