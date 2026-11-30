// ErNation markdown (and plain CommonMark/GFM from AIs) -> Block[]: a line-based block parser.
// One line is one block; deeper-indented lines that follow are its children (tabs, or 2/4 spaces).
import { markdownToInline, parseTag, unescapeText } from './markdown-inline';
import { BLOCK_SPECS, type BlockType } from './spec';
import type { Block, InlineContent, TableCell, TableContent } from './types';

type Line = { raw: string; indent: number; text: string };
type Parser = { lines: Line[]; i: number; newId: () => string; numbers: Map<Block, number> };

function toLine(raw: string): Line {
  let indent = 0;
  let k = 0;
  for (; k < raw.length; k++) {
    if (raw[k] === ' ') indent++;
    else if (raw[k] === '\t') indent = indent - (indent % 4) + 4;
    else break;
  }
  return { raw, indent, text: raw.slice(k) };
}

/** `raw` without up to `width` columns of leading whitespace (fenced code keeps deeper indentation). */
function dedent(raw: string, width: number): string {
  let col = 0;
  let k = 0;
  while (k < raw.length && col < width) {
    if (raw[k] === ' ') col++;
    else if (raw[k] === '\t') col = col - (col % 4) + 4;
    else break;
    k++;
  }
  return raw.slice(k);
}

function mk(p: Parser, type: BlockType, props: Block['props'] = {}, content?: InlineContent[]): Block {
  const spec = BLOCK_SPECS[type];
  const b: Block = { id: p.newId(), type, props: { ...spec.props, ...props }, children: [] };
  if (spec.content === 'inline') b.content = content ?? [];
  return b;
}

/** Splits trailing ` {color="…"}` / ` {align="…"}` groups off a text line. */
function splitTrailing(s: string): { text: string; props: Block['props'] } {
  const props: Block['props'] = {};
  let text = s;
  for (;;) {
    const m = /\s\{((?:\s*[a-zA-Z-]+="[^"]*")+)\s*\}\s*$/.exec(text);
    if (!m) break;
    for (const [, k, v] of m[1]!.matchAll(/([a-zA-Z-]+)="([^"]*)"/g)) {
      const value = unescapeText(v!);
      if (k === 'color') {
        if (value.endsWith('_background')) props.backgroundColor = value.slice(0, -'_background'.length);
        else props.textColor = value;
      } else if (k === 'align') props.textAlignment = value;
    }
    text = text.slice(0, m.index);
  }
  return { text, props };
}

/** Only the props this block type has. */
function own(type: BlockType, props: Block['props']): Block['props'] {
  return Object.fromEntries(Object.entries(props).filter(([k]) => k in BLOCK_SPECS[type].props));
}

function textBlock(p: Parser, type: BlockType, rest: string, props: Block['props'] = {}): Block {
  const { text, props: extra } = splitTrailing(rest);
  return mk(p, type, { ...props, ...own(type, extra) }, markdownToInline(text.trim() === '' ? '' : text.replace(/^[ \t]+/, '')));
}

function colorProp(v: string | undefined): string | undefined {
  if (v === undefined) return undefined;
  return v.endsWith('_background') ? v.slice(0, -'_background'.length) : v;
}

function splitRow(s: string): string[] {
  let t = s.trim();
  if (t.startsWith('|')) t = t.slice(1);
  if (t.endsWith('|') && !t.endsWith('\\|')) t = t.slice(0, -1);
  const cells: string[] = [];
  let cur = '';
  for (let i = 0; i < t.length; i++) {
    const c = t[i]!;
    if (c === '\\' && t[i + 1] === '|') {
      cur += '|';
      i++;
    } else if (c === '\\' && i + 1 < t.length) {
      cur += c + t[++i];
    } else if (c === '|') {
      cells.push(cur);
      cur = '';
    } else cur += c;
  }
  cells.push(cur);
  return cells.map((c) => c.trim());
}

const DELIM_CELL = /^:?-+:?$/;

function isDelimiterRow(s: string | undefined, cols: number): boolean {
  if (s === undefined || !s.includes('|')) return false;
  const cells = splitRow(s);
  return cells.length === cols && cells.every((c) => DELIM_CELL.test(c));
}

const cellOf = (content: InlineContent[], props: Partial<TableCell['props']> = {}): TableCell => ({
  type: 'tableCell',
  props: { backgroundColor: 'default', textColor: 'default', textAlignment: 'left', colspan: 1, rowspan: 1, ...props },
  content,
});

function gfmTable(p: Parser, w: number): Block {
  const header = splitRow(p.lines[p.i]!.text);
  const align = splitRow(p.lines[p.i + 1]!.text).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : 'left'));
  p.i += 2;
  const rows: string[][] = [header];
  while (p.i < p.lines.length) {
    const l = p.lines[p.i]!;
    if (l.indent !== w || !l.text.includes('|') || l.text.trim() === '') break;
    rows.push(splitRow(l.text));
    p.i++;
  }
  const n = header.length;
  const tc: TableContent = {
    type: 'tableContent',
    columnWidths: Array<null>(n).fill(null),
    headerRows: 1,
    rows: rows.map((r) => ({ cells: Array.from({ length: n }, (_, i) => cellOf(markdownToInline(r[i] ?? ''), { textAlignment: align[i] ?? 'left' })) })),
  };
  const b = mk(p, 'table');
  b.content = tc;
  return b;
}

