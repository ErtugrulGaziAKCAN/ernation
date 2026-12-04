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
  /** A new thread: the page's creator is told too. */
  newThread: boolean;
  /** The comment's `blocksToSearchText` text (F1: no page-reference labels). */
  snippet: string;
  /** The batch's time: the rows' `created_at`, which also finds them for the `inbox_seq` bump. */
  now: number;
  /**
   * The agent connection the comment came through (`comments.via`), null from the browser. An agent's
   * comment notifications carry it and use that connection's own budget (NOTICES_PER_HOUR, P7-R86).
   */
  via: string | null;
};

/** Characters of a comment kept as a notification's snippet. */
export const SNIPPET_CHARS = 200;

/**
 * The notifications of new comment `commentId`, placed in the batch right after the statement
 * that writes its row: one row per recipient, with priority mention > reply > comment —
 * - the people it mentions → `mention`;
 * - the thread's earlier authors, read from D1 (the source of truth, F23) → `reply`;
 * - the page's creator, for a new thread → `comment`;
 * selected through `recipientsSql` in one INSERT; then `users.inbox_seq` moves once for each
 * person notified. Both hold only when that comment row was written by this batch (its author is
 * the actor and its time `now`; a retry's row is older, a refused comment has none), so whatever
 * guarded the comment (live page, listable mentions, thread state) guards its notifications too.
 * The thread's block and property go along, for the Inbox to open the place.
 *
 * An agent's comment (Plan 7 Task 6, review I1) notifies within its connection's own hourly budget
 * (NOTICES_PER_HOUR, `usedSql`, P7-R86: past it the comment lands and notifies nobody), and its rows
 * carry the connection (`notifications.via`), so they count in that budget. A comment typed in the browser keeps
 * Plan 6's rule: not budgeted.
 */
export function notifyCommentSql(db: D1Database, n: CommentNotice): D1PreparedStatement[] {
  const mentions = [...new Set(n.mentions)];
  const params = [n.pageId, n.threadId, n.commentId, n.actor, JSON.stringify(mentions), n.now,
    Array.from(n.snippet).slice(0, SNIPPET_CHARS).join(''), n.newThread ? 1 : 0, n.via, n.now - HOUR_MS];
  const budget = n.via === null ? '' : ` LIMIT max(0, ${NOTICES_PER_HOUR} - ${usedSql('?4', '?10', '?9')})`;
  const earlier = 'SELECT author_id FROM comments WHERE thread_id = ?2 AND id <> ?3';
  const candidates = `SELECT value FROM json_each(?5) UNION ${earlier} UNION SELECT created_by FROM pages WHERE id = ?1 AND ?8 = 1`;
  const guard = 'EXISTS (SELECT 1 FROM comments WHERE id = ?3 AND thread_id = ?2 AND author_id = ?4 AND created_at = ?6)';
  return [
    prep(db, `INSERT INTO notifications (id, user_id, kind, page_id, thread_id, comment_id, block_id, property_id, actor_id, snippet, created_at, via)
       SELECT ${UUID_V4_SQL}, r.user_id,
              CASE WHEN r.user_id IN (SELECT value FROM json_each(?5)) THEN 'mention' WHEN r.user_id IN (${earlier}) THEN 'reply' ELSE 'comment' END,
              ?1, ?2, ?3, t.block_id, t.property_id, ?4, ?7, ?6, ?9
       FROM comment_threads t, (${recipientsSql('?1', `(SELECT json_group_array(value) FROM (${candidates}))`, '?4')}) r
       WHERE t.id = ?2 AND t.page_id = ?1 AND t.deleted_at IS NULL AND ${guard}${budget}`, params),
    // The people just notified: each one's new row is found through the user index (not archived,
    // written at this batch's time), so a retry, which notifies nobody, moves nothing.
    prep(db, `UPDATE users SET inbox_seq = inbox_seq + 1 WHERE id IN (
       SELECT nt.user_id FROM notifications nt WHERE nt.user_id IN (${candidates})
         AND nt.archived_at IS NULL AND nt.created_at = ?6 AND nt.comment_id = ?3)`, params),
  ];
}

export type EditNotice = {
  pageId: string;
  threadId: string;
  commentId: string;
  actor: string;
  /** User ids the edited comment mentions (each once). */
  mentions: string[];
  /** User ids it mentioned before the edit, when the room's map knows them (else null). */
  before: string[] | null;
  snippet: string;
  /** The batch's time: the edit's `edited_at`. */
  now: number;
  /** The agent connection of the edit, null from the browser (stored on the rows, counted in the budget). */
  via: string | null;
};

