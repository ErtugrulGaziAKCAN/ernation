import { Hono, type Context } from 'hono';
import { checkLevel, pageAccess } from '../acl/acl';
import { fail, jsonBody, requireJson, UUID } from '../auth/http';
import type { Block, CommentData, ThreadData } from '@ernation/shared';
import { hasCapability, isAgent, requireUser, type AuthUser } from '../auth/session';
import { langOf } from '../content/content';
import { maskBody, visibilityOf } from './agent';
import type { AppEnv } from '../env';
import { requireLive, requireTemplateWrite } from '../pages/write';
import { roomStub } from '../rooms/page-room';
import { threadJsonSql, type ThreadActor, type ThreadOp, type ThreadOpResult } from './thread-ops';

// Comment threads over REST (Plan 6 Task 3), mounted at /api/pages: the paths of BlockNote's
// RESTYjsThreadStore under /api/pages/:id/threads. A write costs the session lookup, one D1 call
// (`pageAccess`: the caller's level on the live page) and one `PageRoom.threadOp` RPC, which writes
// D1 and then the room's `threads` map (open editors get it live). Access tokens write threads too
// since Plan 7 Task 6 (P7-R19/F12; F26's session rule is lifted for them): the capability table
// gates them (`insert_comments`, api-capability.ts) and their comments store the token as
// `comments.via`. A token without `read_comments` gets only the thread's id back, never the thread.
// Ids are optional and client-made (UUID v4), so a retried request finds what the first one wrote.

export const threads = new Hono<AppEnv>();

/** JSON bodies of thread writes at most (a comment body is ≤ 16 KB of JSON). */
export const MAX_THREAD_BODY = 32_768;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** An optional client-made id, else a new one. */
function idOr(v: unknown): string {
  if (v === undefined || v === null) return crypto.randomUUID();
  if (typeof v !== 'string' || !UUID.test(v)) fail(400, 'invalid_request');
  return v as string;
}

/** The caller of a thread write: a web session, or an access token that holds `insert_comments` (requireUser's gate). */
const writer = (c: Context<AppEnv>): Promise<AuthUser> => requireUser(c);

/** Who writes, as the room takes it: with the agent's connection (stored as comments.via). */
export const threadActor = (me: AuthUser, level: ThreadActor['level']): ThreadActor => ({
  id: me.id,
  name: me.name,
  level,
  ...(me.connection ? { connection: me.connection.id, connectionLabel: me.connection.label } : {}),
});

async function body(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  requireJson(c);
  return jsonBody(c, MAX_THREAD_BODY);
}

/**
 * Runs `op` on page `pageId` for `me`: comment level on a live page that is not a database (`edit`
 * on a database template or a page under one, P6-R68; one D1 call), then the room (one RPC). The
 * room's refusals are the answer's.
 */
async function write(c: Context<AppEnv>, me: AuthUser, pageId: string, op: ThreadOp): Promise<Response> {
  const access = requireLive((await pageAccess(c.env.DB, me, pageId)).access, 'comment');
  // A database template and every page under it are the database's to change (P6-R65, P6-R68):
  // their comments too need `edit` and the web session (an agent: account_session_required).
  requireTemplateWrite(me, access);
  const { page, level } = access;
  if (page.kind === 'database') fail(400, 'database_has_no_content');
  const r = (await roomStub(c.env, page.id).threadOp(op, threadActor(me, level), page.id)) as ThreadOpResult;
  if (!r.ok) fail(r.status, r.code, r.params ? { params: r.params } : {});
  // A token that may write comments but not read them learns nothing of the thread but its id.
  if (!hasCapability(me, 'read_comments')) return c.json({ id: r.thread.id });
  return c.json(await threadFor(c, me, r.thread));
}

/**
 * A thread as a token caller may read it (P7-R66, P7-R68): a mention of or a link to a page it
 * cannot see, template content included, reads as the placeholder, as on /v1 and MCP (`maskBody`);
 * one D1 call, only when a body names a page. A web session reads the thread as stored.
 */
async function threadFor(c: Context<AppEnv>, me: AuthUser, thread: ThreadData): Promise<ThreadData> {
  if (!isAgent(me)) return thread;
  const origin = new URL(c.req.url).origin;
  const bodies = thread.comments.flatMap((x) => (Array.isArray(x.body) ? [x.body as Block[]] : []));
  const visible = await visibilityOf(c.env.DB, me, bodies, origin);
  const lang = langOf(c.req.header('accept-language'));
  return { ...thread, comments: thread.comments.map((x) => (Array.isArray(x.body) ? ({ ...x, body: maskBody(x.body as Block[], visible, origin, lang) }) as CommentData : x)) };
}

/** A thread or comment id from the path: an odd one is a thread or comment that does not exist. */
const threadParam = (c: Context<AppEnv>) => {
  const t = c.req.param('t') ?? '';
  return UUID.test(t) ? t : fail(404, 'thread_not_found');
};
const commentParam = (c: Context<AppEnv>) => {
  const id = c.req.param('c') ?? '';
  return UUID.test(id) ? id : fail(404, 'comment_not_found');
};

