// Plain text of a page: one line per block with text, table cells joined by tabs.
import type { Block, InlineContent } from './types';

/**
 * `refs`: whether page-reference labels count. They are the referenced page's title as the writer
 * saw it, so a reader who cannot see that page must never match or read them (F1).
 */
type Opts = { refs: boolean };

function inlineText(items: InlineContent[], o: Opts): string {
  return items
    .map((i) => {
      if (i.type === 'text') return i.text;
      if (i.type === 'link') return i.content.map((c) => c.text).join('');
      if (i.type === 'mention') return i.props.kind === 'page' && !o.refs ? '' : i.props.label || i.props.date;
      return i.props.latex;
    })
    .join('');
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');

function blockText(b: Block, o: Opts): string {
  const c = b.content;
  if (Array.isArray(c)) return inlineText(c, o);
  if (c && c.type === 'tableContent') return c.rows.map((r) => r.cells.map((cell) => inlineText(cell.content, o)).join('\t')).join('\n');
  const p = b.props;
  switch (b.type) {
    case 'equation':
      return str(p.latex);
    case 'mermaid':
      return str(p.source);
    case 'image':
    case 'video':
    case 'audio':
    case 'file':
    case 'pdf':
      return [str(p.caption), str(p.name)].filter(Boolean).join(' ');
    case 'bookmark':
      return [str(p.title), str(p.description), str(p.url)].filter(Boolean).join(' ');
    case 'pageLink':
    case 'subpage':
      return o.refs ? str(p.label) : '';
    case 'button':
      // Only the name: the template is not on the page until a click inserts it.
      return str(p.name);
    default:
      return '';
  }
}

function toText(blocks: Block[], o: Opts): string {
  const lines: string[] = [];
  const walk = (list: Block[]) => {
    for (const b of list) {
      const t = blockText(b, o);
      if (t.length > 0) lines.push(t);
      walk(b.children);
    }
  };
  walk(blocks);
  // No raw NUL in content_text / search_body (SQLite string functions stop at it).
  return lines.join('\n').replace(/\u0000/g, '');
}

/** Every text of the blocks, page-reference labels included (the history diff's view of a block). */
export function blocksToText(blocks: Block[]): string {
  return toText(blocks, { refs: true });
}

/**
 * The text search reads (`content_text`, `search_body`, snippets; F1): `blocksToText` without
 * page-reference labels. Page mentions, `pageLink` and `subpage` labels and `database` blocks
 * contribute nothing; user mention names stay (P4-R65).
 */
export function blocksToSearchText(blocks: Block[]): string {
  return toText(blocks, { refs: false });
}

/** A rich text value's text as search reads it (no page-mention labels; F1). */
export function inlineSearchText(items: InlineContent[]): string {
  return inlineText(items, { refs: false });
}
