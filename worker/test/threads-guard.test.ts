import { FRAGMENT, THREADS_MAP, threadToY, writeBlocks, type Block, type ThreadData } from '@ernation/shared';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { clearPending, threadsWriteRefused, updateVerdict } from '../src/rooms/threads-guard';
import { deletionUpdate, duplicateClientUpdate, forgedChildUpdate, gapUpdate } from './room-client';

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

  it('attack C: items at a clock gap with a deletion they "cover" are refused; let in, the deletion would hit the next thread and lock writers out', () => {
    const { room, client } = setup();
    const R = room.clientID;
    const forged = gapUpdate(Y.encodeStateAsUpdate(room), R);
    expect(threadsWriteRefused(room, forged)).toBe(true);
    // The same shape under an attacker's own client id would also leave pending state: refused.
    expect(threadsWriteRefused(room, gapUpdate(Y.encodeStateAsUpdate(room), 9_999_004))).toBe(true);

    // On a copy that applies it: the next thread write sits at the parked clocks, the next honest
    // update applies the parked deletion (a forged delete), and a writer who synced is locked out.
    const copy = new Y.Doc();
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(room));
    copy.clientID = R;
    Y.applyUpdate(copy, forged);
    expect(copy.store.pendingStructs).not.toBeNull();
    expect(copy.store.pendingDs).not.toBeNull();
    copy.transact(() => threadsOf(copy).set('t2', threadToY(thread('t2', ['c9']))), SERVER);
    const intact = JSON.stringify(threadsOf(copy).get('t2')!.toJSON());
    // A writer who syncs now gets the parked deletion in the state and sends it back: refused.
    const victim = new Y.Doc();
    Y.applyUpdate(victim, Y.encodeStateAsUpdate(copy));
    expect(threadsWriteRefused(copy, Y.encodeStateAsUpdate(victim))).toBe(true);
    const next = new Y.Doc();
    Y.applyUpdate(next, Y.encodeStateAsUpdate(room));
    Y.applyUpdate(copy, updateOf(next, () => (((next.getXmlFragment(FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlElement).get(0) as Y.XmlElement)
      .insert(0, [new Y.XmlText('dürüst')])));
    expect(JSON.stringify(threadsOf(copy).get('t2')?.toJSON() ?? null)).not.toBe(intact);

    // The room refused it: its thread write stays whole, honest incremental and full updates pass.
    room.transact(() => threadsOf(room).set('t2', threadToY(thread('t2', ['c9']))), SERVER);
    Y.applyUpdate(client, Y.encodeStateAsUpdate(room, Y.encodeStateVector(client)));
    const typing = updateOf(client, () => (((client.getXmlFragment(FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlElement).get(0) as Y.XmlElement)
      .insert(0, [new Y.XmlText('dürüst')]));
    expect(threadsWriteRefused(room, typing)).toBe(false);
    Y.applyUpdate(room, typing);
    expect(threadsWriteRefused(room, Y.encodeStateAsUpdate(client))).toBe(false);
    expect(JSON.stringify(threadsOf(room).get('t2')!.toJSON())).toBe(intact);
    expect([room.store.pendingStructs, room.store.pendingDs]).toEqual([null, null]);
  });

  it('variant D: the room\'s client listed twice is refused; let in, Yjs keeps one block and parks the rest (a forged delete, or a lock)', () => {
    for (const order of ['targets-last', 'filler-last'] as const) {
      const { room, client } = setup();
      const R = room.clientID;
      const forged = duplicateClientUpdate(Y.encodeStateAsUpdate(room), R, order);
      expect(threadsWriteRefused(room, forged), order).toBe(true);

      // On a copy that applies it, Yjs parks what the guard used to see as one gap-free run.
      const copy = new Y.Doc();
      Y.applyUpdate(copy, Y.encodeStateAsUpdate(room));
      copy.clientID = R;
      Y.applyUpdate(copy, forged);
      expect(copy.store.pendingDs, order).not.toBeNull();
      copy.transact(() => threadsOf(copy).set('t2', threadToY(thread('t2', ['c9']))), SERVER);
      const intact = JSON.stringify(threadsOf(copy).get('t2')!.toJSON());
      // A writer who syncs now carries the parked deletion back: refused (the lock).
      const victim = new Y.Doc();
      Y.applyUpdate(victim, Y.encodeStateAsUpdate(copy));
      expect(threadsWriteRefused(copy, Y.encodeStateAsUpdate(victim)), order).toBe(true);
      if (order === 'targets-last') {
        // The next honest update makes Yjs apply the parked deletion: the thread is wiped.
        const next = new Y.Doc();
        Y.applyUpdate(next, Y.encodeStateAsUpdate(room));
        Y.applyUpdate(copy, updateOf(next, () => (((next.getXmlFragment(FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlElement).get(0) as Y.XmlElement)
          .insert(0, [new Y.XmlText('dürüst')])));
        expect(JSON.stringify(threadsOf(copy).get('t2')?.toJSON() ?? null), order).not.toBe(intact);
      }

      // The room refused it: its next thread stays whole; honest incremental and full updates pass.
      room.transact(() => threadsOf(room).set('t2', threadToY(thread('t2', ['c9']))), SERVER);
      Y.applyUpdate(client, Y.encodeStateAsUpdate(room, Y.encodeStateVector(client)));
      const typing = updateOf(client, () => (((client.getXmlFragment(FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlElement).get(0) as Y.XmlElement)
        .insert(0, [new Y.XmlText('dürüst')]));
      expect(threadsWriteRefused(room, typing), order).toBe(false);
      Y.applyUpdate(room, typing);
      expect(threadsWriteRefused(room, Y.encodeStateAsUpdate(client)), order).toBe(false);
      expect(JSON.stringify(threadsOf(room).get('t2')!.toJSON()), order).toBe(intact);
      expect([room.store.pendingStructs, room.store.pendingDs], order).toEqual([null, null]);
    }
  });

  it('verdicts: a threads write and a repeated client close the socket; an update built on what the room lacks is only dropped', () => {
    const { room, client } = setup();
    const R = room.clientID;
    expect(updateVerdict(room, updateOf(client, () => threadsOf(client).set('t9', new Y.Map())))).toBe('threads');
    expect(updateVerdict(room, duplicateClientUpdate(Y.encodeStateAsUpdate(room), R, 'targets-last'))).toBe('forged');
    for (const dangling of [forgedChildUpdate(Y.encodeStateAsUpdate(room), R, 9_999_005), deletionUpdate(R, Y.getState(room.store, R), 3), gapUpdate(Y.encodeStateAsUpdate(room), R)]) {
      expect(updateVerdict(room, dangling)).toBe('dangling');
    }
    // An honest writer's keystroke on top of offline edits the room has not got yet.
    const offline = new Y.Doc();
    Y.applyUpdate(offline, Y.encodeStateAsUpdate(room));
    const text = (((offline.getXmlFragment(FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlElement).get(0) as Y.XmlElement).get(0) as Y.XmlText;
    offline.transact(() => text.insert(text.length, ' çevrimdışı'));
    const key = updateOf(offline, () => text.insert(text.length, '!'));
    expect(updateVerdict(room, key)).toBe('dangling');
    expect(updateVerdict(room, Y.encodeStateAsUpdate(offline, Y.encodeStateVector(room)))).toBe('ok');
  });

  it('a threads write that also carries a clock gap is still a threads write (4400), not only dropped', () => {
    const { room, client } = setup();
    const entry = updateOf(client, () => threadsOf(client).set('t9', threadToY(thread('t9', ['x']))));
    expect(updateVerdict(room, entry)).toBe('threads');
    const both = Y.mergeUpdates([gapUpdate(Y.encodeStateAsUpdate(room), room.clientID), entry]);
    expect(updateVerdict(room, both)).toBe('threads');
    // And the gap alone stays dangling.
    expect(updateVerdict(room, gapUpdate(Y.encodeStateAsUpdate(room), room.clientID))).toBe('dangling');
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

describe('honest editing never trips the guard (a seeded simulation)', () => {
  /** mulberry32: a small seeded PRNG, so a failure replays. */
  function prng(seed: number) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const textsIn = (doc: Y.Doc): Y.XmlText[] => {
    const out: Y.XmlText[] = [];
    const walk = (el: Y.XmlFragment | Y.XmlElement) => {
      for (const c of el.toArray()) {
        if (c instanceof Y.XmlText) out.push(c);
        else if (c instanceof Y.XmlElement) walk(c);
      }
    };
    walk(doc.getXmlFragment(FRAGMENT));
    return out;
  };

  for (const seed of [11, 2026]) {
    it(`seed ${seed}: concurrent typing, room thread writes, offline edits, reconnects and reloads under a new client id`, () => {
      const rnd = prng(seed);
      const pick = <T>(list: T[]): T => list[Math.floor(rnd() * list.length)]!;
      const room = new Y.Doc();
      writeBlocks(room, [para('Bir'), para('İki'), para('Üç')], 'replace', SERVER);
      type Client = { doc: Y.Doc; online: boolean; out: Uint8Array[]; in: Uint8Array[] };
      const clients: Client[] = [];
      let races = 0;
      const connect = (c: Client) => {
        // Sometimes a keystroke reaches the room before the client's sync step 2 (its offline edits):
        // never a threads refusal; when it builds on the offline edits it is dropped (the room asks for
        // a resync, which the sync step 2 below is), else applied.
        if (rnd() < 0.3) {
          const before = Y.encodeStateVector(c.doc);
          const t = pick(textsIn(c.doc));
          c.doc.transact(() => t.insert(t.length, 'k'), 'remote');
          const key = Y.encodeStateAsUpdate(c.doc, before);
          const verdict = updateVerdict(room, key);
          expect(['ok', 'dangling'], `seed ${seed}: a keystroke before sync step 2`).toContain(verdict);
          if (verdict === 'ok') Y.applyUpdate(room, key, c);
          expect([room.store.pendingStructs, room.store.pendingDs]).toEqual([null, null]);
          races++;
        }
        // Sync step 1/2 both ways: the room's diff to the client, the client's diff (step 2) to the room.
        Y.applyUpdate(c.doc, Y.encodeStateAsUpdate(room, Y.encodeStateVector(c.doc)), 'remote');
        const step2 = Y.encodeStateAsUpdate(c.doc, Y.encodeStateVector(room));
        expect(threadsWriteRefused(room, step2), `seed ${seed}: a sync step 2`).toBe(false);
        Y.applyUpdate(room, step2, c);
        expect([room.store.pendingStructs, room.store.pendingDs], `seed ${seed}: pending after a sync step 2`).toEqual([null, null]);
        c.online = true;
      };
      const listen = (c: Client) => c.doc.on('update', (u: Uint8Array, origin: unknown) => {
        if (origin !== 'remote' && c.online) c.out.push(u);
      });
      room.on('update', (u: Uint8Array, origin: unknown) => {
        for (const c of clients) if (c.online && origin !== c) c.in.push(u);
      });
      for (let i = 0; i < 4; i++) {
        const c: Client = { doc: new Y.Doc(), online: false, out: [], in: [] };
        listen(c);
        clients.push(c);
        connect(c);
      }
      let delivered = 0;
      let threads = 0;
      for (let step = 0; step < 1500; step++) {
        const r = rnd();
        const c = pick(clients);
        if (r < 0.35) {
          // Type, delete or format in one of the client's texts.
          const texts = textsIn(c.doc);
          const t = pick(texts);
          c.doc.transact(() => {
            const k = rnd();
            if (k < 0.6 || t.length < 2) t.insert(Math.floor(rnd() * (t.length + 1)), pick(['a', 'bc', 'ğü ', 'xyz']));
            else if (k < 0.85) {
              const at = Math.floor(rnd() * (t.length - 1));
              t.delete(at, 1 + Math.floor(rnd() * Math.min(3, t.length - at - 1)));
            }
            else t.format(0, Math.min(t.length, 1 + Math.floor(rnd() * 4)), { bold: rnd() < 0.5 ? {} : null });
          });
        } else if (r < 0.6) {
          // Deliver one queued update each way, in order per socket.
          const u = c.out.shift();
          if (u) {
            expect(threadsWriteRefused(room, u), `seed ${seed}, step ${step}: an update`).toBe(false);
            Y.applyUpdate(room, u, c);
            // The room's post-apply backstop would refuse the socket if anything were left pending.
            expect([room.store.pendingStructs, room.store.pendingDs], `seed ${seed}, step ${step}: pending`).toEqual([null, null]);
            delivered++;
          }
          const back = c.in.shift();
          if (back && c.online) Y.applyUpdate(c.doc, back, 'remote');
        } else if (r < 0.72) {
          // The room's own thread writes and comment marks (threadOp).
          room.transact(() => {
            const map = threadsOf(room);
            const ids = [...map.keys()];
            const k = rnd();
            if (k < 0.5 || ids.length === 0) map.set(`t${++threads}`, threadToY(thread(`t${threads}`, ['c1', 'c2'])));
            else if (k < 0.75) {
              const comments = map.get(pick(ids))!.get('comments') as Y.Array<unknown>;
              if (comments.length > 0) comments.delete(0, 1);
            }
            else map.delete(pick(ids));
            const t = pick(textsIn(room));
            if (t.length > 1) t.format(0, 1, { [`comment--${threads}`]: { orphan: false, threadId: `t${threads}` } });
          }, SERVER);
        } else if (r < 0.8 && c.online) {
          // Offline: what is queued is lost both ways; the client keeps editing locally.
          c.online = false;
          c.out = [];
          c.in = [];
        } else if (r < 0.88 && !c.online) {
          connect(c);
        } else if (r < 0.92 && !c.online) {
          // A reload while offline (y-indexeddb): a new doc with a new client id from the local state.
          const doc = new Y.Doc();
          Y.applyUpdate(doc, Y.encodeStateAsUpdate(c.doc), 'remote');
          c.doc.destroy();
          c.doc = doc;
          listen(c);
        }
      }
      // Everyone back online and caught up: all documents agree with the room.
      for (const c of clients) {
        if (!c.online) connect(c);
        for (const u of c.out.splice(0)) {
          expect(threadsWriteRefused(room, u)).toBe(false);
          Y.applyUpdate(room, u, c);
        }
      }
      for (const c of clients) {
        Y.applyUpdate(c.doc, Y.encodeStateAsUpdate(room, Y.encodeStateVector(c.doc)), 'remote');
        expect(c.doc.getXmlFragment(FRAGMENT).toJSON()).toBe(room.getXmlFragment(FRAGMENT).toJSON());
        expect(threadsOf(c.doc).toJSON()).toEqual(threadsOf(room).toJSON());
      }
      expect([room.store.pendingStructs, room.store.pendingDs]).toEqual([null, null]);
      expect(delivered).toBeGreaterThan(100);
      expect(races).toBeGreaterThan(5);
    });
  }
});
