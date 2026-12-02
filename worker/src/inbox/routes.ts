import { Hono, type Context } from 'hono';
import { fail, jsonBody, requireJson } from '../auth/http';
import { requireUser, type AuthUser } from '../auth/session';
import type { AppEnv } from '../env';
import { inboxCount, inboxList, markArchived, markRead, parseCursor, parseIds, type InboxView } from './inbox';

// The Inbox over REST (Plan 6 Task 7), mounted at /api/inbox. Every route needs the web session
// (F26): an access token or an AI connection gets 403 account_session_required. Reads and writes
// touch only the caller's own notifications; writes leave no `changes` row and move the caller's
// `inbox_seq` (GET /api/changes answers it as `inbox`, so their other windows refresh).

export const inbox = new Hono<AppEnv>();

const MAX_BODY = 8192;

async function reader(c: Context<AppEnv>): Promise<AuthUser> {
  const me = await requireUser(c);
  if (me.via !== 'session') fail(403, 'account_session_required');
  return me;
}

const jsonText = (c: Context<AppEnv>, text: string) => c.body(text, 200, { 'content-type': 'application/json; charset=UTF-8', 'cache-control': 'no-store' });

/** GET /api/inbox?view=inbox|archive&unread=0|1&cursor=&peek=0|1 → { items, unread, next_cursor }. */
inbox.get('/', async (c) => {
  const me = await reader(c);
  const view = (c.req.query('view') ?? 'inbox') as InboxView;
  if (view !== 'inbox' && view !== 'archive') fail(400, 'invalid_request');
  const unread = c.req.query('unread') ?? '0';
  if (unread !== '0' && unread !== '1') fail(400, 'invalid_request');
  // `peek=1` (desktop notifications, review N3): the unread Inbox's first page among the newest
  // 300 unread rows only; never with a cursor.
  const peek = c.req.query('peek') ?? '0';
  if (peek !== '0' && peek !== '1') fail(400, 'invalid_request');
  if (peek === '1' && (view !== 'inbox' || unread !== '1' || c.req.query('cursor'))) fail(400, 'invalid_request');
  return jsonText(c, await inboxList(c.env.DB, me.id, view, unread === '1', parseCursor(view, c.req.query('cursor')), peek === '1'));
});

/** GET /api/inbox/count → { unread } (at most COUNT_SCAN). */
inbox.get('/count', async (c) => {
  const me = await reader(c);
  return c.json({ unread: await inboxCount(c.env.DB, me.id) }, 200, { 'cache-control': 'no-store' });
});

async function body(c: Context<AppEnv>) {
  requireJson(c);
  return jsonBody(c, MAX_BODY);
}

/** POST /api/inbox/read { ids?, all?: true, read } → { ok: true, inbox } (the caller's new inbox_seq). `all` marks every unread item read. */
inbox.post('/read', async (c) => {
  const me = await reader(c);
  const b = await body(c);
  if (typeof b.read !== 'boolean') fail(400, 'invalid_request');
  const all = b.all === true && b.ids === undefined;
  if (all ? b.read !== true : b.all !== undefined || b.ids === undefined) fail(400, 'invalid_request');
  const inboxSeq = await markRead(c.env.DB, me.id, all ? { all: true } : { ids: parseIds(b.ids), read: b.read }, Date.now());
  return c.json({ ok: true, inbox: inboxSeq });
});

/** POST /api/inbox/archive { ids?, scope?: 'read' | 'all', archived } → { ok: true, inbox }. A scope archives. */
inbox.post('/archive', async (c) => {
  const me = await reader(c);
  const b = await body(c);
  if (typeof b.archived !== 'boolean') fail(400, 'invalid_request');
  const scope = b.scope === 'read' || b.scope === 'all' ? b.scope : null;
  if (scope ? b.ids !== undefined || b.archived !== true : b.scope !== undefined || b.ids === undefined) fail(400, 'invalid_request');
  const inboxSeq = await markArchived(c.env.DB, me.id, scope ? { scope } : { ids: parseIds(b.ids), archived: b.archived }, Date.now());
  return c.json({ ok: true, inbox: inboxSeq });
});
