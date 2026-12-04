import { EDITOR_SCHEMA_PARAM, EDITOR_SCHEMA_VERSION, FRAGMENT, THREADS_MAP } from '@ernation/shared';
import { IndexeddbPersistence } from 'y-indexeddb';
import YProvider from 'y-partyserver/provider';
import * as Y from 'yjs';
import { reloadForUpdate } from './update-reload';

// A page's live room (spec §9, §14): the Yjs document, the y-partyserver provider on
// /api/rooms/<id> (the Worker checks the session or token there and the room the write
// right), the connection state the editor shows, and the room's own messages:
// `readonly` / `writable` (the write right changed; a frozen room is read-only until a version
// restore thaws it), `too_large` (the D1 copy stopped), `fits` (it is current again) and
// `meta` (cover, lock, view options or comment options changed). Close code 4403 (no access any more),
// 4404 (the page was deleted for good) and 4426 (the room needs a newer editor: the URL carries
// EDITOR_SCHEMA_VERSION, P6-R77; the tab reloads, update-reload.ts) are final: no reconnect loop.
// A refused threads write (4400) reconnects after 1 s, doubling to 30 s, until the room syncs again.
// Every other close reconnects with the provider's backoff; Yjs keeps the edits made meanwhile and
// merges them when the socket is back.
//
// Unsynced edits (F2): this browser's own updates count as unsynced until the room's state vector
// (asked with `sv?`, answered `sv`) holds them. A room opened with `persistAs` also keeps its
// document in IndexedDB (y-indexeddb), so edits made offline survive a closed tab or window and
// are sent the next time the room connects (live-rooms.ts decides when that copy is dropped).

export type RoomStatus = 'connecting' | 'synced' | 'reconnecting';
export type PageFont = 'default' | 'serif' | 'mono';
/**
 * `backlinks`: how the page shows them (Plan 6 Task 6, F39); `comments_top` / `comments_inline`: the
 * page's comment options (Plan 6 Task 5, F39). Each is absent from an older room's message.
 */
export type PageMeta = {
  cover: string | null; locked: boolean; font: PageFont; small_text: boolean; full_width: boolean; backlinks?: BacklinksMode;
  comments_top?: 'show' | 'off'; comments_inline?: 'margin' | 'minimal';
};
export type BacklinksMode = 'expanded' | 'popover' | 'off';
const BACKLINK_MODES: ReadonlySet<unknown> = new Set(['expanded', 'popover', 'off']);
const COMMENTS_TOP: ReadonlySet<unknown> = new Set(['show', 'off']);
const COMMENTS_INLINE: ReadonlySet<unknown> = new Set(['margin', 'minimal']);
export type RoomMessage =
  | { type: 'readonly'; full?: true }
  | { type: 'writable' | 'too_large' | 'fits' }
  | ({ type: 'meta' } & PageMeta)
  | { type: 'sv'; id: number; sv: Map<number, number> };
/** Why the room ended for good: the access was taken away, the page was deleted, or this editor is older than the room's schema. */
export type RoomEnd = 'no_access' | 'deleted' | 'update';

/** A value that React (useSyncExternalStore) and plain code can read and follow. */
export type Store<T> = { get(): T; subscribe(listener: () => void): () => void };

