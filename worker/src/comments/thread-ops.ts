import {
  atLeast, COMMENT_MARK_ATTRS, commentMarkKey, commentToY, FRAGMENT, isReactionEmoji, MAX_COMMENTS_PER_THREAD, MAX_QUOTE_CHARS,
  MAX_THREADS_MAP_BYTES, MAX_THREADS_PER_PAGE, reactionKey, reactionToY, stripRefTitles, THREADS_MAP, threadToY, validateCommentBody, yToThread,
  type Block, type CommentData, type ErrorCode, type ErrorParams, type Level, type ThreadData, type ThreadMeta,
} from '@ernation/shared';
import * as Y from 'yjs';
import { UUID } from '../auth/http';
import { mentionsListableSql, notifyCommentSql, notifyEditSql } from './notify';

// The page room's thread writes (PageRoom.threadOp, spec §3, F2, F23). A REST call becomes one op,
// run in the room's write queue:
// 1. the op is checked against the room's Yjs document and the caller's level (BlockNote's
//    DefaultThreadStoreAuth, "editor" = edit_content and above), and against the threads budget;
// 2. one D1 batch writes the thread and comment rows and the notifications. Every write is
//    guarded in SQL by the same rules (page live, mentions listable, thread and comment state), and
//    holds only while its effect is not in D1 yet; the batch ends by reading the thread back;
// 3. only after D1 succeeded, one Yjs transaction makes the `threads` map match what D1 holds for
//    that thread (plus the comment mark for `add_to_document`). D1 is the source of truth: a retry
//    whose effect D1 already holds writes nothing and applies the Yjs half the first try missed.

/** A thread write, as the REST routes build it (ids are lowercase UUIDs; bodies are untrusted JSON). */
export type ThreadOp =
  | { op: 'create'; thread_id: string; comment_id: string; meta: ThreadMeta; body: unknown; reaction?: string }
  | { op: 'add_to_document'; thread_id: string; selection: { anchor: unknown; head: unknown } /* Y.RelativePosition JSON */ }
  | { op: 'add'; thread_id: string; comment_id: string; body: unknown }
  | { op: 'edit'; thread_id: string; comment_id: string; body: unknown }
  | { op: 'delete_comment'; thread_id: string; comment_id: string; soft: boolean }
  | { op: 'delete_thread'; thread_id: string }
  | { op: 'resolve' | 'unresolve'; thread_id: string }
  | { op: 'react' | 'unreact'; thread_id: string; comment_id: string; emoji: string };

/**
 * Who writes: the Worker read their level on the page (`pageAccess`) just before the call.
 * `connection`: the agent connection the write came through (`'t:<token id>'` or `'o:<grant id>'`,
 * AuthUser.connection.id; P7-R19/F12), stored as `comments.via` with its label (`connectionLabel`,
 * `comments.via_label`, review F6); absent for the web session.
 */
export type ThreadActor = { id: string; name: string; level: Level; connection?: string; connectionLabel?: string };

/** A connection id as comments.via stores it (the shape changes.via takes, changes.ts). */
const VIA = /^[to]:[A-Za-z0-9_-]{1,64}$/;

/** comments.via as an SQL literal: the strict connection id shape only, else a refusal (never SQL). */
function viaSql(by: ThreadActor): string {
  if (by.connection === undefined) return 'NULL';
  if (!VIA.test(by.connection)) refuse(400, 'invalid_request');
  return `'${by.connection}'`;
}

export type ThreadOpResult = { ok: true; thread: ThreadData } | { ok: false; status: number; code: ErrorCode; params?: ErrorParams };

/**
 * The Notion import's threads of one page (Plan 8 Task 4, F17: threads only through threadOp): mode
 * `import`, sent by the Workspace DO for the import key, never by a REST route. Notion's discussion
 * and comment ids, authors and times are kept; `run`: the open import run the page belongs to (the
 * writes hold only while the page is that run's and the run is open).
 */
export type ThreadImportOp = {
  op: 'import';
  run: string;
  threads: {
    id: string;
    anchor: { kind: 'page' } | { kind: 'block'; block: string };
    resolved_at: number | null;
    comments: { id: string; author: string; body: unknown; created_at: number; edited_at: number | null }[];
  }[];
};
/** Per thread of a ThreadImportOp: written (D1 and the map), or why not. */
export type ThreadImportItem = { id: string; ok: true } | { id: string; ok: false; status: number; code: ErrorCode; params?: ErrorParams };
/** `rows_written`: the D1 rows the room's batch wrote (the import's daily budget counts them, P8-R92 F4). */
export type ThreadImportResult = { ok: true; imported: ThreadImportItem[]; rows_written?: number } | { ok: false; status: number; code: ErrorCode; params?: ErrorParams };

/** What the room gives an op: its document, D1, its page, and how to apply a thread transaction. */
export type ThreadRoom = {
  doc: Y.Doc;
  db: D1Database;
  pageId: string;
  /** Runs `fn` as one Yjs transaction of the room's own thread writes and stores the room's state. */
  apply: (fn: () => void) => void;
};

