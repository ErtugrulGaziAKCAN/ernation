import type { LiveMessage } from './db-store';

// The live socket of a database (Plan 4 Task 7's GET /api/databases/:id/live): change notices
// with no data (`{"t":"changed"|"schema","db","v"}`), passed to the store with the socket's own
// open and close. The store decides when to read and when to reconnect (db-store.ts). Same host,
// so the CSP's connect-src 'self' covers it (spec §7).

/** `connect` for createDbStore: opens the socket; the returned function closes it without a close notice. */
export function liveConnect(dbId: string): (onMessage: (m: LiveMessage) => void) => () => void {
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
      const t = (data as { t?: unknown } | null)?.t;
      if (t === 'changed' || t === 'schema') onMessage({ t });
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
