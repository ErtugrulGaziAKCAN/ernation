import { FRAGMENT, THREADS_MAP, threadToY, writeBlocks, type Block, type ThreadData } from '@ernation/shared';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { clearPending, threadsWriteRefused } from '../src/rooms/threads-guard';
import { deletionUpdate, forgedChildUpdate } from './room-client';

// F2: the page room is the only writer of the `threads` map. A socket update that adds, changes
// or deletes anything under it is refused; body edits and repeats of what the room holds pass.

const SERVER = Symbol('server');
const at = new Date(1_765_000_000_000);
const thread = (id: string, comments: string[]): ThreadData => ({
  type: 'thread', id, createdAt: at, updatedAt: at, resolved: false, metadata: { anchor: 'page' },
  comments: comments.map((c) => ({
    type: 'comment' as const, id: c, userId: 'u1', createdAt: at, updatedAt: at, reactions: [],
    metadata: { author: { id: 'u1', name: 'Ana' } }, body: [{ type: 'paragraph', content: [{ type: 'text', text: c, styles: {} }] }],
  })),
});
const para = (text: string): Block => ({ id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [{ type: 'text', text, styles: {} }], children: [] });

/** A room document with a body and one thread of two comments, and a client synced from it. */
function setup() {
  const room = new Y.Doc();
  writeBlocks(room, [para('Gövde')], 'replace', SERVER);
  room.transact(() => room.getMap(THREADS_MAP).set('t1', threadToY(thread('t1', ['c1', 'c2']))), SERVER);
  const client = new Y.Doc();
  Y.applyUpdate(client, Y.encodeStateAsUpdate(room));
  return { room, client };
}

/** The update `change` makes on the client. */
function updateOf(client: Y.Doc, change: () => void): Uint8Array {
  const before = Y.encodeStateVector(client);
  client.transact(change);
  return Y.encodeStateAsUpdate(client, before);
}

const threadsOf = (d: Y.Doc) => d.getMap<Y.Map<unknown>>(THREADS_MAP);
const commentsOf = (d: Y.Doc, t = 't1') => threadsOf(d).get(t)!.get('comments') as Y.Array<Y.Map<unknown>>;

