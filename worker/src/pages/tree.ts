import { aclRankSql, levelOfRankSql, myAclsSql, rankOnPageSql, teamspaceVisibleSql, templateFreeSql } from '../acl/acl';
import { importCapSql } from '../import/lock';

// Read side of the page tree (spec §6 sidebar, §7). Responses are JSON text
// built by D1 (json_group_array / json_object) and joined here as strings, so
// the Worker never parses or re-encodes the page list (10 ms CPU budget).
// Ids a caller may not know are null: the parent of a page shared with them
// from a hidden page, teamspace or someone's private section, and the space
// of a page in a teamspace not listed for them (or someone's private section).

/**
 * SQL true when user `uid` may know the parent of row `p`: their own private
 * section, a teamspace listed for them, or a page `pageVisible` (SQL over the
 * parent id) says they can see. Otherwise parent_id and parent_kind go out as
 * null, so a hidden parent's id never reaches them.
 */
export const parentVisibleSql = (p: string, uid: string, pageVisible: (id: string) => string) => `(CASE ${p}.parent_kind
    WHEN 'private' THEN ${p}.parent_id = ${uid}
    WHEN 'teamspace' THEN ${teamspaceVisibleSql(`${p}.parent_id`, uid)}
    ELSE ${pageVisible(`${p}.parent_id`)} END)`;

/** A live parent page `uid` can see, checked row by row. */
export const visiblePageSql = (uid: string) => (id: string) =>
  `EXISTS (SELECT 1 FROM pages vp WHERE vp.id = ${id} AND vp.trashed_at IS NULL AND ${rankOnPageSql('vp', uid)} > 0)`;

/** SQL true when user `uid` may know the space of row `p`: their own private section or a teamspace listed for them. */
export const spaceVisibleSql = (p: string, uid: string) =>
  `(CASE ${p}.space_kind WHEN 'private' THEN ${p}.space_id = ${uid} ELSE ${teamspaceVisibleSql(`${p}.space_id`, uid)} END)`;

const masked = (col: string, visible: string) => `CASE WHEN ${visible} THEN ${col} END`;

/**
 * The page fields of the tree, as a json_object over the row aliased `p`, with
 * the caller's (`uid`) level from `rank`. `known` overrides the per-row checks
 * of parent and space visibility with columns the caller computed already. A
 * page of the open import run (Plan 8) is at most `view` and carries
 * `imported: true` (the sidebar's "Taşınıyor" badge, the editor's banner).
 */
export const treePageJson = (
  p: string,
  rank: string,
  uid: string,
  pageVisible: (id: string) => string,
  known?: { parent: string; space: string },
) => {
  const parent = known?.parent ?? parentVisibleSql(p, uid, pageVisible);
  const space = known?.space ?? spaceVisibleSql(p, uid);
  return `json_patch(json_object(
  'id', ${p}.id, 'parent_id', ${masked(`${p}.parent_id`, parent)}, 'parent_kind', ${masked(`${p}.parent_kind`, parent)}, 'kind', ${p}.kind,
  'title', ${p}.title, 'icon', ${p}.icon, 'position', ${p}.position,
  'space_kind', ${p}.space_kind, 'space_id', ${masked(`${p}.space_id`, space)}, 'level', ${levelOfRankSql(importCapSql(p, rank))}),
  CASE WHEN ${p}.import_run IS NULL THEN '{}' ELSE '{"imported":true}' END)`;
};

/** The tree fields plus cover and locked: what page writes return. */
export const pageJson = (p: string, rank: string, uid: string) =>
  `json_insert(${treePageJson(p, rank, uid, visiblePageSql(uid))}, '$.cover', ${p}.cover, '$.locked', json(CASE WHEN ${p}.locked THEN 'true' ELSE 'false' END))`;

