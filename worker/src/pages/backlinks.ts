import { checkLevel, myAclsSql, pageAccess, pageSeenProbeSql, rankOnPageSql } from '../acl/acl';
import type { AuthUser } from '../auth/session';
import { pageDetailJson } from './tree';

// Backlinks (Plan 6 Task 6, parity §2.5 "Geri bağlantılar"): the pages whose body links to a page
// (`page_links`, written by the page room's D1 copy and the backfill). Masked per reader at read
// time: only linking pages the reader can see now (their ACL in the reader's `my_acl`), live, and
// no database template or page under one; a hidden one is neither listed nor counted, so a share,
// trash or move that hides a page hides its backlink at once.

/** Backlinks GET /api/pages/:id/backlinks lists at most. */
export const BACKLINKS_MAX = 200;
/** Backlinks GET /api/pages/:id carries (the expanded list's first part, F35). */
export const BACKLINKS_FIRST = 20;
/**
 * GET /api/pages/:id counts visible backlinks up to this many (P6-R78): the page shows "99+" from 100 on.
 * At most BACKLINKS_SCAN links are looked at, so a hub page's open reads a bounded number of rows
 * however many pages link to it, and however few of them the reader can see. Past that many links, a
 * reader who sees fewer than 100 of the first BACKLINKS_SCAN gets a count of those (never one of a
 * page they cannot see); the full list (GET …/backlinks) reads them all.
 */
export const BACKLINKS_COUNT_CAP = 100;
export const BACKLINKS_SCAN = 500;

/**
 * A linking page of ?1 the reader (?2, `my_acl` built with `myAclsSql(?2, 'none')`) can see, live, no
 * template content: its ACL is in `my_acl`, or (a row) the reader's grant on it applies (one
 * primary-key probe per linking row, never every grant they hold: final review I1).
 */
const SEEN = `f.trashed_at IS NULL AND f.template = 0 AND f.under_template = 0 AND ${pageSeenProbeSql('f', 'my_acl', '?2')}`;

/**
 * The reader's ACLs (?2) and the visible linking pages of ?1, as the CTEs `my_acl` and `bl` (both
 * materialized only when read). A linking row the ACLs do not show is seen through the reader's
 * grant on it (one primary-key probe), not through every grant they hold (final review I1).
 */
const VISIBLE_LINKS = `my_acl AS MATERIALIZED (${myAclsSql('?2', 'none')}),
  bl AS MATERIALIZED (
    SELECT f.id, f.title, f.icon, f.kind, f.edited_at FROM page_links l JOIN pages f ON f.id = l.from_id
    WHERE l.to_id = ?1 AND ${SEEN})`;

/** As VISIBLE_LINKS, capped (P6-R78): `bl` holds at most BACKLINKS_COUNT_CAP visible pages, of the first BACKLINKS_SCAN links. */
const CAPPED_LINKS = `my_acl AS MATERIALIZED (${myAclsSql('?2', 'none')}),
  bl AS MATERIALIZED (
    SELECT f.id, f.title, f.icon, f.kind, f.edited_at FROM (SELECT from_id FROM page_links WHERE to_id = ?1 LIMIT ${BACKLINKS_SCAN}) l
    JOIN pages f ON f.id = l.from_id WHERE ${SEEN} LIMIT ${BACKLINKS_COUNT_CAP})`;

/** JSON array of the newest `limit` rows of `bl` (edited_at, then id). */
const listJson = (limit: number) =>
  `(SELECT json_group_array(json_object('id', id, 'title', title, 'icon', icon, 'kind', kind))
    FROM (SELECT * FROM bl ORDER BY edited_at DESC, id LIMIT ${limit}))`;

/**
 * GET /api/pages/:id as pageDetail answers it, with `backlinks`: `{ mode, count, first }` (F35):
 * while the page shows backlinks the visible count (capped at BACKLINKS_COUNT_CAP, P6-R78) and the
 * newest BACKLINKS_FIRST of those come in this one statement (no request more on open); with 'off'
 * nothing is read (the CASE never reaches `bl`).
 */
export const pageDetailWithBacklinksSql = () =>
  `WITH ${CAPPED_LINKS}
   SELECT json_set(${pageDetailJson('p', rankOnPageSql('p', '?2'), '?2')}, '$.backlinks', json(CASE WHEN p.backlinks = 'off'
       THEN json_object('mode', 'off', 'count', 0, 'first', json('[]'))
       ELSE json_object('mode', p.backlinks, 'count', (SELECT COUNT(*) FROM bl), 'first', json(${listJson(BACKLINKS_FIRST)})) END)) AS j
   FROM pages p WHERE p.id = ?1`;

/**
 * GET /api/pages/:id/backlinks (`view`; a trashed page stays readable, as its detail): `{ pages }`,
 * the linking pages the reader can see, newest `edited_at` first, at most BACKLINKS_MAX. One D1
 * batch (the access check and the list). The popover and the expanded list load it when opened.
 */
export async function pageBacklinks(db: D1Database, me: AuthUser, id: string): Promise<string> {
  const list = db.prepare(`WITH ${VISIBLE_LINKS} SELECT ${listJson(BACKLINKS_MAX)} AS j`).bind(id, me.id);
  const { access, extra } = await pageAccess(db, me, id, [list]);
  checkLevel(access, 'view');
  return `{"pages":${(extra[0]?.results[0] as { j: string } | undefined)?.j ?? '[]'}}`;
}

/**
 * The MCP `fetch`'s backlinks (Plan 7 Task 6): the newest `limit` + 1 visible linking pages of `id`
 * for `uid` as `[{ id, title }]` (the extra one says more exist), the same masking as the list
 * above. Rides in fetch's access batch.
 */
export function backlinksStmt(db: D1Database, id: string, uid: string, limit: number): D1PreparedStatement {
  return db.prepare(
    `WITH ${VISIBLE_LINKS}
     SELECT (SELECT json_group_array(json_object('id', id, 'title', title))
       FROM (SELECT * FROM bl ORDER BY edited_at DESC, id LIMIT ${limit + 1})) AS j`,
  ).bind(id, uid);
}
