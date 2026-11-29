import { randomToken, sha256Hex } from './crypto';
import { fail, type Role } from './http';
import { clearAttempts, hashKey } from './password';
import { newSession, type User } from './session';

/** Invite links are valid for 7 days and work once. */
export const INVITE_MS = 7 * 86_400_000;
export const PAGE_LEVELS = ['view', 'comment', 'edit_content', 'edit', 'full'] as const;

export type InviteInput = { email: string; role: Role; pageId: string | null; level: string | null; createdBy: string };

export const inviteUrl = (origin: string, token: string) => `${origin}/join#${token}`;

/** created_by of the first-owner invite (made with the Worker's BOOTSTRAP_SECRET). */
export const BOOTSTRAP = 'bootstrap';

/**
 * Store a new invite unless the email already has an account (or, for the
 * bootstrap invite, unless any account exists). A new bootstrap invite voids
 * earlier unused ones, so at most one first-owner link is live. Returns the raw
 * token, or null when the condition stopped it. One D1 call; only the token's
 * SHA-256 is stored.
 */
export async function createInvite(db: D1Database, inv: InviteInput, mode: 'invite' | 'bootstrap'): Promise<string | null> {
  const token = randomToken();
  const now = Date.now();
  const guard = mode === 'bootstrap' ? 'NOT EXISTS (SELECT 1 FROM users)' : 'NOT EXISTS (SELECT 1 FROM users WHERE email = ?2)';
  const insert = db
    .prepare(
      `INSERT INTO invites (token_hash, email, role, page_id, level, created_by, expires_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 WHERE ${guard}`,
    )
    .bind(await sha256Hex(token), inv.email, inv.role, inv.pageId, inv.level, inv.createdBy, now + INVITE_MS);
  if (mode === 'invite') return (await insert.run()).meta.changes === 1 ? token : null;
  const [, res] = await db.batch([
    db.prepare('UPDATE invites SET used_at = ?1 WHERE created_by = ?2 AND used_at IS NULL AND NOT EXISTS (SELECT 1 FROM users)')
      .bind(now, BOOTSTRAP),
    insert,
  ]);
  return res?.meta.changes === 1 ? token : null;
}

/**
 * A password-reset link for an existing account: an invite with the user's
 * role. Earlier unused links for that account stop working. Null when the email
 * has no account.
 */
export async function createReset(db: D1Database, email: string, createdBy: string): Promise<string | null> {
  const token = randomToken();
  const now = Date.now();
  const [, res] = await db.batch([
    db.prepare('UPDATE invites SET used_at = ?1 WHERE email = ?2 AND used_at IS NULL AND EXISTS (SELECT 1 FROM users WHERE email = ?2)')
      .bind(now, email),
    db.prepare(
      `INSERT INTO invites (token_hash, email, role, created_by, expires_at)
       SELECT ?1, email, role, ?2, ?3 FROM users WHERE email = ?4`,
    ).bind(await sha256Hex(token), createdBy, now + INVITE_MS, email),
  ]);
  return res?.meta.changes === 1 ? token : null;
}

type InviteRow = {
  email: string; role: Role; expires_at: number; used_at: number | null; created_by: string; has_users: number;
  user_id: string | null; user_name: string | null; user_role: Role | null; user_created_at: number | null; disabled_at: number | null;
};

/**
 * Use an invite: a new email gets an account with the invite's role; an
 * existing account (reset link) gets the new salt + key hash and loses its old
 * sessions. Either way a web session is created. Every write is guarded by the
 * invite still being unused and unexpired inside one batch (one transaction),
 * so two racing joins cannot both succeed.
 */