function tagTable(p: Parser, t: string): Block {
  const tag = parseTag(t, 0);
  const a = tag?.attrs ?? {};
  p.i++;
  const rows: { cells: TableCell[] }[] = [];
  while (p.i < p.lines.length) {
    const s = p.lines[p.i]!.text.trim();
    p.i++;
    if (s === '</table>') break;
    if (!s.startsWith('<tr')) continue;
    const cells: TableCell[] = [];
    let pos = s.indexOf('>') + 1;
    for (;;) {
      const at = s.slice(pos).search(/<t[dh][\s>/]/);
      if (at < 0) break;
      const td = parseTag(s, pos + at);
      if (!td) break;
      const closeTag = `</${td.name}>`;
      const end = td.selfClosing ? td.end : s.indexOf(closeTag, td.end);
      const inner = td.selfClosing || end < 0 ? '' : s.slice(td.end, end);
      const num = (v: string | undefined) => (v !== undefined && Number.isFinite(Number(v)) && Number(v) >= 1 ? Number(v) : 1);
      cells.push(
        cellOf(markdownToInline(inner), {
          colspan: num(td.attrs.colspan),
          rowspan: num(td.attrs.rowspan),
          ...(td.attrs.color && { textColor: td.attrs.color }),
          ...(td.attrs.bg && { backgroundColor: td.attrs.bg }),
          ...(td.attrs.align && { textAlignment: td.attrs.align }),
        }),
      );
      pos = td.selfClosing || end < 0 ? td.end : end + closeTag.length;
    }
    rows.push({ cells });
  }
  const firstSpan = rows[0]?.cells.reduce((n, c) => n + c.props.colspan, 0) ?? 0;
  const widths = a.widths !== undefined ? a.widths.split(',').map((x) => (x.trim() === '' || !Number.isFinite(Number(x)) ? null : Number(x))) : Array<null>(firstSpan).fill(null);
  const tc: TableContent = { type: 'tableContent', columnWidths: widths, rows };
  const hr = Number(a['header-rows'] ?? 0);
  const hc = Number(a['header-cols'] ?? 0);
  if (hr > 0) tc.headerRows = hr;
  if (hc > 0) tc.headerCols = hc;
  const b = mk(p, 'table', a.color ? { textColor: a.color } : {});
  b.content = tc;
  return b;
}

