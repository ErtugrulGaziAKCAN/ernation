import { FRAGMENT, THREADS_MAP, threadToY, writeBlocks, type Block, type ThreadData } from '@ernation/shared';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { threadsWriteRefused } from '../src/rooms/threads-guard';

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

  it('a thread item that waits for a missing parent is caught when the parent arrives', () => {
    const { room, client } = setup();
    // Two client updates: the second nests a value in a map the first creates under `threads`.
    const first = updateOf(client, () => threadsOf(client).set('t9', new Y.Map()));
    const second = updateOf(client, () => threadsOf(client).get('t9')!.set('id', 't9'));
    // The second alone cannot be placed (its parent is unknown): Yjs would keep it pending.
    expect(threadsWriteRefused(room, second)).toBe(false);
    Y.applyUpdate(room, second);
    expect(room.store.pendingStructs).not.toBeNull();
    // The first is refused, and so would be any update that let the pending item in.
    expect(threadsWriteRefused(room, first)).toBe(true);
    expect(threadsOf(room).has('t9')).toBe(false);
  });
});
