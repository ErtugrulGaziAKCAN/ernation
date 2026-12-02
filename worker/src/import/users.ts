import { cleanName, fail, normalizeEmail, UUID, type Role } from '../auth/http';

// People of a Notion import (Plan 8 Task 2; spec §4, §11; F4, F5, F47, F50). Every Notion person is
// either mapped to an ErNation account (by a people.json override, or by email in any letter case)
// or becomes a placeholder: a named person without an account. User ids stay ErNation's; Notion's
// id is kept in `users.source` ('notion:<id>') on mapped and placeholder rows alike.
//
// A placeholder (`placeholder = 1`) never holds a real email: its `email` is
// `notion-<notion id>@placeholder.invalid` (`.invalid` can never be a real address), the real one
// waits in `claim_email`. It is disabled (`disabled_at` set), so it never signs in, is never listable
// (pickers, list-users, the Share menu, mentions, filters by email), never gets a notification and its
// email reads as empty; its name still shows wherever its id already does (cells, authors, mentions).
// The paths that create an account claim the placeholder in place instead of inserting a new row
// (`claimPlaceholder`), so its id, the imported content that names it and its memberships stay.

export type ImportUserIn = {
  notion_id: string;
  email: string | null;
  name: string;
  avatar_url: string | null;
  bot: boolean;
  /** people.json override (F47): the active ErNation account this person is. */
  user_id?: string;
  /** The user accepted this person as a placeholder (preflight, Task 12). */
  accept_placeholder?: boolean;
};

export type ImportUserStatus = 'active' | 'pending' | 'placeholder' | 'unmatched';
export type ImportUserMap = Record<string, { user_id: string | null; status: ImportUserStatus }>;

/** People records in one request. */
export const MAX_IMPORT_USERS = 100;

const sourceOf = (notionId: string) => `notion:${notionId}`;
/** A placeholder's own email: unique, and never deliverable (RFC 2606 `.invalid`). */
export const placeholderEmail = (notionId: string) => `notion-${notionId}@placeholder.invalid`;
/** SQL of a placeholder row's email from its `source` (`notion:<id>`). */
const PLACEHOLDER_EMAIL_SQL = `'notion-' || substr(source, 8) || '@placeholder.invalid'`;

type Parsed = { notionId: string; email: string | null; name: string; bot: boolean; userId: string | null; accept: boolean };

const refuse = (notionId: unknown): never =>
  fail(400, 'invalid_import_record', {
    params: typeof notionId === 'string' && notionId.length <= 64 ? { notion_id: notionId, reason: 'person' } : { reason: 'person' },
  });

/** The request's people records, checked whole before anything is read or written (400 `invalid_import_record`). */
export function parseImportUsers(v: unknown): Parsed[] {
  if (!Array.isArray(v) || v.length > MAX_IMPORT_USERS) fail(400, 'invalid_request');
  const seen = new Set<string>();
  return v.map((x): Parsed => {
    if (typeof x !== 'object' || x === null || Array.isArray(x)) return refuse(null);
    const r = x as Record<string, unknown>;
    const notionId = typeof r.notion_id === 'string' ? r.notion_id.toLowerCase() : '';
    if (!UUID.test(notionId) || seen.has(notionId)) return refuse(r.notion_id);
    seen.add(notionId);
    const email = r.email === null || r.email === undefined ? null : normalizeEmail(r.email) ?? refuse(notionId);
    const name = cleanName(r.name) ?? refuse(notionId);
    if (typeof r.bot !== 'boolean') return refuse(notionId);
    if (r.avatar_url !== null && r.avatar_url !== undefined && typeof r.avatar_url !== 'string') return refuse(notionId);
    const userId = r.user_id === undefined ? null : typeof r.user_id === 'string' && UUID.test(r.user_id) ? r.user_id : refuse(notionId);
    if (r.accept_placeholder !== undefined && typeof r.accept_placeholder !== 'boolean') return refuse(notionId);
    return { notionId, email, name, bot: r.bot, userId, accept: r.accept_placeholder === true };
  });
}

