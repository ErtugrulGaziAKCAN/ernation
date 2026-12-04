import { SELF } from 'cloudflare:test';
import { EDITOR_SCHEMA_PARAM, EDITOR_SCHEMA_VERSION, FRAGMENT } from '@ernation/shared';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import { ORIGIN } from './helpers';

// A minimal y-protocols client of a page room, over the WebSocket of a SELF.fetch upgrade:
// what the web editor's YProvider does (sync step 1/2, updates, awareness, `__YPS:` custom
// messages), without reconnects.

const MESSAGE_SYNC = 0;
const MESSAGE_AWARENESS = 1;
const CUSTOM = '__YPS:';
/** Transaction origin of updates that came from the room (not sent back). */
const REMOTE = Symbol('remote');

/** `schema`: the editor schema version sent in the query (default: the current one; null: none, as Plan 5's bundle). */
export type Credential = { cookie?: string; token?: string; origin?: string; query?: string; headers?: Record<string, string>; schema?: number | null };

export type RoomClient = {
  doc: Y.Doc;
  awareness: awarenessProtocol.Awareness;
  ws: WebSocket;
  /** Parsed `__YPS:` messages from the room, in arrival order. */
  custom: { type: string }[];
  /** Every frame in arrival order: `custom:<type>`, `sync`, `awareness`. */
  frames: string[];
  /** The close code and reason once the room closed the socket. */
  closed: { code: number; reason: string } | null;
  /** Resolves once the room answered this client's sync step 1. */
  synced: Promise<void>;
  /** Sends this client's awareness state (any message triggers the room's access recheck). */
  sendAwareness(state?: Record<string, unknown>): void;
  /**
   * Sends an awareness message and waits for the room's echo of it: every message this client
   * sent before has then been handled (a connection's messages are applied in order).
   */
  roundTrip(): Promise<void>;
  /** Sends raw bytes (a forged message). */
  sendRaw(m: Uint8Array): void;
  close(): void;
};

/** The upgrade request for page `pageId`'s room. */
export function roomRequest(pageId: string, cred: Credential = {}, upgrade = true): Promise<Response> {
  const headers: Record<string, string> = { ...cred.headers };
  if (upgrade) headers.upgrade = 'websocket';
  if (cred.cookie) headers.cookie = cred.cookie;
  if (cred.token) headers.authorization = `Bearer ${cred.token}`;
  if (cred.origin) headers.origin = cred.origin;
  const query = new URLSearchParams(cred.query ?? '');
  if (cred.schema !== null) query.set(EDITOR_SCHEMA_PARAM, String(cred.schema ?? EDITOR_SCHEMA_VERSION));
  const search = query.toString();
  return SELF.fetch(`${ORIGIN}/api/rooms/${pageId}${search ? `?${search}` : ''}`, { headers });
}

/** Connects to the room of `pageId` and starts the sync; fails unless the upgrade succeeds. */
export async function connectRoom(pageId: string, cred: Credential, doc?: Y.Doc): Promise<RoomClient> {
  const res = await roomRequest(pageId, cred);
  if (res.status !== 101 || !res.webSocket) throw new Error(`upgrade failed: ${res.status} ${await res.text()}`);
  return attach(res.webSocket, doc);
}

