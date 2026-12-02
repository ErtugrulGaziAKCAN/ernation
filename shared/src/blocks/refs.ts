// What a page body points at (Plan 6 Task 6): the pages it links to, for backlinks (`page_links`),
// and the people it mentions, for mention notifications. The page room reads it at every D1 copy,
// the backfill once per page written before migration 0024.
import { blocksToSearchText } from './text';
import type { Block, InlineContent } from './types';

/** Linked pages one body keeps at most. */
export const MAX_REF_PAGES = 1000;
/** User mentions one body keeps at most. */
export const MAX_REF_USERS = 500;
/** Characters of a mention's block text kept as its snippet. */
export const REF_TEXT_CHARS = 200;

/** A link to a page of this app: `/p/<uuid>` on any origin (a copied link), with or without a query or hash. */
const PAGE_PATH = /^(?:[a-z][a-z0-9+.-]*:\/\/[^/?#]*)?\/p\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[/?#]|$)/i;

export type BlockRefs = { pages: string[]; users: { block: string; user: string; text: string }[] };

/**
 * The page ids and user mentions of `blocks`, in document order, each once:
 * - `pages`: page mentions, `pageLink` blocks and inline links whose path is `/p/<uuid>` (any
 *   origin); at most MAX_REF_PAGES. `subpage` and `database` blocks are the page's own children,
 *   not links; image and file sources (and an image's link) make no backlink (parity: "görsel
 *   bağlantısı geri bağlantı oluşturmaz"); `self` (the page itself) is left out.
 * - `users`: user mentions with their block's id and that block's `blocksToSearchText` text
 *   (no page-reference labels, F1) cut to REF_TEXT_CHARS; one per (block, user), at most MAX_REF_USERS.
 * A button's template is not on the page until a click inserts it, so it is never read. Reads
 * untrusted bodies: anything malformed is skipped, never thrown on.
 */
export function blockRefs(blocks: Block[], self?: string): BlockRefs {
  const pages = new Set<string>();
  const users: BlockRefs['users'] = [];
  const userKeys = new Set<string>();
  const addPage = (id: unknown) => {
    if (typeof id !== 'string' || id === '' || id === self || pages.size >= MAX_REF_PAGES) return;
    pages.add(id.toLowerCase());
  };
  const walkInline = (items: unknown, block: Block, text: () => string) => {
    if (!Array.isArray(items)) return;
    for (const i of items as InlineContent[]) {
      if (!i || typeof i !== 'object') continue;
      if (i.type === 'mention') {
        const p = i.props;
        if (!p || typeof p.id !== 'string' || p.id === '') continue;
        if (p.kind === 'page') addPage(p.id);
        else if (p.kind === 'user') {
          const key = `${block.id}:${p.id}`;
          if (userKeys.has(key) || users.length >= MAX_REF_USERS) continue;
          userKeys.add(key);
          users.push({ block: block.id, user: p.id, text: text() });
        }
      } else if (i.type === 'link' && typeof i.href === 'string') {
        const m = PAGE_PATH.exec(i.href);
        if (m) addPage(m[1]);
      }
    }
  };
  const walk = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const b of list as Block[]) {
      if (!b || typeof b !== 'object' || typeof b.id !== 'string') continue;
      let cached: string | null = null;
      const text = () => (cached ??= Array.from(blocksToSearchText([{ ...b, children: [] }])).slice(0, REF_TEXT_CHARS).join(''));
      if (b.type === 'pageLink') addPage(b.props?.pageId);
      const c = b.content;
      if (Array.isArray(c)) walkInline(c, b, text);
      else if (c && typeof c === 'object' && c.type === 'tableContent' && Array.isArray(c.rows)) {
        for (const r of c.rows) for (const cell of Array.isArray(r?.cells) ? r.cells : []) walkInline(cell?.content, b, text);
      }
      walk(b.children);
    }
  };
  walk(blocks);
  if (self) pages.delete(self.toLowerCase());
  return { pages: [...pages], users };
}