describe('threadsWriteRefused', () => {
  it('an update that adds a thread, edits a comment or deletes one is refused', () => {
    const { room, client } = setup();
    const add = updateOf(client, () => threadsOf(client).set('t2', threadToY(thread('t2', ['x']))));
    expect(threadsWriteRefused(room, add)).toBe(true);

    for (const change of [
      (c: Y.Doc) => commentsOf(c).get(0).set('body', [{ type: 'paragraph', content: [] }]), // edit a comment's body
      (c: Y.Doc) => commentsOf(c).get(0).set('metadata', { author: { id: 'u9', name: 'Sahte' } }), // forge its author
      (c: Y.Doc) => commentsOf(c).delete(1, 1), // delete a comment
      (c: Y.Doc) => threadsOf(c).delete('t1'), // delete the thread
      (c: Y.Doc) => threadsOf(c).get('t1')!.set('resolved', true), // resolve without D1
      (c: Y.Doc) => (commentsOf(c).get(0).get('reactionsByUser') as Y.Map<unknown>).set('u9-👍', new Y.Map()), // a reaction
    ]) {
      const s = setup();
      const u = updateOf(s.client, () => change(s.client));
      expect(threadsWriteRefused(s.room, u)).toBe(true);
      // Nothing was applied by the check.
      expect(threadsOf(s.room).get('t1')!.toJSON()).toEqual(threadsOf(setup().room).get('t1')!.toJSON());
    }
  });

  it('a body update passes; a sync update carrying threads the doc already holds passes', () => {
    const { room, client } = setup();
    const typing = updateOf(client, () => {
      const p = client.getXmlFragment(FRAGMENT).get(0) as Y.XmlElement;
      const text = ((p.get(0) as Y.XmlElement).get(0) as Y.XmlElement).get(0) as Y.XmlText;
      text.insert(5, ' yazıldı');
    });
    expect(threadsWriteRefused(room, typing)).toBe(false);
    Y.applyUpdate(room, typing);

    // The room deletes a comment and adds a thread (its own writes); a client that saw all of it
    // sends its whole state back (a sync step 2 after a reconnect): every item and every deletion
    // under `threads` is one the room holds.
    room.transact(() => {
      commentsOf(room).delete(0, 1);
      threadsOf(room).set('t3', threadToY(thread('t3', ['y'])));
    }, SERVER);
    const late = new Y.Doc();
    Y.applyUpdate(late, Y.encodeStateAsUpdate(room));
    updateOf(late, () => (((late.getXmlFragment(FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlElement).get(0) as Y.XmlElement)
      .insert(0, [new Y.XmlText('yeni')]));
    expect(threadsWriteRefused(room, Y.encodeStateAsUpdate(late))).toBe(false);
    expect(threadsWriteRefused(room, Y.encodeStateAsUpdate(client))).toBe(false);
  });

  it('a body update that types and deletes its own new text in one go passes', () => {
    const { room, client } = setup();
    const u = updateOf(client, () => {
      const text = (((client.getXmlFragment(FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlElement).get(0) as Y.XmlElement).get(0) as Y.XmlText;
      text.insert(0, 'geçici ');
      text.delete(0, 3);
    });
    expect(threadsWriteRefused(room, u)).toBe(false);
  });

  it('attack A: a key hung on the room\'s next thread item (an unknown parent) is refused; let in, it would land in the next thread', () => {
    const { room, client } = setup();
    const R = room.clientID;
    const forged = forgedChildUpdate(Y.encodeStateAsUpdate(room), R, 9_999_001);
    // Its parent is the room's next clock: neither held nor in the update.
    expect(threadsWriteRefused(room, forged)).toBe(true);

    // What the refusal prevents, on a copy of the room that applied it: Yjs parks it as pending, the
    // room's next thread is written at that id, and the forged key is live in the map.
    const copy = new Y.Doc();
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(room));
    copy.clientID = R; // after the state (Yjs renames a doc that receives its own client's items)
    Y.applyUpdate(copy, forged);
    expect(copy.store.pendingStructs).not.toBeNull();
    copy.transact(() => threadsOf(copy).set('t2', threadToY(thread('t2', ['x']))), SERVER);
    // Yjs retries what is pending when the next update arrives: an honest one is enough.
    const next = new Y.Doc();
    Y.applyUpdate(next, Y.encodeStateAsUpdate(room));
    Y.applyUpdate(copy, updateOf(next, () => (((next.getXmlFragment(FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlElement).get(0) as Y.XmlElement)
      .insert(0, [new Y.XmlText('herhangi')])));
    expect(threadsOf(copy).get('t2')!.get('evil')).toBe('forged');

    // The room itself: the same thread write, then an honest update; nothing forged anywhere.
    room.transact(() => threadsOf(room).set('t2', threadToY(thread('t2', ['x']))), SERVER);
    Y.applyUpdate(client, Y.encodeStateAsUpdate(room, Y.encodeStateVector(client)));
    const typing = updateOf(client, () => (((client.getXmlFragment(FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlElement).get(0) as Y.XmlElement)
      .insert(0, [new Y.XmlText('dürüst')]));
    expect(threadsWriteRefused(room, typing)).toBe(false);
    Y.applyUpdate(room, typing);
    expect(threadsOf(room).get('t2')!.has('evil')).toBe(false);
    expect(room.store.pendingStructs).toBeNull();
  });

  it('attack B: a deletion of the room\'s next items is refused; let in, it would lock every writer out', () => {
    const { room, client } = setup();
    const R = room.clientID;
    const S = Y.getState(room.store, R);
    const forged = deletionUpdate(R, S, 3);
    expect(threadsWriteRefused(room, forged)).toBe(true);
    // A deletion reaching past the room's state, even if it starts at held items, is refused too.
    expect(threadsWriteRefused(room, deletionUpdate(R, S - 1, 2))).toBe(true);

    // On a copy that applied it: after the room's next thread write, an honest client that synced
    // from that copy carries the deletion back, and the guard refuses every writer.
    const copy = new Y.Doc();
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(room));
    copy.clientID = R; // after the state (Yjs renames a doc that receives its own client's items)
    Y.applyUpdate(copy, forged);
    expect(copy.store.pendingDs).not.toBeNull();
    copy.transact(() => threadsOf(copy).set('t2', threadToY(thread('t2', ['x']))), SERVER);
    const victim = new Y.Doc();
    Y.applyUpdate(victim, Y.encodeStateAsUpdate(copy));
    expect(threadsWriteRefused(copy, Y.encodeStateAsUpdate(victim))).toBe(true);

    // The room refused it: the thread write and every honest writer's sync step 2 pass.
    room.transact(() => threadsOf(room).set('t2', threadToY(thread('t2', ['x']))), SERVER);
    const honest = new Y.Doc();
    Y.applyUpdate(honest, Y.encodeStateAsUpdate(room));
    updateOf(honest, () => (((honest.getXmlFragment(FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlElement).get(0) as Y.XmlElement)
      .insert(0, [new Y.XmlText('yazıyorum')]));
    expect(threadsWriteRefused(room, Y.encodeStateAsUpdate(honest))).toBe(false);
    expect(threadsWriteRefused(room, Y.encodeStateAsUpdate(client))).toBe(false);
    expect(threadsOf(room).has('t2')).toBe(true);
  });

  it('clearPending drops what a stored state left pending, so clients synced from it write again', () => {
    const { room, client } = setup();
    const R = room.clientID;
    // A stored state from before the guard: it carries a pending item and a pending deletion.
    const bad = new Y.Doc();
    Y.applyUpdate(bad, Y.encodeStateAsUpdate(room));
    bad.clientID = R;
    Y.applyUpdate(bad, forgedChildUpdate(Y.encodeStateAsUpdate(room), R, 9_999_002));
    Y.applyUpdate(bad, deletionUpdate(R, Y.getState(room.store, R), 3));
    const stored = Y.encodeStateAsUpdate(bad);
    const loaded = new Y.Doc();
    Y.applyUpdate(loaded, stored);
    loaded.clientID = R;
    expect(loaded.store.pendingStructs !== null || loaded.store.pendingDs !== null).toBe(true);
    expect(clearPending(loaded)).toBe(true);
    expect([loaded.store.pendingStructs, loaded.store.pendingDs]).toEqual([null, null]);
    expect(clearPending(loaded)).toBe(false);
    loaded.transact(() => threadsOf(loaded).set('t2', threadToY(thread('t2', ['x']))), SERVER);
    const writer = new Y.Doc();
    Y.applyUpdate(writer, Y.encodeStateAsUpdate(loaded));
    expect(threadsOf(writer).get('t2')!.has('evil')).toBe(false);
    expect(threadsWriteRefused(loaded, Y.encodeStateAsUpdate(writer))).toBe(false);
    expect(client).toBeDefined();
  });
});
