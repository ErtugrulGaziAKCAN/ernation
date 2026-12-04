import { MAINTENANCE_SQL, maintenanceIn } from '../maintenance';
import { atLeast, LEVELS, type Level } from '@ernation/shared';
import { rankOnPageSql } from '../acl/acl';

/** The header the Worker route sets on the upgrade it forwards to a page room. */
/**
 * The epoch a socket's document was loaded under, as the client said it in the connect URL (`epoch=`,
 * or `new` for an empty document): the Worker route checks its shape and forwards it here; the room
 * compares it with `meta.rooms_epoch` (P8-R83).
 */
export const EPOCH_HEADER = 'x-ern-epoch';
export const IDENTITY_HEADER = 'x-ern-identity';

/**
 * Who a room connection belongs to, set by the Worker route (`x-ern-identity`) and kept as the
 * connection's state: `write` is the content-write right, `credential` the SHA-256 of the
 * session or access token that proved it (rechecked while the socket is open), `checkedAt`
 * when the access was last read from D1. `comments` false: an access token without
 * `read_comments` (Plan 7 Task 1, P7-R51): the room sends it no `threads` content. A token's
 * capabilities never change, so the flag holds for the connection's life.
 */
export type RoomIdentity = {
  uid: string;
  name: string;
  write: boolean;
  comments: boolean;
  credential: { kind: 'session' | 'token'; hash: string };
  checkedAt: number;
  /** The agent connection of a token's socket (`t:…`): its body mentions use that connection's budget (P7-C1). */
  via?: string;
};

/**
 * Content writes need `edit_content`; a trashed page is read-only for everyone (spec §9). A
 * database template's body or a page under it (`template`, P6-R68) needs `edit` and the web session (P6-R65 I1, F26): an
 * access token's connection is read-only there.
 */
export function roomWrite(level: Level, trashed: boolean, template = false, credential: RoomIdentity['credential']['kind'] = 'session'): boolean {
  if (template) return atLeast(level, 'edit') && credential === 'session' && !trashed;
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
  if (o.comments !== undefined && typeof o.comments !== 'boolean') return null;
  // A connection stored before the flag existed was a session's or an all-capability token's.
  return {
    uid: o.uid, name: o.name, write: o.write, comments: o.comments !== false, credential: { kind: cred.kind, hash: cred.hash }, checkedAt: o.checkedAt,
    ...(typeof o.via === 'string' && o.via !== '' ? { via: o.via } : {}),
  };
}

/**
 * The active, enabled user still proved by the credential (`me.id`): ?2 is its hash, ?3 now.
 * `me.w` says whether the credential may write page bodies at all: an access token only with
 * its `update_content` capability (Plan 7 Task 1), the web session always.
 */
const CREDENTIAL_USER = {
  session: `SELECT u.id, 1 AS w FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ?2 AND s.expires_at > ?3 AND u.disabled_at IS NULL AND u.status = 'active'`,
  // A malformed list holds nothing (as parseCapabilities): json_each never reads it, so the batch cannot fail on it.
  token: `SELECT u.id, CASE WHEN json_valid(t.capabilities) THEN EXISTS (SELECT 1 FROM json_each(t.capabilities) WHERE value = 'update_content') ELSE 0 END AS w
    FROM api_tokens t JOIN users u ON u.id = t.user_id
    WHERE t.token_hash = ?2 AND t.revoked_at IS NULL AND u.disabled_at IS NULL AND u.status = 'active'`,
} as const;

/** `contentWrite`: the credential may write page bodies (a token needs `update_content`); the level still decides. */
export type RoomAccess = { level: Level; trashed: boolean; template: boolean; contentWrite: boolean };

/** One credential's recheck statement: its user (`me`) joined to page ?1. */
function accessStmt(db: D1Database, pageId: string, credential: RoomIdentity['credential'], now: number): D1PreparedStatement {
  // A token never sees template content (P7-R68): no level there, so its connection closes as on a lost page.
  const rank = credential.kind === 'token' ? `CASE WHEN p.template = 1 OR p.under_template = 1 THEN 0 ELSE ${rankOnPageSql('p', 'me.id')} END` : rankOnPageSql('p', 'me.id');
  const sql = `WITH me AS (${CREDENTIAL_USER[credential.kind]} LIMIT 1)
    SELECT ${rank} AS r, p.trashed_at, (p.template OR p.under_template) AS template, me.w FROM pages p, me WHERE p.id = ?1`;
  // D1 refuses parameters a statement does not use: only the session form reads ?3.
  return credential.kind === 'session' ? db.prepare(sql).bind(pageId, credential.hash, now) : db.prepare(sql).bind(pageId, credential.hash);
}

function accessOf(res: D1Result | undefined): RoomAccess | null {
  const row = res?.results[0] as { r: number; trashed_at: number | null; template?: number; w: number } | undefined;
  return row ? { level: LEVELS[row.r] ?? 'none', trashed: row.trashed_at !== null, template: row.template === 1, contentWrite: row.w === 1 } : null;
}

/**
 * The live recheck of open room connections: for each credential, the level its user has on
 * page `pageId` now (the rule of `pageAccess`, as `rankOnPageSql`) and whether the page is
 * trashed; results in the order of `credentials`. Null when the credential no longer proves
 * anyone (expired or deleted session, revoked token), the account is disabled or pending, or
 * the page is gone. One D1 batch, one statement per distinct credential; it writes nothing
 * (a session is slid by the REST calls, not by the room).
 */
export async function checkRoomAccessMany(
  db: D1Database,
  pageId: string,
  credentials: RoomIdentity['credential'][],
): Promise<(RoomAccess | null)[]> {
  const key = (c: RoomIdentity['credential']) => `${c.kind}:${c.hash}`;
  const distinct = [...new Map(credentials.map((c) => [key(c), c])).values()];
  if (distinct.length === 0) return [];
  const now = Date.now();
  const results = await db.batch(distinct.map((c) => accessStmt(db, pageId, c, now)));
  const byKey = new Map(distinct.map((c, i) => [key(c), accessOf(results[i])]));
  return credentials.map((c) => byKey.get(key(c)) ?? null);
}

/**
 * checkRoomAccessMany with the owner's maintenance flag (P8-R101) in the same batch: a room's access
 * recheck learns that maintenance started and closes its connections.
 */
export async function checkRoomAccessAndMaintenance(
  db: D1Database,
  pageId: string,
  credentials: RoomIdentity['credential'][],
): Promise<{ results: (RoomAccess | null)[]; maintenance: boolean }> {
  const key = (c: RoomIdentity['credential']) => `${c.kind}:${c.hash}`;
  const distinct = [...new Map(credentials.map((c) => [key(c), c])).values()];
  const now = Date.now();
  const res = await db.batch([...distinct.map((c) => accessStmt(db, pageId, c, now)), db.prepare(MAINTENANCE_SQL)]);
  const byKey = new Map(distinct.map((c, i) => [key(c), accessOf(res[i])]));
  return { results: credentials.map((c) => byKey.get(key(c)) ?? null), maintenance: maintenanceIn(res.at(-1)) };
}

/** `checkRoomAccess` for one credential: one D1 batch with one statement. */
export async function checkRoomAccess(
  db: D1Database,
  pageId: string,
  credential: RoomIdentity['credential'],
): Promise<RoomAccess | null> {
  return (await checkRoomAccessMany(db, pageId, [credential]))[0] ?? null;
}