export async function joinInvite(
  db: D1Database,
  input: { token: string; name: string | null; key: Uint8Array<ArrayBuffer>; salt: string },
): Promise<{ user: User; sessionToken: string }> {
  const hash = await sha256Hex(input.token);
  const now = Date.now();
  const inv = await db
    .prepare(
      `SELECT i.email, i.role, i.expires_at, i.used_at, i.created_by, EXISTS (SELECT 1 FROM users) AS has_users,
              u.id AS user_id, u.name AS user_name, u.role AS user_role, u.created_at AS user_created_at, u.disabled_at
       FROM invites i LEFT JOIN users u ON u.email = i.email WHERE i.token_hash = ?`,
    )
    .bind(hash)
    .first<InviteRow>();
  if (!inv) fail(404, 'Davet bağlantısı geçersiz.');
  if (inv.used_at !== null) fail(410, 'Bu davet bağlantısı kullanılmış.');
  if (inv.expires_at <= now) fail(410, 'Bu davetin süresi dolmuş.');
  // A first-owner link works only while there are no accounts at all.
  if (inv.created_by === BOOTSTRAP && inv.has_users) fail(410, 'Bu kurulum daveti artık geçerli değil; çalışma alanı kurulmuş.');

  const pwHash = await hashKey(input.key);
  // Every write below runs only while the invite is still unused and unexpired,
  // and a bootstrap invite only while no account other than this one exists.
  const live = (h: number, n: number, u: number) =>
    `token_hash = ?${h} AND used_at IS NULL AND expires_at > ?${n}
     AND (created_by <> '${BOOTSTRAP}' OR NOT EXISTS (SELECT 1 FROM users WHERE id <> ?${u}))`;
  const valid = (h: number, n: number, u: number) => `EXISTS (SELECT 1 FROM invites WHERE ${live(h, n, u)})`;
  const stmts: D1PreparedStatement[] = [];
  let userId: string;
  let role: Role = inv.role;
  if (inv.user_id) {
    // Only a link made after the account existed (a reset) may set its password;
    // an older join invite for the same email is stale.
    if (inv.user_created_at !== null && inv.expires_at - INVITE_MS < inv.user_created_at) {
      fail(409, 'Bu e-postayla kayıtlı bir hesap zaten var.');
    }
    if (inv.disabled_at !== null) fail(403, 'Bu hesap devre dışı.');
    userId = inv.user_id;
    role = inv.user_role ?? inv.role;
    stmts.push(
      db.prepare(`UPDATE users SET pw_salt = ?1, pw_hash = ?2, name = COALESCE(?3, name) WHERE id = ?4 AND ${valid(5, 6, 4)}`)
        .bind(input.salt, pwHash, input.name, userId, hash, now),
      db.prepare(`DELETE FROM sessions WHERE user_id = ?1 AND ${valid(2, 3, 1)}`).bind(userId, hash, now),
    );
  } else {
    if (!input.name) fail(400, 'Adınızı yazın.');
    userId = crypto.randomUUID();
    stmts.push(
      db.prepare(
        `INSERT INTO users (id, email, name, role, pw_salt, pw_hash, created_at)
         SELECT ?1, email, ?2, role, ?3, ?4, ?5 FROM invites WHERE ${live(6, 5, 1)}`,
      ).bind(userId, input.name, input.salt, pwHash, now, hash),
    );
  }
  const session = await newSession(db, userId, 'web', now);
  stmts.push(
    db.prepare(
      `INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_seen_at, client)
       SELECT ?1, ?2, ?3, ?4, ?3, 'web' WHERE ${valid(5, 3, 2)}`,
    ).bind(session.hash, userId, now, session.expiresAt, hash),
    clearAttempts(db, inv.email),
    db.prepare(`UPDATE invites SET used_at = ?1 WHERE ${live(2, 1, 3)}`).bind(now, hash, userId),
  );
  let results: D1Result[];
  try {
    results = await db.batch(stmts);
  } catch (e) {
    if (String(e).includes('UNIQUE')) fail(409, 'Bu e-postayla kayıtlı bir hesap zaten var.');
    throw e;
  }
  if (results.at(-1)?.meta.changes !== 1) fail(410, 'Bu davet bağlantısı kullanılmış.');
  const user: User = { id: userId, email: inv.email, name: input.name ?? inv.user_name ?? '', role };
  return { user, sessionToken: session.token };
}