class Refusal extends Error {
  constructor(readonly status: number, readonly code: ErrorCode, readonly params?: ErrorParams) {
    super(code);
  }
}
const refuse = (status: number, code: ErrorCode, params?: ErrorParams): never => {
  throw new Refusal(status, code, params);
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const ID = /^[A-Za-z0-9_-]{1,100}$/;

/** A thread's metadata from the client: one of the four anchors, nothing else kept. */
function parseMeta(v: unknown): ThreadMeta {
  if (!isObj(v)) refuse(400, 'invalid_request');
  const m = v as Record<string, unknown>;
  const flag = m.reaction_only === true ? { reaction_only: true as const } : {};
  switch (m.anchor) {
    case 'page':
      return { anchor: 'page', ...flag };
    case 'text':
      // The quote is the room's own, taken from the marked text (add_to_document).
      return { anchor: 'text', quote: '', ...flag };
    case 'block':
      if (typeof m.block !== 'string' || !ID.test(m.block)) refuse(400, 'comment_anchor_invalid');
      return { anchor: 'block', block: m.block as string, ...flag };
    case 'property':
      if (typeof m.property !== 'string' || !ID.test(m.property)) refuse(400, 'comment_anchor_invalid');
      return { anchor: 'property', property: m.property as string, ...flag };
    default:
      return refuse(400, 'invalid_request');
  }
}

/** A comment body, or the refusal validateCommentBody gives. */
function bodyOf(v: unknown, allowEmpty: boolean): { blocks: Block[]; json: string; text: string; mentions: string[] } {
  const r = validateCommentBody(v, { allowEmpty });
  if (!r.ok) {
    if (r.code === 'comment_too_large') refuse(413, 'comment_too_large', r.params);
    refuse(400, 'invalid_comment');
  }
  const ok = r as Extract<typeof r, { ok: true }>;
  return { blocks: ok.blocks, json: JSON.stringify(ok.blocks), text: ok.text, mentions: ok.mentions };
}

const uuidOr = (v: unknown, status: number, code: ErrorCode): string => (typeof v === 'string' && UUID.test(v) ? v : refuse(status, code));

/** The size of the `threads` map as its JSON in bytes: what F22's 1 MB budget counts. */
export function threadsMapBytes(doc: Y.Doc): number {
  return new TextEncoder().encode(JSON.stringify(doc.getMap(THREADS_MAP).toJSON())).byteLength;
}

/** About what an added comment or thread costs the map besides its body (ids, times, metadata). */
const ENTRY_BYTES = 400;

function checkBudget(doc: Y.Doc, adds: number): void {
  if (adds > 0 && threadsMapBytes(doc) + adds > MAX_THREADS_MAP_BYTES) refuse(413, 'comments_full');
}

/** The element of block `id` (its `blockContainer`), searched through the whole body. */
function blockElement(doc: Y.Doc, id: string): Y.XmlElement | null {
  const stack: Y.XmlElement[] = doc.getXmlFragment(FRAGMENT).toArray().filter((c): c is Y.XmlElement => c instanceof Y.XmlElement);
  while (stack.length > 0) {
    const el = stack.pop()!;
    if (el.nodeName === 'blockContainer' && el.getAttribute('id') === id) return el;
    for (const c of el.toArray()) if (c instanceof Y.XmlElement) stack.push(c);
  }
  return null;
}

type Range = { segments: { text: Y.XmlText; from: number; to: number }[]; quote: string; block: string };

/** Plain text of a run of Y.XmlText (formatting and embeds dropped). */
const plain = (t: Y.XmlText) => (t.toDelta() as { insert: unknown }[]).map((d) => (typeof d.insert === 'string' ? d.insert : ' ')).join('');

const isElement = (v: unknown, ...names: string[]): v is Y.XmlElement => v instanceof Y.XmlElement && names.includes(v.nodeName);

/**
 * The `blockContainer` whose text `content` is: its own inline content (the content element's
 * parent), or one cell of a table (F42: tables anchor as text; Plan 6 Task 4 I2): a `tableParagraph`
 * whose parents are exactly cell (`tableCell` | `tableHeader`) → `tableRow` → `table` →
 * `blockContainer`. Anything else: null.
 */
function blockOfContent(content: Y.XmlElement): Y.XmlElement | null {
  if (content.nodeName !== 'tableParagraph') return isElement(content.parent, 'blockContainer') ? content.parent : null;
  const cell = content.parent;
  if (!isElement(cell, 'tableCell', 'tableHeader')) return null;
  const row = cell.parent;
  if (!isElement(row, 'tableRow')) return null;
  const table = row.parent;
  if (!isElement(table, 'table')) return null;
  return isElement(table.parent, 'blockContainer') ? table.parent : null;
}

/**
 * The text between two Y.RelativePosition JSONs, when both lie in the inline content of one block
 * (the same content element, whose parent is a `blockContainer` of the body, or one table cell's
 * paragraph: blockOfContent) and the range is not empty: its Y.XmlText segments, the quote
 * (≤ MAX_QUOTE_CHARS) and the block's id (a cell's: its table's). Else null.
 */
export function textRange(doc: Y.Doc, selection: unknown): Range | null {
  if (!isObj(selection)) return null;
  // The body's root type first: a room just loaded from storage holds it as a plain shared type
  // until it is asked for as a fragment, and that first ask makes a new XmlFragment (Yjs re-parents
  // the old one's children to it). Asked only after the walk below, the root the walk reaches
  // would be the old instance and every first comment after a load would be refused.
  const fragment = doc.getXmlFragment(FRAGMENT);
  const abs = (json: unknown) => {
    if (!isObj(json)) return null;
    try {
      const p = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(json), doc);
      return p && p.type instanceof Y.XmlText ? { text: p.type, index: p.index } : null;
    } catch {
      return null;
    }
  };
  const a = abs(selection.anchor);
  const h = abs(selection.head);
  if (!a || !h) return null;
  const content = a.text.parent;
  if (!(content instanceof Y.XmlElement) || h.text.parent !== content) return null;
  const container = blockOfContent(content);
  if (!container) return null;
  let root: unknown = container;
  while (root instanceof Y.AbstractType && root._item) root = root._item.parent;
  if (root !== fragment) return null;
  const children = content.toArray();
  const pos = (p: { text: Y.XmlText; index: number }) => ({ ...p, child: children.indexOf(p.text) });
  let [start, end] = [pos(a), pos(h)];
  if (start.child > end.child || (start.child === end.child && start.index > end.index)) [start, end] = [end, start];
  const segments: Range['segments'] = [];
  let quote = '';
  for (let i = start.child; i <= end.child; i++) {
    const c = children[i];
    if (!(c instanceof Y.XmlText)) continue;
    const from = c === start.text ? start.index : 0;
    const to = c === end.text ? end.index : c.length;
    if (to <= from) continue;
    segments.push({ text: c, from, to });
    quote += plain(c).slice(from, to);
  }
  if (segments.length === 0) return null;
  const block = container.getAttribute('id');
  if (typeof block !== 'string') return null;
  return { segments, quote: Array.from(quote).slice(0, MAX_QUOTE_CHARS).join(''), block };
}

// ---- The D1 copy -------------------------------------------------------------------------------

/** An ISO 8601 time (ms precision) of ms column `x`, or NULL. */
const iso = (x: string) => `CASE WHEN ${x} IS NULL THEN NULL ELSE strftime('%Y-%m-%dT%H:%M:%fZ', ${x} / 1000.0, 'unixepoch') END`;

/**
 * The thread `thread` of page `page` (SQL expressions) as ThreadData JSON built by D1, plus its
 * `quote`: what the room reads back after a write and what GET /api/pages/:id/threads/:t answers.
 * Times are ISO 8601; author names are the accounts' current names; absent fields are left out
 * (`json_patch('{}', …)` drops nulls).
 */
export function threadJsonSql(thread: string, page: string): string {
  const reactions = `(SELECT json_group_array(json_object('emoji', r.value ->> '$.emoji', 'createdAt', ${iso('c.created_at')},
      'userIds', json(r.value -> '$.users'))) FROM json_each(c.reactions) r)`;
  const comment = `json_patch('{}', json_object('type', 'comment', 'id', c.id, 'userId', c.author_id, 'createdAt', ${iso('c.created_at')},
      'updatedAt', ${iso('COALESCE(c.edited_at, c.created_at)')}, 'reactions', json(${reactions}),
      'metadata', json_object('author', json_object('id', c.author_id, 'name', COALESCE(cu.name, ''))),
      'body', CASE WHEN c.deleted_at IS NULL THEN json(c.body) END, 'deletedAt', ${iso('c.deleted_at')}))`;
  const meta = `json_patch('{}', json_object('anchor', t.anchor, 'quote', CASE WHEN t.anchor = 'text' THEN COALESCE(t.quote, '') END,
      'block', CASE WHEN t.anchor = 'block' THEN t.block_id END, 'property', CASE WHEN t.anchor = 'property' THEN t.property_id END,
      'reaction_only', CASE WHEN t.reaction_only = 1 THEN json('true') END))`;
  return `SELECT json_patch('{}', json_object('type', 'thread', 'id', t.id, 'createdAt', ${iso('t.created_at')}, 'updatedAt', ${iso('t.updated_at')},
      'comments', json(COALESCE((SELECT json_group_array(json(${comment}) ORDER BY c.created_at, c.rowid)
        FROM comments c LEFT JOIN users cu ON cu.id = c.author_id WHERE c.thread_id = t.id), '[]')),
      'resolved', json(CASE WHEN t.resolved_at IS NULL THEN 'false' ELSE 'true' END),
      'resolvedUpdatedAt', ${iso('t.resolved_at')}, 'resolvedBy', t.resolved_by, 'metadata', json(${meta}),
      'deletedAt', ${iso('t.deleted_at')}, 'quote', COALESCE(t.quote, ''))) AS j
    FROM comment_threads t WHERE t.id = ${thread} AND t.page_id = ${page}`;
}

type Stored = ThreadData & { quote: string };

/** ThreadData from threadJsonSql's text (ISO times → Date). */
export function threadFromJson(j: string | null | undefined): Stored | null {
  if (!j) return null;
  const raw = JSON.parse(j) as Record<string, unknown>;
  const date = (v: unknown) => new Date(v as string);
  const comments = (raw.comments as Record<string, unknown>[]).map((c): CommentData => {
    const base = {
      type: 'comment' as const,
      id: c.id as string,
      userId: c.userId as string,
      createdAt: date(c.createdAt),
      updatedAt: date(c.updatedAt),
      reactions: (c.reactions as { emoji: string; createdAt: string; userIds: string[] }[]).map((r) => ({ ...r, createdAt: date(r.createdAt) })),
      metadata: c.metadata as CommentData['metadata'],
    };
    // A body stored before P5b-R45 may hold page titles: the map (the shared document) gets ids only.
    return c.deletedAt !== undefined ? { ...base, deletedAt: date(c.deletedAt), body: undefined } : { ...base, body: stripRefTitles(c.body) };
  });
  const t: Stored = {
    type: 'thread',
    id: raw.id as string,
    createdAt: date(raw.createdAt),
    updatedAt: date(raw.updatedAt),
    comments,
    resolved: raw.resolved === true,
    metadata: raw.metadata as ThreadMeta,
    quote: raw.quote as string,
  };
  if (raw.resolvedUpdatedAt !== undefined) t.resolvedUpdatedAt = date(raw.resolvedUpdatedAt);
  if (typeof raw.resolvedBy === 'string') t.resolvedBy = raw.resolvedBy;
  if (raw.deletedAt !== undefined) t.deletedAt = date(raw.deletedAt);
  return t;
}

