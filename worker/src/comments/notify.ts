import type { Role } from '../auth/http';
import { rankOnPageSql } from '../acl/acl';
import { listableUserSql } from '../users/routes';

// Comment notifications (Plan 6 Task 3; parity §2.7, §2.16). Rows in D1 `notifications`, written
// in the page room's comment batch (PageRoom.threadOp), so a comment and the notifications it
// causes land together or not at all. "Erişimi olmayan bildirim almaz": every insert selects its
// recipients through `recipientsSql`, which checks each one's rank on the page now; the actor
// never notifies themself, and pending or disabled accounts are never notified (F21).

/** A lowercase UUID v4 built by SQLite (one per row of an INSERT … SELECT). */
export const UUID_V4_SQL = `lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-'
  || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))`;

/**
 * The people of JSON array `users` (an SQL expression, usually a bound parameter) who may be
 * notified about page `page` by `actor` (SQL expressions): active, enabled accounts other than
 * the actor who can see the page now (rank ≥ view, the same rule as every read), while the page
 * is live. One row per person given (pass each once). Tasks 6 and 8 insert through it too.
 */
export function recipientsSql(page: string, users: string, actor: string): string {
  // `+`: each person is found by id; without it SQLite walks the status index (every active account).
  return `SELECT u.value AS user_id FROM json_each(${users}) u
    JOIN users ru ON ru.id = u.value AND +ru.status = 'active' AND +ru.disabled_at IS NULL
    JOIN pages rp ON rp.id = ${page} AND rp.trashed_at IS NULL
    WHERE u.value <> ${actor} AND ${rankOnPageSql('rp', 'u.value')} >= 1`;
}

/**
 * SQL true when every user id in JSON array `mentions` is one the actor may name: in their
 * listable set (`listableUserSql`: active, enabled; a guest only themselves and the people on the
 * grants of pages they can see, F24). An unknown id fails the same way.
 */
export function mentionsListableSql(mentions: string, actor: string): string {
  const listable = (role: Role) => `EXISTS (SELECT 1 FROM users mu WHERE mu.id = m.value AND ${listableUserSql('mu', actor, role)})`;
  return `NOT EXISTS (SELECT 1 FROM json_each(${mentions}) m WHERE NOT (CASE WHEN (SELECT role FROM users WHERE id = ${actor}) = 'guest'
    THEN ${listable('guest')} ELSE ${listable('member')} END))`;
}

export type CommentNotice = {
  pageId: string;
  threadId: string;
  commentId: string;
  actor: string;
  /** User ids the comment mentions (each once). */
  mentions: string[];
  /** The thread's earlier comment authors (each once). */
  earlierAuthors: string[];
  /** A new thread: the page's creator is told too. */
  newThread: boolean;
  /** The comment's `blocksToSearchText` text (F1: no page-reference labels). */
  snippet: string;
  now: number;
  /** More SQL that must hold for the comment to be written (over the same parameters, ?1 … ?8). */
  guard?: string;
};

/** Characters of a comment kept as a notification's snippet. */
export const SNIPPET_CHARS = 200;

/**
 * The notifications of new comment `commentId` (written before its row, in the same batch): one
 * row per recipient, with priority mention > reply > comment —
 * - the people it mentions → `mention`;
 * - the thread's earlier authors → `reply`;
 * - the page's creator, for a new thread → `comment`;
 * selected through `recipientsSql` in one INSERT; then `users.inbox_seq` moves once for each
 * person notified. Both hold only while the comment is not stored yet, its thread is live on the
 * page and every mention is one the actor may name, so a retry writes nothing and a refused
 * comment notifies nobody. The thread's block and property go along, for the Inbox to open the
 * place. No candidate at all (a reply to one's own thread with no mention): no statement.
 */
export function notifyCommentSql(db: D1Database, n: CommentNotice): D1PreparedStatement[] {
  const mentions = [...new Set(n.mentions)];
  const earlier = [...new Set(n.earlierAuthors)].filter((u) => !mentions.includes(u));
  if (mentions.length === 0 && earlier.length === 0 && !n.newThread) return [];
  // ?1 page, ?2 thread, ?3 comment, ?4 actor, ?5 mentions, ?6 earlier authors (not mentioned), ?7 now, ?8 snippet, ?9 new thread.
  const params = [n.pageId, n.threadId, n.commentId, n.actor, JSON.stringify(mentions), JSON.stringify(earlier), n.now,
    Array.from(n.snippet).slice(0, SNIPPET_CHARS).join(''), n.newThread ? 1 : 0];
  const candidates = `SELECT value FROM json_each(?5) UNION SELECT value FROM json_each(?6) UNION SELECT created_by FROM pages WHERE id = ?1 AND ?9 = 1`;
  const guard = [
    'NOT EXISTS (SELECT 1 FROM comments WHERE id = ?3)',
    ...(mentions.length > 0 ? [mentionsListableSql('?5', '?4')] : []),
    ...(n.guard ? [n.guard] : []),
  ].join(' AND ');
  return [
    prep(db, `INSERT INTO notifications (id, user_id, kind, page_id, thread_id, comment_id, block_id, property_id, actor_id, snippet, created_at)
       SELECT ${UUID_V4_SQL}, r.user_id,
              CASE WHEN r.user_id IN (SELECT value FROM json_each(?5)) THEN 'mention' WHEN r.user_id IN (SELECT value FROM json_each(?6)) THEN 'reply' ELSE 'comment' END,
              ?1, ?2, ?3, t.block_id, t.property_id, ?4, ?8, ?7
       FROM comment_threads t, (${recipientsSql('?1', `(SELECT json_group_array(value) FROM (${candidates}))`, '?4')}) r
       WHERE t.id = ?2 AND t.page_id = ?1 AND t.deleted_at IS NULL AND ${guard}`, params),
    // The people just notified: each one's new row is found through the user index (not archived,
    // written at this batch's time), so a retry, which notifies nobody, moves nothing.
    prep(db, `UPDATE users SET inbox_seq = inbox_seq + 1 WHERE id IN (
       SELECT nt.user_id FROM notifications nt WHERE nt.user_id IN (${candidates})
         AND nt.archived_at IS NULL AND nt.created_at = ?7 AND nt.comment_id = ?3)`, params),
  ];
}

/** A statement bound to the parameters its SQL uses (`?1` … the highest it names). */
function prep(db: D1Database, sql: string, params: unknown[]): D1PreparedStatement {
  let max = 0;
  for (const m of sql.matchAll(/\?(\d+)/g)) max = Math.max(max, Number(m[1]));
  return db.prepare(sql).bind(...params.slice(0, max));
}