/** POST /:id/threads { id?, initialComment: { id?, body }, metadata, reaction? } → ThreadData. */
threads.post('/:id/threads', async (c) => {
  const me = await writer(c);
  const b = await body(c);
  const initial = isObj(b.initialComment) ? b.initialComment : fail(400, 'invalid_request');
  if (b.reaction !== undefined && typeof b.reaction !== 'string') fail(400, 'invalid_reaction');
  return write(c, me, c.req.param('id'), {
    op: 'create',
    thread_id: idOr(b.id),
    comment_id: idOr(initial.id),
    meta: b.metadata as never,
    body: initial.body,
    ...(typeof b.reaction === 'string' ? { reaction: b.reaction } : {}),
  });
});

/** POST /:id/threads/:t/addToDocument { selection: { prosemirror, yjs: { anchor, head } } }: marks the selected text. */
threads.post('/:id/threads/:t/addToDocument', async (c) => {
  const me = await writer(c);
  const b = await body(c);
  const yjs = isObj(b.selection) && isObj(b.selection.yjs) ? b.selection.yjs : fail(400, 'comment_range_invalid');
  return write(c, me, c.req.param('id'), { op: 'add_to_document', thread_id: threadParam(c), selection: { anchor: yjs.anchor, head: yjs.head } });
});

/** POST /:id/threads/:t/comments { id?, comment: { body } }: a reply. */
threads.post('/:id/threads/:t/comments', async (c) => {
  const me = await writer(c);
  const b = await body(c);
  const comment = isObj(b.comment) ? b.comment : fail(400, 'invalid_comment');
  return write(c, me, c.req.param('id'), { op: 'add', thread_id: threadParam(c), comment_id: idOr(b.id), body: comment.body });
});

/** PUT /:id/threads/:t/comments/:c { comment: { body } }: the author edits their comment. */
threads.put('/:id/threads/:t/comments/:c', async (c) => {
  const me = await writer(c);
  const b = await body(c);
  const comment = isObj(b.comment) ? b.comment : fail(400, 'invalid_comment');
  return write(c, me, c.req.param('id'), { op: 'edit', thread_id: threadParam(c), comment_id: commentParam(c), body: comment.body });
});

/** DELETE /:id/threads/:t/comments/:c?soft=true|false: the author or an editor deletes a comment. */
threads.delete('/:id/threads/:t/comments/:c', async (c) => {
  const me = await writer(c);
  const soft = c.req.query('soft');
  if (soft !== undefined && soft !== 'true' && soft !== 'false') fail(400, 'invalid_request');
  return write(c, me, c.req.param('id'), { op: 'delete_comment', thread_id: threadParam(c), comment_id: commentParam(c), soft: soft === 'true' });
});

/** DELETE /:id/threads/:t: an editor deletes a thread. */
threads.delete('/:id/threads/:t', async (c) => {
  const me = await writer(c);
  return write(c, me, c.req.param('id'), { op: 'delete_thread', thread_id: threadParam(c) });
});

for (const action of ['resolve', 'unresolve'] as const) {
  threads.post(`/:id/threads/:t/${action}`, async (c) => {
    const me = await writer(c);
    return write(c, me, c.req.param('id'), { op: action, thread_id: threadParam(c) });
  });
}

/** POST /:id/threads/:t/comments/:c/reactions { emoji }; DELETE …/reactions/:emoji: one's own reaction. */
threads.post('/:id/threads/:t/comments/:c/reactions', async (c) => {
  const me = await writer(c);
  const b = await body(c);
  if (typeof b.emoji !== 'string') fail(400, 'invalid_reaction');
  return write(c, me, c.req.param('id'), { op: 'react', thread_id: threadParam(c), comment_id: commentParam(c), emoji: b.emoji as string });
});
threads.delete('/:id/threads/:t/comments/:c/reactions/:emoji', async (c) => {
  const me = await writer(c);
  return write(c, me, c.req.param('id'), { op: 'unreact', thread_id: threadParam(c), comment_id: commentParam(c), emoji: c.req.param('emoji') });
});

/**
 * GET /:id/threads/:t → { thread: ThreadData & { quote } } from the D1 copy (the Inbox opens a
 * thread with it): `view` (access tokens too, F26), a trashed page stays readable as its body does.
 * A page the caller cannot see answers as a missing one; one D1 call besides the session.
 */
threads.get('/:id/threads/:t', async (c) => {
  const me = await requireUser(c);
  const pageId = c.req.param('id');
  const t = c.req.param('t');
  const read = UUID.test(t) ? [c.env.DB.prepare(threadJsonSql('?1', '?2')).bind(t, pageId)] : [];
  const { access, extra } = await pageAccess(c.env.DB, me, pageId, read);
  checkLevel(access, 'view');
  const j = (extra[0]?.results[0] as { j?: string } | undefined)?.j;
  if (!j) fail(404, 'thread_not_found');
  if (isAgent(me)) return c.json({ thread: await threadFor(c, me, JSON.parse(j) as ThreadData) });
  return c.body(`{"thread":${j}}`, 200, { 'content-type': 'application/json; charset=UTF-8' });
});
