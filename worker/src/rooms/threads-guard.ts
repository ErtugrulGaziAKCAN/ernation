import { THREADS_MAP } from '@ernation/shared';
import * as Y from 'yjs';

// The page room is the only writer of the `threads` map (F2): comment threads change through
// REST → PageRoom.threadOp, which writes D1 first. A socket update that would add, change or
// delete anything under that root is refused before it is applied.

type Struct = Y.Item | Y.GC | Y.Skip;
type Decoded = ReturnType<typeof Y.decodeUpdate>;

/** Where an item sits: the name of its root type, or null when that cannot be told yet. */
type Root = string | null;

/**
 * True when `update` (a Yjs v1 update from a socket) holds a new item or a new deletion under the
 * `threads` root of `doc`. An item is new when the doc does not hold it yet; its root is read from
 * its parent: a root name, a parent item (in the doc's store or in the update itself), or for a
 * map entry or list item the item next to it (`origin`, `rightOrigin`), which shares its parent.
 * Items the doc already holds pass (a sync step 2 after a reconnect repeats them), and so do
 * deletions of items the doc has already deleted. Updates Yjs keeps pending (their parents have not
 * arrived) are checked again with every later update, so an item cannot reach the map through them.
 */
export function threadsWriteRefused(doc: Y.Doc, update: Uint8Array): boolean {
  const store = doc.store;
  const incoming: Decoded[] = [Y.decodeUpdate(update)];
  if (store.pendingStructs) incoming.push(Y.decodeUpdate(store.pendingStructs.update));
  if (store.pendingDs) incoming.push(Y.decodeUpdate(store.pendingDs));
  const threads = doc.share.get(THREADS_MAP);

  // The new items by client, sorted by clock, for looking up parents and neighbours among them.
  const fresh = new Map<number, Y.Item[]>();
  for (const d of incoming) {
    for (const s of d.structs) {
      if (!(s instanceof Y.Item)) continue;
      if (s.id.clock + s.length <= Y.getState(store, s.id.client)) continue; // held already
      let list = fresh.get(s.id.client);
      if (!list) fresh.set(s.id.client, (list = []));
      list.push(s);
    }
  }
  for (const list of fresh.values()) list.sort((a, b) => a.id.clock - b.id.clock);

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
    let t: unknown = item.parent;
    while (t instanceof Y.AbstractType) {
      if (t === threads) return THREADS_MAP;
      if (t._item === null) return Y.findRootTypeKey(t);
      t = t._item.parent;
    }
    return null;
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
    let root: Root = null;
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
      if (next === null) break;
      if (next.clock < Y.getState(store, next.client)) {
        const held = Y.getItem(store, next) as Struct;
        root = held instanceof Y.Item ? rootOfHeld(held) : null; // a GC'd neighbour: Yjs drops the item
        break;
      }
      cur = findFresh(next);
      if (cur !== null && path.has(cur)) break; // a cycle of forged references: never integrated
    }
    for (const p of path) memo.set(p, root);
    return root;
  };

  for (const list of fresh.values()) for (const item of list) if (rootOfNew(item) === THREADS_MAP) return true;

  // Deletions: refused when they reach an item of the map that is not deleted yet. New items are
  // checked above whether or not the update also deletes them.
  if (!threads) return false;
  for (const d of incoming) {
    for (const [client, ranges] of d.ds.clients) {
      const structs = store.clients.get(client);
      if (!structs) continue;
      const held = Y.getState(store, client);
      for (const r of ranges) {
        const end = Math.min(r.clock + r.len, held);
        if (r.clock >= end) continue;
        for (let i = Y.findIndexSS(structs, r.clock); i < structs.length; i++) {
          const s = structs[i]!;
          if (s.id.clock >= end) break;
          if (s instanceof Y.Item && !s.deleted && rootOfHeld(s) === THREADS_MAP) return true;
        }
      }
    }
  }
  return false;
}
