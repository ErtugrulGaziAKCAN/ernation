import { myAclsSql, pageRankInSql, pageSeenSql } from '../acl/acl';
import { fail, UUID } from '../auth/http';

// The Inbox (Plan 6 Task 7; parity §2.16): the reader's `notifications` rows (Tasks 3 and 6), read
// and changed by their owner only. Masked at read time, in SQL, before any limit: an item is left
// out — never listed, never counted — while its page is trashed or gone, while the reader's rank on
// it is below `view` (their ACLs, `my_acl`: the rule `rankOnPageSql` and `pageAccess` apply, so a
// removed share or a move into a closed teamspace hides it at once and a returned share shows it
// again), while a body mention, assignment or share sits on database template content (those are
// never written there, Task 6; a page that became template content later hides them), and while
// its kind is in the reader's `prefs.inbox_hidden`. A hidden item and a missing one look the same
// in the list, its cursor and every count.

/** Items one GET /api/inbox answers at most. */
export const INBOX_PAGE = 50;
/** Unread items the count scans at most (newest first, F34): the badge says "99+" past 99. */
export const COUNT_SCAN = 100;
/** Ids one read or archive call names at most. */
export const MAX_IDS = 100;
/** Archived notifications older than this are deleted by the daily cron (F48). */
export const ARCHIVE_KEEP_MS = 180 * 86_400_000;
/**
 * The notification kinds a person may hide (migration 0023's CHECK; `prefs.inbox_hidden` and the
 * Inbox's "Göster" menu). The page-less `system` kind (0040, Plan 9 Task 3, P9-R75) stays out, so the
 * kinds pref refuses it as it refuses any unknown kind.
 */
export const INBOX_KINDS = ['mention', 'comment', 'reply', 'assigned', 'share'] as const;
export type InboxKind = (typeof INBOX_KINDS)[number];

export type InboxView = 'inbox' | 'archive';

/**
 * SQL true while notification `n` on page `p` (LEFT JOINed: no row for a page-less item) may show
 * to its owner ?1 (`my_acl` in scope). A `system` item (Plan 9 Task 3: `page_id ''`, the owners'
 * backup alerts) needs no page: it is listed and counted for its `user_id` only, which every query
 * here already requires, and only while that person is an owner (one primary-key read; review round 1,
 * finding 5): a demoted owner's alerts are hidden, as kept as a hidden page item is, and come back if
 * they are made owner again. Every other kind needs its page, alive and visible. The `+` keeps SQLite on the reader's notification
 * index (newest first, stopping at the limit) instead of driving the join from the ACL set.
 */
const VISIBLE = `((n.kind = 'system' AND n.page_id = '' AND (SELECT su.role FROM users su WHERE su.id = ?1) = 'owner') OR (p.id IS NOT NULL AND p.trashed_at IS NULL
  AND (n.thread_id IS NOT NULL OR (p.template = 0 AND p.under_template = 0))
  AND instr(',' || (SELECT COALESCE(hu.prefs ->> '$.inbox_hidden', '') FROM users hu WHERE hu.id = ?1) || ',', ',' || n.kind || ',') = 0
  AND ${pageSeenSql('p', 'my_acl')}))`;

/** Unread rows the count walks at most, visible or not (review Minor 1): a reader cut off from a busy page pays for no more. */
export const COUNT_RAW_SCAN = 300;

/**
 * The reader's visible unread items, newest first, at most COUNT_SCAN of them (the count's scan),
 * walked through `notifications_unread` (0027: unread, unarchived rows only), so read items left in
 * the Inbox cost nothing here; and among the newest COUNT_RAW_SCAN unread rows only, so hidden ones
 * cannot make it walk further. The cap can only make the count smaller (when more than 200 of the
 * newest 300 unread rows are hidden), and a smaller count says nothing about what is hidden.
 */
const UNREAD_COUNT = `(SELECT COUNT(*) FROM (
    SELECT 1 FROM (
      SELECT n.page_id, n.thread_id, n.kind, n.created_at FROM notifications n INDEXED BY notifications_unread
      WHERE n.user_id = ?1 AND n.archived_at IS NULL AND n.read_at IS NULL
      ORDER BY n.created_at DESC LIMIT ${COUNT_RAW_SCAN}) n
    LEFT JOIN pages p ON p.id = n.page_id
    WHERE ${VISIBLE}
    LIMIT ${COUNT_SCAN}))`;

/** The count's statement (one D1 call), for its query-plan test. */
export const INBOX_COUNT_SQL = `WITH my_acl AS MATERIALIZED (${myAclsSql('?1')}) SELECT ${UNREAD_COUNT} AS n`;