/**
 * A page as GET /api/pages/:id and PATCH answer it: pageJson plus the view and comment options (font,
 * comments_top, comments_inline, small_text, full_width), the body's own edit time and editor (content_edited_*, else the
 * creation: the value an AI passes back as if_unchanged_since), trashed_at, `template` (a
 * database template's page, Plan 6 Task 8) and `backlinks: { mode }` (Task 6; GET /api/pages/:id adds
 * the visible count and the first ones, pages/backlinks.ts) and `under_template` (a page under one: its body and
 * comments need `edit` too, P6-R68; the editor hides the comment controls below it). A trashed
 * page whose parent is in the trash too also names that parent (`trashed_parent`, Plan 6 Task 13:
 * only the top page is restored or deleted, as the trash lists it), when the reader can see it;
 * the parent's id is masked otherwise, and a live page or a trash root has no such key. The
 * subquery runs only for a trashed page.
 */
export const pageDetailJson = (p: string, rank: string, uid: string) =>
  `json_patch(json_insert(${pageJson(p, rank, uid)}, '$.font', ${p}.font, '$.comments_top', ${p}.comments_top, '$.comments_inline', ${p}.comments_inline,
     '$.small_text', json(CASE WHEN ${p}.small_text THEN 'true' ELSE 'false' END),
     '$.full_width', json(CASE WHEN ${p}.full_width THEN 'true' ELSE 'false' END),
     '$.edited_at', COALESCE(${p}.content_edited_at, ${p}.created_at), '$.edited_by', COALESCE(${p}.content_edited_by, ${p}.created_by),
     '$.trashed_at', ${p}.trashed_at, '$.template', json(CASE WHEN ${p}.template THEN 'true' ELSE 'false' END),
     '$.backlinks', json_object('mode', ${p}.backlinks),
     '$.under_template', json(CASE WHEN ${p}.under_template THEN 'true' ELSE 'false' END)),
   CASE WHEN ${p}.trashed_at IS NOT NULL AND ${p}.parent_kind IN ('page', 'database') THEN json_object('trashed_parent',
     (SELECT tp.id FROM pages tp WHERE tp.id = ${p}.parent_id AND tp.trashed_at IS NOT NULL AND ${rankOnPageSql('tp', uid)} > 0)) ELSE '{}' END)`;

/**
 * The `workspace` JSON (?1 = the caller): name, icon, whether sign-up is open,
 * the per-file upload limit in MB (`max_file_mb`)
 * and, for the owner and membership admins only, the number of pending
 * sign-up requests (null for everyone else). A scalar part of the tree query.
 */
export const WORKSPACE_JSON = `json_object('name', (SELECT value FROM meta WHERE key = 'workspace_name'), 'icon', (SELECT value FROM meta WHERE key = 'workspace_icon'),
         'signup_open', json(CASE WHEN COALESCE((SELECT value FROM meta WHERE key = 'signup_open'), '1') = '1' THEN 'true' ELSE 'false' END),
         'max_file_mb', CAST(COALESCE((SELECT value FROM meta WHERE key = 'max_file_mb'), '20') AS INTEGER),
         'pending_signups', CASE WHEN (SELECT role FROM users WHERE id = ?1) IN ('owner', 'membership_admin')
           THEN (SELECT COUNT(*) FROM users WHERE status = 'pending') END)`;

/**
 * GET /api/tree for user ?1: the live teamspaces whose pages belong in the
 * sidebar (those they are a member of, and open ones), every non-trashed page
 * whose ACL they can see with their level on it, their favorites among those
 * pages, and `shared`: visible pages whose parent is not in the tree (Notion's
 * "Shared" section). Guests get no teamspaces. Database rows (kind 'row') are
 * not in the tree: they live in their database's views; neither are pages
 * below a row, at any depth (spec §17, P4-R35: the page's own `under_row`
 * column, no lookup; the client also drops a page whose parent it does not
 * have, web/src/shell/tree-model.ts). Also the change log's
 * `epoch` and `seq` read in the same statement (R15), so a client starts
 * polling /api/changes?since=seq without walking the log and misses nothing
 * written after this snapshot. `role` is the caller's workspace role as this
 * request read it, so an open client notices a role change (Task 13) with the
 * tree refetch that the change's `acl` row triggers. `workspace` is the
 * workspace name and icon (meta; null when not set). One D1 call.
 *
 * Read cost (R23): pages are read through the caller's ACLs (idx_pages_tree),
 * never by scanning every page; space checks run once per ACL, a page's parent
 * is looked up only when it is a page under another ACL, and `pages` comes in
 * no set order (the sidebar sorts siblings by position; an ORDER BY would cost
 * a row read per page). Rows read grow with the pages the caller sees (about
 * two per page, measured in test/quota.test.ts), not with the workspace.
 * `noTemplates` (a token caller): no template content among its pages or favorites (P7-R68, final review F2).
 */