/**
 * The notifications of people an edit of comment `commentId` newly mentions (P6-R74, as Notion
 * does), placed in the batch right after the statement that writes the edited body. A person is
 * told (kind `mention`, with the thread, so the Inbox opens it) when
 * - the edit mentions them and the body before it did not (when the map knew it), and they have no
 *   notification of this comment at all (read, archived or not: re-adding a removed mention, or
 *   toggling it edit after edit, tells nobody twice);
 * - `recipientsSql` keeps them (live page, rank ≥ view, active, not the actor);
 * - they have no unread, unarchived `mention` on that page (the dedupe of `noticeStatements`);
 * - the actor's hourly budget (NOTICES_PER_HOUR, counted from `notifications_actor`) has room;
 * and only when this batch wrote the edit (its `edited_at` is `now` and the body the new one), so a
 * retry or a refused edit tells nobody. Then `inbox_seq` moves for each person told. No statement
 * when nobody is newly mentioned.
 */
export function notifyEditSql(db: D1Database, n: EditNotice, bodyJson: string): D1PreparedStatement[] {
  const before = new Set(n.before ?? []);
  const fresh = [...new Set(n.mentions)].filter((u) => !before.has(u));
  if (fresh.length === 0) return [];
  const params = [n.pageId, n.threadId, n.commentId, n.actor, JSON.stringify(fresh), n.now, snippetOf(n.snippet), bodyJson, n.now - HOUR_MS, n.via];
  const landed = 'EXISTS (SELECT 1 FROM comments WHERE id = ?3 AND thread_id = ?2 AND author_id = ?4 AND edited_at = ?6 AND body = ?8 AND deleted_at IS NULL)';
  return [
    prep(db, `INSERT INTO notifications (id, user_id, kind, page_id, thread_id, comment_id, block_id, property_id, actor_id, snippet, created_at, via)
       SELECT ${UUID_V4_SQL}, r.user_id, 'mention', ?1, ?2, ?3, t.block_id, t.property_id, ?4, ?7, ?6, ?10
       FROM comment_threads t, (${recipientsSql('?1', '?5', '?4')}) r
       WHERE t.id = ?2 AND t.page_id = ?1 AND t.deleted_at IS NULL AND ${landed}
         AND NOT EXISTS (SELECT 1 FROM notifications x WHERE x.comment_id = ?3 AND x.user_id = r.user_id)
         AND NOT EXISTS (SELECT 1 FROM notifications x WHERE x.user_id = r.user_id AND x.archived_at IS NULL AND x.page_id = ?1
           AND x.kind = 'mention' AND x.read_at IS NULL)
       LIMIT max(0, ${NOTICES_PER_HOUR} - ${usedSql('?4', '?9', n.via === null ? null : '?10')})`, params),
    prep(db, `UPDATE users SET inbox_seq = inbox_seq + 1 WHERE id IN (
       SELECT nt.user_id FROM notifications nt WHERE nt.user_id IN (SELECT value FROM json_each(?5))
         AND nt.archived_at IS NULL AND nt.created_at = ?6 AND nt.comment_id = ?3)`, params),
  ];
}

/** A statement bound to the parameters its SQL uses (`?1` … the highest it names). */
function prep(db: D1Database, sql: string, params: unknown[]): D1PreparedStatement {
  let max = 0;
  for (const m of sql.matchAll(/\?(\d+)/g)) max = Math.max(max, Number(m[1]));
  return db.prepare(sql).bind(...params.slice(0, max));
}

/**
 * One notification to write (Plan 6 Task 6): `user` told about page `page` by `actor`, with the
 * place (`block`, `property`) and the snippet (already cut to SNIPPET_CHARS by `snippetOf`).
 */
export type Notice = {
  user: string; page: string; actor: string; snippet: string; block?: string | null; property?: string | null;
  /** The agent connection the write came through (`t:…` / `o:…`), null or absent from the browser: whose hourly budget it uses (P7-R86). */
  via?: string | null;
};

/** `text` as a notification's snippet: at most SNIPPET_CHARS characters. */
export const snippetOf = (text: string): string => Array.from(text).slice(0, SNIPPET_CHARS).join('');

/**
 * Notifications an actor's writes may make in an hour (Plan 6 Task 6, P6-R72 I2): body mentions,
 * assignments and shares together, whoever writes (a person in the browser, an access token over
 * REST, an AI over MCP). Past it the write still lands and its notices are dropped; one write naming
 * 500 people writes at most this many. Counted from `notifications` itself (`notifications_actor`,
 * a partial index without comment notifications, which are not part of the budget).
 */
