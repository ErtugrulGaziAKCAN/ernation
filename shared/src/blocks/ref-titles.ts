// A page body names other pages by id only (P5b-R45): a sub-page, page link or page mention keeps
// its target's id and never its title (an inline or linked database block keeps only ids anyway,
// and so does a page reference inside a button's template). One Yjs document serves every reader
// of a page, so a stored title would reach readers who cannot see its page; each reader's editor
// draws the title from what that reader may see (the tree), and a read for an agent, an export or
// a version fills it in from the pages the reader sees (`fillRefTitles`, `fillMarkdownTitles`).
//
// Stored titles are removed where a body enters or leaves the Yjs form (blocksToPmDoc,
// pmDocToBlocks), from a stored document once (`stripDocTitles`, when the room loads it) and from
// what a client writes (`titledElements` finds what an update set; the room strips it at once).
import * as Y from 'yjs';
import { escapeLabel, HIDDEN_REF } from './markdown-inline';
import { FRAGMENT } from './spec';
import type { Block } from './types';

/** The comment threads' root map (comments/types.ts THREADS_MAP; repeated here to keep blocks free of comments). */
const THREADS = 'threads';

const filled = (v: unknown): boolean => typeof v === 'string' && v !== '';

/** `props` of a node `type` without what it holds of its target's title (the same object when nothing goes). */
export function propsWithoutTitles(type: unknown, props: unknown): unknown {
  if (!props || typeof props !== 'object' || Array.isArray(props)) return props;
  const p = props as Record<string, unknown>;
  if ((type === 'subpage' || type === 'pageLink') && filled(p.label)) return { ...p, label: '' };
  if (type === 'mention' && p.kind === 'page' && filled(p.label)) return { ...p, label: '' };
  if (type === 'button' && typeof p.blocks === 'string') {
    const blocks = templateWithoutTitles(p.blocks);
    if (blocks !== p.blocks) return { ...p, blocks };
  }
  return props;
}

/** Any JSON value (blocks, inline content, a table) without page-reference titles; unchanged parts keep their identity. */
function withoutTitles(v: unknown, depth = 0): unknown {
  if (depth > 200) return v;
  if (Array.isArray(v)) {
    let out: unknown[] | null = null;
    for (let i = 0; i < v.length; i++) {
      const x = withoutTitles(v[i], depth + 1);
      if (x !== v[i]) (out ??= v.slice())[i] = x;
    }
    return out ?? v;
  }
  if (!v || typeof v !== 'object') return v;
  const o = v as Record<string, unknown>;
  let out: Record<string, unknown> | null = null;
  for (const k of Object.keys(o)) {
    const x = k === 'props' ? propsWithoutTitles(o.type, o[k]) : withoutTitles(o[k], depth + 1);
    if (x !== o[k]) (out ??= { ...o })[k] = x;
  }
  return out ?? o;
}

/** A button template's JSON text without page-reference titles; the same text when it holds none or is not JSON. */
export function templateWithoutTitles(json: string): string {
  if (!json.includes('"label"')) return json;
  try {
    const parsed = JSON.parse(json) as unknown;
    const out = withoutTitles(parsed);
    return out === parsed ? json : JSON.stringify(out);
  } catch {
    return json;
  }
}

/** `blocks` with every page reference by id only (the same array when none held a title). */
export function stripRefTitles<T extends Block[] | unknown>(blocks: T): T {
  return withoutTitles(blocks) as T;
}

/** Whether `blocks` hold a page-reference title. */
export const holdsRefTitles = (blocks: unknown): boolean => withoutTitles(blocks) !== blocks;

/**
 * Removes what reference element `el` holds of its target's title: a sub-page's or page link's
 * `label`, a page mention's `label`, and the titles in a button's template. True when it changed.
 */
export function stripElementTitles(el: Y.XmlElement): boolean {
  switch (el.nodeName) {
    case 'subpage':
    case 'pageLink':
      if (!filled(el.getAttribute('label'))) return false;
      el.removeAttribute('label');
      return true;
    case 'mention':
      if (el.getAttribute('kind') !== 'page' || !filled(el.getAttribute('label'))) return false;
      el.removeAttribute('label');
      return true;
    case 'button': {
      const json = el.getAttribute('blocks') as unknown;
      if (typeof json !== 'string') return false;
      const next = templateWithoutTitles(json);
      if (next === json) return false;
      el.setAttribute('blocks', next);
      return true;
    }
    default:
      return false;
  }
}

/** Node names that can hold a page-reference title. */
const TITLED: ReadonlySet<string> = new Set(['subpage', 'pageLink', 'mention', 'button']);
/** The attributes through which a client's update can give one a title (`kind`: a mention turned into a page mention). */
const TITLE_KEYS: ReadonlySet<string> = new Set(['label', 'blocks', 'kind']);

/**
 * Strips every stored title from `doc` (call inside one transaction): the body's reference
 * elements and the page mentions in comment bodies (the `threads` map). The number of elements
 * and comments changed; 0 for a document already id-only. No recursion: an over-deep body still walks.
 */