export function createStore<T>(initial: T): Store<T> & { set(next: T): void } {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set(next) {
      if (Object.is(next, value)) return;
      value = next;
      for (const l of [...listeners]) l();
    },
    subscribe(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
}

/** The provider events the status follows (lib0's Observable `on` / `off`) and its `disconnect`. */
export type ProviderEvents = {
  on(name: string, f: (...args: never[]) => void): void;
  off(name: string, f: (...args: never[]) => void): void;
  disconnect(): void;
};

const FINAL: Record<number, RoomEnd> = { 4403: 'no_access', 4404: 'deleted', 4426: 'update' };

/** The room URL's query: the editor schema version this bundle was built with (P6-R77). */
export const ROOM_PARAMS: Record<string, string> = { [EDITOR_SCHEMA_PARAM]: String(EDITOR_SCHEMA_VERSION) };

/** The wait before the next attempt after the `n`-th refused threads write (close 4400) in a row: 1 s, doubling, at most 30 s. */
export const REFUSED_FIRST_MS = 1000;
export const REFUSED_MAX_MS = 30_000;
export const refusedDelay = (n: number): number => Math.min(REFUSED_FIRST_MS * 2 ** Math.min(Math.max(n - 1, 0), 20), REFUSED_MAX_MS);

/** The provider fields `holdAfterRefusals` reads and wraps (y-partyserver's WebsocketProvider). */
export type Holdable = ProviderEvents & { shouldConnect: boolean; ws: unknown; _reconnectWS(): unknown };

/**
 * A room that refuses this document's threads items (close 4400: a device copy holds items a reset
 * room lacks, P6-R78) would refuse every attempt: the provider reconnects 100 ms after a socket that
 * opened, so its attempts are held back here, 1 s after the first refusal in a row, doubling to 30 s.
 * A sync (the room took the document) ends the backoff. The provider's own reconnect (`_reconnectWS`,
 * which its close handler calls) is wrapped; `stop` gives it back. `held`: an attempt is waiting.
 */
export function holdAfterRefusals(provider: Holdable): { held(): boolean; stop(): void } {
  const own = Object.hasOwn(provider, '_reconnectWS') ? provider._reconnectWS : null;
  const reconnect = provider._reconnectWS.bind(provider);
  let refusals = 0;
  let until = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const onClose = (e: { code?: number } | null) => {
    if (e?.code !== 4400) return;
    refusals++;
    until = Date.now() + refusedDelay(refusals);
  };
  const onSync = (synced: boolean) => {
    if (!synced) return;
    refusals = 0;
    until = 0;
  };
  provider._reconnectWS = () => {
    const wait = until - Date.now();
    if (wait <= 0) return reconnect();
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (provider.shouldConnect && provider.ws === null) void reconnect();
    }, wait);
  };
  provider.on('connection-close', onClose as never);
  provider.on('sync', onSync as never);
  return {
    held: () => timer !== null,
    stop() {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      provider.off('connection-close', onClose as never);
      provider.off('sync', onSync as never);
      if (own) provider._reconnectWS = own;
      else delete (provider as { _reconnectWS?: unknown })._reconnectWS;
    },
  };
}

/**
 * The connection state from the provider's events: `connecting` until the first sync, then
 * `synced`; any lost socket or failed attempt after that is `reconnecting` until the next sync
 * (a first attempt that fails is `reconnecting` too, never an endless `connecting`). A final
 * close code stops the provider and sets `ended`; the status then stays where it was.
 */
export function trackStatus(provider: ProviderEvents): {
  status: Store<RoomStatus>;
  ended: Store<RoomEnd | null>;
  /** The network is gone (the browser said offline): reconnecting now, before the socket's close arrives. */
  lost(): void;
  stop(): void;
} {
  const status = createStore<RoomStatus>('connecting');
  const ended = createStore<RoomEnd | null>(null);
  const onSync = (synced: boolean) => {
    if (ended.get()) return;
    if (synced) status.set('synced');
    else if (status.get() === 'synced') status.set('reconnecting');
  };
  const onStatus = (e: { status?: string }) => {
    if (!ended.get() && e?.status === 'disconnected') status.set('reconnecting');
  };
  const onClose = (e: { code?: number } | null) => {
    if (ended.get()) return;
    const end = typeof e?.code === 'number' ? FINAL[e.code] : undefined;
    if (end) {
      ended.set(end);
      provider.disconnect();
      return;
    }
    status.set('reconnecting');
  };
  provider.on('sync', onSync as never);
  provider.on('status', onStatus as never);
  provider.on('connection-close', onClose as never);
  return {
    status,
    ended,
    lost() {
      if (!ended.get()) status.set('reconnecting');
    },
    stop() {
      provider.off('sync', onSync as never);
      provider.off('status', onStatus as never);
      provider.off('connection-close', onClose as never);
    },
  };
}

const FONTS = new Set<string>(['default', 'serif', 'mono']);

/** A `__YPS:` custom message from the room, checked; anything else is null (and ignored). */
export function parseRoomMessage(text: string): RoomMessage | null {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const m = v as Record<string, unknown>;
  // `full`: the room refused this connection's update at its in-memory cap (F6).
  if (m.type === 'readonly') return m.full === true ? { type: 'readonly', full: true } : { type: 'readonly' };
  if (m.type === 'writable' || m.type === 'too_large' || m.type === 'fits') return { type: m.type };
  if (m.type === 'sv') {
    if (typeof m.id !== 'number' || typeof m.sv !== 'string') return null;
    try {
      return { type: 'sv', id: m.id, sv: Y.decodeStateVector(Uint8Array.from(atob(m.sv), (ch) => ch.charCodeAt(0))) };
    } catch {
      return null;
    }
  }
  if (m.type !== 'meta') return null;
  const { cover, locked, font, small_text, full_width } = m;
  if ((cover !== null && typeof cover !== 'string') || typeof locked !== 'boolean' || typeof font !== 'string' || !FONTS.has(font)) return null;
  if (typeof small_text !== 'boolean' || typeof full_width !== 'boolean') return null;
  const backlinks = BACKLINK_MODES.has(m.backlinks) ? { backlinks: m.backlinks as BacklinksMode } : {};
  const comments = {
    ...(COMMENTS_TOP.has(m.comments_top) ? { comments_top: m.comments_top as 'show' | 'off' } : {}),
    ...(COMMENTS_INLINE.has(m.comments_inline) ? { comments_inline: m.comments_inline as 'margin' | 'minimal' } : {}),
  };
  return { type: 'meta', cover, locked, font: font as PageFont, small_text, full_width, ...backlinks, ...comments };
}