type Account = { id: string; source: string | null; email: string; status: 'active' | 'pending'; placeholder: number; disabled_at: number | null };
/** How a row reads in the map: a placeholder, or a disabled account (a person who left: named, no account to use), reads `placeholder`. */
const statusOf = (a: Account): ImportUserStatus => (a.placeholder || a.disabled_at !== null ? 'placeholder' : a.status);

/**
 * Maps the people records (rules in this order): a `user_id` override must name an active account,
 * and not a person the run already imported as another row (else the whole request is refused with
 * `invalid_import_record`, before anything is written); a person already imported (`source`) keeps
 * their row; an email matching an account (active or pending, any letter case; never for a bot) maps
 * to it and stamps its `source` if empty; a disabled account (a person who left) reads `placeholder`; a bot, a person without
 * email or a person accepted as a placeholder gets a placeholder row; anyone else is `unmatched` and
 * nothing is written for them. Idempotent by `source`. `dryRun` writes nothing (a placeholder not
 * made yet reads `{ user_id: null, status: 'placeholder' }`). One D1 read batch, one write batch.
 */
export async function importUsers(db: D1Database, people: Parsed[], dryRun: boolean, now = Date.now()): Promise<ImportUserMap> {
  const sources = people.map((p) => sourceOf(p.notionId));
  const emails = [...new Set(people.flatMap((p) => (p.email ? [p.email] : [])))];
  const overrides = [...new Set(people.flatMap((p) => (p.userId ? [p.userId] : [])))];
  const [bySourceRes, byEmailRes, activeRes, claimedRes] = await db.batch([
    db.prepare('SELECT id, source, email, status, placeholder, disabled_at FROM users WHERE source IN (SELECT value FROM json_each(?1))').bind(JSON.stringify(sources)),
    db.prepare('SELECT id, source, email, status, placeholder, disabled_at FROM users WHERE email IN (SELECT value FROM json_each(?1)) AND placeholder = 0').bind(JSON.stringify(emails)),
    db.prepare(`SELECT id FROM users WHERE id IN (SELECT value FROM json_each(?1)) AND status = 'active' AND disabled_at IS NULL AND placeholder = 0`)
      .bind(JSON.stringify(overrides)),
    // Real emails other placeholders already wait for (a claim email is unique among placeholders).
    db.prepare('SELECT lower(claim_email) AS e FROM users WHERE placeholder = 1 AND claim_email IN (SELECT value FROM json_each(?1))').bind(JSON.stringify(emails)),
  ]);
  const bySource = new Map(((bySourceRes?.results ?? []) as Account[]).map((a) => [a.source!, a]));
  const byEmail = new Map(((byEmailRes?.results ?? []) as Account[]).map((a) => [a.email.toLowerCase(), a]));
  const active = new Set(((activeRes?.results ?? []) as { id: string }[]).map((a) => a.id));
  const claimTaken = new Set(((claimedRes?.results ?? []) as { e: string }[]).map((a) => a.e));
  for (const p of people) {
    if (!p.userId) continue;
    if (!active.has(p.userId)) refuse(p.notionId);
    // A person already imported as another row (a placeholder made before the override): the override
    // would split them across two people; the run's earlier content stays with that row.
    const known = bySource.get(sourceOf(p.notionId));
    if (known && known.id !== p.userId) refuse(p.notionId);
  }

  const map: ImportUserMap = {};
  const stamps: D1PreparedStatement[] = [];
  const fresh: { id: string; email: string; name: string; role: Role; source: string; claim: string | null }[] = [];
  const stamp = (id: string, source: string) =>
    stamps.push(
      db.prepare('UPDATE users SET source = ?2 WHERE id = ?1 AND source IS NULL AND NOT EXISTS (SELECT 1 FROM users WHERE source = ?2)').bind(id, source),
    );
  for (const p of people) {
    const source = sourceOf(p.notionId);
    const known = bySource.get(source);
    // A bot never matches an account by email (it would become claimable through a rejection).
    const match = p.email && !p.bot ? byEmail.get(p.email) : undefined;
    if (p.userId) {
      map[p.notionId] = { user_id: p.userId, status: 'active' };
      if (!known) stamp(p.userId, source);
    } else if (known) {
      map[p.notionId] = { user_id: known.id, status: statusOf(known) };
    } else if (match) {
      map[p.notionId] = { user_id: match.id, status: statusOf(match) };
      if (match.source === null) stamp(match.id, source);
    } else if (p.bot || p.email === null || p.accept) {
      const id = crypto.randomUUID();
      // A bot is never claimed; a second placeholder waiting for the same real email keeps none (the first one claims).
      const claim = !p.bot && p.email && !claimTaken.has(p.email) ? p.email : null;
      if (claim) claimTaken.add(claim);
      fresh.push({ id, email: placeholderEmail(p.notionId), name: p.name, role: p.bot ? 'guest' : 'member', source, claim });
      map[p.notionId] = { user_id: dryRun ? null : id, status: 'placeholder' };
    } else {
      map[p.notionId] = { user_id: null, status: 'unmatched' };
    }
  }
  if (dryRun || (stamps.length === 0 && fresh.length === 0)) return map;

  const field = (k: string) => `json_extract(j.value, '$.${k}')`;
  const results = await db.batch([
    ...stamps,
    // Each placeholder unless its source is already taken (a racing call); its claim email only
    // while no account or other placeholder holds it. `avatar` stays NULL: Notion's avatar URLs are
    // Notion-hosted and are not copied.
    ...(fresh.length
      ? [
          db.prepare(
            `INSERT INTO users (id, email, name, role, created_at, disabled_at, placeholder, source, claim_email)
             SELECT ${field('id')}, ${field('email')}, ${field('name')}, ${field('role')}, ?2, ?2, 1, ${field('source')},
               CASE WHEN ${field('claim')} IS NULL
                      OR EXISTS (SELECT 1 FROM users u WHERE u.email = ${field('claim')} OR (u.placeholder = 1 AND u.claim_email = ${field('claim')}))
                    THEN NULL ELSE ${field('claim')} END
             FROM json_each(?1) j WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.source = ${field('source')})`,
          ).bind(JSON.stringify(fresh), now),
        ]
      : []),
    // The rows as they are after the writes: a racing call's placeholder answers with its own id.
    db.prepare('SELECT id, source, email, placeholder, status, disabled_at FROM users WHERE source IN (SELECT value FROM json_each(?1))').bind(JSON.stringify(fresh.map((f) => f.source))),
  ]);
  for (const row of (results.at(-1)?.results ?? []) as Account[]) map[row.source!.slice('notion:'.length)] = { user_id: row.id, status: statusOf(row) };
  return map;
}

