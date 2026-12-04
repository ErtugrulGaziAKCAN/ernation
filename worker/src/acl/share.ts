import { atLeast, effectiveLevel, isLevel, type GrantLevel, type Level } from '@ernation/shared';
import { fail, normalizeEmail } from '../auth/http';
import { createInvite, inviteUrl, PAGE_LEVELS } from '../auth/invites';
import { hasCapability, isAgent, type AuthUser } from '../auth/session';
import { bumpSeq, changeRows, insertChangesSql, type ChangeRow } from '../changes';
import { aclRankSql, checkLevel, customizeSql, hasFullSql, OWN_ACL, pageAccess, UUID, type Grant, type PageAccess, type PageInfo } from './acl';
import { noticeStatements, snippetOf } from '../comments/notify';
import { bumpDatabasesSql, databasesChangedSql, STAMP_ROWS } from '../databases/bypass';

// Sharing (spec §7 "Devralma"): the first change on an inheriting page copies
// the grants it inherits to c:<page>, marks it perm_custom and moves it and its
// inheriting descendants to c:<page>, all in the batch that makes the change
// (customizeSql in acl.ts). A private page may be shared by its owner with
// people only (R13); its owner always keeps `full`. A trashed page cannot be
// shared or looked at here (404). Every change appends `acl` rows to the change
// log (changes.ts) in its batch: under the ACL the page had, under c:<page>, and
// under the principal whose grant changed, so whoever gains or loses access
// learns to refetch the tree.

type Inherited = { kind: 'teamspace' | 'page' | 'private'; id: string; name: string | null } | null;

function inheritedFrom(page: PageInfo): Inherited {
  if (page.perm_custom) return null;
  if (page.acl_id.startsWith('c:') && page.src_id) return { kind: 'page', id: page.src_id, name: page.src_title };
  if (page.space_kind === 'private') return { kind: 'private', id: page.space_id, name: null };
  return { kind: 'teamspace', id: page.space_id, name: page.ts_name };
}

/**
 * GET …/share: everyone who can see the page sees how it inherits; only `full`
 * sees others' grants, the page's teamspace (what the menu may add: null for a
 * private page), a private page's owner (`u:<id>`, null otherwise) and the page's pending guest invites (unused, unexpired, email
 * still without an account; one per email, its latest, with its id). One D1 round trip.
 */
export async function shareState(db: D1Database, me: AuthUser, pageId: string) {
  const pending = db.prepare(
    `SELECT id, email, level, MAX(expires_at) AS latest FROM invites i
     WHERE page_id = ?1 AND role = 'guest' AND used_at IS NULL AND expires_at > ?2
       AND NOT EXISTS (SELECT 1 FROM users u WHERE u.email = i.email)
     GROUP BY email ORDER BY email`,
  ).bind(pageId, Date.now());
  // Row pages only (the page is a row of a database): the people properties that grant row access, in
  // schema order. Names and levels of the properties, never the people in them.
  const rowAccess = db.prepare(
    `SELECT pr.value ->> '$.name' AS property, s.value ->> 1 AS level
     FROM pages r JOIN databases d ON d.page_id = r.parent_id
       JOIN json_each(d.row_access_spec) s JOIN json_each(d.schema, '$.properties') pr ON pr.value ->> '$.id' = s.value ->> 0
     WHERE r.id = ?1 AND r.kind = 'row' ORDER BY pr.key`,
  ).bind(pageId);
  const { access: found, extra } = await pageAccess(db, me, pageId, [pending, rowAccess]);
  const access = liveLevel(found, 'view');
  // What the menu shows is a read: the level without the import cap (P8-R74); every change is refused.
  // The `full` branch goes by the ACL level alone: a row grant never shares (R10/F5, D10).
  const { page, grants, principals, aclLevel: level } = access;
  // Below full, only the grants that give the caller access (their own way in).
  const mine = (g: Grant) => g.level !== 'none' && principals.includes(g.principal);
  // The implicit p: grant is synthesized without a name; only its owner sees it.
  const shown = (level === 'full' ? grants : grants.filter(mine)).map((g) => (g.name === null && g.principal === `u:${me.id}` ? { ...g, name: me.name } : g));
  // A reader without ACL access reaches the row through a grant alone: the state must not name the
  // database's teamspace or the page it inherits from (R10/F5, R20/F15); their own entry is theirs.
  const rowLevels = ((extra[1]?.results ?? []) as { property: string; level: GrantLevel }[]).map(({ property, level }) => ({ property, level }));
  const state = {
    custom: page.perm_custom === 1,
    inherited_from: level === 'none' ? null : inheritedFrom(page),
    grants: shown,
    ...(rowLevels.length > 0 ? { row_access: rowLevels } : {}),
  };
  if (level !== 'full') return state;
  const teamspace = page.space_kind === 'teamspace' ? { id: page.space_id, name: page.ts_name, access: page.ts_access } : null;
  // A private page's owner keeps full access whatever is changed; the menu shows their row read-only.
  const owner = page.space_kind === 'private' ? `u:${page.space_id}` : null;
  // `id` lets the menu revoke the invite (DELETE /api/invites/:id, Task 13).
  // A pending invite's email only for a caller holding read_user_email (P7-R51).
  const emails = hasCapability(me, 'read_user_email');
  const invites = ((extra[0]?.results ?? []) as { id: string; email: string; level: string }[]).map(({ id, email, level }) => (emails ? { id, email, level } : { id, level }));
  return { ...state, teamspace, owner, pending: invites };
}

