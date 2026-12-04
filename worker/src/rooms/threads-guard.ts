import { THREADS_MAP } from '@ernation/shared';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import * as Y from 'yjs';

// The page room is the only writer of the `threads` map (F2): comment threads change through
// REST → PageRoom.threadOp, which writes D1 first. A socket update that would add, change or
// delete anything under that root is refused before it is applied. So is any update Yjs could not
// apply at once: an item whose parent or neighbour the room does not hold (Yjs would park it as
// pending, and it would land under whatever the room writes at that id later, a thread included)
// and a deletion of items the room does not hold (parked the same way, it would reach the room's
// next items and travel to every client in the room's state). An honest client on its one ordered
// socket never sends either: it only builds on what it got from the room and on its own updates.

type Struct = Y.Item | Y.GC | Y.Skip;

/** Where a new item sits: the name of its root type, GONE when Yjs drops it (a GC'd parent or neighbour), UNKNOWN when the room cannot tell. */
const GONE = Symbol('gone');
const UNKNOWN = Symbol('unknown');
/** Inside a reference the writer cannot see (P5b-R43): `updateVerdict`'s `hidden`. */
const HIDDEN = Symbol('hidden');
type Root = string | typeof GONE | typeof UNKNOWN | typeof HIDDEN;

/**
 * True when `update` (a Yjs v1 update from a writer's socket) must not be applied:
 * - a new item under the `threads` root, or one whose root cannot be resolved from the room's
 *   document or the update itself (its parent is a root name, a parent item, or for a map entry
 *   or list item the neighbour it was inserted next to, `origin` / `rightOrigin`, which shares
 *   its parent);
 * - a client listed in two blocks (Yjs keeps only the last one), or structs of a client that do
 *   not continue from the clock the room holds without a gap (Yjs would park them as pending);
 * - a deletion of an item under `threads` that is not deleted yet, or of clocks past the room's
 *   state that the update's gap-free run of that client does not bring.
 * Items and deletions the room already holds pass (a sync step 2 after a reconnect repeats them).
 */
export function threadsWriteRefused(doc: Y.Doc, update: Uint8Array): boolean {
  return updateVerdict(doc, update) !== 'ok';
}

/**
 * Why a writer's update may not be applied, or `ok`:
 * - `threads`: it writes under `threads` (new items there, or deletes live ones): the socket is refused;
 * - `forged`: a client listed in two blocks (no honest encoder writes one): the socket is refused;
 * - `dangling`: it builds on items or clocks the room does not hold (unknown parent or neighbour, a
 *   clock gap, a deletion past the room's state). An honest client sends this when it typed right
 *   after a reconnect, before its sync step 2 (its offline edits) arrived: the update is dropped and
 *   the client asked to sync again, which brings the missing items and the dropped update together.
 */
export type UpdateVerdict = 'ok' | 'threads' | 'hidden' | 'forged' | 'dangling';

/**
 * `hidden` (a writer who cannot see some pages the body names, rooms/ref-mask.ts): an update that
 * sets a secret attribute of such a reference (a new value next to a held one, `item`, or a first
 * one on its element, `slot`) or deletes a live one is `hidden` (refused as a threads write is): it
 * would change a reference its writer never saw. Its client holds those attributes as deleted
 * entries, so an honest editor never writes them; deleting the whole block stays allowed.
 */
