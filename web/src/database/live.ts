import type { LiveMessage } from './db-store';

// The live socket of a database (Plan 4 Task 7's GET /api/databases/:id/live): change notices
// with no data (`{"t":"changed"|"schema"|"views","db","v"}`), passed to the store with the socket's
// own open and close. The store decides when to read and when to reconnect (db-store.ts). Same
// host, so the CSP's connect-src 'self' covers it (spec §7).
//
// One socket per database however many views of it are on screen (Plan 5 F3, free plan: every
// upgrade is a Durable Object request): `liveFor` keeps a pool. Subscribers of one database share
// its socket and each gets its open, its close and every notice. A close ends every subscription
// (each store then reconnects with its own backoff); the first store to resubscribe opens the next
// socket and the others join it, so two stores' reconnects open one socket.

type Connect = (onMessage: (m: LiveMessage) => void) => () => void;

/** `connect` for createDbStore: opens the socket; the returned function closes it without a close notice. */
export function liveConnect(dbId: string): Connect {
  return (onMessage) => {
    const url = `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/api/databases/${encodeURIComponent(dbId)}/live`;
    let ours = false;
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      // Refused before it opened (a blocked address): the store retries with its backoff.
      setTimeout(() => !ours && onMessage({ t: 'close', code: 1006 }));
      return () => void (ours = true);
    }
    ws.onopen = () => onMessage({ t: 'open' });
    ws.onmessage = (e) => {
      let data: unknown;
      try {
        data = JSON.parse(typeof e.data === 'string' ? e.data : '');
      } catch {
        return;
      }
      const d = data as { t?: unknown; v?: unknown } | null;
      if (d?.t === 'changed' || d?.t === 'schema') onMessage({ t: d.t });
      // A view write: `v` is the database's views_version (F8); the store compares it with its own.
      else if (d?.t === 'views') onMessage(typeof d.v === 'number' ? { t: 'views', v: d.v } : { t: 'views' });
    };
    ws.onclose = (e) => {
      if (!ours) onMessage({ t: 'close', code: e.code });
    };
    return () => {
      ours = true;
      ws.onopen = ws.onmessage = ws.onclose = null;
      try {
        ws.close();
      } catch {
        // already closing
      }
    };
  };
}

type Entry = { subscribers: Set<(m: LiveMessage) => void>; open: boolean; close: () => void };
const pool = new Map<string, Entry>();
let opener: (dbId: string) => Connect = liveConnect;

/** Tests: the socket opener behind the pool (returns the previous one). */
export function setLiveOpener(next: (dbId: string) => Connect): (dbId: string) => Connect {
  const before = opener;
  opener = next;
  return before;
}

/**
 * Subscribes to database `dbId`'s live socket, opening it for the first subscriber; the returned
 * function unsubscribes (the last one closes the socket, without a close notice). A subscriber
 * joining an open socket gets its own `open` (on the next task), so it reads what changed before it
 * joined, as a store does when its own socket opens (M2).
 */
export function liveFor(dbId: string, onMessage: (m: LiveMessage) => void): () => void {
  let entry = pool.get(dbId);
  if (!entry) {
    const created: Entry = { subscribers: new Set(), open: false, close: () => undefined };
    pool.set(dbId, created);
    entry = created;
    created.close = opener(dbId)((m) => {
      if (pool.get(dbId) !== created) return;
      if (m.t === 'open') created.open = true;
      // A close ends this socket for everyone: each subscriber reconnects through liveFor again.
      if (m.t === 'close') pool.delete(dbId);
      for (const s of [...created.subscribers]) s(m);
    });
  } else if (entry.open) {
    const joined = entry;
    setTimeout(() => {
      if (pool.get(dbId) === joined && joined.subscribers.has(onMessage)) onMessage({ t: 'open' });
    });
  }
  const mine = entry;
  mine.subscribers.add(onMessage);
  return () => {
    if (!mine.subscribers.delete(onMessage) || mine.subscribers.size > 0 || pool.get(dbId) !== mine) return;
    pool.delete(dbId);
    mine.close();
  };
}
