import { Hono } from 'hono';
import { myAclsSql, pageSeenSql, rowGrantAppliesSql, UUID } from '../acl/acl';
import { addToDefaultTeamspaces } from '../acl/teamspaces';
import { cleanName, fail, jsonBody, requireJson, ROLES, type Role } from '../auth/http';
import { hasCapability, isAgent, requireUser, type AuthUser } from '../auth/session';
import { bumpSeq, changeRows } from '../changes';
import { INBOX_KINDS } from '../inbox/inbox';
import type { AppEnv } from '../env';

// People (Task 12 read-only list, Task 13 settings):
//   GET /api/users          who the share menu and member lists may suggest.
//                           A non-guest sees every active account; a guest
//                           sees themselves and the people on the person
//                           grants of live pages they can see (R19).
//   GET /api/users/manage   owner and membership admins: every account (the
//                           disabled ones too) and, for guests, the pages
//                           shared with them that the caller can also see;
//                           for the owner also `placeholders`, the people of
//                           the Notion import without an account (import/users.ts).
//   PATCH /api/users/:id    role / disabled (owner; a membership admin only
//                           member↔guest and disabling non-owners; the last
//                           owner stays), and the caller's own name, avatar
//                           and preferences. Needs a session (R12).
// Lists are one D1 call each; D1 builds the JSON.

/** A person as the lists give it; `email` only for a caller holding `read_user_email` (P7-R51). */
const userJson = (email: boolean) =>
  email
    ? `json_object('id', u.id, 'name', u.name, 'email', u.email, 'role', u.role, 'avatar', u.avatar)`
    : `json_object('id', u.id, 'name', u.name, 'role', u.role, 'avatar', u.avatar)`;
const JSON_TYPE = { 'content-type': 'application/json; charset=UTF-8' };

export const users = new Hono<AppEnv>();

/**
 * SQL true when account `u` (a users row alias) is one the caller (`me`, an SQL expression of their
 * id) may see: an active, enabled account; for a guest only themselves and the people on the
 * person grants of live pages they can see (R19). `list-users`, and the emails an agent may name
 * in filters and values (MCP, Task 8 I1), use this one set.
 */
export function listableUserSql(u: string, me: string, role: Role): string {
  // `+`: a lookup by id or email stays on that index, never walks the status index.
  const active = `+${u}.disabled_at IS NULL AND +${u}.status = 'active'`;
  if (role !== 'guest') return `${active} AND ${me} IS NOT NULL`;
  // The caller's ACL set is built once (a CTE both arms read), not once per arm: each of its entries costs ~3 rows.
  return `${active} AND (${u}.id = ${me} OR 'u:' || ${u}.id IN (
           WITH m AS MATERIALIZED (${myAclsSql(me)})
           SELECT g.principal FROM acl_grants g JOIN m ON m.acl_id = g.acl_id
           WHERE g.level <> 'none' AND substr(g.principal, 1, 2) = 'u:'
             AND EXISTS (SELECT 1 FROM pages lp WHERE lp.acl_id = g.acl_id AND lp.trashed_at IS NULL)
           UNION
           -- D8: the people holding a grant on a row the guest sees through their own grant (the r: entries
           -- of the same set); a person who is only on rows the guest cannot see stays unlisted.
           SELECT 'u:' || ra.user_id FROM m JOIN row_access ra ON ra.page_id = substr(m.acl_id, 3)
           WHERE substr(m.acl_id, 1, 2) = 'r:'))`;
}

/**
 * The people the caller may see (listableUserSql), as JSON text built by D1, emails only with
 * `read_user_email` (a token's capability; sessions and OAuth hold it). One D1 call. Also the MCP
 * list-users tool.
 */
export async function usersJson(db: D1Database, me: AuthUser): Promise<string> {
  const sql = `SELECT json_group_array(${userJson(hasCapability(me, 'read_user_email'))} ORDER BY u.name, u.id) AS users FROM users u WHERE ${listableUserSql('u', '?1', me.role)}`;
  const row = await db.prepare(sql).bind(me.id).first<{ users: string }>();
  return `{"users":${row?.users ?? '[]'}}`;
}

users.get('/', async (c) => {
  const me = await requireUser(c);
  return c.body(await usersJson(c.env.DB, me), 200, JSON_TYPE);
});

const isAdmin = (role: Role) => role === 'owner' || role === 'membership_admin';