/** GET /api/inbox/count for user `uid`: `{ unread }` (same rules as the list, not archived). One D1 call. */
export async function inboxCount(db: D1Database, uid: string): Promise<number> {
  const row = await db.prepare(INBOX_COUNT_SQL).bind(uid).first<{ n: number }>();
  return row?.n ?? 0;
}

type Cursor = { a: number | null; c: number; r: number };

/**
 * A `next_cursor` of `view` ("<created_at>.<rowid>", the archive "<archived_at>.<created_at>.<rowid>":
 * the reader's notification index order, so a page needs no sort), or a 400.
 */
export function parseCursor(view: InboxView, v: string | undefined): Cursor | null {
  if (v === undefined || v === '') return null;
  const parts = v.split('.');
  if (parts.length !== (view === 'archive' ? 3 : 2) || !parts.every((x) => /^\d{1,16}$/.test(x))) fail(400, 'invalid_request');
  const nums = parts.map(Number);
  return view === 'archive' ? { a: nums[0]!, c: nums[1]!, r: nums[2]! } : { a: null, c: nums[0]!, r: nums[1]! };
}

/**
 * The connection a comment item's comment came through (Plan 7 Task 6, P7-R19/F12): the label kept on
 * the comment row when it was written (`comments.via_label`: a token's name, '<client> — OAuth'), so it
 * stays after the token or grant row is purged (review F6); a generic 'API' / 'OAuth' if an agent row
 * has none; null for the web session and items without a comment. One primary-key read per comment item.
 */
const VIA_LABEL = `CASE WHEN k.comment_id IS NOT NULL THEN (
    SELECT CASE WHEN cm.via IS NULL THEN NULL ELSE COALESCE(cm.via_label, CASE substr(cm.via, 1, 2) WHEN 't:' THEN 'API' ELSE 'OAuth' END) END
    FROM comments cm WHERE cm.id = k.comment_id) END`;

/**
 * The item JSON of a picked row `k` (page columns `p_*`) for reader ?1. A `system` item has `page`
 * and `actor` null (its thread, comment, block, property and property name are null, `resolved` and
 * `can_reply` false). Any other: the page with its parent
 * when the reader can see that parent now (else `parent_id` and `parent_title` are null, F3), the
 * actor as their account reads now, the people property's name for an assignment, the thread's
 * resolve state and whether the reader may reply there (`comment`; `edit` on template content,
 * P6-R68).
 */
const ITEM_JSON = `json_object('id', k.id, 'kind', k.kind,
    'page', json(CASE WHEN k.kind = 'system' THEN 'null' ELSE json_object('id', k.page_id, 'title', k.p_title, 'icon', k.p_icon, 'kind', k.p_kind,
      'parent_id', CASE WHEN pv.id IS NOT NULL THEN pv.id END, 'parent_title', CASE WHEN pv.id IS NOT NULL THEN pv.title END) END),
    'thread_id', k.thread_id, 'comment_id', k.comment_id, 'block_id', k.block_id, 'property_id', k.property_id,
    'property_name', CASE WHEN k.kind = 'assigned' AND k.property_id IS NOT NULL THEN (
      SELECT j.value ->> '$.name' FROM databases d, json_each(d.schema, '$.properties') j
      WHERE d.page_id = k.p_parent AND j.value ->> '$.id' = k.property_id) END,
    'actor', json(CASE WHEN k.kind = 'system' THEN 'null' ELSE json_object('id', k.actor_id, 'name', COALESCE(a.name, ''), 'avatar', a.avatar, 'via', ${VIA_LABEL}) END),
    'snippet', k.snippet, 'created_at', k.created_at,
    'read', json(CASE WHEN k.read_at IS NULL THEN 'false' ELSE 'true' END),
    'archived', json(CASE WHEN k.archived_at IS NULL THEN 'false' ELSE 'true' END),
    'resolved', json(CASE WHEN t.resolved_at IS NOT NULL THEN 'true' ELSE 'false' END),
    'can_reply', json(CASE WHEN k.thread_id IS NOT NULL AND k.p_rank >= 2
      AND ((k.p_template = 0 AND k.p_under = 0) OR k.p_rank >= 4) THEN 'true' ELSE 'false' END))`;

/**
 * GET /api/inbox for user `uid` as JSON text built by D1: `{ items, unread, next_cursor }`, at
 * most INBOX_PAGE items after `cursor`, newest first (the archive: most recently archived first),
 * `unreadOnly` keeping unread ones. The reader's notification index is walked in order and stops
 * once INBOX_PAGE + 1 visible items are found (the extra one says whether a next page exists), so
 * a hidden item never shortens a page. One D1 call.
 */