/** `checkLevel`, and 404 for a page in the trash. */
function liveLevel(access: PageAccess | null, need: 'view' | 'full'): PageAccess {
  if (access && access.level !== 'none' && access.page.trashed_at !== null) fail(404, 'page_not_found');
  return checkLevel(access, need);
}

/**
 * The page shared by a caller with `full`: 404 when invisible or trashed, 403 below `full`. ACL
 * `full`, as the write's guard (`hasFullSql`): a row grant never shares or invites (R10/F5).
 */
function requireShareable(access: PageAccess | null): PageAccess {
  const shareable = liveLevel(access, 'full');
  if (!atLeast(shareable.aclLevel, 'full')) fail(403, 'forbidden');
  return shareable;
}

/** A page people may be given access to: shareable, and no database template (they follow the database's sharing, F43). */
function requireGrantable(access: PageAccess | null): PageAccess {
  const shareable = requireShareable(access);
  if (shareable.page.template) fail(409, 'template_not_shareable');
  return shareable;
}

/** /auth/invite with a page: the inviter needs `full` on it (404 / 403 as in sharing). */
export async function requireInviteablePage(db: D1Database, me: AuthUser, pageId: string) {
  requireGrantable((await pageAccess(db, me, pageId)).access);
}

/**
 * Apply one grant change on c:<page>, customizing the page first when it still
 * inherits, and refuse a change that would take the caller's own `full` away
 * (checked on what this request read, and again by the write's own guard, so a
 * concurrent change or revoke cannot slip through).
 */
