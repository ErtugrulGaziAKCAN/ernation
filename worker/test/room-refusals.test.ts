import { SELF } from 'cloudflare:test';
import { EDITOR_SCHEMA_PARAM, EDITOR_SCHEMA_VERSION, holdAfterRefusals, type RefusalTimers } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import YProvider from 'y-partyserver/provider';
import * as Y from 'yjs';
import { bootstrapOwner, createTeamspace, insertPage, ORIGIN, type Who } from './helpers';
import { until } from './room-client';

// The 4400 backoff against a real room (P6-R79 B): the web editor's own provider (y-partyserver's
// YProvider) on a socket of the real Worker route and page room, holding a threads item the room
// lacks (a device copy from before a room reset, finding 3), so the room refuses every attempt. The
// room answers the client's sync step 1 (the provider is synced) before it reads the client's step 2
// and closes with 4400: that sync reply must not end the backoff, which doubles to 30 s.

let owner: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@ret.test');
  ts = await createTeamspace(owner, 'Ret alanı', 'open');
});

type Listener = (e: unknown) => void;

/** A browser WebSocket over a SELF.fetch upgrade, with `cookie`: what YProvider's WebSocketPolyfill takes. */
function socketClass(cookie: string) {
  return class SelfSocket {
    binaryType = 'arraybuffer';
    readyState = 0;
    #ws: WebSocket | null = null;
    #on = new Map<string, Set<Listener>>();
    constructor(url: string) {
      const http = url.replace(/^ws/, 'http');
      void SELF.fetch(http, { headers: { upgrade: 'websocket', cookie } }).then((res) => {
        const ws = res.webSocket;
        if (res.status !== 101 || !ws) {
          this.readyState = 3;
          this.#emit('error', {});
          this.#emit('close', { code: 1006, reason: '' });
          return;
        }
        (ws as unknown as { binaryType: string }).binaryType = 'arraybuffer'; // binary frames would otherwise arrive as Blobs
        ws.accept();
        this.#ws = ws;
        this.readyState = 1;
        ws.addEventListener('message', (e) => this.#emit('message', { data: e.data }));
        ws.addEventListener('close', (e) => {
          this.readyState = 3;
          this.#emit('close', { code: e.code, reason: e.reason });
        });
        this.#emit('open', {});
      });
    }
    addEventListener(type: string, f: Listener) {
      if (!this.#on.has(type)) this.#on.set(type, new Set());
      this.#on.get(type)!.add(f);
    }
    removeEventListener(type: string, f: Listener) {
      this.#on.get(type)?.delete(f);
    }
    send(data: Uint8Array | string) {
      try {
        this.#ws?.send(data);
      } catch {
        // closing
      }
    }
    close() {
      try {
        this.#ws?.close(1000, 'bye');
      } catch {
        // closed
      }
    }
    #emit(type: string, e: unknown) {
      for (const f of [...(this.#on.get(type) ?? [])]) f(e);
    }
  };
}

describe('4400 reconnects against a real room (P6-R79 B)', () => {
  it('a client the room keeps refusing backs off 1 s, 2 s … 30 s although the room syncs it before every 4400', async () => {
    const page = await insertPage({ title: 'Reddedilen kopya', createdBy: owner.id, teamspace: ts });
    const doc = new Y.Doc();
    // A threads item the room never wrote: the room refuses this document's step 2 (4400).
    doc.getMap('threads').set('yerel', 'kopyadan');
    const provider = new YProvider(new URL(ORIGIN).host, page, doc, {
      prefix: `/api/rooms/${page}`,
      protocol: 'wss',
      disableBc: true,
      WebSocketPolyfill: socketClass(owner.cookie) as never,
      params: { [EDITOR_SCHEMA_PARAM]: String(EDITOR_SCHEMA_VERSION) },
      maxBackoffTime: 30_000,
    });
    const events: string[] = [];
    provider.on('sync', (s: boolean) => s && events.push('sync'));
    provider.on('connection-close', (e: { code?: number } | null) => events.push(`close ${e?.code}`));
    // The waits it asks for are recorded and run at once (a real 1+2+…+30 s would take 2 minutes);
    // the "stable for 10 s" timer runs on the real clock (a refused socket never lives that long).
    const waits: number[] = [];
    const timers: RefusalTimers = {
      set: (fn, ms, kind) => (kind === 'reconnect' ? (waits.push(ms), setTimeout(fn, 0)) : setTimeout(fn, ms)),
      clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    };
    const hold = holdAfterRefusals(provider as never, timers);
    try {
      await until(() => waits.length >= 7, 20_000, 'seven refused attempts');
      expect(waits.slice(0, 7)).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
      // Every attempt was refused with 4400, and the room's sync reply came before the close.
      const closes = events.filter((x) => x.startsWith('close'));
      expect(new Set(closes)).toEqual(new Set(['close 4400']));
      const firstClose = events.indexOf('close 4400');
      expect(events.indexOf('sync')).toBeGreaterThanOrEqual(0);
      expect(events.indexOf('sync')).toBeLessThan(firstClose);
    } finally {
      hold.stop();
      provider.destroy();
      doc.destroy();
    }
  }, 30_000);
});
