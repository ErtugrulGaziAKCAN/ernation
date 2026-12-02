// Block[] -> ErNation markdown (see markdown.ts for the dialect).
import { buttonTemplate } from './button';
import { attrs, escAttr, escapeLabel, HIDDEN_REF, inlineToMarkdown, keepEdgeSpace } from './markdown-inline';
import type { Block, InlineContent, TableContent } from './types';

const COLOR_ATTR = (bg: string) => (bg === 'default' ? 'default' : `${bg}_background`);
const MEDIA = new Set(['image', 'video', 'audio', 'file', 'pdf']);

/** ` {color="red"} {color="red_background"} {align="center"}` for the non-default ones. */
function trailing(p: Block['props']): string {
  let s = '';
  if (typeof p.textColor === 'string' && p.textColor !== 'default') s += ` {color="${escAttr(p.textColor)}"}`;
  if (typeof p.backgroundColor === 'string' && p.backgroundColor !== 'default') s += ` {color="${escAttr(COLOR_ATTR(p.backgroundColor))}"}`;
  if (typeof p.textAlignment === 'string' && p.textAlignment !== 'left') s += ` {align="${escAttr(p.textAlignment)}"}`;
  return s;
}

const inline = (b: Block): InlineContent[] => (Array.isArray(b.content) ? b.content : []);
const lineText = (b: Block) => keepEdgeSpace(inlineToMarkdown(inline(b)));
const str = (v: unknown) => (typeof v === 'string' ? v : '');
/** Lines of plain text; `\r\n` and `\r` are written as line breaks. */
const lines = (s: string) => s.replace(/\r\n?/g, '\n');
const plainText = (b: Block) => lines(inline(b).map((i) => (i.type === 'text' ? i.text : '')).join(''));

/** A paragraph must not start like another block, nor like a GFM table delimiter row (`|`, `:`). */
function paragraphStart(s: string): string {
  if (/^[-+|:]/.test(s)) return '\\' + s;
  return s.replace(/^(\d+)([.)])/, '$1\\$2');
}