// ?1 page, ?2 thread, ?3 comment, ?4 actor, ?5 mentions (JSON), ?6 now, ?7 body (JSON), ?8 body text,
// ?9 editor (1/0), ?10…?15 the op's own values.
const LIVE = `EXISTS (SELECT 1 FROM pages WHERE id = ?1 AND trashed_at IS NULL AND kind <> 'database')`;
const MENTIONS_OK = mentionsListableSql('?5', '?4');

/** A statement bound to the parameters its SQL uses (`?1` … the highest it names). */
function prep(db: D1Database, sql: string, params: unknown[]): D1PreparedStatement {
  let max = 0;
  for (const m of sql.matchAll(/\?(\d+)/g)) max = Math.max(max, Number(m[1]));
  return db.prepare(sql).bind(...params.slice(0, max));
}

/** The anchor rule of a property thread (?10 the property): a row page, a property that takes comments, a value. */
const PROPERTY_OK = `EXISTS (SELECT 1 FROM pages r JOIN databases d ON d.page_id = r.parent_id
    WHERE r.id = ?1 AND r.kind = 'row'
      AND EXISTS (SELECT 1 FROM json_each(d.schema, '$.properties') p
        WHERE p.value ->> '$.id' = ?10 AND p.value ->> '$.type' NOT IN ('title', 'formula', 'rollup', 'unique_id'))
      AND EXISTS (SELECT 1 FROM json_each(r.props) v WHERE v.key = ?10 AND v.type <> 'null'
        AND NOT (v.type = 'text' AND v.atom = '') AND NOT (v.type = 'array' AND json_array_length(v.value) = 0)))`;

type Plan = {
  /** The writes, guarded; the batch is [checks, ...writes, read back]. */
  writes: D1PreparedStatement[];
  /** Whether D1 holds the op's effect after the batch: `wrote` (a guarded write changed rows now) or an earlier try's. */
  held: (stored: Stored | null, wrote: boolean) => boolean;
  /** Why nothing was written, when the effect is not held. */
  refusal: (stored: Stored | null, checks: Checks) => never;
  /** The Yjs half: makes the map's entry match D1 (and anything else the op adds). */
  yjs: (stored: Stored | null) => void;
};

type Checks = { live: number | null; kind: string | null; mentions_ok: number; anchor_ok: number };

/** The refusals every op shares, from the checks the batch read before writing. */
function pageRefusal(checks: Checks): void {
  if (checks.live !== 1) refuse(404, 'page_not_found');
  if (checks.kind === 'database') refuse(400, 'database_has_no_content');
}

/**
 * Runs `op` for `by` in room `room` (the caller holds the room's write queue). D1 failures
 * answer `comment_save_retry` and change nothing in the room; a failure after D1 wrote leaves the
 * Yjs half to the retry (D1 is the source of truth, F23).
 */
export async function runThreadOp(room: ThreadRoom, op: ThreadOp, by: ThreadActor, now = Date.now()): Promise<ThreadOpResult> {
  try {
    return await run(room, op, by, now);
  } catch (e) {
    if (e instanceof Refusal) return { ok: false, status: e.status, code: e.code, ...(e.params ? { params: e.params } : {}) };
    throw e;
  }
}