export async function inboxList(db: D1Database, uid: string, view: InboxView, unreadOnly: boolean, cursor: Cursor | null, peek = false): Promise<string> {
  const binds: unknown[] = cursor ? [uid, cursor.a, cursor.c, cursor.r] : [uid];
  const row = await db.prepare(inboxListSql(view, unreadOnly, cursor !== null, peek)).bind(...binds).first<{ items: string; next: string | null; unread: number }>();
  return `{"items":${row?.items ?? '[]'},"unread":${row?.unread ?? 0},"next_cursor":${JSON.stringify(row?.next ?? null)}}`;
}

/**
 * The list's statement (?1 the reader; with a cursor ?2..?4 its parts). The Inbox's unread-only
 * list walks `notifications_unread` (0027; the same created_at-then-rowid order, so its cursor is
 * the same): read items left in the Inbox cost it nothing (review I2; desktop notifications read
 * this list on every rise).
 */
export function inboxListSql(view: InboxView, unreadOnly: boolean, hasCursor: boolean, peek = false): string {
  const archive = view === 'archive';
  const index = !archive && unreadOnly ? 'INDEXED BY notifications_unread' : '';
  // The peek (desktop notifications, review N3): the newest COUNT_RAW_SCAN unread rows, hidden or
  // not, then masked, so a reader cut off from busy pages pays for no more; it only feeds
  // notifications, where a short answer is harmless. No cursor.
  const source = peek
    ? `(SELECT n.rowid AS rid, n.* FROM notifications n INDEXED BY notifications_unread
         WHERE n.user_id = ?1 AND n.archived_at IS NULL AND n.read_at IS NULL ORDER BY n.created_at DESC, n.rowid DESC LIMIT ${COUNT_RAW_SCAN}) n`
    : `notifications n ${index}`;
  const rowid = peek ? 'n.rid' : 'n.rowid';
  // The order of `notifications_user` (user_id, archived_at, created_at, then the rowid), walked backwards.
  const order = archive ? `n.archived_at DESC, n.created_at DESC, ${rowid} DESC` : `n.created_at DESC, ${rowid} DESC`;
  const after = !hasCursor ? '' : archive
    ? 'AND n.archived_at <= ?2 AND (n.archived_at, n.created_at, n.rowid) < (?2, ?3, ?4)'
    : 'AND n.created_at <= ?3 AND (n.created_at, n.rowid) < (?3, ?4)';
  // The INBOX_PAGE + 1 picked rows are read once, in order (a co-routine: a materialized table or
  // an ORDER BY in the aggregate would be read again, and D1 counts every read): the arrays follow
  // the co-routine's order (the only loop around the LEFT JOINs), and the extra last item is removed.
  return `WITH my_acl AS MATERIALIZED (${myAclsSql('?1')})
    SELECT CASE WHEN g.n > ${INBOX_PAGE} THEN json_remove(g.items, '$[${INBOX_PAGE}]') ELSE g.items END AS items,
           CASE WHEN g.n > ${INBOX_PAGE} THEN g.cursors ->> '$[${INBOX_PAGE - 1}]' END AS next,
           ${UNREAD_COUNT} AS unread
    FROM (
      SELECT COUNT(*) AS n, json_group_array(json(${ITEM_JSON})) AS items,
             json_group_array(${archive ? `k.archived_at || '.' || ` : ''}k.created_at || '.' || k.rid) AS cursors
      FROM (
        SELECT ${rowid} AS rid, n.id, n.kind, n.page_id, n.thread_id, n.comment_id, n.block_id, n.property_id, n.actor_id, n.snippet,
               n.created_at, n.read_at, n.archived_at, p.title AS p_title, p.icon AS p_icon, p.kind AS p_kind,
               p.parent_id AS p_parent, p.parent_kind AS p_parent_kind, CASE WHEN n.thread_id IS NOT NULL THEN ${pageRankInSql('p', 'my_acl')} ELSE 0 END AS p_rank, p.template AS p_template, p.under_template AS p_under
        FROM ${source} LEFT JOIN pages p ON p.id = n.page_id
        WHERE n.user_id = ?1 AND n.archived_at IS ${archive ? 'NOT ' : ''}NULL ${unreadOnly ? 'AND n.read_at IS NULL' : ''} ${after}
          AND ${VISIBLE}
        ORDER BY ${order} LIMIT ${INBOX_PAGE + 1}) k
      LEFT JOIN users a ON a.id = k.actor_id
      LEFT JOIN comment_threads t ON t.id = k.thread_id
      LEFT JOIN pages pv ON k.p_parent_kind IN ('page', 'database') AND pv.id = k.p_parent AND pv.trashed_at IS NULL
        AND ${pageSeenSql('pv', 'my_acl')}) g`;
}