export const NOTICES_PER_HOUR = 200;
const HOUR_MS = 3_600_000;

/**
 * The notifications that count in a writer's hourly budget since `since` (SQL expressions), one index
 * range of ~NOTICES_PER_HOUR rows at most while the budget holds (P7-R86): for an agent connection
 * (`via` set) every notification it caused (comments, shares, assignments; `notifications_agent`); for the
 * person in the browser (`via` null) their body mentions, assignments and shares made without a
 * connection (`notifications_actor`). Neither uses the other's budget.
 */
export function usedSql(actor: string, since: string, via: string | null): string {
  return via === null
    ? `(SELECT COUNT(*) FROM notifications b WHERE b.actor_id = ${actor} AND b.created_at > ${since} AND b.thread_id IS NULL AND b.via IS NULL)`
    : `(SELECT COUNT(*) FROM notifications b WHERE b.via = ${via} AND b.created_at > ${since})`;
}

/**
 * Notifications of `kind` (`mention`, `assigned`, `share`; Task 6), placed in the batch of the
 * write that causes them, after its grants (plan5b-notes: a person granted and named in one write
 * is notified). A notice is written only when
 * - `recipientsSql` keeps its user on its page now (live, rank ≥ view, active, not the actor);
 * - the page is no database template or page under one (template content is a placeholder until a
 *   row uses it; comments on templates still notify, P6-R72 I3);
 * - its user has no unread, unarchived notification of the same kind on that page yet (a toggled
 *   mention or person, an AI rewriting in a loop, adds nothing; the Inbox shows one item anyway);
 * - its actor has not used up NOTICES_PER_HOUR (one INSERT per actor, LIMIT to what is left).
 * Then `inbox_seq` moves once for each person notified (found through `notifications_user`, as
 * `notifyCommentSql` finds them). `guard`: SQL that must hold, without parameters of its own (a
 * batch's mark inlined). No statement when there is no notice.
 */
export function noticeStatements(db: D1Database, kind: 'mention' | 'assigned' | 'share', notices: Notice[], now: number, guard = '1'): D1PreparedStatement[] {
  if (notices.length === 0) return [];
  // One budget per writer: the person in the browser, or each agent connection (P7-R86).
  const byWriter = new Map<string, { actor: string; via: string | null; list: Notice[] }>();
  for (const n of notices) {
    const via = n.via ?? null;
    const k = `${n.actor}\u0000${via ?? ''}`;
    const g = byWriter.get(k) ?? { actor: n.actor, via, list: [] };
    g.list.push(n);
    byWriter.set(k, g);
  }
  const v = (k: string) => `(j.value ->> '$.${k}')`;
  const out = [...byWriter.values()].map(({ actor, via, list }) =>
    db.prepare(
      `INSERT INTO notifications (id, user_id, kind, page_id, block_id, property_id, actor_id, snippet, created_at, via)
       SELECT ${UUID_V4_SQL}, ${v('u')}, ?1, ${v('p')}, ${v('b')}, ${v('f')}, ?4, ${v('t')}, ?2, ?6
       FROM json_each(?3) j
       WHERE (${guard})
         AND EXISTS (SELECT 1 FROM pages tp WHERE tp.id = ${v('p')} AND tp.template = 0 AND tp.under_template = 0)
         AND NOT EXISTS (SELECT 1 FROM notifications x WHERE x.user_id = ${v('u')} AND x.archived_at IS NULL AND x.page_id = ${v('p')}
           AND x.kind = ?1 AND x.read_at IS NULL)
         AND EXISTS (${recipientsSql(v('p'), `json_array(${v('u')})`, '?4')})
       LIMIT max(0, ${NOTICES_PER_HOUR} - ${usedSql('?4', '?5', via === null ? null : '?6')})`,
    ).bind(kind, now, JSON.stringify(list.map((n) => ({ u: n.user, p: n.page, t: n.snippet, b: n.block ?? null, f: n.property ?? null }))), actor, now - HOUR_MS, via),
  );
  out.push(
    db.prepare(
      `UPDATE users SET inbox_seq = inbox_seq + 1 WHERE id IN (
         SELECT nt.user_id FROM notifications nt WHERE nt.user_id IN (SELECT value FROM json_each(?3))
           AND nt.archived_at IS NULL AND nt.created_at = ?2 AND nt.kind = ?1)`,
    ).bind(kind, now, JSON.stringify([...new Set(notices.map((n) => n.user))])),
  );
  return out;
}
