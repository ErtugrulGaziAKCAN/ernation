import { atLeast, LEVELS, type Level } from '@ernation/shared';
import { rankOnPageSql } from '../acl/acl';

/** The header the Worker route sets on the upgrade it forwards to a page room. */
export const IDENTITY_HEADER = 'x-ern-identity';

/**
 * Who a room connection belongs to, set by the Worker route (`x-ern-identity`) and kept as the
 * connection's state: `write` is the content-write right, `credential` the SHA-256 of the
 * session or access token that proved it (rechecked while the socket is open), `checkedAt`
 * when the access was last read from D1.
 */
export type RoomIdentity = {
  uid: string;
  name: string;
  write: boolean;
  credential: { kind: 'session' | 'token'; hash: string };
  checkedAt: number;
};

/** Content writes need `edit_content`; a trashed page is read-only for everyone (spec §9). */
export function roomWrite(level: Level, trashed: boolean): boolean {
  return atLeast(level, 'edit_content') && !trashed;
}

/** The identity as header text: JSON with every non-ASCII character escaped (`\uXXXX`), since header values are bytes. */
export function identityHeader(identity: RoomIdentity): string {
  return JSON.stringify(identity).replace(/[\u0080-\uffff]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** A RoomIdentity from its JSON (the header or a connection's state), or null when it is not one. */
export function parseIdentity(value: unknown): RoomIdentity | null {
  let v = value;
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v);
    } catch {
      return null;
    }
  }
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const cred = o.credential as Record<string, unknown> | null | undefined;
  if (typeof o.uid !== 'string' || typeof o.name !== 'string' || typeof o.write !== 'boolean'
    || typeof o.checkedAt !== 'number' || !cred || typeof cred !== 'object'
    || (cred.kind !== 'session' && cred.kind !== 'token') || typeof cred.hash !== 'string') return null;
  return { uid: o.uid, name: o.name, write: o.write, credential: { kind: cred.kind, hash: cred.hash }, checkedAt: o.checkedAt };
}

/** The active, enabled user still proved by the credential (`me.id`): ?2 is its hash, ?3 now. */
const CREDENTIAL_USER = {
  session: `SELECT u.id FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ?2 AND s.expires_at > ?3 AND u.disabled_at IS NULL AND u.status = 'active'`,
  token: `SELECT u.id FROM api_tokens t JOIN users u ON u.id = t.user_id
    WHERE t.token_hash = ?2 AND t.revoked_at IS NULL AND u.disabled_at IS NULL AND u.status = 'active'`,
} as const;

/**
 * The live recheck of an open room connection: the level the credential's user has on page
 * `pageId` now (the rule of `pageAccess`, as `rankOnPageSql`) and whether the page is trashed.
 * Null when the credential no longer proves anyone (expired or deleted session, revoked token),
 * the account is disabled or pending, or the page is gone. One D1 batch with one statement;
 * it writes nothing (a session is slid by the REST calls, not by the room).
 */
export async function checkRoomAccess(
  db: D1Database,
  pageId: string,
  credential: RoomIdentity['credential'],
): Promise<{ level: Level; trashed: boolean } | null> {
  const [res] = await db.batch([
    db.prepare(
      `WITH me AS (${CREDENTIAL_USER[credential.kind]} LIMIT 1)
       SELECT ${rankOnPageSql('p', 'me.id')} AS r, p.trashed_at FROM pages p, me WHERE p.id = ?1`,
    ).bind(pageId, credential.hash, Date.now()),
  ]);
  const row = res?.results[0] as { r: number; trashed_at: number | null } | undefined;
  if (!row) return null;
  return { level: LEVELS[row.r] ?? 'none', trashed: row.trashed_at !== null };
}
