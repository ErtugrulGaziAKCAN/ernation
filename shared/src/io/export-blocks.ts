// A page body as an export writes it (Plan 6 Task 9): references point at the exported files or at
// the page's address, and a reference the reader cannot see says only that it is inaccessible (F1):
// no link, no label, no id. The result goes through blocksToMarkdown.
import { buttonTemplate } from '../blocks/button';
import type { Block, InlineContent, Link, StyledText, TableContent } from '../blocks/types';

export type ExportCtx = {
  /** The workspace's address, for pages and files the export does not hold. */
  origin: string;
  /** Whether the reader can see page (or database) `id`. */
  visible(id: string): boolean;
  /** The exported Markdown file of page `id`, relative to the page being written; null when not exported. */
  pagePath(id: string): string | null;
  /** The exported CSV of database `id`, relative to the page being written; null when not exported. */
  databasePath(id: string): string | null;
  /** The exported copy of file `url` (`/api/files/…`), relative to the page being written; null when not exported. */
  filePath(url: string): string | null;
  /** "Erişilemeyen sayfa" / "Inaccessible page". */
  inaccessible: string;
};

const MEDIA: ReadonlySet<string> = new Set(['image', 'video', 'audio', 'file', 'pdf']);
const FILES = '/api/files/';
const PAGE_HREF = /^(?:https?:\/\/[^/]+)?\/p\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[?#].*)?$/i;
const COLORS = { backgroundColor: 'default', textColor: 'default', textAlignment: 'left' } as const;

/** A relative path as a link target: spaces, `%` and `#` encoded in each segment. */
const pathHref = (path: string) => path.split('/').map((s) => s.replace(/[%# ]/g, encodeURIComponent)).join('/');
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const run = (text: string): StyledText => ({ type: 'text', text, styles: {} });
const link = (href: string, text: string): Link => ({ type: 'link', href, content: [run(text)] });
const paragraph = (id: string, content: InlineContent[], children: Block[]): Block => ({ id, type: 'paragraph', props: { ...COLORS }, content, children });

/** The page id a link's address names (`/p/<id>` here or on any origin), or null. */
function pageOfHref(href: string): string | null {
  return PAGE_HREF.exec(href)?.[1]?.toLowerCase() ?? null;
}

/**
 * Every page and database id `blocks` refer to (page mentions, page links, sub-pages, database
 * blocks and `/p/<id>` links, button templates and table cells included), once each: the ids an
 * export asks the server about (POST /api/export/visible).
 */
export function refIds(blocks: Block[]): string[] {
  const out = new Set<string>();
  const inline = (items: unknown) => {
    if (!Array.isArray(items)) return;
    for (const i of items as InlineContent[]) {
      if (!i || typeof i !== 'object') continue;
      if (i.type === 'mention' && i.props?.kind === 'page' && i.props.id) out.add(i.props.id);
      else if (i.type === 'link' && typeof i.href === 'string') {
        const id = pageOfHref(i.href);
        if (id) out.add(id);
      }
    }
  };
  const walk = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const b of list as Block[]) {
      if (!b || typeof b !== 'object') continue;
      if ((b.type === 'subpage' || b.type === 'pageLink') && str(b.props?.pageId)) out.add(str(b.props.pageId));
      if (b.type === 'database' && str(b.props?.databaseId)) out.add(str(b.props.databaseId));
      if (Array.isArray(b.content)) inline(b.content);
      else if (b.content?.type === 'tableContent') for (const r of b.content.rows ?? []) for (const c of r.cells ?? []) inline(c.content);
      if (b.type === 'button') walk(buttonTemplate(b));
      walk(b.children);
    }
  };
  walk(blocks);
  return [...out];
}

/** `blocks` rewritten for an export through `ctx` (see the header). */
export function exportBlocks(blocks: Block[], ctx: ExportCtx): Block[] {
  const origin = ctx.origin.replace(/\/+$/, '');
  const pageUrl = (id: string) => `${origin}/p/${id}`;
  const pageHref = (id: string) => {
    const path = ctx.pagePath(id);
    return path === null ? pageUrl(id) : pathHref(path);
  };
  const fileHref = (url: string) => {
    if (!url.startsWith(FILES)) return url;
    const path = ctx.filePath(url);
    return path === null ? origin + url : pathHref(path);
  };

  const inline = (items: InlineContent[]): InlineContent[] =>
    items.map((i): InlineContent => {
      if (i.type === 'mention' && i.props.kind === 'page') {
        if (!ctx.visible(i.props.id)) return run(ctx.inaccessible);
        const href = pageHref(i.props.id);
        return link(href, i.props.label || href);
      }
      if (i.type === 'link') {
        const id = pageOfHref(i.href);
        if (id !== null) {
          // A link to a page: to its file or address, or (unseen) only its text, never the id.
          if (!ctx.visible(id)) return i.content.length ? { ...i.content[0]!, text: i.content.map((c) => c.text).join('') } : run(ctx.inaccessible);
          return { ...i, href: pageHref(id) };
        }
        return i.href.startsWith('/') ? { ...i, href: i.href.startsWith(FILES) ? fileHref(i.href) : origin + i.href } : i;
      }
      return i;
    });

  const table = (tc: TableContent): TableContent => ({ ...tc, rows: tc.rows.map((r) => ({ ...r, cells: r.cells.map((c) => ({ ...c, content: inline(c.content) })) })) });

  const block = (b: Block): Block => {
    const children = list(b.children ?? []);
    switch (b.type) {
      case 'subpage':
      case 'pageLink': {
        const id = str(b.props.pageId);
        if (!ctx.visible(id)) return paragraph(b.id, [run(ctx.inaccessible)], children);
        const href = pageHref(id);
        return paragraph(b.id, [link(href, str(b.props.label) || href)], children);
      }
      case 'database': {
        // Never a <database> tag: a re-import would link it to the original database (F9).
        const id = str(b.props.databaseId);
        if (!ctx.visible(id)) return paragraph(b.id, [run(ctx.inaccessible)], children);
        const path = ctx.databasePath(id);
        if (path === null) return paragraph(b.id, [link(pageUrl(id), pageUrl(id))], children);
        const name = path.split('/').pop()!.replace(/\.csv$/i, '');
        return paragraph(b.id, [link(pathHref(path), name)], children);
      }
      case 'button':
        // A labelled section: the button's fence, its template rewritten like the page.
        return { ...b, props: { ...b.props, blocks: JSON.stringify(list(buttonTemplate(b))) }, children };
      default: {
        const out: Block = { ...b, children };
        if (MEDIA.has(b.type) && typeof b.props.url === 'string') out.props = { ...b.props, url: fileHref(b.props.url) };
        if (Array.isArray(b.content)) out.content = inline(b.content);
        else if (b.content?.type === 'tableContent') out.content = table(b.content);
        return out;
      }
    }
  };
  const list = (bs: Block[]): Block[] => bs.map(block);
  return list(blocks);
}
