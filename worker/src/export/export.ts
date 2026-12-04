import { atLeast, type Level } from '@ernation/shared';
import { myAclsSql, pageRankAtLeastProbeSql, pageRankInSql, pageSeenProbeSql, templateFreeSql, UUID } from '../acl/acl';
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
 * Templates and the pages under them are left out of an export (F10, Plan 6 Task 8's `template`
 * and `under_template`), unless the export starts inside one (`inside`: SQL true when the root is
 * template content; an editor may export the template page itself).
 */
export const notTemplateSql = (p: string, inside = '0') => `((+${p}.template = 0 AND +${p}.under_template = 0) OR ${inside})`;

/** Rows a plan from rows (`roots`) starts from at most: one CSV call's rows. */
export const EXPORT_PLAN_ROOTS = 1000;

/** The rank a page must give the caller to be exported: a guest's export needs `full` all the way down (parity §2.3, review M6). */
export const exportRankSql = (role: string) => (role === 'guest' ? '5' : '1');

/**
 * The plan's recursive step: the live children of a walked page the caller can see (`minRank`),
 * carrying the columns the plan lists. A database is listed but not walked into: its rows come
 * through its CSV, and the pages under them through a plan from those rows (review I2), so no
 * export reads every row. A child under its parent's ACL is visible without a probe into the
 * caller's ACLs (a probe counts as a read) while the parent itself was reached through that ACL
 * (`via_acl = 1`); a row reached only through the caller's grant on it (`via_acl = 0`) hands nothing
 * to its sub-pages, which inherit the database's ACL, so each needs the caller's own ACL (R6/F1).
 * `+` keeps SQLite on the parent index (P4-R83 I2, F47).
 */
const walkSql = (minRank: string, inside: string) => `UNION ALL
       SELECT c.id, sub.depth + 1, c.parent_id, c.kind, c.title, c.icon, c.acl_id, 1
       FROM sub JOIN pages c ON sub.kind <> 'database' AND c.parent_id = sub.id AND +c.parent_kind IN ('page', 'database')
       WHERE +c.trashed_at IS NULL AND ((sub.via_acl = 1 AND +c.acl_id = sub.acl_id) OR +c.acl_id IN (SELECT acl_id FROM vis WHERE r >= ${minRank}))
         AND ${notTemplateSql('c', inside)}
       ORDER BY 2`;

/**
 * The root ?1 and (with `subpages`) the live descendants user ?2 can see, breadth-first, at most
 * ?3 of them: pages and databases (not their rows). A page the caller cannot see is not walked
 * into: it and everything below it are left out. The root's parent is never named. One row: `n`
 * (pages listed, up to ?3) and `j` (their JSON array). Each page is read once by the walk and once
 * from it.
 */
export function planSql(subpages: boolean, role: string): string {
  const inside = `(SELECT t FROM tpl)`;
  return `WITH RECURSIVE vis(acl_id, r) AS MATERIALIZED (${myAclsSql('?2')}),
    tpl(t) AS (SELECT template = 1 OR under_template = 1 FROM pages WHERE id = ?1),
    sub(id, depth, parent_id, kind, title, icon, acl_id, via_acl) AS (
      SELECT p.id, 0, NULL, p.kind, p.title, p.icon, p.acl_id, +p.acl_id IN (SELECT acl_id FROM vis WHERE r >= ${exportRankSql(role)}) FROM pages p WHERE p.id = ?1
      ${subpages ? walkSql(exportRankSql(role), inside) : ''}),
    listed AS (SELECT id, parent_id, kind, title, icon FROM sub LIMIT ?3)
    SELECT COUNT(*) AS n, json_group_array(json_object('id', id, 'parent_id', parent_id, 'kind', kind, 'title', title, 'icon', icon)) AS j FROM listed`;
}

/**
 * The pages under rows ?1 (a JSON array of row ids, ≤ 1,000) that user ?2 can see, as planSql
 * lists them, at most ?3; the rows themselves are not listed (their parent ids are the rows'). A
 * row the caller cannot see, a template or an id of no row starts nothing.
 */
