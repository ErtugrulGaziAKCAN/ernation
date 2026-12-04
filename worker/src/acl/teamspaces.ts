import { isLevel, type Level } from '@ernation/shared';
import { cleanLabel, cleanText, fail } from '../auth/http';
import { hasCapability, isAgent, type AuthUser } from '../auth/session';
import { bumpSeq, changeRows, insertChangesSql, type ChangeRow } from '../changes';
import { UUID } from './acl';

// Teamspaces (spec §7): open (every member sees and joins), closed (listed,
// joined by being added), private (invisible to non-members). Never deleted,
// only archived; an archived teamspace's pages are invisible to everyone.
// Guests never see, join or create teamspaces. The workspace owner manages
// open and closed teamspaces but, like everyone else, sees a private one only
// as a member.
// Every change appends `acl` rows (page_id "") to the change log in its batch,
// under t:<teamspace> and under the principals it affects (the member added or
// removed, tm:/to:/w whose level changed), so their sidebars refetch the tree.

type Access = 'open' | 'closed' | 'private';
const ACCESS: readonly Access[] = ['open', 'closed', 'private'];
const MAX_NAME = 100;
const MAX_ICON = 100;
const MAX_DESCRIPTION = 2000;

type TeamspaceRow = {
  id: string; name: string; icon: string | null; description: string | null; access: Access;
  is_default: number; created_at: number; archived_at: number | null; role: 'owner' | 'member' | null;
};

const COLUMNS = 't.id, t.name, t.icon, t.description, t.access, t.is_default, t.created_at, t.archived_at, m.role AS role';

/**
 * Join every live default teamspace as a member: for the batch that inserts
 * user `userId` (a no-op unless that user exists and is not a guest, and
 * `guard`, an SQL condition without parameters, holds).
 */
export function addToDefaultTeamspaces(db: D1Database, userId: string, guard = '1'): D1PreparedStatement[] {
  return [
    db.prepare(
      `INSERT OR IGNORE INTO teamspace_members (teamspace_id, user_id, role, position)
       SELECT t.id, ?1, 'member', 0 FROM teamspaces t
       WHERE t.is_default = 1 AND t.archived_at IS NULL
         AND EXISTS (SELECT 1 FROM users WHERE id = ?1 AND role <> 'guest') AND (${guard})`,
    ).bind(userId),
  ];
}

const grantStmt = (db: D1Database, id: string, principal: string, level: Level) =>
  db.prepare(
    `INSERT INTO acl_grants (acl_id, principal, level) VALUES (?1, ?2, ?3)
     ON CONFLICT (acl_id, principal) DO UPDATE SET level = excluded.level`,
  ).bind(`t:${id}`, principal, level);

/** The `acl` change rows of teamspace `id` under `aclIds`. */
const tsRows = (id: string, ...aclIds: string[]): ChangeRow[] => [`t:${id}`, ...aclIds].map((a) => ['', 'acl', a]);

/** Teamspaces the caller can see: open and closed ones for non-guests, private ones only to their members. */
export async function listTeamspaces(db: D1Database, me: AuthUser): Promise<TeamspaceRow[]> {
  if (me.role === 'guest') return [];
  const r = await db.prepare(
    `SELECT ${COLUMNS} FROM teamspaces t LEFT JOIN teamspace_members m ON m.teamspace_id = t.id AND m.user_id = ?1
     WHERE t.access <> 'private' OR m.user_id IS NOT NULL
     ORDER BY t.is_default DESC, t.created_at, t.id`,
  ).bind(me.id).all<TeamspaceRow>();
  return r.results;
}

