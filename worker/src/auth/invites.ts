import { inviteGrantStatements } from '../acl/acl';
import { addToDefaultTeamspaces } from '../acl/teamspaces';
import { claimPlaceholder, claimTargetSql, isClaimLost } from '../import/users';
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
 * The accounts that end the bootstrap phase: active ones only, so a pending
 * request (or a leftover from before setup) cannot brick a fresh install (R12).
 */
export const ACTIVE_USERS = `SELECT 1 FROM users WHERE status = 'active'`;

/**
 * Store a new invite unless the email already has an account (or, for the
 * bootstrap invite, unless an active account exists). A new bootstrap invite voids
 * earlier unused ones, so at most one first-owner link is live. Returns the raw
 * token, or null when the condition stopped it. One D1 call; only the token's
 * SHA-256 is stored.
 */
export async function createInvite(db: D1Database, inv: InviteInput, mode: 'invite' | 'bootstrap'): Promise<string | null> {
  const token = randomToken();
  const now = Date.now();
  const guard = mode === 'bootstrap' ? `NOT EXISTS (${ACTIVE_USERS})` : 'NOT EXISTS (SELECT 1 FROM users WHERE email = ?2)';
  const insert = db
    .prepare(
      `INSERT INTO invites (token_hash, email, role, page_id, level, created_by, expires_at, id)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8 WHERE ${guard}`,
    )
    .bind(await sha256Hex(token), inv.email, inv.role, inv.pageId, inv.level, inv.createdBy, now + INVITE_MS, crypto.randomUUID());
  if (mode === 'invite') return (await insert.run()).meta.changes === 1 ? token : null;
  const [, res] = await db.batch([
    db.prepare(`UPDATE invites SET used_at = ?1 WHERE created_by = ?2 AND used_at IS NULL AND NOT EXISTS (${ACTIVE_USERS})`)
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
    db.prepare('UPDATE invites SET used_at = ?1 WHERE email = ?2 AND used_at IS NULL AND EXISTS (SELECT 1 FROM users WHERE email = ?2 AND status = \'active\')')
      .bind(now, email),
    db.prepare(
      `INSERT INTO invites (token_hash, email, role, created_by, expires_at, id)
       SELECT ?1, email, role, ?2, ?3, ?5 FROM users WHERE email = ?4 AND status = 'active'`,
    ).bind(await sha256Hex(token), createdBy, now + INVITE_MS, email, crypto.randomUUID()),
  ]);
  return res?.meta.changes === 1 ? token : null;
}

type InviteRow = {
  email: string; role: Role; page_id: string | null; expires_at: number; used_at: number | null; created_by: string; has_users: number;
  user_id: string | null; user_name: string | null; user_role: Role | null; user_created_at: number | null; disabled_at: number | null;
  /** The imported row this email's new account claims (`claimTargetSql`: a placeholder, or an unverified pending request of one). */
  ph_id: string | null; ph_name: string | null;
};

// Every write of a claim runs only while invite ?h is still unused and
// unexpired, and a bootstrap invite only while no active account other than ?u exists.
const live = (h: number, n: number, u: number) =>
  `token_hash = ?${h} AND used_at IS NULL AND expires_at > ?${n}
   AND (created_by <> '${BOOTSTRAP}' OR NOT EXISTS (${ACTIVE_USERS} AND id <> ?${u}))`;
const valid = (h: number, n: number, u: number) => `EXISTS (SELECT 1 FROM invites WHERE ${live(h, n, u)})`;

export type ClaimResult =
  | { ok: true; userId: string; sessionToken: string }
  /** used: the invite was no longer live; taken: the email has an account; sub_taken: the Google account is linked to another one. */
  | { ok: false; reason: 'used' | 'taken' | 'sub_taken' };

/**
 * The single-use claim shared by every way of using an invite: `writes` (each
 * guarded by the invite being live), a web session, forgetting the email's
 * login misses and marking the invite used, all in one batch (one transaction).
 * It succeeded only when this call marked the invite used, so two racing
 * claims cannot both win.
 */
