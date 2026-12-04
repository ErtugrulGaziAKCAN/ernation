import { EDITOR_SCHEMA_PARAM } from '@ernation/shared';
import { Hono } from 'hono';
import { pageAccess } from '../acl/acl';
import { sha256Hex } from '../auth/crypto';
import { fail } from '../auth/http';
import { bearerToken, requireUser, sessionToken } from '../auth/session';
import type { AppEnv } from '../env';
import { IDENTITY_HEADER, identityHeader, roomWrite, type RoomIdentity } from './access';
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
  url.search = '';
  return new Request(url, { headers });
}

/**
 * The editor schema version in the upgrade's query (`?schema=`, P6-R77), or null when absent or not
 * a plain number. The room refuses a version below its minimum with close 4426, which a current
 * bundle understands (it reloads). A bundle that sends none (Plan 5's, before the rule) is refused here,
 * before the upgrade: an accepted socket that the room then closes resets that bundle's backoff, and it
 * would reconnect every 100 ms; a refused upgrade backs it off to one try per 30 s.
 */
function editorSchemaOf(url: string): number | null {
  const v = new URL(url).searchParams.get(EDITOR_SCHEMA_PARAM);
  return v !== null && /^\d{1,6}$/.test(v) ? Number(v) : null;
}

rooms.get('/:id', async (c) => {
  if (c.req.header('upgrade')?.toLowerCase() !== 'websocket') fail(426, 'websocket_required');
  // A page on another site can open a WebSocket with the victim's cookie (no CORS for sockets).
  const origin = c.req.header('origin');
  if (origin !== undefined && origin !== new URL(c.req.url).origin) fail(403, 'forbidden');
  const schema = editorSchemaOf(c.req.url);
  if (schema === null) fail(426, 'client_update_required');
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
    write: roomWrite(access.level, access.page.trashed_at !== null, !!access.page.template || !!access.page.under_template, me.via === 'token' ? 'token' : 'session'),
    credential: { kind: me.via === 'token' ? 'token' : 'session', hash: await sha256Hex(token) },
    checkedAt: Date.now(),
    schema,
  };
  const res = await (await room(c.env, pageId)).fetch(forwarded(c.req.raw, identity));
  if (res.status !== 101 || !res.webSocket) return res;
  // A session slid by requireUser re-sends its cookie (Hono's prepared headers are not on a raw Response).
  const out = new Headers();
  for (const cookie of c.res.headers.getSetCookie()) out.append('set-cookie', cookie);
  return new Response(null, { status: 101, webSocket: res.webSocket, headers: out });
});