export function updateVerdict(
  doc: Y.Doc,
  update: Uint8Array,
  hidden?: { item: (held: Y.Item) => boolean; slot: (held: Y.Item, key: string) => boolean },
): UpdateVerdict {
  const store = doc.store;
  const { structs, ds } = Y.decodeUpdate(update);
  const threads = doc.share.get(THREADS_MAP);

  // Per client, the update's structs must continue from the clock the room holds, with no gap
  // (Yjs would park anything past a gap as pending, and whatever the room later writes at the
  // missing clocks would complete it). `runEnd`: where that gap-free run ends.
  // A V1 update starts with its number of client blocks. Yjs keeps only the last block of a client
  // listed twice and would park the rest, while the structs read here merge both: a block count
  // other than the number of clients the structs name is refused (no honest encoder repeats a client).
  const byClient = new Map<number, Struct[]>();
  for (const s of structs as Struct[]) {
    let list = byClient.get(s.id.client);
    if (!list) byClient.set(s.id.client, (list = []));
    list.push(s);
  }
  if (decoding.readVarUint(decoding.createDecoder(update)) !== byClient.size) return 'forged';
  const runEnd = new Map<number, number>();
  const fresh = new Map<number, Y.Item[]>();
  /** Built on what the room does not hold: a gap, an unknown root, a deletion past the state. Checks go on, so a threads write still wins. */
  let dangling = false;
  for (const [client, list] of byClient) {
    list.sort((a, b) => a.id.clock - b.id.clock);
    let at = Y.getState(store, client);
    let gapped = false;
    for (const s of list) {
      const end = s.id.clock + s.length;
      if (end <= at) continue; // held already (or a skip over held clocks)
      if (s instanceof Y.Skip || s.id.clock > at) gapped = true; // a gap: the run ends at `at`
      if (gapped) dangling = true;
      else at = end;
      if (s instanceof Y.Item) {
        let items = fresh.get(client);
        if (!items) fresh.set(client, (items = []));
        items.push(s);
      }
    }
    runEnd.set(client, at);
  }

  /** The new item holding `id` (binary search over its client's new items), or null. */
  const findFresh = (id: Y.ID): Y.Item | null => {
    const list = fresh.get(id.client);
    if (!list) return null;
    let lo = 0;
    let hi = list.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const s = list[mid]!;
      if (id.clock < s.id.clock) hi = mid - 1;
      else if (id.clock >= s.id.clock + s.length) lo = mid + 1;
      else return s;
    }
    return null;
  };
  /** The root of an item the doc holds (its parent is a type once integrated). */
  const rootOfHeld = (item: Y.Item): Root => {
    if (hidden !== undefined && hidden.item(item)) return HIDDEN;
    let t: unknown = item.parent;
    while (t instanceof Y.AbstractType) {
      if (t === threads) return THREADS_MAP;
      if (t._item === null) return Y.findRootTypeKey(t);
      t = t._item.parent;
    }
    return UNKNOWN;
  };
  /**
   * The root of new item `start`, walked without recursion (a long run of new items, each next to
   * the one before, is common in a sync update): parent item or neighbour, until a root name or an
   * item the doc holds. Every item on the way gets the answer.
   */
  const memo = new Map<Y.Item, Root>();
  const rootOfNew = (start: Y.Item): Root => {
    const path = new Set<Y.Item>();
    let cur: Y.Item | null = start;
    let root: Root = UNKNOWN;
    while (cur !== null) {
      const known = memo.get(cur);
      if (known !== undefined) {
        root = known;
        break;
      }
      path.add(cur);
      const parent = cur.parent as unknown;
      if (typeof parent === 'string') {
        root = parent;
        break;
      }
      const next: Y.ID | null = parent instanceof Y.ID ? parent : (cur.origin ?? cur.rightOrigin);
      if (next === null) break; // no parent and no neighbour: unknown
      if (next.clock < Y.getState(store, next.client)) {
        const held = Y.getItem(store, next) as Struct;
        // A first value of a secret attribute on a hidden reference's element (`slot`).
        if (held instanceof Y.Item && parent instanceof Y.ID && cur.parentSub !== null && hidden?.slot(held, cur.parentSub)) root = HIDDEN;
        else root = held instanceof Y.Item ? rootOfHeld(held) : GONE; // a GC'd parent or neighbour: Yjs drops the item
        break;
      }
      cur = findFresh(next); // null: neither held nor sent (unknown)
      if (cur !== null && path.has(cur)) break; // a cycle of forged references: unknown
    }
    for (const p of path) memo.set(p, root);
    return root;
  };

  for (const list of fresh.values()) {
    for (const item of list) {
      const root = rootOfNew(item);
      if (root === THREADS_MAP) return 'threads';
      if (root === HIDDEN) return 'hidden';
      if (root === UNKNOWN) dangling = true;
    }
  }

  // Deletions: clocks past what the room holds must be the update's own gap-free run; held items
  // under `threads` must be deleted already. New items are checked above, deleted or not.
  for (const [client, ranges] of ds.clients) {
    const held = Y.getState(store, client);
    const reach = runEnd.get(client) ?? held;
    for (const r of ranges) {
      if (r.clock + r.len > reach) dangling = true; // its held part is still checked below
      if (!threads && hidden === undefined) continue;
      const structsOf = store.clients.get(client);
      const heldEnd = Math.min(r.clock + r.len, held);
      if (!structsOf || r.clock >= heldEnd) continue;
      for (let i = Y.findIndexSS(structsOf, r.clock); i < structsOf.length; i++) {
        const st = structsOf[i]!;
        if (st.id.clock >= heldEnd) break;
        if (!(st instanceof Y.Item) || st.deleted) continue;
        const root = rootOfHeld(st);
        if (root === THREADS_MAP) return 'threads';
        if (root === HIDDEN) return 'hidden';
      }
    }
  }
  return dangling ? 'dangling' : 'ok';
}