async function run(room: ThreadRoom, op: ThreadOp, by: ThreadActor, now: number): Promise<ThreadOpResult> {
  const { doc, db, pageId } = room;
  if (!atLeast(by.level, 'comment')) refuse(403, 'forbidden');
  const threadId = uuidOr(op.thread_id, 404, 'thread_not_found');
  const map = doc.getMap<Y.Map<unknown>>(THREADS_MAP);
  const yThread = map.get(threadId);
  const yComments = () => (yThread?.get('comments') as Y.Array<Y.Map<unknown>> | undefined)?.toArray() ?? [];
  const yComment = (id: string) => yComments().find((c) => c.get('id') === id);
  const editor = atLeast(by.level, 'edit_content');
  const via = viaSql(by);
  /** The connection's label, kept on an agent's comment row (review F6). */
  const label = by.connection === undefined ? null : (by.connectionLabel ?? '').slice(0, 200) || null;
  /** The connection id as the comment notifications carry it (review I1). */
  const notifyVia = by.connection ?? null;
  const stored = () => ({ ok: true as const, thread: yToThread(map.get(threadId)!) });

  // ?1 … ?9; the op adds its own from ?10.
  const params: unknown[] = [pageId, threadId, '', by.id, '[]', now, '', '', editor ? 1 : 0];
  const s = (sql: string) => prep(db, sql, params);
  /** Mentions are checked only when the body has some (the check reads the actor's role). */
  const mentionsOk = () => (params[4] === '[]' ? '1' : MENTIONS_OK);
  let anchorOk = '1';
  let plan: Plan;

  switch (op.op) {
    case 'create': {
      const commentId = uuidOr(op.comment_id, 400, 'invalid_request');
      const meta = parseMeta(op.meta);
      if (op.reaction !== undefined && !isReactionEmoji(op.reaction)) refuse(400, 'invalid_reaction');
      const reaction = op.reaction;
      if (meta.reaction_only && reaction === undefined) refuse(400, 'invalid_comment');
      const body = bodyOf(op.body, reaction !== undefined);
      if (yThread) {
        // A retry whose thread the map holds: the stored thread, nothing written.
        if (yComments()[0]?.get('id') === commentId) return stored();
        refuse(400, 'invalid_request');
      }
      if (map.size >= MAX_THREADS_PER_PAGE) refuse(409, 'thread_limit', { max: MAX_THREADS_PER_PAGE });
      if (meta.anchor === 'block' && !blockElement(doc, meta.block)) refuse(400, 'comment_anchor_invalid');
      checkBudget(doc, body.json.length + ENTRY_BYTES * 2);
      const anchorValue = meta.anchor === 'block' ? meta.block : meta.anchor === 'property' ? meta.property : null;
      params[2] = commentId;
      params[4] = JSON.stringify(body.mentions);
      params[6] = body.json;
      params[7] = body.text;
      params.push(anchorValue, meta.anchor, meta.reaction_only ? 1 : 0, reaction === undefined ? '[]' : JSON.stringify([{ emoji: reaction, users: [by.id] }]), label);
      if (meta.anchor === 'property') anchorOk = PROPERTY_OK;
      const fresh = `NOT EXISTS (SELECT 1 FROM comment_threads WHERE id = ?2) AND NOT EXISTS (SELECT 1 FROM comments WHERE id = ?3)`;
      plan = {
        writes: [
          s(`INSERT INTO comment_threads (id, page_id, anchor, block_id, property_id, quote, reaction_only, created_by, created_at, updated_at)
             SELECT ?2, ?1, ?11, CASE WHEN ?11 = 'block' THEN ?10 END, CASE WHEN ?11 = 'property' THEN ?10 END,
                    CASE WHEN ?11 = 'text' THEN '' END, ?12, ?4, ?6, ?6
             WHERE ${fresh} AND ${LIVE} AND ${mentionsOk()} AND ${anchorOk}`),
          // Only into the thread this batch created (a reused thread id gets nothing).
          s(`INSERT INTO comments (id, page_id, thread_id, block_id, author_id, body, body_text, reactions, created_at, via, via_label)
             SELECT ?3, ?1, ?2, t.block_id, ?4, ?7, ?8, ?13, ?6, ${via}, ?14 FROM comment_threads t
             WHERE t.id = ?2 AND t.page_id = ?1 AND t.created_by = ?4 AND t.created_at = ?6
               AND NOT EXISTS (SELECT 1 FROM comments WHERE thread_id = ?2 OR id = ?3)`),
          // After the comment: only when this batch wrote it.
          ...notifyCommentSql(db, { pageId, threadId, commentId, actor: by.id, mentions: body.mentions, newThread: true, snippet: body.text, now, via: notifyVia }),
        ],
        held: (st) => st?.comments[0]?.id === commentId,
        refusal: (_st, checks) => {
          pageRefusal(checks);
          if (!checks.mentions_ok) refuse(400, 'invalid_comment');
          if (!checks.anchor_ok) refuse(400, 'comment_anchor_invalid');
          // A thread id another thread already has.
          return refuse(400, 'invalid_request');
        },
        yjs: (st) => reconcile(map, threadId, st, now),
      };
      break;
    }

    case 'add': {
      const commentId = uuidOr(op.comment_id, 400, 'invalid_request');
      const body = bodyOf(op.body, false);
      if (yThread) {
        if (yComment(commentId)) return stored();
        if (yThread.get('deletedAt') !== undefined) refuse(404, 'thread_not_found');
        if (yComments().length >= MAX_COMMENTS_PER_THREAD) refuse(409, 'thread_full', { max: MAX_COMMENTS_PER_THREAD });
      }
      checkBudget(doc, body.json.length + ENTRY_BYTES);
      params[2] = commentId;
      params[4] = JSON.stringify(body.mentions);
      params[6] = body.json;
      params[7] = body.text;
      params.push(label); // ?10: the comment's connection label
      const space = `(SELECT COUNT(*) FROM comments WHERE thread_id = ?2) < ${MAX_COMMENTS_PER_THREAD}`;
      const ok = `EXISTS (SELECT 1 FROM comment_threads WHERE id = ?2 AND page_id = ?1 AND deleted_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM comments WHERE id = ?3) AND ${space} AND ${LIVE} AND ${mentionsOk()}`;
      plan = {
        writes: [
          s(`INSERT INTO comments (id, page_id, thread_id, block_id, author_id, body, body_text, created_at, via, via_label)
             SELECT ?3, ?1, ?2, t.block_id, ?4, ?7, ?8, ?6, ${via}, ?10 FROM comment_threads t WHERE t.id = ?2 AND ${ok}`),
          // After the comment, only when this batch wrote it (a retry's comment has an older time).
          s(`UPDATE comment_threads SET updated_at = ?6 WHERE id = ?2
             AND EXISTS (SELECT 1 FROM comments WHERE id = ?3 AND author_id = ?4 AND created_at = ?6)`),
          ...notifyCommentSql(db, { pageId, threadId, commentId, actor: by.id, mentions: body.mentions, newThread: false, snippet: body.text, now, via: notifyVia }),
        ],
        held: (st) => st?.comments.some((c) => c.id === commentId) === true,
        refusal: (st, checks) => {
          pageRefusal(checks);
          if (!st || st.deletedAt) refuse(404, 'thread_not_found');
          if (st!.comments.length >= MAX_COMMENTS_PER_THREAD) refuse(409, 'thread_full', { max: MAX_COMMENTS_PER_THREAD });
          if (!checks.mentions_ok) refuse(400, 'invalid_comment');
          return refuse(400, 'invalid_request');
        },
        yjs: (st) => reconcile(map, threadId, st, now),
      };
      break;
    }

    case 'edit': {
      const commentId = uuidOr(op.comment_id, 404, 'comment_not_found');
      const body = bodyOf(op.body, false);
      const yc = yComment(commentId);
      // Who the body mentioned before the edit (P6-R74: only new mentions notify), when the map holds it.
      let before: string[] | null = null;
      if (yc) {
        if (yc.get('userId') !== by.id) refuse(403, 'forbidden');
        if (yc.get('deletedAt') !== undefined) refuse(404, 'comment_not_found');
        checkBudget(doc, body.json.length - JSON.stringify(yc.get('body') ?? null).length);
        const prev = validateCommentBody(yc.get('body'), { allowEmpty: true });
        before = prev.ok ? (prev as Extract<typeof prev, { ok: true }>).mentions : null;
      }
      params[2] = commentId;
      // Only mentions the edit adds must be people the writer may mention; those the comment already
      // had stay (Plan 8 Task 2 review M7: an imported comment that mentions a placeholder, or a
      // person who left, stays editable). Unknown before (the map lacks the comment): all are new.
      params[4] = JSON.stringify(before === null ? body.mentions : body.mentions.filter((m) => !before!.includes(m)));
      params[6] = body.json;
      params[7] = body.text;
      const ok = `EXISTS (SELECT 1 FROM comments WHERE id = ?3 AND thread_id = ?2 AND page_id = ?1 AND author_id = ?4
          AND deleted_at IS NULL AND body <> ?7) AND ${LIVE} AND ${mentionsOk()}`;
      plan = {
        writes: [
          // The Inbox shows what the comment says now, not what an edit took out.
          s(`UPDATE notifications SET snippet = substr(?8, 1, 200) WHERE page_id = ?1 AND comment_id = ?3 AND ${ok}`),
          s(`UPDATE comments SET body = ?7, body_text = ?8, edited_at = ?6 WHERE id = ?3 AND ${ok}`),
          // People the edit newly mentions are told (P6-R74), only when this batch wrote it.
          ...notifyEditSql(db, { pageId, threadId, commentId, actor: by.id, mentions: body.mentions, before, snippet: body.text, now, via: notifyVia }, body.json),
        ],
        held: (st, wrote) => {
          const c = st?.comments.find((x) => x.id === commentId);
          return wrote || (!!c && !c.deletedAt && c.userId === by.id && JSON.stringify(c.body) === body.json);
        },
        refusal: (st, checks) => {
          pageRefusal(checks);
          if (!st) refuse(404, 'thread_not_found');
          const c = st!.comments.find((x) => x.id === commentId);
          if (!c || c.deletedAt) refuse(404, 'comment_not_found');
          if (c!.userId !== by.id) refuse(403, 'forbidden');
          if (!checks.mentions_ok) refuse(400, 'invalid_comment');
          return refuse(400, 'invalid_request');
        },
        yjs: (st) => reconcile(map, threadId, st, now, { edited: commentId }),
      };
      break;
    }

    case 'delete_comment': {
      const commentId = uuidOr(op.comment_id, 404, 'comment_not_found');
      const soft = op.soft === true;
      const yc = yComment(commentId);
      if (yc) {
        if (yc.get('userId') !== by.id && !editor) refuse(403, 'forbidden');
        if (yc.get('deletedAt') !== undefined) {
          if (soft) return stored();
          refuse(404, 'comment_not_found');
        }
      }
      params[2] = commentId;
      const ok = `EXISTS (SELECT 1 FROM comments WHERE id = ?3 AND thread_id = ?2 AND page_id = ?1 AND deleted_at IS NULL
          AND (author_id = ?4 OR ?9 = 1)) AND EXISTS (SELECT 1 FROM pages WHERE id = ?1 AND trashed_at IS NULL)`;
      // The comment is the thread's last one not deleted.
      const last = `NOT EXISTS (SELECT 1 FROM comments WHERE thread_id = ?2 AND id <> ?3 AND deleted_at IS NULL)`;
      const writes = [s(`DELETE FROM notifications WHERE page_id = ?1 AND comment_id = ?3 AND ${ok}`)];
      if (soft) {
        writes.push(
          s(`UPDATE comment_threads SET updated_at = ?6, deleted_at = CASE WHEN ${last} THEN ?6 ELSE deleted_at END WHERE id = ?2 AND page_id = ?1 AND ${ok}`),
          s(`UPDATE comments SET deleted_at = ?6, body = 'null', body_text = '' WHERE id = ?3 AND ${ok}`),
        );
      } else {
        // BlockNote: when no comment is left alive, the thread goes with its soft-deleted ones.
        writes.push(
          s(`DELETE FROM notifications WHERE page_id = ?1 AND thread_id = ?2 AND ${last} AND ${ok}`),
          s(`UPDATE comment_threads SET updated_at = ?6 WHERE id = ?2 AND page_id = ?1 AND NOT ${last} AND ${ok}`),
          s(`DELETE FROM comments WHERE thread_id = ?2 AND id <> ?3 AND ${last} AND ${ok}`),
          s(`DELETE FROM comment_threads WHERE id = ?2 AND page_id = ?1 AND ${last} AND ${ok}`),
          s(`DELETE FROM comments WHERE id = ?3 AND ${ok}`),
        );
      }
      plan = {
        writes,
        // A hard delete is held when it deleted now, or D1 lost the comment while the map still shows it.
        held: (st, wrote) => {
          const c = st?.comments.find((x) => x.id === commentId);
          return wrote || (soft ? !!c?.deletedAt : !c && !!yc);
        },
        refusal: (st, checks) => {
          pageRefusal(checks);
          if (!st && !yThread) refuse(404, 'thread_not_found');
          const c = st?.comments.find((x) => x.id === commentId);
          if (!c || c.deletedAt) refuse(404, 'comment_not_found');
          if (c!.userId !== by.id && !editor) refuse(403, 'forbidden');
          return refuse(400, 'invalid_request');
        },
        yjs: (st) => reconcile(map, threadId, st, now),
      };
      break;
    }

    case 'delete_thread': {
      if (!editor) refuse(403, 'forbidden');
      const ok = `EXISTS (SELECT 1 FROM comment_threads WHERE id = ?2 AND page_id = ?1) AND EXISTS (SELECT 1 FROM pages WHERE id = ?1 AND trashed_at IS NULL)`;
      plan = {
        writes: [
          s(`DELETE FROM notifications WHERE page_id = ?1 AND thread_id = ?2 AND ${ok}`),
          s(`DELETE FROM comments WHERE thread_id = ?2 AND ${ok}`),
          s(`DELETE FROM comment_threads WHERE id = ?2 AND ${ok}`),
        ],
        held: (st, wrote) => wrote || (!st && !!yThread),
        refusal: (_st, checks) => {
          pageRefusal(checks);
          return refuse(404, 'thread_not_found');
        },
        yjs: (st) => reconcile(map, threadId, st, now),
      };
      break;
    }

    case 'resolve':
    case 'unresolve': {
      const resolve = op.op === 'resolve';
      const ok = `id = ?2 AND page_id = ?1 AND deleted_at IS NULL AND EXISTS (SELECT 1 FROM pages WHERE id = ?1 AND trashed_at IS NULL)`;
      plan = {
        writes: [s(resolve
          ? `UPDATE comment_threads SET resolved_at = ?6, resolved_by = ?4 WHERE resolved_at IS NULL AND ${ok}`
          : `UPDATE comment_threads SET resolved_at = NULL WHERE resolved_at IS NOT NULL AND ${ok}`)],
        held: (st) => !!st && !st.deletedAt && st.resolved === resolve,
        refusal: (_st, checks) => {
          pageRefusal(checks);
          return refuse(404, 'thread_not_found');
        },
        yjs: (st) => reconcile(map, threadId, st, now),
      };
      break;
    }

    case 'react':
    case 'unreact': {
      const commentId = uuidOr(op.comment_id, 404, 'comment_not_found');
      if (!isReactionEmoji(op.emoji)) refuse(400, 'invalid_reaction');
      const add = op.op === 'react';
      const yc = yComment(commentId);
      if (yc) {
        if (yc.get('deletedAt') !== undefined) refuse(404, 'comment_not_found');
        const has = (yc.get('reactionsByUser') as Y.Map<unknown>).has(reactionKey(by.id, op.emoji));
        if (has === add) return stored();
      }
      if (add) checkBudget(doc, ENTRY_BYTES);
      params[2] = commentId;
      params.push(op.emoji);
      const mine = `EXISTS (SELECT 1 FROM json_each(c.reactions) r, json_each(r.value, '$.users') ru WHERE r.value ->> '$.emoji' = ?10 AND ru.value = ?4)`;
      const ok = `EXISTS (SELECT 1 FROM comments c WHERE c.id = ?3 AND c.thread_id = ?2 AND c.page_id = ?1 AND c.deleted_at IS NULL
          AND ${add ? 'NOT ' : ''}${mine}) AND EXISTS (SELECT 1 FROM pages WHERE id = ?1 AND trashed_at IS NULL)`;
      const write = add
        ? `UPDATE comments SET reactions = CASE
             WHEN EXISTS (SELECT 1 FROM json_each(reactions) r WHERE r.value ->> '$.emoji' = ?10)
             THEN (SELECT json_group_array(CASE WHEN r.value ->> '$.emoji' = ?10 THEN json_insert(r.value, '$.users[#]', ?4) ELSE json(r.value) END)
                   FROM json_each(reactions) r)
             ELSE json_insert(reactions, '$[#]', json_object('emoji', ?10, 'users', json_array(?4))) END
           WHERE id = ?3 AND ${ok}`
        : `UPDATE comments SET reactions = (SELECT json_group_array(json(x.v)) FROM (
               SELECT CASE WHEN r.value ->> '$.emoji' = ?10
                 THEN json_set(r.value, '$.users', (SELECT json_group_array(ru.value) FROM json_each(r.value, '$.users') ru WHERE ru.value <> ?4))
                 ELSE json(r.value) END AS v FROM json_each(reactions) r) x
             WHERE json_array_length(x.v, '$.users') > 0)
           WHERE id = ?3 AND ${ok}`;
      plan = {
        writes: [s(write)],
        held: (st) => {
          const c = st?.comments.find((x) => x.id === commentId);
          return !!c && !c.deletedAt && c.reactions.some((r) => r.emoji === op.emoji && r.userIds.includes(by.id)) === add;
        },
        refusal: (st, checks) => {
          pageRefusal(checks);
          if (!st) refuse(404, 'thread_not_found');
          return refuse(404, 'comment_not_found');
        },
        yjs: (st) => reconcile(map, threadId, st, now),
      };
      break;
    }

    case 'add_to_document': {
      const range = textRange(doc, op.selection);
      if (!range) refuse(400, 'comment_range_invalid');
      const r = range!;
      if (yThread) {
        const meta = yThread.get('metadata') as ThreadMeta | undefined;
        if (meta?.anchor !== 'text' || yComments()[0]?.get('userId') !== by.id) refuse(400, 'comment_anchor_invalid');
        if ((meta as { quote: string }).quote !== '') return stored();
      }
      checkBudget(doc, r.quote.length);
      params.push(r.quote, r.block);
      const ok = `EXISTS (SELECT 1 FROM comment_threads WHERE id = ?2 AND page_id = ?1 AND anchor = 'text' AND created_by = ?4
          AND block_id IS NULL AND deleted_at IS NULL) AND ${LIVE}`;
      plan = {
        writes: [
          s(`UPDATE comments SET block_id = ?11 WHERE thread_id = ?2 AND ${ok}`),
          s(`UPDATE comment_threads SET quote = ?10, block_id = ?11 WHERE id = ?2 AND ${ok}`),
        ],
        held: (st) => !!st && st.metadata.anchor === 'text' && st.quote !== '' && st.comments[0]?.userId === by.id,
        refusal: (st, checks) => {
          pageRefusal(checks);
          if (!st || st.deletedAt) refuse(404, 'thread_not_found');
          return refuse(400, 'comment_anchor_invalid');
        },
        yjs: (st) => {
          reconcile(map, threadId, st, now);
          // The map did not show the thread placed (else the stored thread was answered above): the mark.
          // The mark says what the thread is now (resolved or deleted between create and place: orphaned; N5).
          const orphan = !!st && (st.resolved || !!st.deletedAt);
          for (const seg of r.segments) seg.text.format(seg.from, seg.to - seg.from, { [commentMarkKey(threadId, orphan)]: COMMENT_MARK_ATTRS(threadId, orphan) });
        },
      };
      break;
    }

    default:
      return refuse(400, 'invalid_request');
  }

  const checks = s(`SELECT (SELECT trashed_at IS NULL FROM pages WHERE id = ?1) AS live, (SELECT kind FROM pages WHERE id = ?1) AS kind,
      ${mentionsOk()} AS mentions_ok, ${anchorOk} AS anchor_ok`);
  const readBack = s(threadJsonSql('?2', '?1'));
  let results: D1Result[];
  try {
    results = await db.batch([checks, ...plan.writes, readBack]);
  } catch (e) {
    console.warn('ROOM_THREAD_SAVE_FAILED', pageId, e instanceof Error ? e.name : typeof e);
    return refuse(503, 'comment_save_retry');
  }
  const st = threadFromJson((results.at(-1)?.results[0] as { j?: string } | undefined)?.j);
  const wrote = results.slice(1, -1).some((r) => (r.meta.changes ?? 0) > 0);
  if (!plan.held(st, wrote)) plan.refusal(st, results[0]!.results[0] as Checks);
  try {
    room.apply(() => plan.yjs(st));
  } catch (e) {
    // D1 holds the write: the retry applies what is missing here (F23).
    console.error('ROOM_THREAD_APPLY_FAILED', pageId, e instanceof Error ? e.name : typeof e);
    return refuse(503, 'comment_save_retry');
  }
  const now2 = map.get(threadId);
  if (now2) return { ok: true, thread: yToThread(now2) };
  // Deleted: the thread as it was, marked deleted.
  const gone = st ?? (yThread ? yToThread(yThread) : null);
  return { ok: true, thread: gone ? { ...gone, deletedAt: new Date(now) } : refuse(404, 'thread_not_found') };
}