/**
 * SQL of the name row `u` (an alias) shows to its own pending session: a pending request of an
 * imported row (an unverified sign-up that took a placeholder) sees its email's local part, never
 * the imported person's name, which only the owner's approval hands over.
 */
export const ownNameSql = (u: string) =>
  `CASE WHEN ${u}.status = 'pending' AND ${u}.source IS NOT NULL THEN substr(${u}.email, 1, instr(${u}.email, '@') - 1) ELSE ${u}.name END`;

/** SQL: the id of the placeholder waiting for the email `email` (an SQL expression), if any. */
export const placeholderIdSql = (email: string) => `SELECT id FROM users WHERE claim_email = ${email} AND placeholder = 1`;

/** The account a claim makes of a placeholder. */
export type Claim = {
  /** The placeholder's id: the account keeps it. */
  id: string;
  /** The real email (normalized); the placeholder must be waiting for it. */
  email: string;
  role: Role;
  status: 'active' | 'pending';
  pwSalt: string | null;
  pwHash: string | null;
  googleSub: string | null;
  /** How a pending request signed up; null for an account made from an invite. */
  via: 'password' | 'google' | null;
  now: number;
  /**
   * The address is proven (an invite, Google): the claim may also take over a pending request that
   * an unverified password sign-up made of an imported row for this email (its sessions end). An
   * unverified claim (a password sign-up) takes only a row that is still a placeholder.
   */
  verified: boolean;
};

/**
 * SQL true when row `u` (an alias, or `users` in an UPDATE) is what a claim for email `email` may
 * take: a placeholder waiting for it, or, for a verified claim, a pending request an unverified
 * password sign-up made of an imported row with that email.
 */
