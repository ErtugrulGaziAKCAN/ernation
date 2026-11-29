import { levelOfRankSql, myAclsSql, rankOnPageSql } from '../acl/acl';

// Read side of the page tree (spec §6 sidebar, §7). Responses are JSON text
// built by D1 (json_group_array / json_object) and joined here as strings, so
// the Worker never parses or re-encodes the page list (10 ms CPU budget).

/** The page fields of the tree, as a json_object over the row aliased `p`, with the caller's level from `rank`. */
export const treePageJson = (p: string, rank: string) => `json_object(
  'id', ${p}.id, 'parent_id', ${p}.parent_id, 'parent_kind', ${p}.parent_kind, 'kind', ${p}.kind,
  'title', ${p}.title, 'icon', ${p}.icon, 'position', ${p}.position,
  'space_kind', ${p}.space_kind, 'space_id', ${p}.space_id, 'level', ${levelOfRankSql(rank)})`;

/** The tree fields plus cover and locked: what page writes return. */
export const pageJson = (p: string, rank: string) =>
  `json_insert(${treePageJson(p, rank)}, '$.cover', ${p}.cover, '$.locked', json(CASE WHEN ${p}.locked THEN 'true' ELSE 'false' END))`;

/**
 * GET /api/tree for user ?1: the live teamspaces whose pages belong in the
 * sidebar (those they are a member of, and open ones), every non-trashed page
 * whose ACL they can see with their level on it, their favorites among those
 * pages, and `shared`: visible pages whose parent is not in the tree (Notion's
 * "Shared" section). Guests get no teamspaces. One D1 call.
 */
export async function treeBody(db: D1Database, userId: string): Promise<string> {
  const row = await db.prepare(
    `WITH my_acl AS MATERIALIZED (${myAclsSql('?1')}),
       vis AS MATERIALIZED (
         SELECT p.rid, p.id, p.parent_id, p.parent_kind, p.kind, p.title, p.icon, p.position, p.space_kind, p.space_id, m.r
         FROM pages p JOIN my_acl m ON m.acl_id = p.acl_id
         WHERE p.trashed_at IS NULL),
       my_ts AS MATERIALIZED (
         SELECT t.id, t.name, t.icon, t.access, tm.role, t.is_default, t.created_at
         FROM teamspaces t LEFT JOIN teamspace_members tm ON tm.teamspace_id = t.id AND tm.user_id = ?1
         WHERE t.archived_at IS NULL AND (tm.user_id IS NOT NULL OR t.access = 'open')
           AND (SELECT role FROM users WHERE id = ?1) <> 'guest')
     SELECT
       (SELECT json_group_array(json_object('id', id, 'name', name, 'icon', icon, 'access', access, 'role', role)
          ORDER BY is_default DESC, created_at, id) FROM my_ts) AS teamspaces,
       (SELECT json_group_array(${treePageJson('v', 'v.r')} ORDER BY v.parent_id, v.position, v.rid) FROM vis v) AS pages,
       (SELECT json_group_array(f.page_id ORDER BY f.position, f.page_id)
          FROM favorites f JOIN vis v ON v.id = f.page_id WHERE f.user_id = ?1) AS favorites,
       (SELECT json_group_array(v.id ORDER BY v.rid) FROM vis v
          WHERE NOT ((v.parent_kind = 'teamspace' AND v.parent_id IN (SELECT id FROM my_ts))
                  OR (v.parent_kind = 'private' AND v.parent_id = ?1)
                  OR (v.parent_kind IN ('page', 'database') AND v.parent_id IN (SELECT id FROM vis)))) AS shared`,
  ).bind(userId).first<{ teamspaces: string; pages: string; favorites: string; shared: string }>();
  const r = row!;
  return `{"teamspaces":${r.teamspaces},"pages":${r.pages},"favorites":${r.favorites},"shared":${r.shared}}`;
}

/**
 * GET /api/trash for user ?1: trashed pages they have `full` on whose parent
 * is not in the trash too (a trashed subtree is listed, and restored, by its
 * top page), newest first. One D1 call.
 */
export async function trashBody(db: D1Database, userId: string): Promise<string> {
  const row = await db.prepare(
    `SELECT json_group_array(json_object(
         'id', p.id, 'parent_id', p.parent_id, 'parent_kind', p.parent_kind, 'kind', p.kind, 'title', p.title, 'icon', p.icon,
         'space_kind', p.space_kind, 'space_id', p.space_id, 'trashed_at', p.trashed_at) ORDER BY p.trashed_at DESC, p.rid) AS pages
     FROM pages p
     WHERE p.trashed_at IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM pages pp WHERE p.parent_kind IN ('page', 'database') AND pp.id = p.parent_id AND pp.trashed_at IS NOT NULL)
       AND ${rankOnPageSql('p', '?1')} = 5`,
  ).bind(userId).first<{ pages: string }>();
  return `{"pages":${row!.pages}}`;
}