async function applyChange(db: D1Database, me: AuthUser, access: PageAccess, change: { principal: string; level: Level | null }, opts: { notify?: boolean } = {}) {
  const { page, grants, principals } = access;
  const next = grants.filter((g) => g.principal !== change.principal);
  if (change.level) next.push({ principal: change.principal, level: change.level, name: null });
  const owner = page.space_kind === 'private' && page.space_id === me.id;
  if (!owner && effectiveLevel(next, page.space_kind === 'private' ? [`u:${me.id}`] : principals) !== 'full') fail(409, 'own_full_access');

  const stmts: D1PreparedStatement[] = [];
  if (!page.perm_custom) {
    // Only while the page still has the ACL this request read.
    for (const sql of customizeSql(`(SELECT acl_id FROM pages WHERE id = ?1) = ?2`)) stmts.push(db.prepare(sql).bind(page.id, page.acl_id));
    // One `row` change per database that moved to c:<page> with its rows (P4-R83 I2), not one per row.
    stmts.push(
      db.prepare(insertChangesSql(databasesChangedSql(`SELECT id FROM pages WHERE acl_id = 'c:' || ?1`, '?2', '?3', OWN_ACL), me)).bind(page.id, me.id, Date.now()),
    );
  }
  // ?1 page, ?2 principal, ?3 new level (NULL: removed), ?4 caller. A page trashed meanwhile is refused.
  const keepsFull = hasFullSql('?1', '?4', { change: { principal: '?2', level: '?3' } });
  stmts.push(
    change.level
      ? db.prepare(
          `INSERT INTO acl_grants (acl_id, principal, level) SELECT 'c:' || ?1, ?2, ?3 WHERE ${OWN_ACL} AND ${keepsFull}
           ON CONFLICT (acl_id, principal) DO UPDATE SET level = excluded.level`,
        ).bind(page.id, change.principal, change.level, me.id)
      : db.prepare(`DELETE FROM acl_grants WHERE acl_id = 'c:' || ?1 AND principal = ?2 AND ${OWN_ACL} AND ${keepsFull}`)
          .bind(page.id, change.principal, null, me.id),
  );
  const grantAt = stmts.length - 1;
  // A person given access they did not have is told (kind `share`, F45), after the grant and only
  // when it landed; recipientsSql checks they can see the page now. The ids are checked UUIDs and the
  // level a known one: inlined into the guard.
  if (opts.notify && change.level && change.level !== 'none' && change.principal.startsWith('u:') && UUID.test(page.id) && UUID.test(change.principal.slice(2))) {
    const landed = `EXISTS (SELECT 1 FROM acl_grants WHERE acl_id = 'c:${page.id}' AND principal = '${change.principal}' AND level = '${change.level}')`;
    stmts.push(...noticeStatements(db, 'share', [{ user: change.principal.slice(2), page: page.id, actor: me.id, snippet: snippetOf(page.title), via: me.connection?.id ?? null }], Date.now(), landed));
  }
  // Change rows, written only when the grant now is what this request set.
  const rows: ChangeRow[] = [[page.id, 'acl', `c:${page.id}`]];
  if (!page.perm_custom) rows.push([page.id, 'acl', page.acl_id]);
  const before = grants.find((g) => g.principal === change.principal)?.level ?? 'none';
  if (before !== 'none' || (change.level ?? 'none') !== 'none') rows.push([page.id, 'acl', change.principal]);
  const applied = change.level
    ? `EXISTS (SELECT 1 FROM acl_grants WHERE acl_id = 'c:' || ?1 AND principal = ?2 AND level = ?3)`
    : `NOT EXISTS (SELECT 1 FROM acl_grants WHERE acl_id = 'c:' || ?1 AND principal = ?2) AND ${OWN_ACL}`;
  stmts.push(
    changeRows(db, me, Date.now(), rows, applied, change.level ? [page.id, change.principal, change.level] : [page.id, change.principal]),
    bumpSeq(db),
  );
  const results = await db.batch(stmts);
  if (results[grantAt]?.meta.changes !== 1) fail(409, 'share_conflict');
}

/**
 * PUT …/share {principal, level}: principal is `u:<id>`, `w`, `tm:`/`to:` of
 * the page's teamspace, or an email. An email with an enabled account means
 * that user; an unknown one gets a guest invite tied to this page and level,
 * unless a member/owner invite for it is pending (a guest invite would
 * downgrade it). A private page is shared with people only.
 */
