import { isObj, uuidOf } from '@ernation/shared';
import { Hono, type Context } from 'hono';
import { fail, jsonBody, requireJson } from '../auth/http';
import {
  bodyOf, bodyRichText, bodyToStore, commentList, commentPlace, commentRowsStmt, COMMENTS_PAGE_MAX, decodeCommentCursor, fromThread, inputRefs,
  isBlockRef, notionComment, runOp, threadPlace, visibilityOf, writeAccess,
} from '../comments/agent';
import type { AppEnv } from '../env';
import { v1Caller, v1Json } from './door';

// /v1/comments (Plan 7 Task 6; spec §8): Notion's comment objects over Plan 6's threads
// (comments/agent.ts). GET lists a page's or a block's comments (`read_comments`); POST, PATCH and
// DELETE write through the page room (`insert_comments`), attributed to the token (comments.via).
// Deviations from Notion, documented: resolved threads are listed too with `include_resolved=true`
// and every comment says `resolved`; a block with no thread, a page or block the token cannot see
// and an unknown id all answer an empty list (P7-R38/F31, hidden == missing); DELETE answers the
// comment's id with `deleted: true`.

export const v1Comments = new Hono<AppEnv>();

/** Bytes of a comment write's body (a comment holds ≤ 10,000 characters). */
const MAX_BODY = 65_536;

const origin = (c: Context<AppEnv>) => new URL(c.req.url).origin;
const lang = (c: Context<AppEnv>) => c.get('lang') ?? 'tr';

/** `page_size`: 1–100, 100 when absent. */
function pageSize(raw: string | undefined): number {
  if (raw === undefined || raw === '') return COMMENTS_PAGE_MAX;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > COMMENTS_PAGE_MAX) fail(400, 'invalid_request');
  return n;
}

const EMPTY = '{"object":"list","results":[],"next_cursor":null,"has_more":false,"type":"comment","comment":{}}';

v1Comments.get('/', async (c) => {
  const me = v1Caller(c);
  const raw = c.req.query('block_id');
  if (raw === undefined || raw.trim() === '') fail(400, 'invalid_request');
  const size = pageSize(c.req.query('page_size'));
  const include = c.req.query('include_resolved');
  if (include !== undefined && include !== 'true' && include !== 'false') fail(400, 'invalid_request');
  const after = decodeCommentCursor(c.req.query('start_cursor'));
  // A page id or a block id (BlockNote's ids are UUIDs; Notion may write them without dashes).
  const id = uuidOf(raw.trim()) ?? (isBlockRef(raw.trim()) ? raw.trim() : null);
  if (id === null) return v1Json(c, EMPTY);
  const list = commentList(await commentRowsStmt(c.env.DB, me, id, { includeResolved: include === 'true', after, limit: size }).all(), size);
  if (list.rows.length === 0) return v1Json(c, EMPTY);
  const bodies = list.rows.map(bodyOf);
  const visible = await visibilityOf(c.env.DB, me, bodies, origin(c));
  const results = list.rows.map((r, i) => notionComment({ ...r, resolved: r.resolved === 1 }, bodyRichText(bodies[i]!, { origin: origin(c), lang: lang(c), visible })));
  return c.json({ object: 'list', results, next_cursor: list.next, has_more: list.more, type: 'comment', comment: {} });
});

async function body(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  requireJson(c);
  return jsonBody(c, MAX_BODY);
}