export function rowsPlanSql(role: string): string {
  const rank = exportRankSql(role);
  return `WITH RECURSIVE vis(acl_id, r) AS MATERIALIZED (${myAclsSql('?2')}),
    sub(id, depth, parent_id, kind, title, icon, acl_id, via_acl) AS (
      SELECT r.id, 0, NULL, r.kind, r.title, r.icon, r.acl_id, +r.acl_id IN (SELECT acl_id FROM vis WHERE r >= ${rank}) FROM json_each(?1) j CROSS JOIN pages r ON r.id = j.value
      WHERE +r.kind = 'row' AND +r.trashed_at IS NULL AND ${notTemplateSql('r')} AND ${pageRankInSql('r', 'vis')} >= ${rank}
      ${walkSql(rank, '0')}),
    listed AS (SELECT id, parent_id, kind, title, icon FROM sub WHERE depth > 0 LIMIT ?3)
    SELECT COUNT(*) AS n, json_group_array(json_object('id', id, 'parent_id', parent_id, 'kind', kind, 'title', title, 'icon', icon)) AS j FROM listed`;
}

/**
 * POST /api/export/plan's answer, as JSON text D1 built: from `root` (with `subpages`), or from
 * `roots` (rows whose pages the CSV said exist: `has_pages`).
 */
export async function exportPlan(db: D1Database, me: AuthUser, input: Record<string, unknown>, rootLevel: (id: string) => Promise<{ level: Level; trashed: boolean } | null>): Promise<string> {
  const { root, roots, subpages } = input;
  let stmt: D1PreparedStatement;
  if (roots !== undefined) {
    const ids = idList(roots, EXPORT_PLAN_ROOTS);
    stmt = db.prepare(rowsPlanSql(me.role)).bind(JSON.stringify(ids), me.id, EXPORT_MAX_PAGES + 1);
  } else {
    if (typeof root !== 'string' || typeof subpages !== 'boolean') fail(400, 'invalid_request');
    const access = UUID.test(root) ? await rootLevel(root) : null;
    if (!access || access.level === 'none' || access.trashed) fail(404, 'page_not_found');
    requireExportLevel(me, access.level);
    stmt = db.prepare(planSql(subpages, me.role)).bind(root, me.id, EXPORT_MAX_PAGES + 1);
  }
  const row = await stmt.first<{ n: number; j: string }>();
  if (!row || row.n > EXPORT_MAX_PAGES) fail(413, 'export_too_large', { params: { max: EXPORT_MAX_PAGES } });
  return `{"pages":${row.j}}`;
}

/** Ids from an input field: an array of at most `max` strings (400 otherwise). */
export function idList(v: unknown, max: number): string[] {
  if (!Array.isArray(v) || v.length > max || v.some((x) => typeof x !== 'string')) fail(400, 'invalid_request');
  return v as string[];
}

/**
 * Which of the ids `p` user ?2 may export (P6-R78), as `/plan` lists them: live, visible at the export
 * rank (a guest needs `full`, exportRankSql), and no template content unless the export starts inside
 * a template: `root` (the parameter holding the export's root) is template content the caller can see at that rank.
 * `vis` is `myAclsSql(?2, 'none')`: a row the ACLs do not give that rank counts through the caller's grant on
 * it at the same rank (one primary-key probe, final review I1), so a guest exports a granted row only with `full`.
 */
const exportableSql = (p: string, role: string, root: string) => {
  const rank = exportRankSql(role);
  const inside = `EXISTS (SELECT 1 FROM pages t WHERE t.id = ${root} AND (t.template = 1 OR t.under_template = 1) AND +t.trashed_at IS NULL
    AND ${pageRankAtLeastProbeSql('t', 'vis', '?2', rank)})`;
  return `+${p}.trashed_at IS NULL AND ${pageRankAtLeastProbeSql(p, 'vis', '?2', rank)} AND ${notTemplateSql(p, inside)}`;
};

/** The export's root from a `pages` / `visible` body (P6-R78): an id, or null when absent; anything else is refused. */
export function exportRoot(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string' || !UUID.test(v)) fail(400, 'invalid_request');
  return v;
}