/**
 * Drops what Yjs keeps pending in `doc` (structs whose dependencies never arrived, deletions of
 * clocks it does not hold): a stored state written before the guard refused such updates may
 * carry them, and Yjs would hand them to every client in the room's state, whose next updates
 * the guard would then refuse. True when there was something to drop.
 */
export function clearPending(doc: Y.Doc): boolean {
  const store = doc.store;
  if (store.pendingStructs === null && store.pendingDs === null) return false;
  store.pendingStructs = null;
  store.pendingDs = null;
  return true;
}

/**
 * `update` (a Yjs v1 update whose items `doc` holds: one the room just applied, or its own state)
 * as a connection without the `read_comments` capability may receive it (Plan 7 Task 1, P7-R51):
 * every item under the `threads` root becomes a GC struct of the same id and length, so the
 * client's clocks stay gap-free (Yjs reads it as content already collected) but no thread, comment
 * body or author reaches it. An item the room cannot place is hidden too. Deletions pass as they
 * are (they carry clocks, no content). The update itself is returned when it holds no thread item.
 */
export function withoutThreads(doc: Y.Doc, update: Uint8Array): Uint8Array {
  return withoutItems(doc, update, { threads: true });
}

/** An item under the `threads` root of `doc` (false without one). */
export function threadItem(doc: Y.Doc): (held: Y.Item) => boolean {
  const threads = doc.share.get(THREADS_MAP);
  return (held: Y.Item): boolean => {
    if (!threads) return false;
    let t: unknown = held.parent;
    while (t instanceof Y.AbstractType) {
      if (t === threads) return true;
      if (t._item === null) return false;
      t = t._item.parent;
    }
    return true;
  };
}

/**
 * `update` as `withoutThreads` gives it, generalized: with `threads`, every item under the
 * `threads` root becomes a GC struct of the same id and length, and every item `hide` says (the
 * room's item, held in `doc`: a hidden reference's id or title, P5b-R43, rooms/ref-mask.ts) a
 * deleted item in its place. An item the room cannot place is a GC struct. The update itself is
 * returned when nothing is hidden.
 */
export function withoutItems(doc: Y.Doc, update: Uint8Array, opts: { threads: boolean; hide?: (held: Y.Item) => boolean }): Uint8Array {
  const underThreads = opts.threads ? threadItem(doc) : null;
  if (underThreads === null && opts.hide === undefined) return update;
  if (opts.hide === undefined && !doc.share.get(THREADS_MAP)) return update;
  const store = doc.store;
  /** 0 sent as it is, 1 sent as a deleted item in its place (`hide`), 2 a GC struct (threads, or an item the room cannot place). */
  const hiddenItem = (item: Y.Item): 0 | 1 | 2 => {
    if (item.id.clock >= Y.getState(store, item.id.client)) return 2;
    const held = Y.getItem(store, item.id) as Struct;
    if (!(held instanceof Y.Item)) return 2;
    if (underThreads !== null && underThreads(held)) return 2;
    return opts.hide !== undefined && opts.hide(held) ? 1 : 0;
  };
  const { structs, ds } = Y.decodeUpdate(update);
  const byClient = new Map<number, Struct[]>();
  let hidden = false;
  for (const s of structs as Struct[]) {
    let list = byClient.get(s.id.client);
    if (!list) byClient.set(s.id.client, (list = []));
    const place = s instanceof Y.Item ? hiddenItem(s) : 0;
    if (place === 2) {
      list.push(new Y.GC(s.id, s.length));
      hidden = true;
    } else if (place === 1) {
      // The decoded struct is this call's own: its content goes, its place in the list stays.
      (s as Y.Item).content = new Y.ContentDeleted(s.length);
      list.push(s);
      hidden = true;
    } else list.push(s);
  }
  if (!hidden) return update;
  const encoder = new Y.UpdateEncoderV1();
  const rest = encoder.restEncoder;
  encoding.writeVarUint(rest, byClient.size);
  for (const [client, list] of byClient) {
    list.sort((a, b) => a.id.clock - b.id.clock);
    encoding.writeVarUint(rest, list.length);
    encoder.writeClient(client);
    encoding.writeVarUint(rest, list[0]!.id.clock);
    for (const s of list) s.write(encoder, 0);
  }
  encoding.writeVarUint(rest, ds.clients.size);
  for (const [client, ranges] of ds.clients) {
    encoder.resetDsCurVal();
    encoding.writeVarUint(rest, client);
    encoding.writeVarUint(rest, ranges.length);
    for (const r of ranges) {
      encoder.writeDsClock(r.clock);
      encoder.writeDsLen(r.len);
    }
  }
  return encoder.toUint8Array();
}