async function claim(db: D1Database, hash: string, userId: string, email: string, now: number, writes: D1PreparedStatement[]): Promise<ClaimResult> {
  const session = await newSession(db, userId, 'web', now);
  // The session and the used mark need the account to exist and be no placeholder (an INSERT the
  // invite stopped made none). A placeholder claim that did not happen fails the whole batch first
  // (`claimPlaceholder`'s gate), so neither is written for a row another claim took.
  const account = (u: number) => `EXISTS (SELECT 1 FROM users WHERE id = ?${u} AND placeholder = 0)`;
  const stmts = [
    ...writes,
    db.prepare(
      `INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_seen_at, client)
       SELECT ?1, ?2, ?3, ?4, ?3, 'web' WHERE ${valid(5, 3, 2)} AND ${account(2)}`,
    ).bind(session.hash, userId, now, session.expiresAt, hash),
    clearAttempts(db, email),
    db.prepare(`UPDATE invites SET used_at = ?1 WHERE ${live(2, 1, 3)} AND ${account(3)}`).bind(now, hash, userId),
  ];
  let results: D1Result[];
  try {
    results = await db.batch(stmts);
  } catch (e) {
    const msg = String(e);
    if (msg.includes('UNIQUE')) return { ok: false, reason: msg.includes('google_sub') ? 'sub_taken' : 'taken' };
    // The placeholder claim did not happen and nothing was written: the invite stopped being live
    // meanwhile ('used'), or another claim took the imported row first ('taken'; the invite stays unused).
    if (isClaimLost(e)) {
      const stillLive = await db.prepare(`SELECT 1 AS x FROM invites WHERE ${live(1, 2, 3)}`).bind(hash, now, userId).first();
      return { ok: false, reason: stillLive ? 'taken' : 'used' };
    }
    throw e;
  }
  return results.at(-1)?.meta.changes === 1 ? { ok: true, userId, sessionToken: session.token } : { ok: false, reason: 'used' };
}

export type NewAccount = { name: string; pwSalt: string | null; pwHash: string | null; googleSub: string | null };

/**
 * The invite being used: its hash, email, role and (for a guest invite tied to a page) page id, and
 * the imported row the new account claims (Notion import, `claimTargetSql`), if any.
 */
export type InviteRef = { hash: string; email: string; role: Role; pageId: string | null; placeholderId: string | null };

/**
 * Create the account invite `inv` names (its email and role come from the
 * invite row) with a web session, through the single-use claim. A placeholder
 * waiting for the email becomes that account in place (its id, name and
 * memberships stay: `claimPlaceholder`) instead of a new row. In the same
 * batch a non-guest joins every default teamspace, and a guest invited to a
 * page gets that page's level if the inviter still has full access on it
 * (otherwise the guest joins without it).
 */
export async function claimInviteForNewUser(db: D1Database, inv: InviteRef, account: NewAccount, now = Date.now()): Promise<ClaimResult> {
  const userId = inv.placeholderId ?? crypto.randomUUID();
  const create = inv.placeholderId
    ? claimPlaceholder(
        db,
        { id: userId, email: inv.email, role: inv.role, status: 'active', pwSalt: account.pwSalt, pwHash: account.pwHash, googleSub: account.googleSub, via: null, now, verified: true },
        // ?9 is the claim's time: only while the invite (this email, this role) is live.
        `EXISTS (SELECT 1 FROM invites WHERE ${live(10, 9, 1)} AND email = ?2 AND role = ?3)`,
        [inv.hash],
      )
    : [
        db.prepare(
          `INSERT INTO users (id, email, name, role, pw_salt, pw_hash, google_sub, created_at)
           SELECT ?1, email, ?2, role, ?3, ?4, ?7, ?5 FROM invites WHERE ${live(6, 5, 1)}`,
        ).bind(userId, account.name, account.pwSalt, account.pwHash, now, inv.hash, account.googleSub),
      ];
  // A placeholder whose claim did not happen joins nothing.
  const writes = [...create, ...addToDefaultTeamspaces(db, userId, 'NOT EXISTS (SELECT 1 FROM users WHERE id = ?1 AND placeholder = 1)')];
  if (inv.pageId) writes.push(...inviteGrantStatements(db, inv.hash, inv.pageId, userId));
  return claim(db, inv.hash, userId, inv.email, now, writes);
}

