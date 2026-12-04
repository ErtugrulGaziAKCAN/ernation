import { myAclsSql, pageSeenSql, teamspaceVisibleSql } from '../acl/acl';
import { fail } from '../auth/http';
import type { AuthUser } from '../auth/session';
import { hasBodySql } from './csv-rows';
import { exportRankSql, notTemplateSql, requireSession } from './export';

// The whole-workspace export (Plan 9 Task 7, P9-R76/F21): its one route, the plan. Everything else
// (bodies, references, CSVs, files) goes through Plan 6's export routes and /api/files unchanged,
// so there is one export rule. The scope is Plan 6's export rule (`exportRankSql` over `myAclsSql`,
// templates and the pages under them out: `notTemplateSql`) run over the whole workspace: every
// live page the owner can open, as in the app. A private teamspace the owner is not in, a custom
// ACL without the owner and another member's private page not shared with them are never named; a
// page shared with them is in it, its hidden parent and space masked (hidden == missing).

/** Pages one plan call lists at most (keyset paging by id), and the pages one export holds at most. */
export const WORKSPACE_PLAN_PAGES = 2000;
/**
 * The estimated JSON bytes one plan call lists at most (review F11): the answer is one D1 value,
 * which may not pass 2,000,000 bytes. A page is estimated at twice its title and icon in bytes (JSON
 * escaping) plus 300 for its ids, keys and numbers; the first page always comes.
 */
export const WORKSPACE_PLAN_BYTES = 1_500_000;
export const WORKSPACE_EXPORT_MAX = 50_000;

/** The owner's web session only: an agent first (Plan 6's `account_session_required`), then anyone else. */
export function requireOwnerExport(me: AuthUser): void {
  requireSession(me);
  if (me.role !== 'owner') fail(403, 'export_owner_only');
}

/** The ACLs user ?1 can export from (a guest: `full`), as `vis(acl_id)`. */
const visSql = (role: string) => `vis AS MATERIALIZED (SELECT acl_id FROM (${myAclsSql('?1')}) WHERE r >= ${exportRankSql(role)})`;

/** The pages in scope: live, seen in `vis` (their ACL, or for a row the owner's grant on it: Plan 5b, `pageSeenSql`), no template content. `+`: driven by the id (keyset), never by the ACL index. */
const inScopeSql = (p: string) => `+${p}.trashed_at IS NULL AND ${notTemplateSql(p)} AND ${pageSeenSql(p, 'vis')}`;

/**
 * The teamspaces user ?1 may know (the tree's rule, `teamspaceVisibleSql`), read once: a page's
 * space is named only when it is one of these or the user's own private section.
 */
const knownSql = `known AS MATERIALIZED (SELECT kt.id, kt.name, kt.archived_at FROM teamspaces kt WHERE ${teamspaceVisibleSql('kt.id', '?1')})`;

/**
 * The first call's head: `n`, the pages in scope counted up to the cap + 1, and `spaces`, the
 * spaces of the in-scope ACLs the user may know (every page of an ACL lives in one space): the
 * teamspaces and their own private section.
 */
function headSql(role: string): string {
  return `WITH ${visSql(role)}, ${knownSql},
    acl_space(space_id) AS (
      SELECT CASE substr(v.acl_id, 1, 2) WHEN 't:' THEN substr(v.acl_id, 3) WHEN 'c:' THEN (SELECT cp.space_id FROM pages cp WHERE cp.id = substr(v.acl_id, 3)) END
      FROM vis v WHERE substr(v.acl_id, 1, 2) IN ('t:', 'c:'))
    SELECT (SELECT COUNT(*) FROM (SELECT 1 FROM pages p WHERE ${inScopeSql('p')} LIMIT ${WORKSPACE_EXPORT_MAX + 1})) AS n,
      json_array(json_object('id', ?1, 'kind', 'private', 'name', '', 'archived', json('false'))) AS private_space,
      (SELECT json_group_array(json_object('id', k.id, 'kind', 'teamspace', 'name', k.name, 'archived', json(CASE WHEN k.archived_at IS NULL THEN 'false' ELSE 'true' END)))
        FROM known k WHERE k.id IN (SELECT space_id FROM acl_space)) AS teamspaces`;
}

/**
 * One call's pages after id ?2 ('' for the first), in id order, at most ?3 (WORKSPACE_PLAN_PAGES)
 * and at most ?4 estimated bytes (WORKSPACE_PLAN_BYTES): `{ pages, next }` as JSON text D1 builds,
 * in one pass over the pages (a CTE scanned again counts its rows as reads again). A page's parent is
 * named when it is a page in scope (a live page under one of the ACLs; a parent under the child's
 * own ACL needs no probe of `vis`), its space when the user may know it. `bytes`: its body as
 * Markdown in bytes plus its files' sizes; `file_bytes` and `files`: its files' part of that and
 * their number (a part is packed by these; without files, by the body alone: review F1, F6);
 * `has_body`: for a row, Plan 6's rule (`hasBodySql`; null for other kinds), whether it gets a file
 * of its own (review F7). `next`: the last id listed when a page in scope is left after it.
 */