export async function putShare(db: D1Database, me: AuthUser, pageId: string, body: Record<string, unknown>, origin: string) {
  const level = isLevel(body.level) ? body.level : fail(400, 'invalid_level');
  const raw = typeof body.principal === 'string' ? body.principal.trim() : fail(400, 'invalid_person');
  const email = raw.includes('@') ? normalizeEmail(raw) ?? fail(400, 'invalid_email') : null;
  const userId = raw.startsWith('u:') ? raw.slice(2) : null;
  if (userId !== null && !UUID.test(userId)) fail(400, 'invalid_person');

  // An enabled account, or a placeholder of the Notion import (named in content, but no account yet).
  const lookup = email
    ? db.prepare('SELECT id, status, placeholder FROM users WHERE email = ? AND (disabled_at IS NULL OR placeholder = 1)').bind(email)
    : db.prepare('SELECT id, status, placeholder FROM users WHERE id = ? AND (disabled_at IS NULL OR placeholder = 1)').bind(userId ?? '');
  const pending = db.prepare(
    `SELECT EXISTS (SELECT 1 FROM invites WHERE email = ?1 AND used_at IS NULL AND expires_at > ?2 AND role <> 'guest') AS n`,
  ).bind(email ?? '', Date.now());
  // The person's ACL rank on the page before this change: a share notifies only someone with no ACL access (F45).
  // ACL-only: a row grant that shows them the row today ends with the property, so it is no reason to skip the notice.
  const person = email ? `(SELECT id FROM users WHERE email = ?2 AND disabled_at IS NULL)` : '?2';
  const before = db.prepare(`SELECT ${aclRankSql('p', person)} AS r FROM pages p WHERE p.id = ?1`).bind(pageId, email ?? userId ?? '');
  const { access, extra } = await pageAccess(db, me, pageId, [lookup, pending, before]);
  const shareable = requireGrantable(access);
  const { page } = shareable;
  const found = extra[0]?.results[0] as { id: string; status: string; placeholder: number } | undefined;
  if (found?.status === 'pending') fail(409, 'account_pending_approval');
  // A placeholder is never a new share target: it gets access by being invited and claimed.
  if (found?.placeholder) fail(400, 'placeholder_not_shareable');
  const isPrivate = page.space_kind === 'private';

  let principal: string;
  if (email && !found) {
    // A new guest, invited to this page (spec §7). Members invite guests here; guests do not.
    if (me.role === 'guest') fail(403, 'guest_cannot_invite');
    if (isAgent(me)) fail(403, 'invite_link_session_required');
    if (level === 'none') fail(400, 'invalid_level');
    if ((extra[1]?.results[0] as { n: number } | undefined)?.n) fail(409, 'member_invite_pending');
    const token = await createInvite(db, { email, role: 'guest', pageId: page.id, level: level as (typeof PAGE_LEVELS)[number], createdBy: me.id }, 'invite');
    if (!token) fail(409, 'account_exists_retry');
    return { url: inviteUrl(origin, token) };
  }
  if (email || userId) {
    if (!found) fail(400, 'invalid_person');
    principal = `u:${found.id}`;
    if (isPrivate && found.id === page.space_id) fail(400, 'private_owner_fixed');
  } else if (isPrivate) {
    fail(400, 'private_people_only');
  } else if (raw === 'w' || raw === `tm:${page.space_id}` || raw === `to:${page.space_id}`) {
    if (me.role === 'guest') fail(403, 'guest_people_only');
    principal = raw;
  } else {
    fail(400, 'invalid_person');
  }
  // Everyone in the workspace gets in only through an open teamspace.
  if (principal === 'w' && level !== 'none' && page.ts_access !== 'open') fail(400, 'closed_no_everyone');
  const hadNone = ((extra[2]?.results[0] as { r: number } | undefined)?.r ?? 0) < 1;
  await applyChange(db, me, shareable, { principal, level }, { notify: hadNone });
  return { ok: true };
}

/** DELETE …/share/:principal. */
/**
 * Removes one grant. `principal` is a grant's principal, or `{ email }` (the
 * MCP tool's friendly form): the email is matched only against the page's own
 * person grants, inside the same batch as the page check and read only after
 * it, so whether an account exists for it never shows (every miss is
 * `grant_not_found`, and an invisible page is `page_not_found` first).
 */
export async function deleteShare(db: D1Database, me: AuthUser, pageId: string, principal: string | { email: string }) {
  const byEmail =
    typeof principal === 'string'
      ? []
      : [
          db.prepare(
            `SELECT g.principal FROM acl_grants g JOIN users u ON g.principal = 'u:' || u.id
             WHERE g.acl_id = (SELECT acl_id FROM pages WHERE id = ?1) AND u.email = ?2`,
          ).bind(pageId, principal.email),
        ];
  const { access, extra } = await pageAccess(db, me, pageId, byEmail);
  const shareable = requireShareable(access);
  const { page } = shareable;
  if (typeof principal !== 'string') {
    principal = ((extra[0]?.results[0] as { principal?: string } | undefined)?.principal ?? fail(404, 'grant_not_found')) as string;
  }
  if (!shareable.grants.some((g: Grant) => g.principal === principal)) fail(404, 'grant_not_found');
  if (page.space_kind === 'private' && principal === `u:${page.space_id}`) fail(400, 'private_owner_fixed');
  await applyChange(db, me, shareable, { principal, level: null });
  return { ok: true };
}