/** The ids of a read or archive call: 1..MAX_IDS UUIDs, or a 400. */
export function parseIds(v: unknown): string[] {
  if (!Array.isArray(v) || v.length === 0 || v.length > MAX_IDS || !v.every((x) => typeof x === 'string' && UUID.test(x))) fail(400, 'invalid_request');
  return [...new Set(v as string[])];
}

/** The caller's `inbox_seq` moves (their other windows refetch the Inbox on their next poll); it answers the new number. */
const bump = (db: D1Database, uid: string) => db.prepare('UPDATE users SET inbox_seq = inbox_seq + 1 WHERE id = ?1 RETURNING inbox_seq').bind(uid);

/** The caller's rows a scoped action changes: only items they can see now, in the Inbox (review Minor 2). */
const visibleIds = (where: string) => `id IN (SELECT n.id FROM notifications n LEFT JOIN pages p ON p.id = n.page_id
  WHERE n.user_id = ?1 AND n.archived_at IS NULL ${where} AND ${VISIBLE})`;

/** Runs `stmt` and the bump in one batch; the caller's new `inbox_seq`. */
async function withBump(db: D1Database, uid: string, stmt: D1PreparedStatement): Promise<number> {
  const results = await db.batch<{ inbox_seq: number }>([stmt, bump(db, uid)]);
  return results.at(-1)?.results[0]?.inbox_seq ?? 0;
}

/**
 * POST /api/inbox/read: `ids` (the caller's rows among them that they can see now: a hidden item
 * is left as it was, as a missing one is) marked read or unread, or `all`
 * (every unread item they can see now in the Inbox: a hidden one keeps its state for when it
 * shows again) marked read. Only rows that change are written; no `changes` row; the caller's
 * `inbox_seq` moves, and the answer carries it (the acting window needs no refetch). One D1 call.
 */
export async function markRead(db: D1Database, uid: string, target: { ids: string[]; read: boolean } | { all: true }, now: number): Promise<number> {
  const read = 'ids' in target ? target.read : true;
  const set = read ? 'read_at = ?2' : 'read_at = NULL';
  const stmt = 'ids' in target
    ? db.prepare(`WITH my_acl AS MATERIALIZED (${myAclsSql('?1')})
        UPDATE notifications SET ${set} WHERE user_id = ?1 AND read_at IS ${read ? '' : 'NOT '}NULL AND id IN (
          SELECT n.id FROM json_each(?3) j JOIN notifications n ON n.id = j.value AND n.user_id = ?1 JOIN pages p ON p.id = n.page_id WHERE ${VISIBLE})`)
      .bind(uid, now, JSON.stringify(target.ids))
    : db.prepare(`WITH my_acl AS MATERIALIZED (${myAclsSql('?1')})
        UPDATE notifications SET read_at = ?2 WHERE user_id = ?1 AND archived_at IS NULL AND read_at IS NULL AND ${visibleIds('AND n.read_at IS NULL')}`).bind(uid, now);
  return withBump(db, uid, stmt);
}

/**
 * POST /api/inbox/archive: `ids` archived or brought back, or `scope` 'read' (every read item the
 * caller can see in the Inbox) / 'all' (every item they can see there) archived. Same rules as
 * markRead.
 */
export async function markArchived(db: D1Database, uid: string, target: { ids: string[]; archived: boolean } | { scope: 'read' | 'all' }, now: number): Promise<number> {
  const archived = 'ids' in target ? target.archived : true;
  const set = archived ? 'archived_at = ?2' : 'archived_at = NULL';
  const readOnly = 'scope' in target && target.scope === 'read' ? 'AND n.read_at IS NOT NULL' : '';
  const stmt = 'ids' in target
    ? db.prepare(`UPDATE notifications SET ${set} WHERE user_id = ?1 AND id IN (SELECT value FROM json_each(?3)) AND archived_at IS ${archived ? '' : 'NOT '}NULL`)
      .bind(uid, now, JSON.stringify(target.ids))
    : db.prepare(`WITH my_acl AS MATERIALIZED (${myAclsSql('?1')})
        UPDATE notifications SET archived_at = ?2 WHERE user_id = ?1 AND archived_at IS NULL AND ${visibleIds(readOnly)}`).bind(uid, now);
  return withBump(db, uid, stmt);
}

/**
 * Daily cron (F48): notifications archived more than ARCHIVE_KEEP_MS ago are deleted. One D1 call,
 * through `notifications_archived` (0027): it reads the old archived rows, not the table.
 */
export async function purgeArchivedNotifications(db: D1Database, now: number): Promise<number> {
  const r = await db.prepare('DELETE FROM notifications INDEXED BY notifications_archived WHERE archived_at IS NOT NULL AND archived_at < ?1').bind(now - ARCHIVE_KEEP_MS).run();
  return r.meta.changes ?? 0;
}