export async function createTeamspace(db: D1Database, me: AuthUser, b: Record<string, unknown>): Promise<TeamspaceRow> {
  // Managing teamspaces needs the web session (agents: R11/R12).
  if (isAgent(me)) fail(403, 'teamspace_session_required');
  if (me.role === 'guest') fail(403, 'forbidden');
  const name = cleanLabel(b.name, MAX_NAME) ?? fail(400, 'teamspace_name_length', { params: { max: MAX_NAME } });
  const icon = b.icon === undefined || b.icon === null ? null : cleanLabel(b.icon, MAX_ICON) ?? fail(400, 'invalid_icon');
  const access = ACCESS.includes(b.access as Access) ? (b.access as Access) : fail(400, 'invalid_access');
  const id = crypto.randomUUID();
  const now = Date.now();
  const [, , , , , , , row] = await db.batch<Record<string, unknown>>([
    // The first teamspace is the default one; every new member joins it.
    db.prepare(
      `INSERT INTO teamspaces (id, name, icon, access, is_default, created_by, created_at)
       VALUES (?1, ?2, ?3, ?4, NOT EXISTS (SELECT 1 FROM teamspaces), ?5, ?6)`,
    ).bind(id, name, icon, access, me.id, now),
    db.prepare(`INSERT INTO teamspace_members (teamspace_id, user_id, role, position) VALUES (?1, ?2, 'owner', 0)`).bind(id, me.id),
    grantStmt(db, id, `to:${id}`, 'full'),
    grantStmt(db, id, `tm:${id}`, 'full'),
    grantStmt(db, id, 'w', access === 'open' ? 'view' : 'none'),
    changeRows(db, me, now, tsRows(id, `u:${me.id}`)),
    bumpSeq(db),
    db.prepare(`SELECT ${COLUMNS} FROM teamspaces t LEFT JOIN teamspace_members m ON m.teamspace_id = t.id AND m.user_id = ?2 WHERE t.id = ?1`)
      .bind(id, me.id),
  ]);
  return row!.results[0] as TeamspaceRow;
}

type Loaded = { ts: TeamspaceRow; canManage: boolean; ownerCount: number; extra: D1Result[] };

/**
 * The teamspace as the caller sees it, with `extra` statements in the same
 * batch. 404 when it does not exist or the caller cannot see it (a guest, or a
 * non-member of a private one, the workspace owner included).
 */
async function load(db: D1Database, me: AuthUser, id: string, extra: D1PreparedStatement[] = []): Promise<Loaded> {
  if (!UUID.test(id) || me.role === 'guest') fail(404, 'teamspace_not_found');
  const [tsRes, countRes, ...rest] = await db.batch<Record<string, unknown>>([
    db.prepare(`SELECT ${COLUMNS} FROM teamspaces t LEFT JOIN teamspace_members m ON m.teamspace_id = t.id AND m.user_id = ?2 WHERE t.id = ?1`)
      .bind(id, me.id),
    db.prepare(`SELECT COUNT(*) AS n FROM teamspace_members WHERE teamspace_id = ? AND role = 'owner'`).bind(id),
    ...extra,
  ]);
  const ts = tsRes?.results[0] as TeamspaceRow | undefined;
  if (!ts || (ts.access === 'private' && ts.role === null)) fail(404, 'teamspace_not_found');
  return { ts, canManage: ts.role === 'owner' || me.role === 'owner', ownerCount: Number(countRes?.results[0]?.n ?? 0), extra: rest };
}

function requireManage(l: Loaded, live = true) {
  if (!l.canManage) fail(403, 'forbidden');
  if (live && l.ts.archived_at !== null) fail(409, 'teamspace_archived');
}

/**
 * GET /:id, the settings screen: the teamspace as the caller sees it with
 * `can_manage`, its members (active accounts; owners first, then by name) and
 * the default levels of owners, members and everyone (from t:<id>). Anyone
 * who can see the teamspace may read it. One D1 round trip.
 */
export async function getTeamspace(db: D1Database, me: AuthUser, id: string) {
  return (await teamspaceView(db, me, id)).view;
}

/**
 * `getTeamspace` with `extra` statements in the same D1 round trip (the MCP
 * get-teamspace tool adds its page list); their results come back in `extra`
 * (only when the teamspace is visible: otherwise this throws first).
 */