users.get('/manage', async (c) => {
  const me = await requireUser(c);
  if (!isAdmin(me.role)) fail(403, 'forbidden');
  const emails = hasCapability(me, 'read_user_email');
  // The owner's "Taşımadan gelen kişiler": placeholders, with the real email each waits for (only
  // with read_user_email, P7-R51), for "Davet et".
  const placeholders = me.role === 'owner'
    ? `(SELECT json_group_array(json_object('id', p.id, 'name', p.name,${emails ? ` 'claim_email', p.claim_email,` : ''} 'role', p.role) ORDER BY p.name, p.id)
        FROM users p WHERE p.placeholder = 1)`
    : 'NULL';
  // A guest's pages: the roots of the c: ACLs holding their person grant,
  // listed only when the caller can see that ACL too (Review Focus 1).
  const row = await c.env.DB.prepare(
    `WITH mine AS MATERIALIZED (${myAclsSql('?1')})
     SELECT ${placeholders} AS placeholders, (SELECT json_group_array(json_object('id', u.id, 'name', u.name,${emails ? ` 'email', u.email,` : ''} 'role', u.role, 'avatar', u.avatar,
         'disabled', json(CASE WHEN u.disabled_at IS NULL THEN 'false' ELSE 'true' END),
         'pages', json(CASE WHEN u.role = 'guest' THEN (
           SELECT json_group_array(json_object('id', x.id, 'title', x.title, 'icon', x.icon, 'level', x.level) ORDER BY x.title, x.id) FROM (
             SELECT p.id, p.title, p.icon, g.level
             FROM acl_grants g JOIN pages p ON substr(g.acl_id, 1, 2) = 'c:' AND p.id = substr(g.acl_id, 3) AND p.acl_id = g.acl_id
             WHERE g.principal = 'u:' || u.id AND g.level <> 'none' AND p.trashed_at IS NULL
               AND g.acl_id IN (SELECT acl_id FROM mine)
             UNION ALL
             -- the rows they hold through a row grant, when the caller sees the row (the level is the grant's)
             SELECT p.id, p.title, p.icon, ra.level
             FROM row_access ra JOIN pages p ON p.id = ra.page_id AND p.parent_id = ra.database_id
             WHERE ra.user_id = u.id AND p.trashed_at IS NULL AND ${rowGrantAppliesSql('p')} AND ${pageSeenSql('p', 'mine')}) x) ELSE '[]' END))
       ORDER BY u.disabled_at IS NOT NULL, u.name, u.id)
     FROM users u WHERE u.status = 'active' AND u.placeholder = 0) AS users`,
  ).bind(me.id).first<{ users: string; placeholders: string | null }>();
  const extra = row?.placeholders ? `,"placeholders":${row.placeholders}` : '';
  return c.body(`{"users":${row?.users ?? '[]'}${extra}}`, 200, JSON_TYPE);
});

/** Small body: a name, an avatar and the preferences (stored prefs stay ≤ 1 KB). */
const MAX_BODY = 1024;
const MAX_PREFS = 1024;
const MAX_AVATAR = 16;
const FIELDS = ['role', 'disabled', 'name', 'avatar', 'prefs'];
const PREF_VALUES: Record<string, readonly string[] | 'tz' | 'kinds'> = {
  theme: ['light', 'dark', 'system'],
  week_start: ['monday', 'sunday'],
  time_zone: 'tz',
  lang: ['tr', 'en'],
  // The Inbox kinds the person does not want listed or counted (Plan 6 Task 7, F33): a
  // comma-separated list of notification kinds ("mention,assigned"), each once. INBOX_KINDS has no
  // `system` (the owners' backup alerts, Plan 9 Task 3): it is refused like any unknown kind.
  inbox_hidden: 'kinds',
};

/** A non-empty comma-separated list of notification kinds, none repeated. */
function validKinds(v: string): boolean {
  const kinds = v.split(',');
  return new Set(kinds).size === kinds.length && kinds.every((k) => (INBOX_KINDS as readonly string[]).includes(k));
}