/** A client over an upgrade response's WebSocket (accepted here), on `doc` (a reconnect keeps its document, as a provider does). */
export function attach(ws: WebSocket, doc: Y.Doc = new Y.Doc()): RoomClient {
  ws.binaryType = 'arraybuffer'; // binary frames would otherwise arrive as Blobs
  ws.accept();
  const awareness = new awarenessProtocol.Awareness(doc);
  let resolveSynced!: () => void;
  /** The highest clock of this client's own awareness state the room echoed back. */
  let echoed = -1;
  const client: RoomClient = {
    doc,
    awareness,
    ws,
    custom: [],
    frames: [],
    closed: null,
    synced: new Promise<void>((r) => (resolveSynced = r)),
    sendAwareness(state = { user: { name: 'Deneme' } }) {
      awareness.setLocalState(state);
      const e = encoding.createEncoder();
      encoding.writeVarUint(e, MESSAGE_AWARENESS);
      encoding.writeVarUint8Array(e, awarenessProtocol.encodeAwarenessUpdate(awareness, [doc.clientID]));
      send(encoding.toUint8Array(e));
    },
    async roundTrip() {
      client.sendAwareness({ ...(awareness.getLocalState() ?? {}), tick: Math.random() });
      const clock = awareness.meta.get(doc.clientID)!.clock;
      await until(() => echoed >= clock || client.closed !== null, 3000, 'the awareness echo');
    },
    sendRaw(m) {
      send(m);
    },
    close() {
      try {
        ws.close(1000, 'bye');
      } catch {
        // already closed
      }
    },
  };
  const send = (m: Uint8Array) => {
    try {
      ws.send(m);
    } catch {
      // the room closed the socket; its close event is on the way
    }
  };

  ws.addEventListener('message', (event) => {
    const data = event.data;
    if (typeof data === 'string') {
      if (data.startsWith(CUSTOM)) {
        const m = JSON.parse(data.slice(CUSTOM.length)) as { type: string };
        client.custom.push(m);
        client.frames.push(`custom:${m.type}`);
      }
      return;
    }
    const decoder = decoding.createDecoder(new Uint8Array(data as ArrayBuffer));
    const kind = decoding.readVarUint(decoder);
    client.frames.push(kind === MESSAGE_SYNC ? 'sync' : 'awareness');
    if (kind === MESSAGE_SYNC) {
      const e = encoding.createEncoder();
      encoding.writeVarUint(e, MESSAGE_SYNC);
      const type = syncProtocol.readSyncMessage(decoder, e, doc, REMOTE);
      if (type === syncProtocol.messageYjsSyncStep2) resolveSynced();
      if (encoding.length(e) > 1) send(encoding.toUint8Array(e));
    } else if (kind === MESSAGE_AWARENESS) {
      const update = decoding.readVarUint8Array(decoder);
      for (const entry of readAwareness(update)) if (entry.clientID === doc.clientID) echoed = Math.max(echoed, entry.clock);
      awarenessProtocol.applyAwarenessUpdate(awareness, update, REMOTE);
    }
  });
  ws.addEventListener('close', (event) => {
    client.closed = { code: event.code, reason: event.reason };
  });
  doc.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin === REMOTE) return;
    const e = encoding.createEncoder();
    encoding.writeVarUint(e, MESSAGE_SYNC);
    syncProtocol.writeUpdate(e, update);
    send(encoding.toUint8Array(e));
  });

  // The provider's opening move: our state vector, so the room answers with what we lack.
  const e = encoding.createEncoder();
  encoding.writeVarUint(e, MESSAGE_SYNC);
  syncProtocol.writeSyncStep1(e, doc);
  send(encoding.toUint8Array(e));
  return client;
}

export type AwarenessEntry = { clientID: number; clock: number; state: unknown };

/** The entries of an awareness update (y-protocols: count, then clientID, clock, JSON state). */
export function readAwareness(update: Uint8Array): AwarenessEntry[] {
  const d = decoding.createDecoder(update);
  const out: AwarenessEntry[] = [];
  for (let n = decoding.readVarUint(d); n > 0; n--) {
    out.push({ clientID: decoding.readVarUint(d), clock: decoding.readVarUint(d), state: JSON.parse(decoding.readVarString(d)) });
  }
  return out;
}

/** A whole awareness message (messageAwareness 1) carrying `entries` as written. */
export function awarenessMessage(entries: AwarenessEntry[]): Uint8Array {
  const u = encoding.createEncoder();
  encoding.writeVarUint(u, entries.length);
  for (const x of entries) {
    encoding.writeVarUint(u, x.clientID);
    encoding.writeVarUint(u, x.clock);
    encoding.writeVarString(u, JSON.stringify(x.state));
  }
  const e = encoding.createEncoder();
  encoding.writeVarUint(e, MESSAGE_AWARENESS);
  encoding.writeVarUint8Array(e, encoding.toUint8Array(u));
  return encoding.toUint8Array(e);
}

/** Waits until `check` holds (polled every 10 ms), failing after `ms`. */
export async function until(check: () => boolean | Promise<boolean>, ms = 3000, what = 'condition'): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** A sync update message (y-protocols: messageSync, messageYjsUpdate) carrying `update`. */
export function updateMessage(update: Uint8Array): Uint8Array {
  const e = encoding.createEncoder();
  encoding.writeVarUint(e, MESSAGE_SYNC);
  syncProtocol.writeUpdate(e, update);
  return encoding.toUint8Array(e);
}

/**
 * Attack A of the threads guard review (F2): an update of client `attacker` whose only item is
 * the key `key` of a map item that does not exist yet — the item the room (client `roomClient`,
 * whose document state is `roomState`) will write next under `threads`. Applied as pending, it
 * would land in the room's next thread.
 */
export function forgedChildUpdate(roomState: Uint8Array, roomClient: number, attacker: number, key = 'evil'): Uint8Array {
  const fake = new Y.Doc();
  Y.applyUpdate(fake, roomState);
  fake.clientID = roomClient; // after the state: Yjs renames a doc that receives its own client's items
  fake.getMap('threads').set('gelecek', new Y.Map()); // at the room's next clock
  fake.clientID = attacker;
  const before = Y.encodeStateVector(fake);
  (fake.getMap('threads').get('gelecek') as Y.Map<unknown>).set(key, 'forged');
  const update = Y.encodeStateAsUpdate(fake, before);
  fake.destroy();
  return update;
}

