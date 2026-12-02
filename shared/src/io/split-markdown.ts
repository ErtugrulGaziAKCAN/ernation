import { blocksToMarkdown, markdownToBlocks } from '../blocks/markdown';
import { escapeText, keepEdgeSpace } from '../blocks/markdown-inline';
import { cutPart, firstCutAfter } from '../blocks/paging';
import type { Block, InlineContent, TableContent } from '../blocks/types';

// Markdown and text import (Task 10): the browser makes one page per file and writes its body in
// content appends of at most 200,000 characters (MAX_MARKDOWN_CHARS). A file is split only between
// two top-level blocks, by the rules MCP `fetch` cuts with (cutPart / firstCutAfter, F40).

/**
 * The largest Markdown file one import takes (F31): the largest dense-fixture file (short headings,
 * lists, to-dos, code and styled paragraphs; shared/test/fixtures/dense-markdown.ts) whose blocks
 * still fit one page's D1 copy (MAX_CONTENT_JSON_BYTES with its markdown, text and search body),
 * rounded down to 10 KB: 283,494 bytes fit, so 270 KB (shared/test/split-markdown.test.ts checks
 * that it fits and 280 KB does not). A larger file is refused before any request; a smaller one of
 * denser blocks can still end in page_content_full, which the import reports for that file.
 */
export const MARKDOWN_IMPORT_MAX_BYTES = 270 * 1024;

/** Characters read past the cap, so the line after a cut point can be checked. */
const LOOKAHEAD = 64;

/** Code points in `s` (a lone surrogate counts as one, as cutPart counts it). */
const codePoints = (s: string) => {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) i++;
    n++;
  }
  return n;
};

/**
 * `md` in parts of at most `max` UTF-16 units (the content route counts `markdown.length`), cut
 * only where cutPart and firstCutAfter allow: never inside an indented line, before a closing tag,
 * inside a GFM table or a fence. A single block larger than `max` stays whole (the server's
 * content_too_large then names that file). The parts joined are `md`.
 */
export function splitMarkdown(md: string, max: number): string[] {
  const parts: string[] = [];
  let rest = md;
  while (rest.length > 0) {
    if (rest.length <= max) {
      parts.push(rest);
      break;
    }
    // The cap in code points (what cutPart counts) that ends within `max` units.
    const cap = codePoints(rest.slice(0, max));
    const part = cutPart(rest.slice(0, max + LOOKAHEAD), cap, false) ?? firstCutAfter(rest, cap);
    parts.push(part);
    rest = rest.slice(part.length);
  }
  return parts;
}

/**
 * A link or media address an imported file may not keep (re-review N2 and its correction). The
 * address is read as a browser reads it: every U+0000–U+0020 character (controls, tab, line
 * breaks, space) removed and case folded, so `java\tscript:` or a leading U+0001 cannot hide a
 * scheme. Then only `http:`, `https:`, `mailto:` and `tel:` pass, and an address with no scheme
 * (a relative path, `#anchor`, `?query`, `//host` with the page's own scheme); anything else
 * (`javascript:`, `data:`, `file:`, `blob:`, an app's own scheme) is dropped. A Windows path such as
 * `C:\dosya.md` reads as scheme `c:` and is dropped too: it names a file on the writer's computer,
 * which no reader can open.
 */
export const isUnsafeLink = (url: string): boolean => {
  const u = url.replace(/[\u0000-\u0020]/g, '').toLowerCase();
  return /^[a-z][a-z0-9+.-]*:/.test(u) && !/^(https?|mailto|tel):/.test(u);
};

/** Inline content with unsafe links turned into their plain text. */
function safeInline(items: InlineContent[]): InlineContent[] {
  return items.flatMap((i) => (i.type === 'link' && isUnsafeLink(i.href) ? i.content : [i]));
}

/** A block with unsafe link targets and media addresses removed (children too). */
function safeBlock(b: Block): Block {
  const props = { ...b.props };
  for (const k of ['url', 'link', 'image', 'icon']) if (typeof props[k] === 'string' && isUnsafeLink(props[k] as string)) props[k] = '';
  let content = b.content;
  if (Array.isArray(content)) content = safeInline(content);
  else if (content && content.type === 'tableContent') {
    const t: TableContent = content;
    content = { ...t, rows: t.rows.map((r) => ({ ...r, cells: r.cells.map((c) => ({ ...c, content: safeInline(c.content) })) })) };
  }
  return { ...b, props, ...(content === undefined ? {} : { content }), children: b.children.map(safeBlock) };
}

/**
 * An imported Markdown file as the parts its page's content appends write (Task 10, review I1):
 * read into blocks first, as the server reads it (space-indented children, `~~~` fences, longer
 * fence closers), then written back as ErNation markdown (tab children, backtick fences), so
 * splitMarkdown's cut points, which know only that form, can never fall inside a child or a fence.
 * The parts read back as the file's own blocks. Links and media addresses whose scheme is not
 * http, https, mailto or tel are dropped on the way (a link keeps its text; relative paths stay).
 */
export function importMarkdownParts(md: string, max: number): string[] {
  const blocks = markdownToBlocks(md, () => crypto.randomUUID()).map(safeBlock);
  const canonical = blocksToMarkdown(blocks);
  return canonical === '' ? [] : splitMarkdown(canonical, max);
}

/**
 * A .txt file as ErNation markdown: one paragraph per line, its markdown-special characters
 * escaped (escapeText), a start that would read as another block (`-`, `+`, `|`, `:`, `1.`)
 * escaped, edge spaces kept, and an empty line as `<empty-block/>`. A final line break ends the
 * last line, as text editors write it.
 */
export function textToMarkdown(text: string): string {
  if (text === '') return '';
  const lines = text.replace(/(\r\n|\r|\n)$/, '').split(/\r\n|\r|\n/);
  return lines
    .map((line) => {
      if (line === '') return '<empty-block/>';
      const s = keepEdgeSpace(escapeText(line));
      return /^[-+|:]/.test(s) ? `\\${s}` : s.replace(/^(\d+)([.)])/, '$1\\$2');
    })
    .join('\n');
}