export type Room = {
  doc: Y.Doc;
  provider: YProvider;
  fragment: Y.XmlFragment;
  /**
   * The page's comment threads (Plan 6 Task 4): BlockNote's thread store reads them; only the room
   * writes them (REST → `threadOp`), and it closes a socket that tries (4400).
   */
  threads: Y.Map<unknown>;
  status: Store<RoomStatus>;
  ended: Store<RoomEnd | null>;
  /** This browser's edits the room does not hold yet, which it can still take (not while it refuses them: read-only). */
  pending: Store<boolean>;
  /** Edits the room does not hold yet, deliverable or not. */
  unsynced: Store<boolean>;
  /** Resolves once the IndexedDB copy (if any) is in the document. */
  loaded: Promise<void>;
  /** Whether a copy on the device is worth keeping: edits not delivered that the room may still take (not ones it refused at its size cap). */
  keepsLocal(): boolean;
  /**
   * Reads the IndexedDB copy again into the document (P6-R75): updates another tab of this browser
   * wrote there since are not in this document. True when the document changed (it is then unsynced
   * like any edit); false without a copy. Rejects when the copy cannot be read.
   */
  rereadLocal(): Promise<boolean>;
  onCustom(cb: (msg: RoomMessage) => void): () => void;
  /** Ends the room and closes its IndexedDB copy (live-rooms.ts decides whether the copy is deleted). */
  destroy(): void;
};

/**
 * The updates a y-indexeddb copy holds under keys past `after` (its `updates` store, auto-increment
 * keys: a newer write, a merge of older ones included, always has a higher key), and the last key.
 */
export function readCopyUpdates(db: IDBDatabase, after: number | null): Promise<{ updates: Uint8Array[]; last: number | null }> {
  return new Promise((resolve, reject) => {
    const store = db.transaction('updates', 'readonly').objectStore('updates');
    const range = after === null ? undefined : IDBKeyRange.lowerBound(after, true);
    const values = store.getAll(range);
    const keys = store.getAllKeys(range);
    keys.onsuccess = () => {
      const k = keys.result as number[];
      resolve({ updates: values.result as Uint8Array[], last: k.length ? k[k.length - 1]! : after });
    };
    values.onerror = () => reject(values.error);
    keys.onerror = () => reject(keys.error);
  });
}

/** Whether state vector `server` holds every update of state vector `local`. */
export function covers(server: Map<number, number>, local: Map<number, number>): boolean {
  for (const [client, clock] of local) if ((server.get(client) ?? 0) < clock) return false;
  return true;
}

/** How long after the last own edit the room is asked whether it has it, and after a "not yet". */
export const ASK_AFTER_MS = 300;
export const ASK_AGAIN_MS = 3000;

/**
 * This browser's unsynced edits: every update of `doc` that did not come from the room
 * (`remoteOrigin`: typing, an undo, a copy loaded from IndexedDB) makes the document unsynced;
 * once the room is synced and the typing pauses, `ask(id)` sends the room `sv?` and `answer(id,
 * sv)` takes its state vector: when it holds everything this document had at the ask (and nothing
 * new came since), the document is synced again. A connection's messages are applied in order, so
 * the answer covers every update sent before the ask. `pause(true)` (the room refuses this
 * connection's updates: read-only) stops asking; `pending` is unsynced and not paused.
 */
