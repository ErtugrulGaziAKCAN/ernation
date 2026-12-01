import { UUID } from '../acl/acl';
import type { Env } from '../env';

// Live database notices (spec §9, Plan 4 Task 7). GET /api/databases/:id/live upgrades, after the
// Worker's access check, to a hibernating WebSocket of the Workspace DO tagged with the database
// id. The DO never reads what clients send; after a write or reconcile that moved a database it
// sends `{"t":"changed","db":"<id>","v":<version>}` to that tag, `{"t":"schema",…}` after a schema
// op, `{"t":"views","db":"<id>","v":<views_version>}` after a view write (Plan 5). Messages carry
// no data: the client re-queries with its own permissions, so there is no per-message access check
// (P4-R43). Each socket remembers when it was accepted; the DO's alarm
// closes it after DB_LIVE_MAX_MS (code 4000) and the client reconnects through the Worker.

/** The header that tells the DO which database a forwarded upgrade is for (set by the Worker only). */
export const LIVE_HEADER = 'x-ern-live';
/** Close code of a socket the DO ended because it reached DB_LIVE_MAX_MS. */
export const LIVE_EXPIRED = 4000;
export const DEFAULT_LIVE_MAX_MS = 3_600_000;

/** DB_LIVE_MAX_MS, or one hour when it is unset or not a positive number. */
export function liveMaxMs(env: Pick<Env, 'DB_LIVE_MAX_MS'>): number {
  const n = Number(env.DB_LIVE_MAX_MS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_LIVE_MAX_MS;
}

/**
 * The upgrade as the DO gets it (the pattern of rooms/routes.ts): only the WebSocket handshake
 * headers and the database id, no query string; cookies and tokens stay in the Worker.
 */
export function forwardedLive(request: Request, dbId: string): Request {
  const headers = new Headers();
  for (const [name, value] of request.headers) {
    if (name === 'upgrade' || name.startsWith('sec-websocket-')) headers.set(name, value);
  }
  headers.set(LIVE_HEADER, dbId);
  const url = new URL(request.url);
  url.search = '';
  return new Request(url, { headers });
}

type Attachment = { at: number };

/** When the DO accepted the socket (0 when the attachment is missing: such a socket expires at once). */
function acceptedAt(ws: WebSocket): number {
  const a = ws.deserializeAttachment() as Attachment | null;
  return a && typeof a.at === 'number' ? a.at : 0;
}

/** The DO's side of the upgrade: a hibernating socket tagged with the database id. */
export function acceptLive(state: DurableObjectState, request: Request, now: number): Response {
  const db = request.headers.get(LIVE_HEADER);
  if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket' || !db || !UUID.test(db)) return new Response(null, { status: 400 });
  const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
  state.acceptWebSocket(server, [db]);
  server.serializeAttachment({ at: now } satisfies Attachment);
  return new Response(null, { status: 101, webSocket: client });
}

/**
 * Tells the database's open sockets it changed (`changed`), its schema did (`schema`, with `sv`:
 * its schema_version, the base of the next schema edit, P4-R82) or one of its view sets did
 * (`views`, `v` = its views_version; a linked set's change sends the database's unchanged
 * views_version and never the link's id, Plan 5 F8: subscribers re-read the sets they show).
 */
export function notify(state: DurableObjectState, db: string, t: 'changed' | 'schema' | 'views', v: number, sv?: number): void {
  const message = JSON.stringify(sv === undefined ? { t, db, v } : { t, db, v, sv });
  for (const ws of state.getWebSockets(db)) {
    try {
      ws.send(message);
    } catch {
      // A socket closing meanwhile: its client reconnects and re-queries.
    }
  }
}

/** Closes every socket accepted `maxMs` ago or earlier (code 4000); returns how many. */
export function expireLive(state: DurableObjectState, now: number, maxMs: number): number {
  let closed = 0;
  for (const ws of state.getWebSockets()) {
    if (ws.readyState !== WebSocket.OPEN || acceptedAt(ws) + maxMs > now) continue;
    closed++;
    try {
      ws.close(LIVE_EXPIRED, 'expired');
    } catch {
      // Already closing.
    }
  }
  return closed;
}

/** When the next open socket reaches `maxMs`, or null when none is open (closing ones are done). */
export function nextExpiry(state: DurableObjectState, maxMs: number): number | null {
  let next: number | null = null;
  for (const ws of state.getWebSockets()) {
    if (ws.readyState !== WebSocket.OPEN) continue;
    const end = acceptedAt(ws) + maxMs;
    if (next === null || end < next) next = end;
  }
  return next;
}