/** POST …/share/reset: back to inheriting from the parent (page, teamspace or private section). */
export async function resetShare(db: D1Database, me: AuthUser, pageId: string) {
  const { page } = requireShareable((await pageAccess(db, me, pageId)).access);
  if (!page.perm_custom) return { ok: true };
  let target: string | null;
  if (page.parent_kind === 'teamspace') target = `t:${page.space_id}`;
  else if (page.parent_kind === 'private') target = `p:${page.space_id}`;
  else target = page.parent_acl_id;
  if (!target) fail(409, 'share_conflict');
  const own = `c:${page.id}`;
  // ?4: the parent page whose ACL was read as the target; the writes run only while it still has it.
  const parent = page.parent_kind === 'page' || page.parent_kind === 'database' ? page.parent_id : null;
  const parentSame = `(?4 IS NULL OR (SELECT acl_id FROM pages WHERE id = ?4) = ?3)`;
  // The page and every descendant still on its ACL (a descendant with its own permissions stops the walk).
  const sub = `WITH RECURSIVE sub(id) AS (
      SELECT ?1
      UNION ALL
      SELECT p.id FROM pages p JOIN sub ON p.parent_id = sub.id WHERE p.perm_custom = 0)`;
  const results = await db.batch([
    // Databases among them move their version once; their rows are stamped with it below (P4-R83 I2).
    db.prepare(`${sub} ${bumpDatabasesSql('SELECT id FROM sub', parentSame)}`).bind(page.id, own, target, parent),
    // They move to the parent's ACL. The `+` keeps SQLite on the walk, not the acl_id index (P4-R83 I2:
    // that plan read ~4,500 rows per row of a 3,000-row database).
    db.prepare(`${sub} UPDATE pages SET acl_id = ?3, ${STAMP_ROWS} WHERE id IN (SELECT id FROM sub) AND +acl_id = ?2 AND ${parentSame}`)
      .bind(page.id, own, target, parent),
    db.prepare(`UPDATE pages SET perm_custom = 0 WHERE id = ?1 AND perm_custom = 1 AND acl_id = ?3 AND ${parentSame}`)
      .bind(page.id, own, target, parent),
    // Before its grants go: an `acl` row under c:<page>, the ACL it now inherits and every principal that had access.
    db.prepare(insertChangesSql(
      `SELECT ?1 AS page_id, 'acl' AS kind, k AS acl_id, ?4 AS actor_id, ?5 AS at
       FROM (SELECT principal AS k FROM acl_grants WHERE acl_id = ?2 AND level <> 'none' UNION SELECT ?2 UNION SELECT ?3)
       WHERE (SELECT perm_custom FROM pages WHERE id = ?1) = 0 AND (SELECT acl_id FROM pages WHERE id = ?1) = ?3`,
      me,
    )).bind(page.id, own, target, me.id, Date.now()),
    // One `row` change per database that moved with its rows.
    db.prepare(`${sub} ${insertChangesSql(
      databasesChangedSql('SELECT id FROM sub', '?2', '?4', `+d.acl_id = ?3 AND (SELECT perm_custom FROM pages WHERE id = ?1) = 0 AND (SELECT acl_id FROM pages WHERE id = ?1) = ?3`),
      me,
    )}`).bind(page.id, me.id, target, Date.now()),
    db.prepare(`DELETE FROM acl_grants WHERE acl_id = ?1 AND NOT EXISTS (SELECT 1 FROM pages WHERE acl_id = ?1)`).bind(own),
    bumpSeq(db),
  ]);
  if (results[2]?.meta.changes !== 1) fail(409, 'share_conflict');
  return { ok: true };
}