const claimableSql = (u: string, email: string, verified: boolean) =>
  `((${u}.placeholder = 1 AND ${u}.claim_email = ${email})${verified
    ? ` OR (${u}.placeholder = 0 AND ${u}.status = 'pending' AND ${u}.signup_via = 'password' AND ${u}.source IS NOT NULL AND ${u}.email = ${email})`
    : ''})`;

/** SQL: the id of the row a verified claim for `email` (an SQL expression) may take, if any. */
export const claimTargetSql = (email: string) => `SELECT u.id FROM users u WHERE ${claimableSql('u', email, true)} LIMIT 1`;

/**
 * The error a claim's batch fails with when the claim did not happen (another claim took the row
 * first, or the claim's own guard failed): the gate statement after the claim then breaks a NOT NULL
 * constraint on purpose, so the whole batch rolls back and nothing after the claim (the session, the
 * used invite, memberships, page grants, quota, change rows) is written for an account this request
 * does not own.
 */
const CLAIM_LOST = 'NOT NULL constraint failed: users.email';
export const isClaimLost = (e: unknown) => String(e).includes(CLAIM_LOST);

/**
 * The statements that turn placeholder `c.id` into the account an account-creating path would have
 * inserted (invite join of a new account, self sign-up, Google first sign-in; approval then
 * activates a pending one): the real email, the credentials or Google `sub`, the role and status,
 * enabled, no longer a placeholder. Its id, name, `source` and memberships stay; `created_at` is the
 * claim's time (the account starts now). Only while the row is still claimable (`claimableSql`) and
 * `guard` holds (its parameters bound from ?10 on). Callers run them in place of their INSERT, first
 * in their batch: when the claim does not happen the batch fails with `isClaimLost` and nothing of it
 * is written.
 */
export function claimPlaceholder(db: D1Database, c: Claim, guard = '1', params: unknown[] = []): D1PreparedStatement[] {
  return [
    // A verified claim over an unverified pending request: that request's sessions end.
    ...(c.verified
      ? [db.prepare(`DELETE FROM sessions WHERE user_id = ?1 AND EXISTS (SELECT 1 FROM users WHERE id = ?1 AND ${claimableSql('users', '?2', true)})`).bind(c.id, c.email)]
      : []),
    db.prepare(
      `UPDATE users SET email = ?2, role = ?3, status = ?4, pw_salt = ?5, pw_hash = ?6, google_sub = ?7, signup_via = ?8, created_at = ?9,
         disabled_at = NULL, placeholder = 0, claim_email = NULL
       WHERE id = ?1 AND ${claimableSql('users', '?2', c.verified)} AND (${guard})`,
    ).bind(c.id, c.email, c.role, c.status, c.pwSalt, c.pwHash, c.googleSub, c.via, c.now, ...params),
    // The gate: right after the claim, `changes()` is 1 only when it took the row; otherwise this
    // insert breaks NOT NULL and the batch rolls back (CLAIM_LOST).
    db.prepare(`INSERT INTO users (id, email, name, role, created_at) SELECT 'claim-lost', NULL, '', 'member', 0 WHERE changes() = 0`),
  ];
}

/**
 * Rejecting (or purging) a pending sign-up whose row came from the import (`source` set: a claimed
 * placeholder, or an account the import mapped by email) turns it back into a placeholder instead of
 * deleting it, so the imported content that names it keeps its person: `placeholder = 1`, its own
 * `notion-<id>@placeholder.invalid` email, the rejected email waiting in `claim_email`, disabled,
 * credentials and Google link gone. The caller deletes the row's sessions first.
 */
export function revertClaim(db: D1Database, userId: string, now: number): D1PreparedStatement[] {
  return [db.prepare(`${REVERT_SQL} WHERE id = ?1 AND status = 'pending' AND source IS NOT NULL`).bind(userId, now)];
}

/** The revert's SET clause (?2 = now), for one row or the cron's purge. */
export const REVERT_SQL = `UPDATE users SET placeholder = 1, email = ${PLACEHOLDER_EMAIL_SQL},
    claim_email = CASE WHEN EXISTS (SELECT 1 FROM users p WHERE p.placeholder = 1 AND p.claim_email = users.email) THEN NULL ELSE email END,
    status = 'active', role = 'member', disabled_at = ?2, pw_salt = NULL, pw_hash = NULL, google_sub = NULL, signup_via = NULL`;