export async function teamspaceView(db: D1Database, me: AuthUser, id: string, extra: D1PreparedStatement[] = []) {
  const l = await load(db, me, id, [
    db.prepare(
      // Emails only for a caller holding read_user_email (P7-R51).
      `SELECT u.id, u.name,${hasCapability(me, 'read_user_email') ? ' u.email,' : ''} m.role FROM teamspace_members m JOIN users u ON u.id = m.user_id
       WHERE m.teamspace_id = ?1 AND u.disabled_at IS NULL
       ORDER BY m.role = 'owner' DESC, u.name, u.id`,
    ).bind(id),
    db.prepare(`SELECT principal, level FROM acl_grants WHERE acl_id = 't:' || ?1`).bind(id),
    ...extra,
  ]);
  const grants = (l.extra[1]?.results ?? []) as { principal: string; level: Level }[];
  const levelOf = (principal: string): Level => grants.find((g) => g.principal === principal)?.level ?? 'none';
  return {
    view: {
      teamspace: { ...l.ts, can_manage: l.canManage },
      members: l.extra[0]?.results ?? [],
      levels: { owners: levelOf(`to:${id}`), members: levelOf(`tm:${id}`), everyone: levelOf('w') },
    },
    extra: l.extra.slice(2),
  };
}

/**
 * PATCH: name, icon, description, access and the default levels of owners,
 * members and everyone. Only an open teamspace gives everyone access (at
 * least view); closing one takes everyone down to `none` on its pages,
 * including pages with their own permissions.
 */
export async function patchTeamspace(db: D1Database, me: AuthUser, id: string, b: Record<string, unknown>) {
  if (isAgent(me)) fail(403, 'teamspace_session_required');
  const l = await load(db, me, id);
  requireManage(l);
  const sets: string[] = [];
  const binds: unknown[] = [];
  const set = (col: string, v: unknown) => {
    binds.push(v);
    sets.push(`${col} = ?${binds.length + 1}`);
  };
  if (b.name !== undefined) set('name', cleanLabel(b.name, MAX_NAME) ?? fail(400, 'teamspace_name_length', { params: { max: MAX_NAME } }));
  if (b.icon !== undefined) set('icon', b.icon === null ? null : cleanLabel(b.icon, MAX_ICON) ?? fail(400, 'invalid_icon'));
  if (b.description !== undefined) {
    const empty = b.description === null || (typeof b.description === 'string' && !b.description.trim());
    set('description', empty ? null : cleanText(b.description, MAX_DESCRIPTION) ?? fail(400, 'description_too_long', { params: { max: MAX_DESCRIPTION } }));
  }
  let access = l.ts.access;
  if (b.access !== undefined) {
    access = ACCESS.includes(b.access as Access) ? (b.access as Access) : fail(400, 'invalid_access');
    set('access', access);
  }
  const levels: Partial<Record<'owners' | 'members' | 'everyone', Level>> = {};
  if (b.levels !== undefined) {
    if (!b.levels || typeof b.levels !== 'object' || Array.isArray(b.levels)) fail(400, 'invalid_level');
    for (const [k, v] of Object.entries(b.levels as Record<string, unknown>)) {
      if ((k !== 'owners' && k !== 'members' && k !== 'everyone') || !isLevel(v)) fail(400, 'invalid_level');
      levels[k] = v;
    }
  }
  if (levels.owners !== undefined && levels.owners !== 'full') fail(400, 'owners_full_access');
  const accessChanged = access !== l.ts.access;
  let everyone = levels.everyone;
  if (everyone === undefined && accessChanged) everyone = access === 'open' ? 'view' : 'none';
  if (everyone !== undefined) {
    if (access !== 'open' && everyone !== 'none') fail(400, 'everyone_closed');
    if (access === 'open' && everyone === 'none') fail(400, 'everyone_open_min');
  }

  const stmts: D1PreparedStatement[] = [];
  if (sets.length) stmts.push(db.prepare(`UPDATE teamspaces SET ${sets.join(', ')} WHERE id = ?1`).bind(id, ...binds));
  if (levels.owners) stmts.push(grantStmt(db, id, `to:${id}`, levels.owners));
  if (levels.members) stmts.push(grantStmt(db, id, `tm:${id}`, levels.members));
  if (everyone !== undefined) stmts.push(grantStmt(db, id, 'w', everyone));
  if (accessChanged && access !== 'open') {
    // No "everyone" access survives on pages of a closed or private teamspace.
    stmts.push(
      db.prepare(
        `UPDATE acl_grants SET level = 'none' WHERE principal = 'w' AND level <> 'none'
           AND acl_id IN (SELECT 'c:' || id FROM pages WHERE space_kind = 'teamspace' AND space_id = ?1 AND perm_custom = 1)`,
      ).bind(id),
    );
  }
  if (stmts.length) {
    const principals: string[] = [];
    if (levels.owners) principals.push(`to:${id}`);
    if (levels.members) principals.push(`tm:${id}`);
    if (everyone !== undefined || accessChanged) principals.push('w');
    await db.batch([...stmts, changeRows(db, me, Date.now(), tsRows(id, ...principals)), bumpSeq(db)]);
  }
  return { ok: true };
}

