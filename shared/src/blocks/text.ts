// Plain text of a page, for search: one line per block with text, table cells joined by tabs.
import type { Block, InlineContent } from './types';

/**
 * `refs`: whether page-reference labels count (page mentions, pageLink and subpage labels). They
 * do in `blocksToText`; `blocksToSearchText` leaves them out (F1), so a label naming a page the
 * reader cannot see is never matched or shown.
 */
function inlineText(items: InlineContent[], refs: boolean): string {
  return items
    .map((i) => {
      if (i.type === 'text') return i.text;
      if (i.type === 'link') return i.content.map((c) => c.text).join('');
      if (i.type === 'mention') return !refs && i.props.kind === 'page' ? '' : i.props.label || i.props.date;
      return i.props.latex;
    })
    .join('');
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');

function blockText(b: Block, refs: boolean): string {
  const c = b.content;
  if (Array.isArray(c)) return inlineText(c, refs);
  if (c && c.type === 'tableContent') return c.rows.map((r) => r.cells.map((cell) => inlineText(cell.content, refs)).join('\t')).join('\n');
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
      return refs ? str(p.label) : '';
    case 'button':
      // Only the name: the template is not on the page until a click inserts it.
      return str(p.name);
    default:
      return '';
  }
}

function textOf(blocks: Block[], refs: boolean): string {
  const lines: string[] = [];
  const walk = (list: Block[]) => {
    for (const b of list) {
      const t = blockText(b, refs);
      if (t.length > 0) lines.push(t);
      walk(b.children);
    }
  };
  walk(blocks);
  // No raw NUL in content_text / search_body (SQLite string functions stop at it).
  return lines.join('\n').replace(/\u0000/g, '');
}

export function blocksToText(blocks: Block[]): string {
  return textOf(blocks, true);
}

/**
 * `blocksToText` without page-reference labels (F1): page mentions, pageLink and subpage labels
 * and `database` blocks contribute nothing; user mention names stay (P4-R65). Snippets
 * (notifications, the Inbox) and the comment `body_text` use it.
 */
export function blocksToSearchText(blocks: Block[]): string {
  return textOf(blocks, false);
}