/** Sets `key` when its value differs (an unchanged map writes no Yjs update). */
function setIf(m: Y.Map<unknown>, key: string, v: unknown): void {
  if (m.get(key) !== v || !m.has(key)) m.set(key, v);
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Makes the map's entry for `threadId` match D1's thread `st` (null: D1 has none, so neither does
 * the map, and its comment mark leaves the body). Comments missing in the map are inserted in D1's order, deleted ones removed or
 * marked, reactions and the resolve state copied; `edited`'s body is copied when it differs.
 */
function reconcile(map: Y.Map<Y.Map<unknown>>, threadId: string, st: Stored | null, now: number, opts: { edited?: string; bodies?: boolean } = {}): void {
  // The body's marks change first: an editor applies this transaction's body change before it reads
  // the threads (Yjs calls the deep observers in the order the types changed), so it finds every
  // mark already as BlockNote would set it and writes nothing to the body itself (I4).
  if (!st) {
    if (map.has(threadId)) {
      if (map.doc) unmark(map.doc, threadId);
      map.delete(threadId);
    }
    return;
  }
  const { quote: _quote, ...data } = st;
  const y = map.get(threadId);
  const orphan = st.resolved || !!st.deletedAt;
  // A thread back in the map from D1 (a retry's repair) may have marks a restore kept orphaned
  // meanwhile (reconcileMarks): they follow its state like any other (R2-M1).
  if (map.doc && (y ? (y.get('resolved') === true || y.get('deletedAt') !== undefined) !== orphan : !orphan)) markOrphan(map.doc, threadId, orphan);
  if (!y) {
    map.set(threadId, threadToY(data));
    return;
  }
  setIf(y, 'updatedAt', st.updatedAt.getTime());
  if (y.get('resolved') !== st.resolved) {
    y.set('resolved', st.resolved);
    y.set('resolvedUpdatedAt', st.resolved ? st.resolvedUpdatedAt!.getTime() : now);
    if (st.resolved) y.set('resolvedBy', st.resolvedBy);
  }
  if (st.deletedAt) setIf(y, 'deletedAt', st.deletedAt.getTime());
  if (!same(y.get('metadata'), st.metadata)) y.set('metadata', st.metadata);
  const arr = y.get('comments') as Y.Array<Y.Map<unknown>>;
  const want = new Map(st.comments.map((c) => [c.id, c]));
  for (let i = arr.length - 1; i >= 0; i--) if (!want.has(arr.get(i).get('id') as string)) arr.delete(i, 1);
  st.comments.forEach((c, i) => {
    const ids = arr.toArray().map((x) => x.get('id'));
    const at = ids.indexOf(c.id);
    if (at === -1) {
      arr.insert(Math.min(i, arr.length), [commentToY(c)]);
      return;
    }
    const yc = arr.get(at);
    if (c.deletedAt) {
      if (yc.get('deletedAt') === undefined) {
        yc.set('deletedAt', c.deletedAt.getTime());
        yc.set('body', undefined);
      }
    } else if ((opts.bodies === true || opts.edited === c.id) && !same(yc.get('body'), c.body)) {
      yc.set('body', c.body);
      yc.set('updatedAt', c.updatedAt.getTime());
      yc.set('metadata', c.metadata);
    }
    const reactions = yc.get('reactionsByUser') as Y.Map<unknown>;
    const keys = new Set<string>();
    for (const r of c.reactions) {
      for (const u of r.userIds) {
        const k = reactionKey(u, r.emoji);
        keys.add(k);
        if (!reactions.has(k)) reactions.set(k, reactionToY(r.emoji, r.createdAt.getTime(), u));
      }
    }
    for (const k of [...reactions.keys()]) if (!keys.has(k)) reactions.delete(k);
  });
}

/** Calls `fn` with every run of the body's text that carries thread `threadId`'s comment mark (open or orphaned). */
function eachMarkRun(doc: Y.Doc, threadId: string, fn: (text: Y.XmlText, from: number, len: number) => void): void {
  const keys = [commentMarkKey(threadId, false), commentMarkKey(threadId, true)];
  const stack: (Y.XmlElement | Y.XmlFragment)[] = [doc.getXmlFragment(FRAGMENT)];
  while (stack.length > 0) {
    for (const c of stack.pop()!.toArray()) {
      if (c instanceof Y.XmlElement) stack.push(c);
      else if (c instanceof Y.XmlText) {
        const runs: [number, number][] = [];
        let at = 0;
        for (const d of c.toDelta() as { insert: unknown; attributes?: Record<string, unknown> }[]) {
          const len = typeof d.insert === 'string' ? d.insert.length : 1;
          if (d.attributes && keys.some((k) => k in d.attributes!)) runs.push([at, len]);
          at += len;
        }
        for (const [from, len] of runs) fn(c, from, len);
      }
    }
  }
}

/** Removes thread `threadId`'s comment mark from every text of the body (the thread is gone). */
function unmark(doc: Y.Doc, threadId: string): void {
  const off = { [commentMarkKey(threadId, false)]: null, [commentMarkKey(threadId, true)]: null };
  eachMarkRun(doc, threadId, (text, from, len) => text.format(from, len, off));
}

/**
 * Sets the `orphan` attribute of thread `threadId`'s comment mark (resolved or deleted: true), as
 * BlockNote's CommentsExtension would in every editor (Plan 6 Task 4, I4): the room does it in the
 * thread's own transaction, so no editor writes the body for a thread change.
 */
function markOrphan(doc: Y.Doc, threadId: string, orphan: boolean): void {
  const attrs = { [commentMarkKey(threadId, !orphan)]: null, [commentMarkKey(threadId, orphan)]: COMMENT_MARK_ATTRS(threadId, orphan) };
  eachMarkRun(doc, threadId, (text, from, len) => text.format(from, len, attrs));
}

/**
 * Makes every comment mark of the body match the threads map (a version restore brings back marks
 * as they were then; round 2 N5): a mark whose `orphan` is stale is set again, and a mark of a
 * thread the map does not hold is kept orphaned (never removed: D1 may still hold the thread). Run inside the restore's own transaction, so no editor's
 * BlockNote rewrites the body for it later. Marks are found by their `comment--` key and their
 * `{ orphan, threadId }` value.
 */
export function reconcileMarks(doc: Y.Doc): void {
  const threads = doc.getMap<Y.Map<unknown>>(THREADS_MAP);
  const stack: (Y.XmlElement | Y.XmlFragment)[] = [doc.getXmlFragment(FRAGMENT)];
  while (stack.length > 0) {
    for (const c of stack.pop()!.toArray()) {
      if (c instanceof Y.XmlElement) stack.push(c);
      else if (c instanceof Y.XmlText) {
        const fixes: [number, number, Record<string, unknown>][] = [];
        let at = 0;
        for (const d of c.toDelta() as { insert: unknown; attributes?: Record<string, unknown> }[]) {
          const len = typeof d.insert === 'string' ? d.insert.length : 1;
          for (const [key, value] of Object.entries(d.attributes ?? {})) {
            if (!key.startsWith('comment--') || !isObj(value) || typeof value.threadId !== 'string') continue;
            const id = value.threadId;
            const t = threads.get(id);
            // A thread the map does not hold may still be in D1 (its Yjs half not applied yet, F23):
            // its mark stays, orphaned (drawn as nothing); the map's repair opens it again (R2-M1).
            const orphan = !(t instanceof Y.Map) || t.get('resolved') === true || t.get('deletedAt') !== undefined;
            const want = commentMarkKey(id, orphan);
            if (key !== want) fixes.push([at, len, { [key]: null, [want]: COMMENT_MARK_ATTRS(id, orphan) }]);
          }
          at += len;
        }
        for (const [from, len, attrs] of fixes) c.format(from, len, attrs);
      }
    }
  }
}

// ---- The reseed (Plan 9 Task 2, P9-R62) ------------------------------------------------------------

/**
 * Puts the quote of a text thread back as its comment mark: the first place in block `blockId`'s own text
 * (nested blocks left out; a table's cells each count) where `quote` stands, in as many segments as it
 * spans. False when the block or the quote is gone.
 */
function markQuote(doc: Y.Doc, blockId: string, quote: string, threadId: string, orphan: boolean): boolean {
  const container = blockElement(doc, blockId);
  if (!container) return false;
  const contents: Y.XmlText[][] = [];
  const walk = (el: Y.XmlElement) => {
    const texts = el.toArray().filter((c): c is Y.XmlText => c instanceof Y.XmlText);
    if (texts.length > 0) contents.push(texts);
    for (const c of el.toArray()) if (c instanceof Y.XmlElement && c.nodeName !== 'blockGroup') walk(c);
  };
  walk(container);
  for (const texts of contents) {
    const at = texts.map(plain).join('').indexOf(quote);
    if (at === -1) continue;
    let offset = 0;
    for (const t of texts) {
      const from = Math.max(at - offset, 0);
      const to = Math.min(at + quote.length - offset, t.length);
      if (to > from) t.format(from, to - from, { [commentMarkKey(threadId, orphan)]: COMMENT_MARK_ATTRS(threadId, orphan) });
      offset += t.length;
    }
    return true;
  }
  return false;
}

/**
 * A room that seeds from D1 holds no `threads` map and no comment marks (the body's JSON carries neither):
 * one D1 read gives every thread of the page (threadJsonSql, with each text thread's block), the map gets
 * them (`threadToY`, reactions included), and each placed text thread's quote is marked again in its
 * block. A thread whose block or quote is gone keeps its map entry and gets no mark (nothing is drawn: an
 * orphan; D1 still holds it). Both steps run as transactions of `origin` (the seed's: no edit). Returns the
 * number of text threads that could not be marked.
 */
export async function reseedThreads(room: { doc: Y.Doc; db: D1Database; pageId: string }, origin: unknown): Promise<number> {
  const row = await room.db
    .prepare(`SELECT json_group_array(json_object('block', ct.block_id, 'thread', json((${threadJsonSql('ct.id', '?1')})))) AS j FROM comment_threads ct WHERE ct.page_id = ?1`)
    .bind(room.pageId)
    .first<{ j: string | null }>();
  const found = (JSON.parse(row?.j ?? '[]') as { block: string | null; thread: unknown }[])
    .map(({ block, thread }) => ({ block, st: threadFromJson(JSON.stringify(thread)) }))
    .filter((x): x is { block: string | null; st: Stored } => x.st !== null);
  const map = room.doc.getMap<Y.Map<unknown>>(THREADS_MAP);
  room.doc.transact(() => {
    for (const { st } of found) {
      const { quote: _quote, ...data } = st;
      map.set(st.id, threadToY(data));
    }
  }, origin);
  let orphans = 0;
  room.doc.transact(() => {
    for (const { block, st } of found) {
      if (st.metadata.anchor !== 'text' || st.quote === '' || block === null) continue;
      if (!markQuote(room.doc, block, st.quote, st.id, st.resolved || !!st.deletedAt)) orphans++;
    }
  }, origin);
  return orphans;
}

// ---- The Notion import (Plan 8 Task 4) -------------------------------------------------------------

/** One imported thread, checked against the room's document, with its comments' stored forms. */
type ImportPlan = {
  id: string;
  anchor: 'page' | 'block';
  block: string | null;
  resolvedAt: number | null;
  comments: { id: string; author: string; json: string; text: string; created_at: number; edited_at: number | null }[];
  createdBy: string;
  createdAt: number;
  updatedAt: number;
};

type ImportFailure = Extract<ThreadImportItem, { ok: false }>;

/**
 * The import's threads of one page (`ThreadImportOp`, F17): each thread is checked against Plan 6's
 * caps and the room's document (MAX_THREADS_PER_PAGE, MAX_COMMENTS_PER_THREAD, comment bodies, the
 * 1 MB threads map, a block anchor present in the body), then one D1 batch upserts the threads and
 * comments that passed (Notion's ids, authors and times; no notification, no `inbox_seq`: the
 * import tells nobody) while the page is the open run's, and reads them back; then one Yjs
 * transaction makes the map match D1 for each (idempotent: a resend writes nothing new and repairs
 * the map). D1 first: a failed batch answers `comment_save_retry` and leaves the map alone. Mentions
 * are not checked against who may be mentioned (they are Notion's: placeholders and people who left
 * included); the Workspace DO checked they are people. Only the DO calls it, at level `full`.
 */
export async function runThreadImport(room: ThreadRoom, op: ThreadImportOp, by: ThreadActor, now = Date.now()): Promise<ThreadImportResult> {
  const { doc, db, pageId } = room;
  if (by.level !== 'full' || typeof op.run !== 'string' || !UUID.test(op.run) || !Array.isArray(op.threads)) {
    return { ok: false, status: 403, code: 'forbidden' };
  }
  const map = doc.getMap<Y.Map<unknown>>(THREADS_MAP);
  let mapBytes = threadsMapBytes(doc);
  let count = map.size;
  const results: ThreadImportItem[] = [];
  const plans: ImportPlan[] = [];
  const fail = (id: string, status: number, code: ErrorCode, params?: ErrorParams) => results.push({ id, ok: false, status, code, ...(params ? { params } : {}) });
  for (const t of op.threads) {
    const id = typeof t?.id === 'string' && UUID.test(t.id) ? t.id : null;
    if (id === null) return { ok: false, status: 400, code: 'invalid_request' };
    if (!Array.isArray(t.comments) || t.comments.length === 0) {
      fail(id, 400, 'invalid_comment');
      continue;
    }
    if (t.comments.length > MAX_COMMENTS_PER_THREAD) {
      fail(id, 409, 'thread_full', { max: MAX_COMMENTS_PER_THREAD });
      continue;
    }
    const block = t.anchor?.kind === 'block' ? t.anchor.block : null;
    if (t.anchor?.kind !== 'page' && !(t.anchor?.kind === 'block' && typeof block === 'string' && ID.test(block))) {
      fail(id, 400, 'comment_anchor_invalid');
      continue;
    }
    if (block !== null && !blockElement(doc, block)) {
      fail(id, 400, 'comment_anchor_invalid');
      continue;
    }
    const yThread = map.get(id);
    if (!yThread && count >= MAX_THREADS_PER_PAGE) {
      fail(id, 409, 'thread_limit', { max: MAX_THREADS_PER_PAGE });
      continue;
    }
    const known = new Map(((yThread?.get('comments') as Y.Array<Y.Map<unknown>> | undefined)?.toArray() ?? []).map((c) => [c.get('id') as string, c]));
    const comments: ImportPlan['comments'] = [];
    let adds = yThread ? 0 : ENTRY_BYTES;
    let bad: ImportFailure | null = null;
    for (const c of t.comments) {
      const cid = typeof c?.id === 'string' && UUID.test(c.id) ? c.id : null;
      const time = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
      if (cid === null || typeof c.author !== 'string' || !UUID.test(c.author) || !time(c.created_at) || !(c.edited_at === null || time(c.edited_at))) {
        bad = { id, ok: false, status: 400, code: 'invalid_request' };
        break;
      }
      const r = validateCommentBody(c.body, { allowEmpty: true });
      if (!r.ok) {
        bad = r.code === 'comment_too_large' ? { id, ok: false, status: 413, code: 'comment_too_large', params: r.params } : { id, ok: false, status: 400, code: 'invalid_comment' };
        break;
      }
      const ok = r as Extract<typeof r, { ok: true }>;
      const json = JSON.stringify(ok.blocks);
      const had = known.get(cid);
      adds += had ? json.length - JSON.stringify(had.get('body') ?? null).length : json.length + ENTRY_BYTES;
      comments.push({ id: cid, author: c.author, json, text: ok.text, created_at: c.created_at, edited_at: c.edited_at });
    }
    if (bad) {
      results.push(bad);
      continue;
    }
    // The threads budget (F22): the map stays within MAX_THREADS_MAP_BYTES, as every thread write keeps it.
    if (adds > 0 && mapBytes + adds > MAX_THREADS_MAP_BYTES) {
      fail(id, 413, 'comments_full');
      continue;
    }
    mapBytes += Math.max(0, adds);
    if (!yThread) count++;
    const first = comments.reduce((a, c) => (c.created_at < a.created_at ? c : a), comments[0]!);
    const last = Math.max(...comments.map((c) => c.edited_at ?? c.created_at), t.resolved_at ?? 0);
    plans.push({
      id, anchor: block === null ? 'page' : 'block', block, resolvedAt: t.resolved_at ?? null, comments, createdBy: first.author, createdAt: first.created_at, updatedAt: last,
    });
  }
  if (plans.length === 0) return { ok: true, imported: results };

  // ?1 page, ?2 run, ?3 the threads (JSON), ?4 the comments (JSON). The page must be the open run's.
  const OWN = `EXISTS (SELECT 1 FROM pages WHERE id = ?1 AND import_run = ?2 AND kind <> 'database')
    AND EXISTS (SELECT 1 FROM import_runs WHERE id = ?2 AND state = 'open')`;
  const threadsJson = JSON.stringify(plans.map((p) => ({ id: p.id, a: p.anchor, b: p.block, r: p.resolvedAt, cb: p.createdBy, ca: p.createdAt, u: p.updatedAt })));
  const commentParts: string[] = [];
  {
    // Comment bodies in parameters of at most ~900 KB (D1: 2 MB a bound value; a thread's bodies can reach 3 MB).
    let part: string[] = [];
    let size = 2;
    for (const p of plans) {
      for (const c of p.comments) {
        const item = JSON.stringify({ id: c.id, t: p.id, a: c.author, j: c.json, x: c.text, ca: c.created_at, e: c.edited_at });
        const n = new TextEncoder().encode(item).byteLength;
        if (part.length > 0 && size + n + 1 > 900_000) {
          commentParts.push(`[${part.join(',')}]`);
          part = [];
          size = 2;
        }
        part.push(item);
        size += n + 1;
      }
    }
    if (part.length > 0) commentParts.push(`[${part.join(',')}]`);
  }
  const f = (k: string) => `(j.value ->> '$.${k}')`;
  const stmts: D1PreparedStatement[] = [
    // Whether the page is still the open run's (P8-R92 F5: after close the import writes nothing, `import_closed`).
    db.prepare(`SELECT (SELECT state FROM import_runs WHERE id = ?2) AS state, (SELECT import_run FROM pages WHERE id = ?1) AS run`).bind(pageId, op.run),
    // Thread ids another page holds: never taken over (409 import_target_exists).
    db.prepare(`SELECT id FROM comment_threads WHERE id IN (SELECT value ->> '$.id' FROM json_each(?2)) AND page_id <> ?1`).bind(pageId, threadsJson),
    db.prepare(
      `INSERT INTO comment_threads (id, page_id, anchor, block_id, property_id, quote, reaction_only, created_by, created_at, updated_at, resolved_at, resolved_by)
       SELECT ${f('id')}, ?1, ${f('a')}, ${f('b')}, NULL, NULL, 0, ${f('cb')}, ${f('ca')}, ${f('u')}, ${f('r')}, NULL FROM json_each(?3) j WHERE ${OWN}
       ON CONFLICT (id) DO UPDATE SET anchor = excluded.anchor, block_id = excluded.block_id, resolved_at = excluded.resolved_at,
         created_by = excluded.created_by, created_at = excluded.created_at, updated_at = MAX(comment_threads.updated_at, excluded.updated_at), deleted_at = NULL
       WHERE comment_threads.page_id = excluded.page_id
         AND (comment_threads.anchor IS NOT excluded.anchor OR comment_threads.block_id IS NOT excluded.block_id OR comment_threads.resolved_at IS NOT excluded.resolved_at
           OR comment_threads.created_by IS NOT excluded.created_by OR comment_threads.created_at IS NOT excluded.created_at
           OR comment_threads.updated_at < excluded.updated_at OR comment_threads.deleted_at IS NOT NULL)`,
    ).bind(pageId, op.run, threadsJson),
    ...commentParts.map((part) =>
      db.prepare(
        `INSERT INTO comments (id, page_id, thread_id, block_id, author_id, body, body_text, reactions, created_at, edited_at)
         SELECT ${f('id')}, ?1, t.id, t.block_id, ${f('a')}, ${f('j')}, ${f('x')}, '[]', ${f('ca')}, ${f('e')}
         FROM json_each(?3) j JOIN comment_threads t ON t.id = ${f('t')} AND t.page_id = ?1 WHERE ${OWN}
         ON CONFLICT (id) DO UPDATE SET body = excluded.body, body_text = excluded.body_text, edited_at = excluded.edited_at, author_id = excluded.author_id,
           created_at = excluded.created_at, block_id = excluded.block_id, deleted_at = NULL
         WHERE comments.thread_id = excluded.thread_id AND comments.page_id = excluded.page_id
           AND (comments.body IS NOT excluded.body OR comments.edited_at IS NOT excluded.edited_at OR comments.author_id IS NOT excluded.author_id
             OR comments.created_at IS NOT excluded.created_at OR comments.block_id IS NOT excluded.block_id OR comments.deleted_at IS NOT NULL)`,
      ).bind(pageId, op.run, part),
    ),
    ...plans.map((p) => db.prepare(threadJsonSql('?2', '?1')).bind(pageId, p.id)),
  ];
  let res: D1Result[];
  try {
    res = await db.batch(stmts);
  } catch (e) {
    console.warn('ROOM_THREAD_IMPORT_FAILED', pageId, e instanceof Error ? e.name : typeof e);
    return { ok: false, status: 503, code: 'comment_save_retry' };
  }
  const read = res.slice(res.length - plans.length);
  const own = res[0]?.results[0] as { state: string | null; run: string | null } | undefined;
  if (own?.state !== 'open' || own.run !== op.run) {
    for (const p of plans) fail(p.id, 409, 'import_closed');
    return { ok: true, imported: results };
  }
  const elsewhere = new Set(((res[1]?.results ?? []) as { id: string }[]).map((x) => x.id));
  const held: [ImportPlan, Stored][] = [];
  plans.forEach((p, i) => {
    const st = threadFromJson((read[i]?.results[0] as { j?: string } | undefined)?.j);
    // Held: D1 has the thread on this page with every comment as sent (a thread or comment id of
    // another page or thread is never taken over: those writes changed nothing).
    const ok = !!st && p.comments.every((c) => {
      const got = st.comments.find((x) => x.id === c.id);
      return !!got && !got.deletedAt && got.userId === c.author && JSON.stringify(got.body) === c.json;
    });
    if (!ok) {
      // The page left the run (closed, or not imported) or an id belongs elsewhere.
      fail(p.id, st || elsewhere.has(p.id) ? 409 : 404, st || elsewhere.has(p.id) ? 'import_target_exists' : 'page_not_found');
      return;
    }
    held.push([p, st!]);
  });
  try {
    if (held.length > 0) room.apply(() => { for (const [p, st] of held) reconcile(map, p.id, st, now, { bodies: true }); });
  } catch (e) {
    // D1 holds the threads: a resend applies what is missing here (F23).
    console.error('ROOM_THREAD_APPLY_FAILED', pageId, e instanceof Error ? e.name : typeof e);
    return { ok: false, status: 503, code: 'comment_save_retry' };
  }
  for (const [p] of held) results.push({ id: p.id, ok: true });
  return { ok: true, imported: results, rows_written: res.reduce((n, r) => n + (r.meta.rows_written ?? 0), 0) };
}