/** Attack B: an update with no items and one deletion, of `client`'s clocks [clock, clock + len). */
export function deletionUpdate(client: number, clock: number, len: number): Uint8Array {
  const e = encoding.createEncoder();
  encoding.writeVarUint(e, 0); // no structs
  encoding.writeVarUint(e, 1); // one client in the delete set
  encoding.writeVarUint(e, client);
  encoding.writeVarUint(e, 1); // one range
  encoding.writeVarUint(e, clock);
  encoding.writeVarUint(e, len);
  return encoding.toUint8Array(e);
}

/**
 * Attack C of the threads guard re-review: three body items of client `client` at a clock gap
 * (its clock `from` is skipped), deleted in the same update, so the update's delete set "covers"
 * them. With `client` = the room's own client and `from` = the room's next clock, Yjs would park the
 * items and the deletion as pending, and the deletion would land on what the room writes next (a
 * thread). `roomState` is the room's document state.
 */
export function gapUpdate(roomState: Uint8Array, client: number, fragment = FRAGMENT): Uint8Array {
  const fake = new Y.Doc();
  Y.applyUpdate(fake, roomState);
  fake.clientID = client;
  const texts: Y.XmlText[] = [];
  const walk = (el: Y.XmlFragment | Y.XmlElement) => {
    for (const c of el.toArray()) {
      if (c instanceof Y.XmlText) texts.push(c);
      else if (c instanceof Y.XmlElement) walk(c);
    }
  };
  walk(fake.getXmlFragment(fragment));
  const text = texts[0]!;
  fake.transact(() => text.insert(text.length, '.')); // the skipped clock (not sent)
  const before = Y.encodeStateVector(fake);
  fake.transact(() => {
    text.insert(1, 'abc'); // next to a held letter: its root resolves to the body
    text.delete(1, 3);
  });
  const update = Y.encodeStateAsUpdate(fake, before);
  fake.destroy();
  return update;
}

/**
 * Variant D of the threads guard re-review: the room's client listed twice in one V1 update. One
 * block is a filler at the room's next clock S, the other three body items at S+1..S+3 (next to a
 * held letter); the delete set removes S+1..S+3. Yjs keeps only the last block of a client, so
 * `order: 'targets-last'` parks the targets and the deletion (the deletion then wipes the room's
 * next thread: a forged delete) and `'filler-last'` parks the deletion alone (every writer who
 * syncs carries it back: the lock).
 */
export function duplicateClientUpdate(roomState: Uint8Array, roomClient: number, order: 'targets-last' | 'filler-last'): Uint8Array {
  const fake = new Y.Doc();
  Y.applyUpdate(fake, roomState);
  fake.clientID = roomClient;
  const texts: Y.XmlText[] = [];
  const walk = (el: Y.XmlFragment | Y.XmlElement) => {
    for (const c of el.toArray()) {
      if (c instanceof Y.XmlText) texts.push(c);
      else if (c instanceof Y.XmlElement) walk(c);
    }
  };
  walk(fake.getXmlFragment(FRAGMENT));
  const text = texts[0]!;
  /** The struct block of one client (an update of one client, without its client count and delete set). */
  const blockOf = (change: () => void) => {
    const before = Y.encodeStateVector(fake);
    fake.transact(change);
    const update = Y.encodeStateAsUpdate(fake, before);
    const ds = Y.encodeStateAsUpdate(fake, Y.encodeStateVector(fake)).slice(1); // [0 clients][delete set]
    return { block: update.slice(1, update.length - ds.length), ds };
  };
  const filler = blockOf(() => text.insert(text.length, '.'));
  const targets = blockOf(() => {
    text.insert(1, 'abc');
    text.delete(1, 3);
  });
  fake.destroy();
  const blocks = order === 'targets-last' ? [filler.block, targets.block] : [targets.block, filler.block];
  const out = new Uint8Array(1 + blocks[0]!.length + blocks[1]!.length + targets.ds.length);
  out[0] = 2; // two client blocks (both the room's)
  out.set(blocks[0]!, 1);
  out.set(blocks[1]!, 1 + blocks[0]!.length);
  out.set(targets.ds, 1 + blocks[0]!.length + blocks[1]!.length);
  return out;
}

/** A sync step 2 message (y-protocols: messageSync, messageYjsSyncStep2) carrying `update`. */
export function syncStep2Message(update: Uint8Array): Uint8Array {
  const e = encoding.createEncoder();
  encoding.writeVarUint(e, MESSAGE_SYNC);
  encoding.writeVarUint(e, syncProtocol.messageYjsSyncStep2);
  encoding.writeVarUint8Array(e, update);
  return encoding.toUint8Array(e);
}
