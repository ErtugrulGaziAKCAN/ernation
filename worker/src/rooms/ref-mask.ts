import { FRAGMENT } from '@ernation/shared';
import * as Y from 'yjs';

// What the page room keeps from a reader who cannot see a page the body names (P5b-R43, final
// review H1): hidden == missing, as export, MCP fetch, /v1 and the version preview mask. The room
// holds one Yjs document for every reader, so a reader's copy is the room's with the hidden parts
// sent as deleted items of the same ids and lengths (as a comment-blind token never gets the
// `threads` map, P7-R51): the page id and title of a sub-page, page link or inline database block
// and of a page mention. The block or mention stays in its place and the editor draws it as a page
// it cannot open, as the REST read's placeholder; the client's clocks stay gap-free and it never
// learns the id or the title. Links in text (an address in a `link` mark) are not masked here:
// they hold no title.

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

/** The attributes of a reference element a reader who cannot see its page never gets: its page id and title (a linked view's link too). */
const SECRET: Readonly<Record<string, readonly string[]>> = {
  subpage: ['pageId', 'label'],
  pageLink: ['pageId', 'label'],
  database: ['databaseId', 'linkId'],
  mention: ['id', 'label'],
};

/** True when `el` is a reference to a page of `hidden`. */
const refersTo = (el: Y.XmlElement, hidden: ReadonlySet<string>): boolean => {
  const id = refOfElement(el);
  return id !== null && hidden.has(id);
};

/**
 * For a reader who cannot see the pages of `hidden`: true for an item that is a secret attribute
 * (`SECRET`: the page id, the title) of a reference element naming one of them. The room sends it
 * as a deleted map entry: the reader's block stays where it is, with no id and no title, and the
 * editor draws it as it draws a page it cannot open ("Erişilemeyen sayfa", a database block's "no
 * access" note). The entry keeps its place, so a later value of the same attribute integrates.
 */
export function hiddenRefItem(hidden: ReadonlySet<string>): (item: Y.Item) => boolean {
  return (item: Y.Item): boolean =>
    item.parentSub !== null && item.parent instanceof Y.XmlElement && (SECRET[item.parent.nodeName]?.includes(item.parentSub) ?? false) && refersTo(item.parent, hidden);
}

/** For the write guard: true when a new value of attribute `key` on the element of `held` (its item) would set a secret attribute of a hidden reference. */
export function hiddenRefSlot(hidden: ReadonlySet<string>): (held: Y.Item, key: string) => boolean {
  return (held: Y.Item, key: string): boolean => {
    const el = held.content instanceof Y.ContentType ? held.content.type : null;
    return el instanceof Y.XmlElement && (SECRET[el.nodeName]?.includes(key) ?? false) && refersTo(el, hidden);
  };
}