export function trackUnsynced(
  doc: Y.Doc,
  opts: { remoteOrigin: unknown; status: Store<RoomStatus>; ask(id: number): void },
): { unsynced: Store<boolean>; pending: Store<boolean>; answer(id: number, sv: Map<number, number>): void; pause(on: boolean): void; stop(): void } {
  const unsynced = createStore(false);
  const pending = createStore(false);
  let paused = false;
  let seq = 0;
  let nextId = 0;
  let asked: { id: number; seq: number; sv: Map<number, number> } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const refresh = () => pending.set(unsynced.get() && !paused);
  const clear = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const schedule = (ms: number) => {
    clear();
    if (paused || !unsynced.get() || opts.status.get() !== 'synced') return;
    timer = setTimeout(() => {
      timer = null;
      if (paused || !unsynced.get() || opts.status.get() !== 'synced') return;
      asked = { id: ++nextId, seq, sv: Y.decodeStateVector(Y.encodeStateVector(doc)) };
      opts.ask(asked.id);
    }, ms);
  };
  const onUpdate = (_u: Uint8Array, origin: unknown) => {
    if (origin === opts.remoteOrigin) return;
    seq++;
    unsynced.set(true);
    refresh();
    schedule(ASK_AFTER_MS);
  };
  doc.on('update', onUpdate);
  const offStatus = opts.status.subscribe(() => {
    asked = null;
    if (opts.status.get() === 'synced') schedule(300);
    else clear();
  });
  return {
    unsynced,
    pending,
    answer(id, sv) {
      if (!asked || asked.id !== id) return;
      const at = asked;
      asked = null;
      if (!covers(sv, at.sv)) return schedule(ASK_AGAIN_MS);
      if (seq !== at.seq) return schedule(ASK_AFTER_MS);
      unsynced.set(false);
      refresh();
    },
    pause(on) {
      paused = on;
      refresh();
      if (on) clear();
      else schedule(300);
    },
    stop() {
      clear();
      doc.off('update', onUpdate);
      offStatus();
    },
  };
}

/** The provider fields `reconnectNow` reads and sets (y-partyserver's WebsocketProvider). */
export type Reconnectable = { ws: unknown; shouldConnect: boolean; wsconnected: boolean; wsUnsuccessfulReconnects: number; connect(): unknown };

/**
 * The network is back: the backoff starts over (it grows to 30 s while offline) and a provider
 * waiting for its next attempt connects now. One that is connected, mid-attempt (its attempt
 * reports soon) or stopped for good (4403, destroyed) is left alone.
 */
export function reconnectNow(provider: Reconnectable): void {
  if (!provider.shouldConnect || provider.wsconnected || provider.ws !== null) return;
  provider.wsUnsuccessfulReconnects = 0;
  void provider.connect();
}

/**
 * The room's WebSocket. When the network goes away, the browser can hold a dead socket "open"
 * and fire its close event only once the network is back (or later): `drop()` reports it
 * closed at once, so the provider starts its reconnect attempts, and anything the old socket
 * does afterwards is ignored (a late real close must not clear the provider's new socket).
 */
class RoomSocket extends WebSocket {
  #dropped = false;