/**
 * Use an invite: a new email gets an account with the invite's role; an
 * existing account (reset link) gets the new salt + key hash and loses its old
 * sessions. Either way a web session is created through the single-use claim.
 */
export async function joinInvite(
  db: D1Database,
  input: { token: string; name: string | null; key: Uint8Array<ArrayBuffer>; salt: string },
): Promise<{ user: User; sessionToken: string }> {
  const hash = await sha256Hex(input.token);
  const now = Date.now();
  const inv = await db
    .prepare(
      `SELECT i.email, i.role, i.page_id, i.expires_at, i.used_at, i.created_by, EXISTS (${ACTIVE_USERS}) AS has_users,
              u.id AS user_id, u.name AS user_name, u.role AS user_role, u.created_at AS user_created_at, u.disabled_at,
              ph.id AS ph_id, ph.name AS ph_name
       FROM invites i LEFT JOIN users u ON u.email = i.email
         LEFT JOIN users ph ON ph.id = (${claimTargetSql('i.email')})
       WHERE i.token_hash = ?`,
    )
    .bind(hash)
    .first<InviteRow>();
  if (!inv) fail(404, 'invite_invalid');
  if (inv.used_at !== null) fail(410, 'invite_used');
  if (inv.expires_at <= now) fail(410, 'invite_expired');
  // A first-owner link works only while there is no active account.
  if (inv.created_by === BOOTSTRAP && inv.has_users) fail(410, 'bootstrap_invite_stale');

  const pwHash = await hashKey(input.key);
  let result: ClaimResult;
  let role: Role = inv.role;
  // An account with this email (a reset link) — unless it is an unverified pending request of an
  // imported row, which this invite (proof of the address) takes over as a new account.
  if (inv.user_id && inv.user_id !== inv.ph_id) {
    // Only a link made after the account existed (a reset) may set its password;
    // an older join invite for the same email is stale.
    if (inv.user_created_at !== null && inv.expires_at - INVITE_MS < inv.user_created_at) {
      fail(409, 'account_exists');
    }
    if (inv.disabled_at !== null) fail(403, 'account_disabled');
    const userId = inv.user_id;
    role = inv.user_role ?? inv.role;
    result = await claim(db, hash, userId, inv.email, now, [
      db.prepare(`UPDATE users SET pw_salt = ?1, pw_hash = ?2, name = COALESCE(?3, name) WHERE id = ?4 AND ${valid(5, 6, 4)}`)
        .bind(input.salt, pwHash, input.name, userId, hash, now),
      db.prepare(`DELETE FROM sessions WHERE user_id = ?1 AND ${valid(2, 3, 1)}`).bind(userId, hash, now),
    ]);
  } else {
    if (!input.name) fail(400, 'name_required');
    result = await claimInviteForNewUser(
      db,
      { hash, email: inv.email, role: inv.role, pageId: inv.page_id, placeholderId: inv.ph_id },
      { name: input.name, pwSalt: input.salt, pwHash, googleSub: null },
      now,
    );
  }
  if (!result.ok) {
    if (result.reason === 'used') fail(410, 'invite_used');
    fail(409, 'account_exists');
  }
  // A claimed placeholder keeps the name the import gave it.
  const name = inv.ph_id ? (inv.ph_name ?? '') : inv.user_id ? (input.name ?? inv.user_name ?? '') : (input.name ?? '');
  const user: User = { id: result.userId, email: inv.email, name, role };
  return { user, sessionToken: result.sessionToken };
}
