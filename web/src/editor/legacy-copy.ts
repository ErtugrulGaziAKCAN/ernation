import { EDITOR_SCHEMA_ADDED, EDITOR_SCHEMA_VERSION } from '@ernation/shared';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import * as Y from 'yjs';

// A device copy an older editor wrote (P6-R79 A). Device copies are named with the editor schema
// version (page/unsynced.ts `localCopyName`), so a newer editor never shares a live copy with an older
// one. A copy from before (main's unversioned name, or an older version's) can still hold edits that
// never reached the room; live-rooms.ts merges it once, through the room's normal sync, only when the
// page's unsynced mark says it holds some. Its content cannot be fully trusted: an older editor deletes
// every node and mark its schema lacks (y-prosemirror), and if that tab ever loaded such content (from
// a shared copy, before the copies had versions) the deletion is in the copy. So the copy's inserts are
// merged (Yjs merges are additive), and of its deletions only those that touch nothing the older
// schema lacked: a deletion of a comment mark, of a text run that carries one, of a button block or of
// anything holding one is dropped (`dropped` counts them; the page shows a notice).

/** The node and mark names an editor of schema version `from` does not know. */
export function addedSince(from: number): { nodes: Set<string>; marks: Set<string> } {
  const nodes = new Set<string>();
  const marks = new Set<string>();
  for (let v = from + 1; v <= EDITOR_SCHEMA_VERSION; v++) {
    for (const n of EDITOR_SCHEMA_ADDED[v]?.nodes ?? []) nodes.add(n);
    for (const m of EDITOR_SCHEMA_ADDED[v]?.marks ?? []) marks.add(m);
  }
  return { nodes, marks };
}

/** The editor schema version a copy name was written by: `ern-v<N>-page-…`, or 1 for main's unversioned `ern-page-…`. */
export function legacyVersionOf(name: string): number {
  const m = /^ern-v(\d+)-page-/.exec(name);
  return m ? Number(m[1]) : 1;
}

/** y-prosemirror hashes the names of marks that may overlap (`comment--<hash>`). */
const markName = (key: string) => key.replace(/--[a-zA-Z0-9+/=]{8}$/, '');

type Added = { nodes: Set<string>; marks: Set<string> };

function textHasAdded(t: Y.XmlText, added: Added): boolean {
  for (let n = t._start; n !== null; n = n.right) {
    if (!n.deleted && n.content instanceof Y.ContentFormat && added.marks.has(markName(n.content.key))) return true;
  }
  return false;
}

function holdsAdded(type: Y.AbstractType<unknown>, added: Added): boolean {
  if (type instanceof Y.XmlText) return textHasAdded(type, added);
  if (type instanceof Y.XmlElement && added.nodes.has(type.nodeName)) return true;
  if (type instanceof Y.XmlElement || type instanceof Y.XmlFragment) {
    for (const c of type.toArray()) if (c instanceof Y.AbstractType && holdsAdded(c as Y.AbstractType<unknown>, added)) return true;
  }
  return false;
}

/** Whether deleting `item` would touch something the older schema lacked: the item, what it holds, or what it sits in. */
function touchesAdded(item: Y.Item, added: Added): boolean {
  const c = item.content;
  if (c instanceof Y.ContentFormat && added.marks.has(markName(c.key))) return true;
  if (c instanceof Y.ContentType && holdsAdded(c.type as Y.AbstractType<unknown>, added)) return true;
  for (let t = item.parent as Y.AbstractType<unknown> | null; t; t = t._item ? (t._item.parent as Y.AbstractType<unknown>) : null) {
    if (t instanceof Y.XmlElement && added.nodes.has(t.nodeName)) return true;
    if (t instanceof Y.XmlText && textHasAdded(t, added)) return true;
  }
  return false;
}

type Range = { clock: number; len: number };

function readDeleteSet(ds: Uint8Array): Map<number, Range[]> {
  const d = decoding.createDecoder(ds);
  const out = new Map<number, Range[]>();
  for (let n = decoding.readVarUint(d); n > 0; n--) {
    const client = decoding.readVarUint(d);
    const ranges: Range[] = [];
    for (let r = decoding.readVarUint(d); r > 0; r--) ranges.push({ clock: decoding.readVarUint(d), len: decoding.readVarUint(d) });
    out.set(client, ranges);
  }
  return out;
}

/** An update with no structs and the delete set `ds`. */
function deletionsUpdate(ds: Map<number, Range[]>): Uint8Array {
  const e = encoding.createEncoder();
  encoding.writeVarUint(e, 0);
  const clients = [...ds].filter(([, r]) => r.length > 0);
  encoding.writeVarUint(e, clients.length);
  for (const [client, ranges] of clients) {
    encoding.writeVarUint(e, client);
    encoding.writeVarUint(e, ranges.length);
    for (const r of ranges) {
      encoding.writeVarUint(e, r.clock);
      encoding.writeVarUint(e, r.len);
    }
  }
  return encoding.toUint8Array(e);
}

/**
 * Merges the updates of a copy written by an editor of schema version `from` into `doc` (synced with
 * the room, so it holds everything the room does), with `origin` (an edit of this browser: it is sent
 * and kept in the current copy). Inserts all go in; a deletion of an item `doc` held goes in only when
 * it touches nothing that version lacked. `kept` / `dropped`: the deleted items applied / refused.
 */
export function mergeLegacyCopy(doc: Y.Doc, updates: Uint8Array[], from: number, origin: unknown): { kept: number; dropped: number } {
  const added = addedSince(from);
  const copy = new Y.Doc({ gc: false });
  copy.transact(() => updates.forEach((u) => Y.applyUpdate(copy, u)));
  const before = Y.decodeStateVector(Y.encodeStateVector(doc));
  const full = Y.encodeStateAsUpdate(copy, Y.encodeStateVector(doc));
  const ds = Y.encodeStateAsUpdate(copy, Y.encodeStateVector(copy)).slice(1); // [no structs][delete set]
  copy.destroy();
  // 1. The copy's inserts (its delete set left out).
  const structs = new Uint8Array(full.length - ds.length + 1);
  structs.set(full.subarray(0, full.length - ds.length));
  structs[structs.length - 1] = 0;
  Y.applyUpdate(doc, structs, origin);
  // 2. Its deletions, item by item against what the document holds.
  let kept = 0;
  let dropped = 0;
  const keep = new Map<number, Range[]>();
  for (const [client, ranges] of readDeleteSet(ds)) {
    const list = doc.store.clients.get(client);
    const out: Range[] = [];
    for (const { clock, len } of ranges) {
      const end = clock + len;
      // Items the copy added itself (not in the document before): their deletion is the copy's own.
      const known = Math.min(end, Math.max(clock, before.get(client) ?? 0));
      if (known < end) out.push({ clock: known, len: end - known });
      if (!list || known <= clock) continue;
      for (let i = Y.findIndexSS(list, clock); i < list.length && list[i]!.id.clock < known; i++) {
        const s = list[i]!;
        if (!(s instanceof Y.Item) || s.deleted) continue;
        const from_ = Math.max(clock, s.id.clock);
        const to = Math.min(known, s.id.clock + s.length);
        if (touchesAdded(s, added)) {
          dropped++;
          continue;
        }
        kept++;
        out.push({ clock: from_, len: to - from_ });
      }
    }
    keep.set(client, out.sort((a, b) => a.clock - b.clock));
  }
  if ([...keep.values()].some((r) => r.length > 0)) Y.applyUpdate(doc, deletionsUpdate(keep), origin);
  return { kept, dropped };
}