function pagesSql(role: string): string {
  return `WITH ${visSql(role)}, ${knownSql},
    fetched AS (SELECT p.id, p.parent_id, p.parent_kind, p.kind, p.title, p.icon, p.space_kind, p.space_id, p.acl_id,
        COALESCE(length(CAST(p.content_md AS BLOB)), 0) AS md_bytes,
        CASE WHEN p.kind = 'row' THEN COALESCE(${hasBodySql('p')}, 0) END AS has_body,
        2 * (length(CAST(p.title AS BLOB)) + COALESCE(length(CAST(p.icon AS BLOB)), 0)) + 300 AS est
      FROM pages p WHERE p.id > ?2 AND ${inScopeSql('p')} ORDER BY p.id LIMIT ?3),
    windowed AS (SELECT f.*, SUM(f.est) OVER (ORDER BY f.id) AS upto FROM fetched f),
    listed AS (SELECT w.*, (SELECT json_array(COUNT(*), COALESCE(SUM(fl.size), 0)) FROM files fl WHERE fl.page_id = w.id) AS fs
      FROM windowed w WHERE w.upto <= ?4 OR w.upto = w.est),
    agg AS (SELECT json_group_array(json_object(
        'id', k.id,
        'parent_id', CASE WHEN k.parent_kind IN ('page', 'database') AND EXISTS (SELECT 1 FROM pages pp WHERE pp.id = k.parent_id AND pp.trashed_at IS NULL
          AND (pp.acl_id = k.acl_id OR ${pageSeenSql('pp', 'vis')})) THEN k.parent_id END,
        'kind', k.kind, 'title', k.title, 'icon', k.icon,
        'space_id', CASE WHEN (k.space_kind = 'private' AND k.space_id = ?1) OR (k.space_kind = 'teamspace' AND k.space_id IN (SELECT id FROM known)) THEN k.space_id END,
        'bytes', k.md_bytes + (k.fs ->> '$[1]'), 'file_bytes', k.fs ->> '$[1]', 'files', k.fs ->> '$[0]',
        'has_body', json(CASE k.has_body WHEN 1 THEN 'true' WHEN 0 THEN 'false' ELSE 'null' END))) AS pages,
      MAX(k.id) AS last
      FROM listed k)
    SELECT json_object('pages', json(agg.pages),
      'next', CASE WHEN EXISTS (SELECT 1 FROM pages p WHERE p.id > agg.last AND ${inScopeSql('p')}) THEN agg.last END) AS j
    FROM agg`;
}

/** The plan call's statements for user `uid`: the head (first call only) and the pages after `cursor`. */
export function workspacePlanSql(db: D1Database, uid: string, role: string, cursor: string | null): D1PreparedStatement[] {
  const pages = db.prepare(pagesSql(role)).bind(uid, cursor ?? '', WORKSPACE_PLAN_PAGES, WORKSPACE_PLAN_BYTES);
  return cursor === null ? [db.prepare(headSql(role)).bind(uid), pages] : [pages];
}

/**
 * POST /api/export/workspace/plan { cursor? } → `{ spaces (first call), pages, next }`, as JSON text
 * D1 built (one round trip). The first call counts the scope: more than 50,000 pages → 413.
 */
export async function workspacePlan(db: D1Database, me: AuthUser, input: Record<string, unknown>): Promise<string> {
  requireOwnerExport(me);
  const cursor = input.cursor ?? null;
  if (cursor !== null && (typeof cursor !== 'string' || cursor.length > 64)) fail(400, 'invalid_request');
  const results = await db.batch(workspacePlanSql(db, me.id, me.role, cursor));
  const body = (results[results.length - 1]!.results[0] as { j: string }).j;
  if (cursor !== null) return body;
  const head = results[0]!.results[0] as { n: number; private_space: string; teamspaces: string };
  if (head.n > WORKSPACE_EXPORT_MAX) fail(413, 'export_too_large', { params: { max: WORKSPACE_EXPORT_MAX } });
  // Joined as strings: `[private]` and the teamspaces' array become one array, then `{"spaces":…,` before the pages' object.
  const spaces = head.teamspaces === '[]' ? head.private_space : `${head.private_space.slice(0, -1)},${head.teamspaces.slice(1)}`;
  return `{"spaces":${spaces},${body.slice(1)}`;
}