export async function treeBody(db: D1Database, userId: string, role: string, noTemplates: boolean): Promise<string> {
  const notGuest = `(SELECT role FROM users WHERE id = ?1) <> 'guest'`;
  // Teamspace checks probe the teamspaces table itself (a probe into a CTE counts as a row read).
  const member = (ts: string) => `${ts} IN (SELECT teamspace_id FROM teamspace_members WHERE user_id = ?1)`;
  const listed = (ts: string) => `${ts} IN (SELECT lt.id FROM teamspaces lt WHERE ${notGuest} AND (lt.access <> 'private' OR ${member('lt.id')}))`;
  const inSidebar = (ts: string) =>
    `${ts} IN (SELECT st.id FROM teamspaces st WHERE ${notGuest} AND st.archived_at IS NULL AND (st.access = 'open' OR ${member('st.id')}))`;
  // A page's parent is known to the caller when they see it: a live non-row page
  // under the child's own ACL (the usual inheriting case, no lookup) or another of theirs.
  const parentPageSeen = `EXISTS (SELECT 1 FROM pages pp WHERE pp.id = p.parent_id AND pp.trashed_at IS NULL AND pp.kind <> 'row'
      AND (pp.acl_id = p.acl_id OR pp.acl_id IN (SELECT acl_id FROM my_acl)))`;
  // Every page of an ACL lives in one space (moves across spaces reassign ACLs), so the
  // space checks run once per ACL in acl_space; a page elsewhere is checked on its own.
  const sameSpace = `p.space_kind = a.space_kind AND p.space_id = a.space_id`;
  const row = await db.prepare(
    `WITH my_acl AS MATERIALIZED (${myAclsSql('?1', 'none')}),
       acl_space AS MATERIALIZED (
         SELECT x.acl_id, x.r, x.space_kind, x.space_id,
                CASE x.space_kind WHEN 'private' THEN x.space_id = ?1 ELSE ${listed('x.space_id')} END AS space_known,
                x.space_kind = 'teamspace' AND ${inSidebar('x.space_id')} AS sidebar
         FROM (SELECT m.acl_id, m.r,
                      CASE substr(m.acl_id, 1, 2) WHEN 'p:' THEN 'private' WHEN 't:' THEN 'teamspace'
                        ELSE (SELECT space_kind FROM pages WHERE id = substr(m.acl_id, 3)) END AS space_kind,
                      CASE WHEN substr(m.acl_id, 1, 2) IN ('p:', 't:') THEN substr(m.acl_id, 3)
                        ELSE (SELECT space_id FROM pages WHERE id = substr(m.acl_id, 3)) END AS space_id
               FROM my_acl m) x),
       vis AS MATERIALIZED (
         SELECT p.rid, p.id, p.parent_id, p.parent_kind, p.kind, p.title, p.icon, p.position, p.space_kind, p.space_id, p.import_run, a.r,
                CASE p.parent_kind
                  WHEN 'private' THEN p.parent_id = ?1
                  WHEN 'teamspace' THEN CASE WHEN ${sameSpace} AND p.parent_id = a.space_id THEN a.space_known ELSE ${listed('p.parent_id')} END
                  ELSE ${parentPageSeen} END AS parent_known,
                CASE WHEN ${sameSpace} THEN a.space_known
                  ELSE CASE p.space_kind WHEN 'private' THEN p.space_id = ?1 ELSE ${listed('p.space_id')} END END AS space_known,
                CASE p.parent_kind
                  WHEN 'private' THEN p.parent_id = ?1
                  WHEN 'teamspace' THEN CASE WHEN ${sameSpace} AND p.parent_id = a.space_id THEN a.sidebar ELSE ${inSidebar('p.parent_id')} END
                  ELSE NULL END AS top_in_sidebar
         FROM acl_space a CROSS JOIN pages p ON p.acl_id = a.acl_id
         WHERE p.trashed_at IS NULL AND p.kind <> 'row'
           AND p.under_row = 0${noTemplates ? ` AND ${templateFreeSql('p')}` : ''}),
       lists AS (
         SELECT json_group_array(${treePageJson('v', 'v.r', '?1', () => '0', { parent: 'v.parent_known', space: 'v.space_known' })}) AS pages,
                json_group_array(v.id ORDER BY v.rid) FILTER (WHERE NOT COALESCE(v.top_in_sidebar, v.parent_known)) AS shared
         FROM vis v)
     SELECT
       (SELECT json_group_array(json_object('id', t.id, 'name', t.name, 'icon', t.icon, 'access', t.access, 'role', tm.role)
          ORDER BY t.is_default DESC, t.created_at, t.id)
        FROM teamspaces t LEFT JOIN teamspace_members tm ON tm.teamspace_id = t.id AND tm.user_id = ?1
        WHERE t.archived_at IS NULL AND (tm.user_id IS NOT NULL OR t.access = 'open') AND ${notGuest}) AS teamspaces,
       l.pages, COALESCE(l.shared, '[]') AS shared,
       (SELECT json_group_array(f.page_id ORDER BY f.position, f.page_id)
          FROM favorites f JOIN pages fp ON fp.id = f.page_id
          WHERE f.user_id = ?1 AND fp.trashed_at IS NULL AND fp.kind <> 'row' AND fp.acl_id IN (SELECT acl_id FROM my_acl)${noTemplates ? ` AND ${templateFreeSql('fp')}` : ''}) AS favorites,
       e.value AS epoch, CAST(s.value AS INTEGER) AS seq,
       ${WORKSPACE_JSON} AS workspace
     FROM lists l, meta e, meta s WHERE e.key = 'epoch' AND s.key = 'seq'`,
  ).bind(userId).first<{ teamspaces: string; pages: string; favorites: string; shared: string; epoch: string; seq: number; workspace: string }>();
  const r = row!;
  return `{"teamspaces":${r.teamspaces},"pages":${r.pages},"favorites":${r.favorites},"shared":${r.shared},"epoch":${JSON.stringify(r.epoch)},"seq":${r.seq},"role":${JSON.stringify(role)},"workspace":${r.workspace}}`;
}