/** Join an open teamspace (closed: 403; private non-member and guests: 404). */
export async function joinTeamspace(db: D1Database, me: AuthUser, id: string) {
  const { ts } = await load(db, me, id);
  if (ts.archived_at !== null) fail(409, 'teamspace_archived');
  if (ts.role !== null) return { ok: true };
  if (ts.access !== 'open') fail(403, 'forbidden');
  await db.batch([
    db.prepare(
      `INSERT OR IGNORE INTO teamspace_members (teamspace_id, user_id, role, position)
       SELECT ?1, ?2, 'member', 0 FROM teamspaces WHERE id = ?1 AND access = 'open' AND archived_at IS NULL`,
    ).bind(id, me.id),
    changeRows(db, me, Date.now(), tsRows(id, `u:${me.id}`), MEMBER, [id, me.id]),
    bumpSeq(db),
  ]);
  return { ok: true };
}

/** ?2 is a member of teamspace ?1. */
const MEMBER = `EXISTS (SELECT 1 FROM teamspace_members WHERE teamspace_id = ?1 AND user_id = ?2)`;
/** Other owners than ?2 exist in teamspace ?1. */
const OTHER_OWNER = `EXISTS (SELECT 1 FROM teamspace_members WHERE teamspace_id = ?1 AND role = 'owner' AND user_id <> ?2)`;

/** Add a member or change their role (teamspace owner or workspace owner). Guests cannot be members. */
export async function putMember(db: D1Database, me: AuthUser, id: string, b: Record<string, unknown>) {
  if (isAgent(me)) fail(403, 'teamspace_session_required');
  const userId = typeof b.user_id === 'string' && UUID.test(b.user_id) ? b.user_id : fail(400, 'invalid_person');
  const role = b.role === 'owner' || b.role === 'member' ? b.role : fail(400, 'invalid_role');
  const l = await load(db, me, id, [
    db.prepare('SELECT role, disabled_at, status FROM users WHERE id = ?').bind(userId),
    db.prepare('SELECT role FROM teamspace_members WHERE teamspace_id = ? AND user_id = ?').bind(id, userId),
  ]);
  requireManage(l);
  const target = l.extra[0]?.results[0] as { role: string; disabled_at: number | null; status: string } | undefined;
  if (!target || target.disabled_at !== null) fail(400, 'invalid_person');
  if (target.status === 'pending') fail(409, 'account_pending_approval');
  if (target.role === 'guest') fail(400, 'guest_not_in_teamspace');
  const [r] = await db.batch([
    db.prepare(
      `INSERT INTO teamspace_members (teamspace_id, user_id, role, position)
       SELECT ?1, ?2, ?3, 0 WHERE EXISTS (SELECT 1 FROM teamspaces WHERE id = ?1 AND archived_at IS NULL)
       ON CONFLICT (teamspace_id, user_id) DO UPDATE SET role = excluded.role
       WHERE excluded.role = 'owner' OR teamspace_members.role <> 'owner' OR ${OTHER_OWNER}`,
    ).bind(id, userId, role),
    changeRows(db, me, Date.now(), tsRows(id, `u:${userId}`),
      `EXISTS (SELECT 1 FROM teamspace_members WHERE teamspace_id = ?1 AND user_id = ?2 AND role = ?3)`, [id, userId, role]),
    bumpSeq(db),
  ]);
  // Zero rows: the last owner would be demoted, or the teamspace was archived meanwhile.
  if (r?.meta.changes !== 1) fail(409, 'teamspace_last_owner_archived');
  return { ok: true };
}