/** An emoji avatar (exactly one emoji grapheme), null for initials, or a 400. */
function parseAvatar(v: unknown): string | null {
  if (v === null) return null;
  if (typeof v !== 'string') fail(400, 'invalid_avatar');
  const a = v.trim();
  const graphemes = [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(a)];
  const ok =
    graphemes.length === 1 &&
    Array.from(a).length <= MAX_AVATAR &&
    /^[\p{Extended_Pictographic}\p{Emoji_Component}\u200D\uFE0F\u20E3]+$/u.test(a) &&
    /[\p{Extended_Pictographic}\p{Regional_Indicator}]/u.test(a);
  if (!ok) fail(400, 'avatar_single_emoji');
  return a;
}

function validTimeZone(tz: string): boolean {
  if (tz.length > 64 || !/^[A-Za-z][A-Za-z0-9_+\-/]*$/.test(tz)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** The preferences patch as JSON text (null values remove a key: json_patch), or a 400. */
function parsePrefs(v: unknown): string {
  if (!v || typeof v !== 'object' || Array.isArray(v)) fail(400, 'invalid_prefs');
  const out: Record<string, string | null> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    const allowed = PREF_VALUES[k];
    if (!allowed) fail(400, 'invalid_prefs');
    if (val === null) out[k] = null;
    else if (typeof val !== 'string') fail(400, 'invalid_prefs');
    else if (allowed === 'tz' ? !validTimeZone(val) : allowed === 'kinds' ? !validKinds(val) : !allowed.includes(val)) fail(400, k === 'time_zone' ? 'invalid_time_zone' : 'invalid_prefs');
    else out[k] = val;
  }
  return JSON.stringify(out);
}

type Target = { id: string; role: Role; disabled_at: number | null; status: string; placeholder: number; owners: number };

users.patch('/:id', async (c) => {
  requireJson(c);
  const me = await requireUser(c);
  if (isAgent(me)) fail(403, 'people_session_required');
  const b = await jsonBody(c, MAX_BODY);
  const id = c.req.param('id');
  const keys = Object.keys(b);
  if (!keys.length || keys.some((k) => !FIELDS.includes(k))) fail(400, 'invalid_request');
  const self = id === me.id;
  const admin = 'role' in b || 'disabled' in b;
  const profile = 'name' in b || 'avatar' in b || 'prefs' in b;
  // Permission first, so a refused caller learns nothing about the id.
  if (profile && !self) fail(403, 'other_account');
  if (admin && !isAdmin(me.role)) fail(403, 'forbidden');

  const role = 'role' in b ? (ROLES.includes(b.role as Role) ? (b.role as Role) : fail(400, 'invalid_role')) : null;
  const disabled = 'disabled' in b ? (typeof b.disabled === 'boolean' ? b.disabled : fail(400, 'invalid_request')) : null;
  const name = 'name' in b ? cleanName(b.name) ?? fail(400, 'name_required') : null;
  const avatar = 'avatar' in b ? parseAvatar(b.avatar) : undefined;
  const prefs = 'prefs' in b ? parsePrefs(b.prefs) : null;
  if (!UUID.test(id)) fail(404, 'person_not_found');
  if (disabled === true && self) fail(400, 'self_disable');

  const db = c.env.DB;
  const now = Date.now();
  const stmts: D1PreparedStatement[] = [];
  let target: Target | null = null;
  if (admin) {
    target = await db.prepare(
      `SELECT id, role, disabled_at, status, placeholder, (SELECT COUNT(*) FROM users WHERE role = 'owner' AND disabled_at IS NULL) AS owners FROM users WHERE id = ?`,
    ).bind(id).first<Target>();
    // A placeholder is no account: it is enabled or given a role only by being claimed (import/users.ts).
    if (!target || target.placeholder) fail(404, 'person_not_found');
    if (target.status === 'pending') fail(409, 'account_pending_approval');
    if (me.role === 'membership_admin') {
      const plain = (r: Role) => r === 'member' || r === 'guest';
      if (role !== null && !(plain(target.role) && plain(role))) fail(403, 'admin_limit');
      if (disabled !== null && target.role === 'owner') fail(403, 'admin_limit');
    }
    const activeOwner = target.role === 'owner' && target.disabled_at === null;
    if (activeOwner && target.owners <= 1 && ((role !== null && role !== 'owner') || disabled === true)) fail(409, 'last_owner');
  }

  // Every guarded write keeps one active owner even when two requests race,
  // and runs only while the caller still holds the role this request read (?3).
  const keepsOwner = `(role <> 'owner' OR disabled_at IS NOT NULL OR (SELECT COUNT(*) FROM users WHERE role = 'owner' AND disabled_at IS NULL AND id <> ?1) > 0)`;
  const callerStill = `EXISTS (SELECT 1 FROM users cu WHERE cu.id = ?3 AND cu.role = ?4 AND cu.disabled_at IS NULL)`;
  const adminGuard = `${me.role === 'membership_admin' ? `AND role <> 'owner'` : ''} AND ${callerStill}`;
  if (target && role !== null && role !== target.role) {
    const plainOnly = me.role === 'membership_admin' ? `AND role IN ('member', 'guest')` : '';
    stmts.push(
      db.prepare(`UPDATE users SET role = ?2 WHERE id = ?1 AND role <> ?2 ${plainOnly} AND (?2 = 'owner' OR ${keepsOwner}) AND ${callerStill}`)
        .bind(id, role, me.id, me.role),
    );
    // A guest who becomes a member joins the default teamspaces (a former member keeps their old memberships).
    if (target.role === 'guest') stmts.push(...addToDefaultTeamspaces(db, id));
  }
  if (target && disabled === true && target.disabled_at === null) {
    stmts.push(
      db.prepare(`UPDATE users SET disabled_at = ?2 WHERE id = ?1 AND disabled_at IS NULL ${adminGuard} AND ${keepsOwner}`).bind(id, now, me.id, me.role),
      // Their sessions and access tokens end in the same transaction.
      db.prepare('DELETE FROM sessions WHERE user_id = ?1 AND (SELECT disabled_at FROM users WHERE id = ?1) IS NOT NULL').bind(id),
      db.prepare('UPDATE api_tokens SET revoked_at = ?2 WHERE user_id = ?1 AND revoked_at IS NULL AND (SELECT disabled_at FROM users WHERE id = ?1) IS NOT NULL')
        .bind(id, now),
    );
  }
  if (target && disabled === false && target.disabled_at !== null) {
    stmts.push(db.prepare(`UPDATE users SET disabled_at = NULL WHERE id = ?1 ${adminGuard}`).bind(id, null, me.id, me.role));
  }
  if (stmts.length) {
    // An `acl` row under u:<id>: their open clients refetch the tree (and see the new role).
    const want = `(SELECT role FROM users WHERE id = ?1) IS ?2 AND (SELECT disabled_at IS NOT NULL FROM users WHERE id = ?1) IS ?3`;
    const wantRole = role ?? target!.role;
    const wantDisabled = disabled === null ? Number(target!.disabled_at !== null) : Number(disabled);
    stmts.push(changeRows(db, me, now, [['', 'acl', `u:${id}`]], want, [id, wantRole, wantDisabled]), bumpSeq(db));
  }
  const profileAt = profile ? stmts.length : -1;
  if (profile) {
    stmts.push(
      db.prepare(
        `UPDATE users SET name = COALESCE(?2, name), avatar = CASE WHEN ?3 THEN ?4 ELSE avatar END,
           prefs = CASE WHEN ?5 IS NULL THEN prefs ELSE json_patch(prefs, ?5) END
         WHERE id = ?1 AND (?5 IS NULL OR length(json_patch(prefs, ?5)) <= ${MAX_PREFS})`,
      ).bind(id, name, avatar !== undefined ? 1 : 0, avatar ?? null, prefs),
    );
  }
  stmts.push(
    db.prepare(
      `SELECT json_object('id', id, 'name', name, 'email', email, 'role', role, 'avatar', avatar,
         'disabled', json(CASE WHEN disabled_at IS NULL THEN 'false' ELSE 'true' END)) AS user, role, disabled_at,
         (SELECT role FROM users WHERE id = ?2 AND disabled_at IS NULL) AS me_role
       FROM users WHERE id = ?1`,
    ).bind(id, me.id),
  );
  const results = await db.batch(stmts);
  const after = results.at(-1)?.results[0] as { user: string; role: Role; disabled_at: number | null; me_role: Role | null } | undefined;
  if (!after) fail(404, 'person_not_found');
  // A guarded write did nothing: a concurrent change took the last other owner, or the caller's own role.
  if ((role !== null && after.role !== role) || (disabled !== null && (after.disabled_at !== null) !== disabled)) {
    fail(409, after.me_role === me.role ? 'last_owner' : 'role_conflict');
  }
  if (profileAt >= 0 && !results[profileAt]?.meta.changes) fail(413, 'prefs_too_large');
  return c.body(`{"user":${after.user}}`, 200, JSON_TYPE);
});