  override addEventListener(type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions): void {
    if (!listener) return;
    const call = (e: Event) => {
      if (this.#dropped && !(e as Event & { forced?: boolean }).forced) return;
      if (typeof listener === 'function') listener.call(this, e);
      else listener.handleEvent(e);
    };
    super.addEventListener(type, call, options);
  }

  drop(): void {
    if (this.#dropped || this.readyState === WebSocket.CLOSED) return;
    this.#dropped = true;
    try {
      this.close();
    } catch {
      // closing already
    }
    const event = Object.assign(new CloseEvent('close', { code: 1006, reason: 'offline' }), { forced: true });
    this.dispatchEvent(event);
  }
}

/**
 * Runs `make` while `window` takes no `unload` listener: the provider registers one, which
 * Chrome no longer allows ("Permissions policy violation: unload is not allowed"; the event
 * is deprecated and breaks the back/forward cache). `pagehide` takes its place.
 */
function withoutUnloadListener<T>(make: () => T): T {
  const add = window.addEventListener;
  const own = Object.hasOwn(window, 'addEventListener');
  window.addEventListener = function (this: Window, type: string, ...rest: unknown[]) {
    if (type === 'unload') return;
    return (add as (...a: unknown[]) => void).call(this, type, ...rest);
  } as typeof window.addEventListener;
  try {
    return make();
  } finally {
    if (own) window.addEventListener = add;
    else delete (window as { addEventListener?: unknown }).addEventListener;
  }
}

/**
 * Opens the page's room: connects at once and keeps reconnecting until destroyed or ended.
 * `persistAs`: the IndexedDB database that keeps this document on the device (F2), opened once
 * `ready` resolves (live-rooms.ts holds the copy's lock first); what the device kept merges in and
 * goes up to the room like any edit.
 */
export function openRoom(pageId: string, opts: { persistAs?: string; ready?: Promise<unknown> } = {}): Room {
  const doc = new Y.Doc();
  let local: IndexeddbPersistence | null = null;
  let closed = false;
  /** The copy's last key read again (`rereadLocal`); null before the first full read. */
  let reread: number | null = null;
  const persistAs = opts.persistAs;
  const loaded =
    persistAs && typeof indexedDB !== 'undefined'
      ? (opts.ready ?? Promise.resolve()).then(() => {
          if (closed) return;
          local = new IndexeddbPersistence(persistAs, doc);
          return local.whenSynced.then(() => undefined);
        })
      : Promise.resolve();
  const provider = withoutUnloadListener(
    () =>
      new YProvider(location.host, pageId, doc, {
        prefix: '/api/rooms/' + pageId,
        protocol: location.protocol === 'https:' ? 'wss' : 'ws',
        // Only the server syncs: another tab of this browser may be read-only or locked.
        disableBc: true,
        WebSocketPolyfill: RoomSocket,
        // A refused upgrade (access gone while away, page deleted) cannot be told apart from a
        // network failure in the browser: attempts back off to one per 30 s, not 2.5 s, so a
        // forgotten tab does not spend the free plan's daily requests.
        maxBackoffTime: 30_000,
        params: ROOM_PARAMS,
      }),
  );
  // The provider's goodbye to the room (its presence leaves at once) on the page's way out.
  window.addEventListener('pagehide', provider._unloadHandler);
  const { status, ended, lost, stop } = trackStatus(provider as unknown as ProviderEvents);
  const refusals = holdAfterRefusals(provider as unknown as Holdable);
  // A newer editor is needed (4426): the tab reloads for the current bundle, at most once a minute.
  const offEnded = ended.subscribe(() => {
    if (ended.get() === 'update') reloadForUpdate();
  });
  const listeners = new Set<(msg: RoomMessage) => void>();
  let refusedFull = false;
  const tracker = trackUnsynced(doc, {
    remoteOrigin: provider,
    status,
    ask: (id) => provider.sendMessage(JSON.stringify({ type: 'sv?', id })),
  });
  const onMessage = (text: string) => {
    const msg = parseRoomMessage(text);
    if (!msg) return;
    if (msg.type === 'sv') return tracker.answer(msg.id, msg.sv);
    // The room drops this connection's updates while it is read-only: nothing to wait for. Refused
    // at its size cap, they could never be taken: the device's copy is not kept either (it would
    // be refused again, and the page read-only again, at every visit).
    if (msg.type === 'readonly') {
      tracker.pause(true);
      if (msg.full) refusedFull = true;
    }
    else if (msg.type === 'writable') tracker.pause(false);
    for (const l of [...listeners]) l(msg);
  };
  provider.on('custom-message', onMessage);
  // A socket the network dropped can stay "open" for a long time: going offline says so at
  // once and closes it (its close event can wait for the network), so edits stay in the local
  // document; the provider retries with its backoff and the next sync merges them.
  const onOffline = () => {
    lost();
    (provider.ws as RoomSocket | null)?.drop();
  };
  window.addEventListener('offline', onOffline);
  const onOnline = () => {
    if (!refusals.held()) reconnectNow(provider as unknown as Reconnectable);
  };
  window.addEventListener('online', onOnline);
  return {
    doc,
    provider,
    fragment: doc.getXmlFragment(FRAGMENT),
    threads: doc.getMap(THREADS_MAP),
    status,
    ended,
    pending: tracker.pending,
    unsynced: tracker.unsynced,
    loaded,
    keepsLocal: () => tracker.unsynced.get() && !refusedFull,
    async rereadLocal() {
      await loaded;
      const l = local as IndexeddbPersistence | null;
      const db = l?.db;
      if (closed || !l || !db) return false;
      const { updates, last } = await readCopyUpdates(db, reread);
      if (closed) return false;
      reread = last;
      let changed = false;
      const seen = () => void (changed = true);
      doc.on('update', seen);
      try {
        // As the copy's own load: its origin is the copy (y-indexeddb does not write it back; the
        // unsynced tracker counts it as this browser's edit). Updates the document holds change nothing.
        Y.transact(doc, () => updates.forEach((u) => Y.applyUpdate(doc, u)), l, false);
      } finally {
        doc.off('update', seen);
      }
      return changed;
    },
    onCustom(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    destroy() {
      closed = true;
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('pagehide', provider._unloadHandler);
      provider.off('custom-message', onMessage);
      tracker.stop();
      stop();
      refusals.stop();
      offEnded();
      listeners.clear();
      if (local) void (local as IndexeddbPersistence).destroy().catch(() => undefined);
      provider.destroy();
      doc.destroy();
    },
  };
}