/** Remove a member: teamspace owner or workspace owner, or the member themselves (leaving). Never the last owner. */
export async function deleteMember(db: D1Database, me: AuthUser, id: string, userId: string) {
  if (isAgent(me)) fail(403, 'teamspace_session_required');
  if (!UUID.test(userId)) fail(404, 'not_teamspace_member');
  const l = await load(db, me, id, [db.prepare('SELECT role FROM teamspace_members WHERE teamspace_id = ? AND user_id = ?').bind(id, userId)]);
  if (userId !== me.id) requireManage(l, false);
  const member = l.extra[0]?.results[0] as { role: string } | undefined;
  if (!member) fail(404, 'not_teamspace_member');
  const [r] = await db.batch([
    db.prepare(
      `DELETE FROM teamspace_members WHERE teamspace_id = ?1 AND user_id = ?2 AND (role <> 'owner' OR ${OTHER_OWNER})`,
    ).bind(id, userId),
    changeRows(db, me, Date.now(), tsRows(id, `u:${userId}`), `NOT ${MEMBER}`, [id, userId]),
    bumpSeq(db),
  ]);
  if (r?.meta.changes !== 1) fail(409, 'teamspace_last_owner');
  return { ok: true };
}

/** Archive or restore (teamspace owner or workspace owner); repeating it changes nothing. */
export async function setArchived(db: D1Database, me: AuthUser, id: string, archived: boolean) {
  if (isAgent(me)) fail(403, 'teamspace_session_required');
  const l = await load(db, me, id);
  requireManage(l, false);
  const now = Date.now();
  // t:<id> rows are unreadable while archived, so members (and everyone, for an open one) get theirs too,
  // and so does every person a page of it was shared with. Only when the state really changes.
  const rows = tsRows(id, `tm:${id}`, ...(l.ts.access === 'open' ? ['w'] : []));
  const changes = `(SELECT archived_at FROM teamspaces WHERE id = ?1) IS ${archived ? '' : 'NOT '}NULL`;
  await db.batch([
    changeRows(db, me, now, rows, changes, [id]),
    db.prepare(insertChangesSql(
      `SELECT DISTINCT '' AS page_id, 'acl' AS kind, g.principal AS acl_id, ?2 AS actor_id, ?3 AS at FROM acl_grants g
       WHERE substr(g.principal, 1, 2) = 'u:' AND g.level <> 'none'
         AND g.acl_id IN (SELECT 'c:' || id FROM pages WHERE space_kind = 'teamspace' AND space_id = ?1 AND perm_custom = 1)
         AND ${changes}`,
      me,
    )).bind(id, me.id, now),
    db.prepare(
      archived
        ? 'UPDATE teamspaces SET archived_at = ?2 WHERE id = ?1 AND archived_at IS NULL'
        : 'UPDATE teamspaces SET archived_at = NULL WHERE id = ?1 AND archived_at IS NOT NULL',
    ).bind(id, ...(archived ? [now] : [])),
    bumpSeq(db),
  ]);
  return { ok: true };
}