export function stripDocTitles(doc: Y.Doc): number {
  let n = 0;
  const stack: (Y.XmlElement | Y.XmlFragment)[] = [doc.getXmlFragment(FRAGMENT)];
  while (stack.length > 0) {
    const t = stack.pop()!;
    if (t instanceof Y.XmlElement && TITLED.has(t.nodeName) && stripElementTitles(t)) n++;
    for (const c of t.toArray()) if (c instanceof Y.XmlElement) stack.push(c);
  }
  if (!doc.share.has(THREADS)) return n;
  const threads = doc.getMap<unknown>(THREADS);
  for (const thread of threads.values()) {
    const comments = thread instanceof Y.Map ? thread.get('comments') : undefined;
    if (!(comments instanceof Y.Array)) continue;
    for (const c of comments.toArray()) {
      if (!(c instanceof Y.Map)) continue;
      const body = c.get('body') as unknown;
      if (body === undefined) continue;
      const next = withoutTitles(body);
      if (next !== body) {
        c.set('body', next);
        n++;
      }
    }
  }
  return n;
}

/**
 * The reference elements of `doc` that transaction `tr` may have given a title: an element whose
 * `label`, `blocks` or `kind` attribute got a new value in it, or a new element (a pasted or typed
 * block) that holds one. Reads only the transaction's new items.
 */
export function titledElements(doc: Y.Doc, tr: Y.Transaction): Y.XmlElement[] {
  const out = new Set<Y.XmlElement>();
  for (const [client, after] of tr.afterState) {
    const before = tr.beforeState.get(client) ?? 0;
    if (after <= before) continue;
    const structs = doc.store.clients.get(client);
    if (!structs) continue;
    for (let i = Y.findIndexSS(structs, before); i < structs.length; i++) {
      const s = structs[i]!;
      if (s.id.clock >= after) break;
      if (!(s instanceof Y.Item) || s.deleted || s.parentSub === null || !TITLE_KEYS.has(s.parentSub)) continue;
      const el = s.parent;
      if (el instanceof Y.XmlElement && TITLED.has(el.nodeName)) out.add(el);
    }
  }
  return [...out];
}

/**
 * `blocks` as a reader sees them: each sub-page, page link and page mention whose target `titleOf`
 * knows (a page the reader sees) carries that page's current title; any other keeps what it has
 * (an empty label, or a placeholder's). Button templates are left as they are.
 */
export function fillRefTitles(blocks: Block[], titleOf: (id: string) => string | undefined): Block[] {
  const inline = (items: unknown): unknown => {
    if (!Array.isArray(items)) return items;
    let out: unknown[] | null = null;
    items.forEach((i, k) => {
      const m = i as { type?: unknown; props?: Record<string, unknown> } | null;
      if (!m || m.type !== 'mention' || m.props?.kind !== 'page' || typeof m.props.id !== 'string') return;
      const t = titleOf(m.props.id);
      if (t !== undefined && t !== m.props.label) (out ??= items.slice())[k] = { ...m, props: { ...m.props, label: t } };
    });
    return out ?? items;
  };
  const block = (b: Block): Block => {
    let props = b.props;
    if ((b.type === 'subpage' || b.type === 'pageLink') && typeof props.pageId === 'string') {
      const t = titleOf(props.pageId);
      if (t !== undefined && t !== props.label) props = { ...props, label: t };
    }
    let content: unknown = b.content;
    if (Array.isArray(content)) content = inline(content);
    else if (content && typeof content === 'object' && (content as { type?: unknown }).type === 'tableContent') {
      const tc = content as { rows: { cells: { content: unknown }[] }[] };
      let changed = false;
      const rows = tc.rows.map((r) => ({
        ...r,
        cells: r.cells.map((c) => {
          const x = inline(c.content);
          if (x === c.content) return c;
          changed = true;
          return { ...c, content: x };
        }),
      }));
      if (changed) content = { ...tc, rows };
    }
    const children = b.children?.length ? fillRefTitles(b.children, titleOf) : b.children;
    if (props === b.props && content === b.content && children === b.children) return b;
    return { ...b, props, ...(content !== undefined ? { content: content as Block['content'] } : {}), children };
  };
  let out: Block[] | null = null;
  blocks.forEach((b, i) => {
    const x = block(b);
    if (x !== b) (out ??= blocks.slice())[i] = x;
  });
  return out ?? blocks;
}

/** A page-reference tag the room's markdown writes: `<page id="…">`, `<page-link id="…">`, `<mention-page id="…">` with its text. */
const REF_TAG = /<(page|page-link|mention-page) id="([^"]*)"([^>]*)>([\s\S]*?)<\/\1>/g;

/**
 * Body markdown as a reader sees it: the text of each page-reference tag whose page `titleOf`
 * knows becomes that page's current title (escaped as the writer escapes a label); the rest is
 * unchanged (a placeholder has no id, so it never matches).
 */
export function fillMarkdownTitles(md: string, titleOf: (id: string) => string | undefined): string {
  if (!md.includes(' id="')) return md;
  return md.replace(REF_TAG, (whole, tag: string, id: string, rest: string) => {
    const t = titleOf(id.toLowerCase());
    return t === undefined ? whole : `<${tag} id="${id}"${rest}>${escapeLabel(t)}</${tag}>`;
  });
}

/**
 * Masked blocks (`maskBlocks`) for an editor or a card rather than for markdown: a placeholder's id
 * (HIDDEN_REF), in a button's template too, becomes empty, so the reader draws "Erişilemeyen sayfa"
 * (a database block's "no access" note, an empty file) and never asks for it.
 */
export function placeholdersWithoutIds(blocks: Block[]): Block[] {
  const json = JSON.stringify(blocks);
  if (!json.includes(HIDDEN_REF)) return blocks;
  const quoted = JSON.stringify(HIDDEN_REF);
  const inner = JSON.stringify(quoted).slice(1, -1);
  return JSON.parse(json.split(inner).join('\\"\\"').split(quoted).join('""')) as Block[];
}