/**
 * The bodies of the pages ?1 (a JSON array) that user ?2 may export (exportableSql, root ?4), in id order, until the
 * running sum of their `content_json` sizes in bytes passes ?3 (the first page comes even when it
 * alone is larger). Each body is embedded as JSON (`content`, the blocks), not as an escaped string:
 * re-escaping a quote-dense 1.8 MB body passed D1's 2,000,000-byte limit on a value (review I1).
 * A D1 body is at most MAX_CONTENT_JSON_BYTES (1.8 MB), so a page alone, or a chunk of ≤ 1.5 MB,
 * stays under it. `next`: the first id left for the next call. One row, `j`, built by D1.
 */
export const pagesSql = (role: string) => `WITH vis(acl_id, r) AS MATERIALIZED (${myAclsSql('?2', 'none')}),
  picked AS (
    SELECT p.id, p.title, p.content_json,
      SUM(COALESCE(length(CAST(p.content_json AS BLOB)), 0)) OVER (ORDER BY p.id) AS upto,
      ROW_NUMBER() OVER (ORDER BY p.id) AS k
    FROM json_each(?1) j CROSS JOIN pages p ON p.id = j.value
    WHERE ${exportableSql('p', role, '?4')}),
  kept AS (SELECT id, title, content_json FROM picked WHERE upto <= ?3 OR k = 1 ORDER BY id)
  SELECT json_object(
    'pages', (SELECT json_group_array(json_object('id', id, 'title', title, 'content', CASE WHEN json_valid(content_json) THEN json(content_json) END)) FROM kept),
    'next', (SELECT MIN(id) FROM picked WHERE NOT (upto <= ?3 OR k = 1))) AS j`;

/**
 * The ids of ?1 (a JSON array) user ?2 can see, live: plain visibility, as the page tree and the
 * room apply it (a guest's `view`, template content included); an unknown id and a hidden one are
 * both left out. The masking of page mentions in database cells (query.ts) uses this, never the
 * export rule below: a mention is hidden only from someone who cannot see the page. Both id lookups
 * are driven from the list (`CROSS JOIN`, `+`). A row the ACLs do not show is seen through the
 * caller's grant on it (one primary-key probe), not through every grant they hold (final review I1).
 * `titles`: each visible page's title by id (a body names pages by id only, P5b-R45: a version read
 * shows the titles of the pages its reader sees).
 */
export const VISIBLE_SQL = `WITH vis AS MATERIALIZED (${myAclsSql('?2', 'none')})
  SELECT json_object('visible', json_group_array(p.id), 'titles', json_group_object(p.id, COALESCE(p.title, ''))) AS j FROM json_each(?1) j CROSS JOIN pages p ON p.id = j.value
  WHERE +p.trashed_at IS NULL AND ${pageSeenProbeSql('p', 'vis', '?2')}`;

/**
 * VISIBLE_SQL for a token caller (/v1, MCP; P7-R68): a template and every page under one are not
 * visible, so a mention of one or a link to one in a returned value reads as missing.
 */
export const VISIBLE_NO_TEMPLATES_SQL = `${VISIBLE_SQL} AND ${templateFreeSql('p')}`;

/**
 * The ids of ?1 (a JSON array) user ?2 may export (exportableSql, root ?3), with their titles (`titles`,
 * P5b-R45: an export shows the titles of the pages its reader may export); an unknown id and a hidden
 * one are both left out. Both id lookups are driven from the list (`CROSS JOIN`, `+`): driven by the
 * ACL index, SQLite read every page of the caller's ACLs.
 */
export const visibleSql = (role: string) => `WITH vis(acl_id, r) AS MATERIALIZED (${myAclsSql('?2', 'none')})
  SELECT json_object('visible', json_group_array(p.id), 'titles', json_group_object(p.id, COALESCE(p.title, ''))) AS j
  FROM json_each(?1) j CROSS JOIN pages p ON p.id = j.value
  WHERE ${exportableSql('p', role, '?3')}`;