function fenced(p: Parser, line: Line, f: string, info: string): Block {
  const ch = f[0]!;
  p.i++;
  const body: string[] = [];
  const closing = new RegExp(`^${ch === '`' ? '`' : '~'}{${f.length},}\\s*$`);
  while (p.i < p.lines.length) {
    const l = p.lines[p.i]!;
    p.i++;
    if (closing.test(l.text)) break;
    body.push(dedent(l.raw, line.indent));
  }
  const text = body.join('\n');
  const trimmed = info.trim();
  if (trimmed === 'mermaid') return mk(p, 'mermaid', { source: text });
  const lang = /^[^\s"]+/.exec(trimmed)?.[0];
  const props: Block['props'] = { language: lang && lang !== 'wrap' && !lang.startsWith('caption=') ? lang : 'text' };
  const rest = lang && props.language === lang ? trimmed.slice(lang.length) : trimmed;
  for (const m of rest.matchAll(/(?:^|\s)(?:(wrap)\b|caption="([^"]*)")/g)) {
    if (m[1]) props.wrap = true;
    else props.caption = unescapeText(m[2] ?? '');
  }
  return mk(p, 'codeBlock', props, text === '' ? [] : [{ type: 'text', text, styles: {} }]);
}

const MEDIA = new Set(['image', 'video', 'audio', 'file', 'pdf']);

function mediaBlock(p: Parser, type: BlockType, a: Record<string, string>): Block {
  const props: Block['props'] = {};
  const spec = BLOCK_SPECS[type].props;
  const set = (k: string, v: string | undefined) => {
    if (v !== undefined && k in spec) props[k] = typeof spec[k] === 'number' ? Number(v) || 0 : typeof spec[k] === 'boolean' ? v !== 'false' : v;
  };
  if (type === 'bookmark') for (const k of ['url', 'title', 'description', 'image', 'icon']) set(k, a[k]);
  else {
    set('url', a.src);
    set('name', a.name);
    set('caption', a.caption);
    set('previewWidth', a.width);
    set('textAlignment', a.align);
    set('alt', a.alt);
    set('link', a.link);
    set('backgroundColor', colorProp(a.color));
    set('showPreview', a.preview);
  }
  return mk(p, type, props);
}

/** The inner text of `<tag …>inner</tag>` on one line. */
function innerOf(t: string, end: number, name: string): string {
  const close = t.lastIndexOf(`</${name}>`);
  return close >= end ? t.slice(end, close) : t.slice(end);
}

/** Parses the block on the current line and everything it owns; may return several blocks. */
function parseBlock(p: Parser, line: Line): Block | Block[] | null {
  const t = line.text.trimEnd();
  const w = line.indent;
  const kids = (b: Block, closer: string | null = null) => {
    b.children = parseChildren(p, w, closer);
    return b;
  };
  if (/^<\/(details|columns?|table|callout)>$/.test(t)) {
    p.i++;
    return null;
  }
  const fence = /^(`{3,})([^`]*)$/.exec(t) ?? /^(~{3,})(.*)$/.exec(t);
  if (fence) return kids(fenced(p, line, fence[1]!, fence[2]!));
  if (t === '$$') {
    p.i++;
    const body: string[] = [];
    while (p.i < p.lines.length) {
      const l = p.lines[p.i]!;
      p.i++;
      if (l.text.trim() === '$$') break;
      body.push(dedent(l.raw, w));
    }
    return kids(mk(p, 'equation', { latex: body.join('\n') }));
  }
  const oneLineEq = /^\$\$(.+)\$\$$/.exec(t);
  if (oneLineEq) {
    p.i++;
    return kids(mk(p, 'equation', { latex: oneLineEq[1]!.trim() }));
  }
  if (t.startsWith('<')) {
    const tag = parseTag(t, 0);
    const name = tag?.name;
    if (tag && name === 'empty-block') {
      p.i++;
      const { props } = splitTrailing(t.slice(tag.end));
      return kids(mk(p, 'paragraph', own('paragraph', props)));
    }
    if (tag && (name === 'table_of_contents' || name === 'breadcrumb')) {
      p.i++;
      return kids(mk(p, name === 'breadcrumb' ? 'breadcrumb' : 'toc'));
    }
    if (tag && name === 'table') return kids(tagTable(p, t));
    if (tag && name === 'details') {
      p.i++;
      let rest = t.slice(tag.end);
      if (!rest.trim().startsWith('<summary>') && p.lines[p.i]?.text.trim().startsWith('<summary>')) rest = p.lines[p.i++]!.text.trim();
      rest = rest.trim();
      let summary = '';
      let after = rest;
      if (rest.startsWith('<summary>')) {
        const end = rest.indexOf('</summary>');
        summary = end >= 0 ? rest.slice('<summary>'.length, end) : rest.slice('<summary>'.length);
        after = end >= 0 ? rest.slice(end + '</summary>'.length) : '';
      }
      const { props } = splitTrailing(' ' + after.trim());
      const level = Number(tag.attrs.level);
      const b =
        tag.attrs.level !== undefined
          ? mk(p, 'heading', { ...own('heading', props), level: level >= 1 && level <= 6 ? level : 1, isToggleable: true }, markdownToInline(summary))
          : mk(p, 'toggleListItem', own('toggleListItem', props), markdownToInline(summary));
      return kids(b, '</details>');
    }
    if (tag && name === 'columns') {
      p.i++;
      const inner = parseChildren(p, w, '</columns>');
      const cols = inner.filter((c) => c.type === 'column');
      if (cols.length < 2) return inner.flatMap((c) => (c.type === 'column' ? c.children : [c]));
      const list = mk(p, 'columnList');
      list.children = cols;
      return [list, ...inner.filter((c) => c.type !== 'column')];
    }
    if (tag && name === 'column') {
      p.i++;
      const width = Number(tag.attrs.width);
      const col = mk(p, 'column', { width: Number.isFinite(width) && width > 0 ? width : 1 });
      col.children = parseChildren(p, w, '</column>');
      if (col.children.length === 0) col.children = [mk(p, 'paragraph')];
      return col;
    }
    if (tag && name === 'callout') {
      p.i++;
      const bg = colorProp(tag.attrs.color);
      const b = mk(p, 'callout', { ...(tag.attrs.icon !== undefined && { icon: tag.attrs.icon }), ...(bg !== undefined && { backgroundColor: bg }) }, markdownToInline(innerOf(t, tag.end, 'callout')));
      return kids(b);
    }
    if (tag && (MEDIA.has(name!) || name === 'bookmark')) {
      p.i++;
      return kids(mediaBlock(p, name as BlockType, tag.attrs));
    }
    if (tag && (name === 'page-link' || name === 'page')) {
      p.i++;
      const b = mk(p, name === 'page' ? 'subpage' : 'pageLink', { pageId: tag.attrs.id ?? '', label: unescapeText(innerOf(t, tag.end, name)) });
      return kids(b);
    }
  }
  p.i++;
  const heading = /^(#{1,6})(?:\s+(.*))?$/.exec(t);
  if (heading) {
    const { text, props } = splitTrailing(heading[2] ?? '');
    // An ATX closing sequence (`## Title ##`) is not part of the title; a literal # is escaped.
    const title = /^#+$/.test(text.trim()) ? '' : text.replace(/\s+#+\s*$/, '');
    return kids(mk(p, 'heading', { ...own('heading', props), level: heading[1]!.length }, markdownToInline(title)));
  }
  if (/^(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/.test(t)) return kids(mk(p, 'divider'));
  const check = /^[-*+]\s+\[([ xX])\](?:\s+(.*))?$/.exec(t);
  if (check) return kids(textBlock(p, 'checkListItem', check[2] ?? '', { checked: check[1] !== ' ' }));
  const bullet = /^[-*+](?:\s+(.*))?$/.exec(t);
  if (bullet) return kids(textBlock(p, 'bulletListItem', bullet[1] ?? ''));
  const numbered = /^(\d{1,9})[.)](?:\s+(.*))?$/.exec(t);
  if (numbered) {
    const b = textBlock(p, 'numberedListItem', numbered[2] ?? '');
    p.numbers.set(b, Number(numbered[1]));
    return kids(b);
  }
  const quote = /^>\s?(.*)$/.exec(t);
  if (quote) return kids(textBlock(p, 'quote', quote[1] ?? ''));
  if (t.includes('|') && isDelimiterRow(p.lines[p.i]?.text, splitRow(t).length)) {
    p.i--;
    return kids(gfmTable(p, w));
  }
  const image = /^!\[((?:[^\]\\]|\\.)*)\]\((\S+?)(?:\s+"[^"]*")?\)$/.exec(t);
  if (image) return kids(mk(p, 'image', { url: unescapeText(image[2]!), alt: unescapeText(image[1]!) }));
  return kids(textBlock(p, 'paragraph', t));
}

/** Numbered items: the first of a run sets `start` unless it is 1; a later one only when it breaks the count. */
function number(p: Parser, blocks: Block[]): void {
  let prev: number | null = null;
  for (const b of blocks) {
    const m = p.numbers.get(b);
    if (b.type !== 'numberedListItem' || m === undefined) {
      prev = null;
      continue;
    }
    if (prev === null) {
      if (m !== 1) b.props.start = m;
      prev = m;
    } else if (m === prev + 1 || m === prev) prev += 1;
    else {
      b.props.start = m;
      prev = m;
    }
  }
}

function parseChildren(p: Parser, ownerIndent: number, closer: string | null): Block[] {
  const out: Block[] = [];
  while (p.i < p.lines.length) {
    const line = p.lines[p.i]!;
    const t = line.text.trim();
    if (t === '') {
      p.i++;
      continue;
    }
    if (closer !== null && t === closer) {
      p.i++;
      break;
    }
    if (closer !== null ? line.indent < ownerIndent : line.indent <= ownerIndent) break;
    const b = parseBlock(p, line);
    if (Array.isArray(b)) out.push(...b);
    else if (b) out.push(b);
  }
  number(p, out);
  return out;
}

export function markdownToBlocks(md: string, newId: () => string): Block[] {
  const lines = md.replace(/\r\n?/g, '\n').split('\n').map(toLine);
  return parseChildren({ lines, i: 0, newId, numbers: new Map() }, -1, null);
}