/** POST { parent: { page_id } | discussion_id, rich_text }: a new page-level thread, or a reply in a discussion. */
v1Comments.post('/', async (c) => {
  const me = v1Caller(c);
  const b = await body(c);
  if (!Array.isArray(b.rich_text)) fail(400, 'invalid_request');
  const discussion = b.discussion_id;
  const parent = b.parent;
  if ((discussion === undefined) === (parent === undefined)) fail(400, 'invalid_request');
  const parsed = inputRefs({ kind: 'rich_text', value: b.rich_text }, origin(c));
  if (parsed.inline && !parsed.inline.ok) fail(400, parsed.inline.code, parsed.inline.params ? { params: parsed.inline.params } : {});
  const commentId = crypto.randomUUID();
  if (discussion !== undefined) {
    const threadId = uuidOf(discussion);
    const place = threadId ? await threadPlace(c.env.DB, threadId) : null;
    if (!place || !threadId) return fail(404, 'thread_not_found');
    const { level, visible } = await writeAccess(c.env.DB, me, place.page_id, parsed.refs, 'thread_not_found');
    const blocks = bodyToStore(parsed, null, visible, origin(c));
    const t = await runOp(c.env, me, place.page_id, level, { op: 'add', thread_id: threadId, comment_id: commentId, body: blocks });
    const out = fromThread(t, commentId, place);
    return c.json(notionComment(out.comment, bodyRichText(out.body, { origin: origin(c), lang: lang(c), visible })));
  }
  const pageId = isObj(parent) ? uuidOf(parent.page_id) : null;
  if (!isObj(parent) || parent.page_id === undefined) fail(400, 'invalid_request');
  if (!pageId) return fail(404, 'page_not_found');
  const { level, visible } = await writeAccess(c.env.DB, me, pageId, parsed.refs, 'page_not_found');
  const blocks = bodyToStore(parsed, null, visible, origin(c));
  const t = await runOp(c.env, me, pageId, level, { op: 'create', thread_id: crypto.randomUUID(), comment_id: commentId, meta: { anchor: 'page' }, body: blocks });
  const out = fromThread(t, commentId, { page_id: pageId, anchor: 'page', block_id: null });
  return c.json(notionComment(out.comment, bodyRichText(out.body, { origin: origin(c), lang: lang(c), visible })));
});

/** A comment id from the path, with its place; a malformed, unknown or hidden one is 404 `comment_not_found`. */
async function placeOf(c: Context<AppEnv>) {
  const id = uuidOf(c.req.param('id'));
  const place = id ? await commentPlace(c.env.DB, id) : null;
  if (!place || !id) return fail(404, 'comment_not_found');
  return { id, place };
}

/** PATCH /:id { rich_text }: the author edits their comment (hidden references come back through their placeholders, P7-R52). */
v1Comments.patch('/:id', async (c) => {
  const me = v1Caller(c);
  const b = await body(c);
  if (!Array.isArray(b.rich_text)) fail(400, 'invalid_request');
  const { id, place } = await placeOf(c);
  const stored = bodyOf(place);
  const parsed = inputRefs({ kind: 'rich_text', value: b.rich_text }, origin(c), stored);
  const { level, visible } = await writeAccess(c.env.DB, me, place.page_id, parsed.refs, 'comment_not_found');
  // Plan 6's rule (the room checks it again): only the author edits a comment.
  if (place.author_id !== me.id) fail(403, 'forbidden');
  if (parsed.inline && !parsed.inline.ok) fail(400, parsed.inline.code, parsed.inline.params ? { params: parsed.inline.params } : {});
  const blocks = bodyToStore(parsed, stored, visible, origin(c), lang(c));
  const t = await runOp(c.env, me, place.page_id, level, { op: 'edit', thread_id: place.thread_id, comment_id: id, body: blocks });
  const out = fromThread(t, id, place);
  const shown = await visibilityOf(c.env.DB, me, [out.body], origin(c));
  return c.json(notionComment(out.comment, bodyRichText(out.body, { origin: origin(c), lang: lang(c), visible: shown })));
});

/** DELETE /:id: the author, or an editor of the page, deletes a comment (Plan 6's rules). */
v1Comments.delete('/:id', async (c) => {
  const me = v1Caller(c);
  const { id, place } = await placeOf(c);
  const { level } = await writeAccess(c.env.DB, me, place.page_id, [], 'comment_not_found');
  await runOp(c.env, me, place.page_id, level, { op: 'delete_comment', thread_id: place.thread_id, comment_id: id, soft: true });
  const parent = (place.anchor === 'block' || place.anchor === 'text') && place.block_id ? { type: 'block_id', block_id: place.block_id } : { type: 'page_id', page_id: place.page_id };
  return c.json({ object: 'comment', id, parent, discussion_id: place.thread_id, deleted: true });
});
