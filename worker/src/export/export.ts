import { atLeast, type Level } from '@ernation/shared';
import { myAclsSql, UUID } from '../acl/acl';
import { fail } from '../auth/http';
import { isAgent, type AuthUser } from '../auth/session';

// Export (Plan 6 Task 9): what the browser needs to build a Markdown and CSV export, read through
// the caller's visibility (spec §7): the page tree under the root, page bodies in chunks, and which
// of the pages the bodies refer to the caller can see. A page they cannot see is never named: it is
// left out of every answer, as an unknown id is (F1). The browser builds the files and the ZIP.

/** Pages one export holds at most (O). */
export const EXPORT_MAX_PAGES = 5000;
/** Ids one `pages` call reads at most, and the body bytes after which it stops (a larger page comes alone). */
export const EXPORT_PAGE_IDS = 50;
export const EXPORT_CHUNK_BYTES = 1_500_000;
/** Ids one `visible` call answers about at most. */
export const EXPORT_VISIBLE_IDS = 1000;

/** Export runs in the web app only: an access token or an AI connection is refused (F26). */
export function requireSession(me: AuthUser): void {
  if (isAgent(me)) fail(403, 'account_session_required');
}

/** Members export what they can view; guests only what they have full access to (parity §2.3). */
export function requireExportLevel(me: AuthUser, level: Level): void {
  if (me.role === 'guest' && !atLeast(level, 'full')) fail(403, 'export_not_allowed');
}

/**
 * Templates are left out of an export (F10). Plan 6 Task 8 adds `pages.template`; until it merges
 * there is no template and this is always true. Task 8 makes it `${p}.template = 0`.
 */
export const notTemplateSql = (_p: string) => '1';

/**
 * The root ?1 and (with `subpages`) the live descendants user ?2 can see, breadth-first, at most
 * ?3 of them: pages and databases, and the pages under rows (rows themselves come through their
 * database's CSV, so they are walked through, not listed). A page the caller cannot see is not
 * walked into: it and everything below it are left out. The root's parent is never named. One
 * row: `n` (pages listed, up to ?3) and `j` (their JSON array).
 *
 * Read cost (F47): the walk carries the columns it lists, so each page is read once by the walk
 * and once from it; a child under its parent's ACL (the usual inheriting page) is visible without a
 * probe into the caller's ACLs, which counts as a read. `+` keeps SQLite on the parent index while
 * it walks (P4-R83 I2).
 */
export function planSql(subpages: boolean): string {
  const sub = subpages
    ? `UNION ALL
       SELECT c.id, sub.depth + 1, c.parent_id, c.kind, c.title, c.icon, c.acl_id
       FROM sub JOIN pages c ON c.parent_id = sub.id AND +c.parent_kind IN ('page', 'database')
       WHERE +c.trashed_at IS NULL AND (+c.acl_id = sub.acl_id OR +c.acl_id IN (SELECT acl_id FROM vis)) AND ${notTemplateSql('c')}
       ORDER BY 2`
    : '';
  return `WITH RECURSIVE vis(acl_id, r) AS MATERIALIZED (${myAclsSql('?2')}),
    sub(id, depth, parent_id, kind, title, icon, acl_id) AS (
      SELECT p.id, 0, NULL, p.kind, p.title, p.icon, p.acl_id FROM pages p WHERE p.id = ?1
      ${sub}),
    listed AS (SELECT id, parent_id, kind, title, icon FROM sub WHERE depth = 0 OR kind <> 'row' LIMIT ?3)
    SELECT COUNT(*) AS n, json_group_array(json_object('id', id, 'parent_id', parent_id, 'kind', kind, 'title', title, 'icon', icon)) AS j FROM listed`;
}

/** POST /api/export/plan's answer, as JSON text D1 built. */
export async function exportPlan(db: D1Database, me: AuthUser, input: Record<string, unknown>, rootLevel: (id: string) => Promise<{ level: Level; trashed: boolean } | null>): Promise<string> {
  const { root, subpages } = input;
  if (typeof root !== 'string' || typeof subpages !== 'boolean') fail(400, 'invalid_request');
  const access = UUID.test(root) ? await rootLevel(root) : null;
  if (!access || access.level === 'none' || access.trashed) fail(404, 'page_not_found');
  requireExportLevel(me, access.level);
  const row = await db.prepare(planSql(subpages)).bind(root, me.id, EXPORT_MAX_PAGES + 1).first<{ n: number; j: string }>();
  if (!row || row.n > EXPORT_MAX_PAGES) fail(413, 'export_too_large', { params: { max: EXPORT_MAX_PAGES } });
  return `{"pages":${row.j}}`;
}

/** Ids from an input field: an array of at most `max` strings (400 otherwise). */
export function idList(v: unknown, max: number): string[] {
  if (!Array.isArray(v) || v.length > max || v.some((x) => typeof x !== 'string')) fail(400, 'invalid_request');
  return v as string[];
}

/**
 * The bodies of the pages ?1 (a JSON array) that user ?2 can see, live, in id order, until the
 * running sum of their `content_json` lengths passes ?3 (the first page comes even when it alone is
 * larger). `next`: the first id left for the next call. One row, `j`, built by D1.
 */
export const PAGES_SQL = `WITH vis AS MATERIALIZED (${myAclsSql('?2')}),
  picked AS (
    SELECT p.id, p.title, p.content_json,
      SUM(COALESCE(length(p.content_json), 0)) OVER (ORDER BY p.id) AS upto,
      ROW_NUMBER() OVER (ORDER BY p.id) AS k
    FROM json_each(?1) j CROSS JOIN pages p ON p.id = j.value
    WHERE +p.trashed_at IS NULL AND +p.acl_id IN (SELECT acl_id FROM vis)),
  kept AS (SELECT id, title, content_json FROM picked WHERE upto <= ?3 OR k = 1 ORDER BY id)
  SELECT json_object(
    'pages', (SELECT json_group_array(json_object('id', id, 'title', title, 'content_json', content_json)) FROM kept),
    'next', (SELECT MIN(id) FROM picked WHERE NOT (upto <= ?3 OR k = 1))) AS j`;

/**
 * The ids of ?1 (a JSON array) user ?2 can see, live; an unknown id and a hidden one are both left
 * out. Both id lookups are driven from the list (`CROSS JOIN`, `+`): driven by the ACL index,
 * SQLite read every page of the caller's ACLs.
 */
export const VISIBLE_SQL = `WITH vis AS MATERIALIZED (${myAclsSql('?2')})
  SELECT json_object('visible', json_group_array(p.id)) AS j FROM json_each(?1) j CROSS JOIN pages p ON p.id = j.value
  WHERE +p.trashed_at IS NULL AND +p.acl_id IN (SELECT acl_id FROM vis)`;