function fence(text: string, info: string, ind: string, out: string[]): void {
  const longest = (text.match(/`+/g) ?? []).reduce((m, r) => Math.max(m, r.length), 0);
  const f = '`'.repeat(Math.max(3, longest + 1));
  out.push(ind + f + info);
  if (text !== '') for (const l of text.split('\n')) out.push(ind + l);
  out.push(ind + f);
}

function isGfm(tc: TableContent): boolean {
  if (tc.headerRows !== 1 || (tc.headerCols ?? 0) > 0) return false;
  if (tc.columnWidths.some((w) => w !== null)) return false;
  const cols = tc.rows[0]?.cells.length ?? 0;
  if (cols === 0 || tc.columnWidths.length !== cols) return false;
  for (const r of tc.rows) {
    if (r.cells.length !== cols) return false;
    for (const c of r.cells) {
      const p = c.props;
      if (p.colspan !== 1 || p.rowspan !== 1 || p.backgroundColor !== 'default' || p.textColor !== 'default') return false;
    }
  }
  for (let i = 0; i < cols; i++) {
    const a = new Set(tc.rows.map((r) => r.cells[i]!.props.textAlignment));
    if (a.size !== 1 || ![...a].every((x) => x === 'left' || x === 'center' || x === 'right')) return false;
  }
  return true;
}

function table(b: Block, ind: string, out: string[]): void {
  const tc = b.content as TableContent;
  const color = str(b.props.textColor);
  if (color === 'default' && isGfm(tc)) {
    const row = (cells: string[]) => `${ind}| ${cells.join(' | ')} |`;
    const cellsOf = (i: number) => tc.rows[i]!.cells.map((c) => keepEdgeSpace(inlineToMarkdown(c.content, true)));
    out.push(row(cellsOf(0)));
    out.push(row(tc.rows[0]!.cells.map((_, i) => ({ left: '---', center: ':---:', right: '---:' })[tc.rows[0]!.cells[i]!.props.textAlignment as 'left'])));
    for (let r = 1; r < tc.rows.length; r++) out.push(row(cellsOf(r)));
    return;
  }
  const widths = tc.columnWidths.some((w) => w !== null) ? tc.columnWidths.map((w) => (w === null ? '' : String(w))).join(',') : undefined;
  out.push(
    `${ind}<table${attrs([
      ['header-rows', String(tc.headerRows ?? 0)],
      ['header-cols', String(tc.headerCols ?? 0)],
      ['widths', widths],
      ['color', color !== 'default' ? color : undefined],
    ])}>`,
  );
  for (const r of tc.rows) {
    const cells = r.cells.map((c) => {
      const p = c.props;
      const a = attrs([
        ['colspan', p.colspan !== 1 ? String(p.colspan) : undefined],
        ['rowspan', p.rowspan !== 1 ? String(p.rowspan) : undefined],
        ['color', p.textColor !== 'default' ? p.textColor : undefined],
        ['bg', p.backgroundColor !== 'default' ? p.backgroundColor : undefined],
        ['align', p.textAlignment !== 'left' ? p.textAlignment : undefined],
      ]);
      return `<td${a}>${inlineToMarkdown(c.content)}</td>`;
    });
    out.push(`${ind}\t<tr>${cells.join('')}</tr>`);
  }
  out.push(`${ind}</table>`);
}

function mediaTag(b: Block): string {
  const p = b.props;
  // A file of a page the reader cannot see (markdown-edit.ts maskBlocks): nothing of it.
  if (p.url === HIDDEN_REF) return `<${b.type} hidden/>`;
  const opt = (v: unknown, d: unknown) => (v !== undefined && v !== d ? String(v) : undefined);
  return `<${b.type}${attrs([
    ['src', str(p.url)],
    ['name', opt(p.name, '')],
    ['caption', opt(p.caption, '')],
    ['width', opt(p.previewWidth, 0)],
    ['align', opt(p.textAlignment, 'left')],
    ['alt', opt(p.alt, '')],
    ['link', opt(p.link, '')],
    ['color', p.backgroundColor !== undefined && p.backgroundColor !== 'default' ? COLOR_ATTR(str(p.backgroundColor)) : undefined],
    ['preview', p.showPreview === false ? 'false' : undefined],
  ])}/>`;
}

function writeBlock(b: Block, depth: number, out: string[], number: number | undefined): void {
  const ind = '\t'.repeat(depth);
  const p = b.props;
  const children = (d = depth + 1) => writeList(b.children, d, out);
  switch (b.type) {
    case 'paragraph': {
      const text = lineText(b);
      out.push(ind + (text === '' ? '<empty-block/>' : paragraphStart(text)) + trailing(p));
      return children();
    }
    case 'heading': {
      const level = typeof p.level === 'number' ? p.level : 1;
      if (p.isToggleable === true) {
        out.push(`${ind}<details level="${level}"><summary>${lineText(b)}</summary>${trailing(p)}`);
        children();
        out.push(`${ind}</details>`);
        return;
      }
      const text = lineText(b);
      out.push(ind + '#'.repeat(level) + (text ? ' ' + text : '') + trailing(p));
      return children();
    }
    case 'toggleListItem':
      out.push(`${ind}<details><summary>${lineText(b)}</summary>${trailing(p)}`);
      children();
      out.push(`${ind}</details>`);
      return;
    case 'bulletListItem':
    case 'numberedListItem':
    case 'checkListItem':
    case 'quote': {
      const marker =
        b.type === 'bulletListItem' ? '-' : b.type === 'numberedListItem' ? `${number}.` : b.type === 'checkListItem' ? (p.checked ? '- [x]' : '- [ ]') : '>';
      const text = lineText(b);
      out.push(ind + marker + (text ? ' ' + text : '') + trailing(p));
      return children();
    }
    case 'codeBlock': {
      const lang = str(p.language) || 'text';
      const caption = str(p.caption);
      // A language that is not one plain word, or is a flag word, goes in an attribute, so it reads back.
      const langToken = /^[^\s"`=]+$/.test(lang) && lang !== 'wrap' ? lang : `lang="${escAttr(lang)}"`;
      let info = lang === 'text' && !p.wrap && !caption ? '' : langToken + (p.wrap ? ' wrap' : '') + (caption ? ` caption="${escAttr(caption)}"` : '');
      // A plain ```mermaid fence is a diagram; mark a code block in that language as code.
      if (info === 'mermaid') info = 'mermaid caption=""';
      // The same for the button fence: the reader takes `ernation-button` without a caption as a button.
      if (lang === 'ernation-button' && !caption) info += ' caption=""';
      fence(plainText(b), info, ind, out);
      return children();
    }
    case 'mermaid':
      fence(lines(str(p.source)), 'mermaid', ind, out);
      return children();
    case 'equation':
      out.push(ind + '$$');
      for (const l of lines(str(p.latex)).split('\n')) out.push(ind + l);
      out.push(ind + '$$');
      return children();
    case 'divider':
      out.push(ind + '---');
      return children();
    case 'table':
      table(b, ind, out);
      return children();
    case 'bookmark':
      // A bookmark of a page the reader cannot see (markdown-edit.ts maskBlocks): nothing of it.
      if (p.url === HIDDEN_REF) {
        out.push(`${ind}<bookmark hidden/>`);
        return children();
      }
      out.push(
        `${ind}<bookmark${attrs([
          ['url', str(p.url)],
          ['title', str(p.title) || undefined],
          ['description', str(p.description) || undefined],
          ['image', str(p.image) || undefined],
          ['icon', str(p.icon) || undefined],
        ])}/>`,
      );
      return children();
    case 'columnList':
      out.push(ind + '<columns>');
      children();
      out.push(ind + '</columns>');
      return;
    case 'column':
      out.push(`${ind}<column width="${typeof p.width === 'number' ? p.width : 1}">`);
      children();
      out.push(ind + '</column>');
      return;
    case 'callout':
      out.push(`${ind}<callout${attrs([['icon', str(p.icon)], ['color', COLOR_ATTR(str(p.backgroundColor) || 'default')]])}>${lineText(b)}</callout>`);
      return children();
    case 'toc':
      out.push(ind + '<table_of_contents/>');
      return children();
    case 'breadcrumb':
      out.push(ind + '<breadcrumb/>');
      return children();
    case 'pageLink':
    case 'subpage': {
      const tag = b.type === 'pageLink' ? 'page-link' : 'page';
      const ref = p.pageId === HIDDEN_REF ? ' hidden' : attrs([['id', str(p.pageId)]]);
      out.push(`${ind}<${tag}${ref}>${escapeLabel(str(p.label))}</${tag}>`);
      return children();
    }
    case 'button': {
      // The template is the fence's body, written as markdown; the fence outgrows any backtick run in it.
      const body: string[] = [];
      writeList(buttonTemplate(b), 0, body);
      const pos = str(p.position) === 'above' ? 'above' : 'below';
      fence(body.join('\n'), 'ernation-button' + attrs([['name', str(p.name)], ['icon', str(p.icon)], ['position', pos]]), ind, out);
      return children();
    }
    case 'database':
      // An inline database (its own block) or a linked view of one (F32): no text of its own.
      out.push(p.databaseId === HIDDEN_REF ? `${ind}<database hidden/>` : `${ind}<database${attrs([['id', str(p.databaseId)], ['link', str(p.linkId) || undefined]])}/>`);
      return children();
    default:
      if (MEDIA.has(b.type)) out.push(ind + mediaTag(b));
      return children();
  }
}

/** A table written as GFM rows: any line after it that holds a `|` would be read as one more row. */
const gfmTable = (b: Block) => b.type === 'table' && !Array.isArray(b.content) && b.content?.type === 'tableContent' && isGfm(b.content);

function writeList(blocks: Block[], depth: number, out: string[]): void {
  let prev: number | null = null;
  let afterGfm = false;
  for (const b of blocks) {
    // A blank line ends a GFM table (the reader skips it): the next block, a table or a line with a
    // `|`, is never read as more of its rows (Task 10 re-review N1).
    if (afterGfm) out.push('');
    afterGfm = gfmTable(b);
    let number: number | undefined;
    if (b.type === 'numberedListItem') {
      number = typeof b.props.start === 'number' ? b.props.start : prev === null ? 1 : prev + 1;
    }
    writeBlock(b, depth, out, number);
    prev = number ?? null;
  }
}

/**
 * Text, labels, attributes and link targets write U+0000 as `&#0;` (read back as U+0000). Code,
 * equations and diagrams have no escapes in markdown: a NUL there becomes U+FFFD. Either way the
 * markdown never holds a raw NUL (SQLite's length() and substr() would stop at it).
 */
export function blocksToMarkdown(blocks: Block[]): string {
  const out: string[] = [];
  writeList(blocks, 0, out);
  return out.join('\n').replace(/\u0000/g, '\uFFFD');
}
