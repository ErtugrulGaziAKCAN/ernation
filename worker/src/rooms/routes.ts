import { Hono } from 'hono';
import { pageAccess } from '../acl/acl';
import { sha256Hex } from '../auth/crypto';
import { fail } from '../auth/http';
import { bearerToken, hasCapability, requireUser, sessionToken } from '../auth/session';
import type { AppEnv } from '../env';
import { EPOCH_HEADER, IDENTITY_HEADER, identityHeader, roomWrite, type RoomIdentity } from './access';
import { isImportLocked } from '../import/lock';
import { room } from './page-room';

// The live editor's WebSocket (spec §9): GET /api/rooms/:id upgrades to the page's room after
// the same identity and page checks as REST, in two D1 calls (the identity, then one
// `pageAccess` batch). Nothing touches the room before every check passed. The room gets who
// the caller is in `x-ern-identity` and rechecks it while the socket stays open.

export const rooms = new Hono<AppEnv>();

/**
 * The upgrade as the room gets it: only the WebSocket handshake headers and the identity, and
 * no query string. Cookies and the token stay in the Worker; partyserver's control headers
 * (`x-partykit-props`, `x-partykit-room`) and its `_pk` connection id cannot be set by a client
 * (without `_pk` the library makes a random id, so one client cannot take another's).
 */
function forwarded(request: Request, identity: RoomIdentity): Request {
  const headers = new Headers();
  for (const [name, value] of request.headers) {
    if (name === 'upgrade' || name.startsWith('sec-websocket-')) headers.set(name, value);
  }
  headers.set(IDENTITY_HEADER, identityHeader(identity));
  const url = new URL(request.url);
  // Only a plain token passes: it is compared, never stored or echoed.
  const epoch = url.searchParams.get('epoch');
  if (epoch !== null && /^[0-9A-Za-z]{1,20}$/.test(epoch)) headers.set(EPOCH_HEADER, epoch);
  url.search = '';
  return new Request(url, { headers });
}

rooms.get('/:id', async (c) => {
  if (c.req.header('upgrade')?.toLowerCase() !== 'websocket') fail(426, 'websocket_required');
  // A page on another site can open a WebSocket with the victim's cookie (no CORS for sockets).
  const origin = c.req.header('origin');
  if (origin !== undefined && origin !== new URL(c.req.url).origin) fail(403, 'forbidden');
  const me = await requireUser(c);
  const pageId = c.req.param('id');
  const { access } = await pageAccess(c.env.DB, me, pageId);
  if (!access || access.level === 'none') fail(404, 'page_not_found');
  if (access.page.kind === 'database') fail(400, 'database_has_no_content');

  // requireUser accepted exactly one credential: the bearer token, else the session cookie.
  const token = me.via === 'token' ? bearerToken(c.req.header('authorization')) : sessionToken(c);
  if (token === null) fail(401, 'session_required');
  const identity: RoomIdentity = {
    uid: me.id,
    name: me.name,
    // A token without update_content reads the live page only (Plan 7 Task 1; also on every recheck, access.ts).
    write:
      (me.via !== 'token' || hasCapability(me, 'update_content')) &&
      roomWrite(access.level, access.page.trashed_at !== null, !!access.page.template || !!access.page.under_template, me.via === 'token' ? 'token' : 'session')
      // A page of the open import run is read-only (Plan 8 F6); the room's rechecks read it capped at view.
      && !isImportLocked(access.page),
    // Without read_comments the room sends this socket no comment threads (P7-R51).
    comments: me.via !== 'token' || hasCapability(me, 'read_comments'),
    credential: { kind: me.via === 'token' ? 'token' : 'session', hash: await sha256Hex(token) },
    checkedAt: Date.now(),
    // A token's socket writes as its connection: its body mentions use that connection's budget (P7-C1).
    ...(me.connection ? { via: me.connection.id } : {}),
  };
  const res = await (await room(c.env, pageId)).fetch(forwarded(c.req.raw, identity));
  if (res.status !== 101 || !res.webSocket) return res;
  // A session slid by requireUser re-sends its cookie (Hono's prepared headers are not on a raw Response).
  const out = new Headers();
  for (const cookie of c.res.headers.getSetCookie()) out.append('set-cookie', cookie);
  return new Response(null, { status: 101, webSocket: res.webSocket, headers: out });
});
