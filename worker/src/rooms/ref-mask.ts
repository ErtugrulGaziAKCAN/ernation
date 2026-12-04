import { FRAGMENT } from '@ernation/shared';
import * as Y from 'yjs';

// What the page room keeps from a reader who cannot see a page the body names (P5b-R43, final
// review H1): hidden == missing, as export, MCP fetch, /v1 and the version preview mask. The room
// holds one Yjs document for every reader, so a reader's copy is the room's with the hidden parts
// left out under the same ids and lengths (as a comment-blind token never gets the `threads` map,
// P7-R51): a sub-page, page link or inline database block (its whole `blockContainer`: the block,
// its id, title and nested blocks) and a page mention (the inline element with its id and label).
// The reference arrives as a deleted item and what is inside it as GC structs: the client's clocks
// stay gap-free, its neighbours integrate, and it never learns the id or the title. Links in text (an address in a `link` mark) are not masked here: they hold no title.

/** The attribute naming the page of a reference element, by node name (a mention only for kind `page`). */
const REF_ATTR: Readonly<Record<string, string>> = { subpage: 'pageId', pageLink: 'pageId', database: 'databaseId', mention: 'id' };

/** The page id reference element `el` names, or null (not a reference, or a user/date mention). */
export function refOfElement(el: Y.XmlElement): string | null {
  const attr = REF_ATTR[el.nodeName];
  if (attr === undefined) return null;
  if (el.nodeName === 'mention' && el.getAttribute('kind') !== 'page') return null;
  const id = el.getAttribute(attr) as unknown;
  return typeof id === 'string' && id !== '' ? id : null;
}

/** Every page id a reference element of `doc`'s body names. No recursion (an over-deep body still walks). */
export function docRefIds(doc: Y.Doc): Set<string> {
  const out = new Set<string>();
  const stack: (Y.XmlElement | Y.XmlFragment)[] = [doc.getXmlFragment(FRAGMENT)];
  while (stack.length > 0) {
    const t = stack.pop()!;
    if (t instanceof Y.XmlElement) {
      const id = refOfElement(t);
      if (id !== null) out.add(id);
    }
    for (const c of t.toArray()) if (c instanceof Y.XmlElement) stack.push(c);
  }
  return out;
}

/**
 * The page ids the items of transaction `tr` (applied to `doc`) set on reference elements: a new
 * reference block or mention, or a changed `pageId` / `databaseId` / `id` / `kind`. Text typing
 * reads no element (its items sit in Y.XmlText).
 */
export function newRefIds(doc: Y.Doc, tr: Y.Transaction): Set<string> {
  const out = new Set<string>();
  for (const [client, after] of tr.afterState) {
    const before = tr.beforeState.get(client) ?? 0;
    if (after <= before) continue;
    const structs = doc.store.clients.get(client);
    if (!structs) continue;
    for (let i = Y.findIndexSS(structs, before); i < structs.length; i++) {
      const s = structs[i]!;
      if (s.id.clock >= after) break;
      if (!(s instanceof Y.Item) || s.parentSub === null || !(s.parent instanceof Y.XmlElement)) continue;
      const id = refOfElement(s.parent);
      if (id !== null) out.add(id);
    }
  }
  return out;
}

/** How `hiddenRefItem` places an item: 0 visible; 1 the reference itself (its block's container, or the mention); 2 inside one. */
export type HiddenPlace = 0 | 1 | 2;

/**
 * The predicate `withoutItems` and the write guard use for a reader who cannot see the pages of
 * `hidden`: where an item sits against the references to them (a reference block's
 * `blockContainer` with everything in it, or a page mention with its attributes). The reference
 * itself is sent as a deleted item (it keeps its place in its list, so the reader's next neighbours
 * integrate), everything inside it as GC structs (Yjs drops nothing a reader's view needs).
 */
export function hiddenRefItem(hidden: ReadonlySet<string>): (item: Y.Item) => HiddenPlace {
  const hides = (t: Y.XmlElement): boolean => {
    if (t.nodeName === 'blockContainer') {
      const first = t.length > 0 ? t.get(0) : null;
      if (!(first instanceof Y.XmlElement)) return false;
      const id = refOfElement(first);
      return id !== null && hidden.has(id);
    }
    const id = refOfElement(t);
    return id !== null && hidden.has(id);
  };
  const under = (start: unknown): boolean => {
    let t = start;
    while (t instanceof Y.AbstractType) {
      if (t instanceof Y.XmlElement && hides(t)) return true;
      if (t._item === null) return false;
      t = t._item.parent;
    }
    return false;
  };
  return (item: Y.Item): HiddenPlace => {
    if (under(item.parent)) return 2;
    return item.content instanceof Y.ContentType && item.content.type instanceof Y.XmlElement && hides(item.content.type) ? 1 : 0;
  };
}