/**
 * GET /api/trash for user ?1: trashed pages they have `full` on whose parent
 * is not in the trash too (a trashed subtree is listed, and restored, by its
 * top page), newest first; pages of the open import run too (a read: the lock caps writes only,
 * P8-R74; restoring or deleting one answers 409 import_locked). One D1 call.
 */
export async function trashBody(db: D1Database, userId: string, noTemplates: boolean): Promise<string> {
  const parent = parentVisibleSql('p', '?1', visiblePageSql('?1'));
  const row = await db.prepare(
    `SELECT json_group_array(json_object(
         'id', p.id, 'parent_id', ${masked('p.parent_id', parent)}, 'parent_kind', ${masked('p.parent_kind', parent)}, 'kind', p.kind,
         'title', p.title, 'icon', p.icon, 'space_kind', p.space_kind, 'space_id', ${masked('p.space_id', spaceVisibleSql('p', '?1'))},
         'trashed_at', p.trashed_at) ORDER BY p.trashed_at DESC, p.rid) AS pages
     FROM pages p
     WHERE p.trashed_at IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM pages pp WHERE p.parent_kind IN ('page', 'database') AND pp.id = p.parent_id AND pp.trashed_at IS NOT NULL)
       AND ${aclRankSql('p', '?1')} = 5${noTemplates ? ` AND ${templateFreeSql('p')}` : ''}`,
  ).bind(userId).first<{ pages: string }>();
  return `{"pages":${row!.pages}}`;
}
