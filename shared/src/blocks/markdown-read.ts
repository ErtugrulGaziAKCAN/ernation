// ErNation markdown (and plain CommonMark/GFM from AIs) -> Block[]: a line-based block parser.
// One line is one block; deeper-indented lines that follow are its children (tabs, or 2/4 spaces).
// Input is untrusted. The output is always a document BlockNote accepts: layout and tables are
// normalised, nesting stops at MAX_DEPTH (deeper lines become siblings at the last level), an
// unclosed container is read as text from its opening line, and the work is linear in the input.
import { closersOutsideCode, HIDDEN_REF, markdownToInline, parseTag, unescapeText } from './markdown-inline';
import { BLOCK_SPECS, MAX_DEPTH, MAX_TABLE_SPAN, type BlockType } from './spec';
import type { Block, InlineContent, TableCell, TableContent } from './types';

type Line = { raw: string; indent: number; text: string };
type Parser = {
  lines: Line[];
  i: number;
  newId: () => string;
  /** Reading the body of an `ernation-button` fence: a button fence in it is not read further. */
  inButton: boolean;
  numbers: Map<Block, number>;
  /** For a container's opening line: the line of its closer, or -1 when it has none. */
  closeOf: Map<number, number>;
};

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

const FENCE_BACKTICK = /^(`{3,})([^`]*)$/;
const FENCE_TILDE = /^(~{3,})(.*)$/;
const fenceOf = (t: string) => FENCE_BACKTICK.exec(t) ?? FENCE_TILDE.exec(t);
/** A closing fence: the opening character, at least as many times, then nothing. */
const isFenceClose = (t: string, f: string) => new RegExp(`^${f[0] === '`' ? '`' : '~'}{${f.length},}\\s*$`).test(t);

type Kind = 'details' | 'columns' | 'column' | 'table';
function openerKind(t: string): Kind | null {
  if (/^<details[\s>]/.test(t)) return 'details';
  if (/^<columns>/.test(t)) return 'columns';
  if (/^<column[\s>]/.test(t)) return 'column';
  if (/^<table[\s>]/.test(t)) return 'table';
  return null;
}
const CLOSER = /^<\/(details|columns|column|table)>$/;

/** One pass: pairs container openers with their closers (code fences and $$ blocks skipped). */
function pairContainers(lines: Line[]): Map<number, number> {
  const closeOf = new Map<number, number>();
  const stack: { kind: Kind; line: number }[] = [];
  const open: Record<Kind, number> = { details: 0, columns: 0, column: 0, table: 0 };
  let fence: string | null = null;
  let math = false;
  lines.forEach((l, i) => {
    const t = l.text.trim();
    if (fence !== null) {
      if (isFenceClose(t, fence)) fence = null;
      return;
    }
    if (math) {
      if (t === '$$') math = false;
      return;
    }
    const f = fenceOf(t);
    if (f) {
      fence = f[1]!;
      return;
    }
    if (t === '$$') {
      math = true;
      return;
    }
    const kind = openerKind(t);
    if (kind) {
      closeOf.set(i, -1);
      stack.push({ kind, line: i });
      open[kind]++;
      return;
    }
    const c = CLOSER.exec(t);
    // A closer with no open container of its kind costs nothing; otherwise every entry it pops
    // was pushed once, so the whole pass is linear.
    if (!c || open[c[1] as Kind] === 0) return;
    for (;;) {
      const top = stack.pop()!;
      open[top.kind]--;
      if (top.kind === c[1]) {
        closeOf.set(top.line, i);
        break;
      }
    }
  });
  return closeOf;
}

function mk(p: Parser, type: BlockType, props: Block['props'] = {}, content?: InlineContent[]): Block {
  const spec = BLOCK_SPECS[type];
  const b: Block = { id: p.newId(), type, props: { ...spec.props, ...props }, children: [] };
  if (spec.content === 'inline') b.content = content ?? [];
  return b;
}

const isWs = (c: string | undefined) => c === ' ' || c === '\t';
const ATTR_GROUP = /^(?:\s*[a-zA-Z-]+="[^"]*")+\s*$/;

/** Splits trailing ` {color="…"}` / ` {align="…"}` groups off a text line (each group costs its own length). */
function splitTrailing(s: string): { text: string; props: Block['props'] } {
  const props: Block['props'] = {};
  let end = s.length;
  for (;;) {
    let e = end;
    while (e > 0 && isWs(s[e - 1])) e--;
    if (e === 0 || s[e - 1] !== '}') break;
    const open = s.lastIndexOf('{', e - 1);
    if (open < 1 || !/\s/.test(s[open - 1]!)) break;
    const inner = s.slice(open + 1, e - 1);
    if (!ATTR_GROUP.test(inner)) break;
    for (const [, k, v] of inner.matchAll(/([a-zA-Z-]+)="([^"]*)"/g)) {
      const value = unescapeText(v!);
      if (k === 'color') {
        if (value.endsWith('_background')) props.backgroundColor ??= value.slice(0, -'_background'.length);
        else props.textColor ??= value;
      } else if (k === 'align') props.textAlignment ??= value;
    }
    end = open - 1;
    while (end > 0 && isWs(s[end - 1])) end--;
  }
  return { text: s.slice(0, end), props };
}

/** Only the props this block type has. */
function own(type: BlockType, props: Block['props']): Block['props'] {
  return Object.fromEntries(Object.entries(props).filter(([k]) => k in BLOCK_SPECS[type].props));
}

function textBlock(p: Parser, type: BlockType, rest: string, props: Block['props'] = {}): Block {
  const { text, props: extra } = splitTrailing(rest);
  return mk(p, type, { ...props, ...own(type, extra) }, markdownToInline(text.trim() === '' ? '' : text.replace(/^[ \t]+/, '')));
}

/** A heading's text without an ATX closing sequence (`## Title ##`); a literal # is escaped. */
function headingTitle(text: string): string {
  let e = text.length;
  while (e > 0 && isWs(text[e - 1])) e--;
  let h = e;
  while (h > 0 && text[h - 1] === '#') h--;
  if (h === e) return text;
  if (h === 0) return '';
  if (!isWs(text[h - 1])) return text;
  while (h > 0 && isWs(text[h - 1])) h--;
  return text.slice(0, h);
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

const wholeSpan = (v: string | undefined) => {
  const n = v === undefined ? 1 : Number(v);
  return Number.isInteger(n) && n >= 1 ? n : 1;
};

/** The cells of one `<tr>…</tr>` line; linear in its length however many cells are left open. */
function rowCells(s: string): TableCell[] {
  const cells: TableCell[] = [];
  const closers = closersOutsideCode(s, ['</td>', '</th>']);
  let next = 0;
  const open = /<t[dh][\s>/]/g;
  open.lastIndex = s.indexOf('>') + 1;
  for (;;) {
    const m = open.exec(s);
    if (!m) break;
    const td = parseTag(s, m.index);
    if (!td) continue;
    let inner = '';
    let after = td.end;
    if (!td.selfClosing) {
      while (next < closers.length && (closers[next]!.pos < td.end || closers[next]!.sub !== `</${td.name}>`)) next++;
      const c = closers[next];
      if (c) {
        inner = s.slice(td.end, c.pos);
        after = c.pos + c.sub.length;
        next++;
      }
    }
    cells.push(
      cellOf(markdownToInline(inner), {
        colspan: wholeSpan(td.attrs.colspan),
        rowspan: wholeSpan(td.attrs.rowspan),
        ...(td.attrs.color && { textColor: td.attrs.color }),
        ...(td.attrs.bg && { backgroundColor: td.attrs.bg }),
        ...(td.attrs.align && { textAlignment: td.attrs.align }),
      }),
    );
    open.lastIndex = after;
  }
  return cells;
}

function tagTable(p: Parser, t: string): Block {
  const a = parseTag(t, 0)?.attrs ?? {};
  p.i++;
  const rows: { cells: TableCell[] }[] = [];
  while (p.i < p.lines.length) {
    const s = p.lines[p.i]!.text.trim();
    p.i++;
    if (s === '</table>') break;
    if (!s.startsWith('<tr')) continue;
    const cells = rowCells(s);
    if (cells.length > 0) rows.push({ cells });
  }
  // BlockNote needs a row with a cell; a table without one is read as an empty paragraph.
  if (rows.length === 0) return mk(p, 'paragraph');
  const widthsAttr = a.widths?.split(',').map((x) => (x.trim() === '' || !Number.isFinite(Number(x)) ? null : Number(x)));
  const cols = rows.reduce((m, r) => Math.max(m, r.cells.length), widthsAttr?.length ?? 0);
  rows.forEach((r, ri) =>
    r.cells.forEach((c) => {
      c.props.colspan = Math.min(c.props.colspan, cols, MAX_TABLE_SPAN);
      c.props.rowspan = Math.min(c.props.rowspan, rows.length - ri, MAX_TABLE_SPAN);
    }),
  );
  const firstSpan = rows[0]!.cells.reduce((n, c) => n + c.props.colspan, 0);
  const tc: TableContent = { type: 'tableContent', columnWidths: widthsAttr ?? Array<null>(firstSpan).fill(null), rows };
  const hr = Number(a['header-rows'] ?? 0);
  const hc = Number(a['header-cols'] ?? 0);
  if (Number.isInteger(hr) && hr > 0) tc.headerRows = hr;
  if (Number.isInteger(hc) && hc > 0) tc.headerCols = hc;
  const b = mk(p, 'table', a.color ? { textColor: a.color } : {});
  b.content = tc;
  return b;
}

function fenced(p: Parser, line: Line, f: string, info: string): Block {
  p.i++;
  const body: string[] = [];
  while (p.i < p.lines.length) {
    const l = p.lines[p.i]!;
    p.i++;
    if (isFenceClose(l.text.trim(), f)) break;
    body.push(dedent(l.raw, line.indent));
  }
  const text = body.join('\n');
  const trimmed = info.trim();
  if (trimmed === 'mermaid') return mk(p, 'mermaid', { source: text });
  if (/^ernation-button(?=\s|$)/.test(trimmed) && !/(?:^|\s)caption="/.test(trimmed)) {
    // The attributes are the button's; the body is its template. A button inside a template is kept
    // (with no template of its own) so validation refuses the page: structureProblem, invalid_content.
    const a: Record<string, string> = {};
    for (const m of trimmed.matchAll(/(?:^|\s)([a-z-]+)="([^"]*)"/g)) a[m[1]!] ??= unescapeText(m[2]!);
    const template = p.inButton ? [] : parseMarkdown(text, p.newId, true);
    return mk(p, 'button', { name: a.name ?? '', icon: a.icon ?? '', position: a.position === 'above' ? 'above' : 'below', blocks: JSON.stringify(template) });
  }
  const lang = /^[^\s"=]+(?=\s|$)/.exec(trimmed)?.[0];
  const props: Block['props'] = { language: lang && lang !== 'wrap' ? lang : 'text' };
  const rest = lang && props.language === lang ? trimmed.slice(lang.length) : trimmed;
  for (const m of rest.matchAll(/(?:^|\s)(?:(wrap)\b|(caption|lang)="([^"]*)")/g)) {
    if (m[1]) props.wrap = true;
    else props[m[2] === 'lang' ? 'language' : 'caption'] = unescapeText(m[3] ?? '');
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

/** Parses the block on the current line and everything it owns; may return several blocks.
 * `level` is the nesting level of the block on this line (top level = 1). */
function parseBlock(p: Parser, line: Line, level: number): Block | Block[] | null {
  const t = line.text.trimEnd();
  const w = line.indent;
  const kids = (b: Block, closer: string | null = null) => {
    b.children = parseChildren(p, w, closer, level + 1);
    return b;
  };
  if (CLOSER.test(t) || t === '</callout>') {
    p.i++;
    return null;
  }
  // A container that is never closed is text from its opening line on.
  if (p.closeOf.get(p.i) === -1) {
    p.i++;
    return kids(mk(p, 'paragraph', {}, [{ type: 'text', text: t, styles: {} }]));
  }
  const fence = fenceOf(t);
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
        const end = closersOutsideCode(rest, ['</summary>'])[0]?.pos ?? -1;
        summary = end >= 0 ? rest.slice('<summary>'.length, end) : rest.slice('<summary>'.length);
        after = end >= 0 ? rest.slice(end + '</summary>'.length) : '';
      }
      const { props } = splitTrailing(' ' + after.trim());
      const lvl = Number(tag.attrs.level);
      const b =
        tag.attrs.level !== undefined
          ? mk(p, 'heading', { ...own('heading', props), level: Number.isInteger(lvl) && lvl >= 1 && lvl <= 6 ? lvl : 1, isToggleable: true }, markdownToInline(summary))
          : mk(p, 'toggleListItem', own('toggleListItem', props), markdownToInline(summary));
      return kids(b, '</details>');
    }
    if (tag && name === 'columns') {
      p.i++;
      const list = mk(p, 'columnList');
      list.children = parseChildren(p, w, '</columns>', level + 1);
      return list;
    }
    if (tag && name === 'column') {
      p.i++;
      const width = Number(tag.attrs.width);
      return kids(mk(p, 'column', { width: Number.isFinite(width) && width > 0 ? width : 1 }), '</column>');
    }
    if (tag && name === 'callout') {
      p.i++;
      const bg = colorProp(tag.attrs.color);
      const b = mk(p, 'callout', { ...(tag.attrs.icon !== undefined && { icon: tag.attrs.icon }), ...(bg !== undefined && { backgroundColor: bg }) }, markdownToInline(innerOf(t, tag.end, 'callout')));
      return kids(b);
    }
    // `hidden`: the placeholder of a reference the reader cannot see (markdown-inline.ts HIDDEN_REF).
    const hidden = tag?.attrs.hidden !== undefined;
    if (tag && (MEDIA.has(name!) || name === 'bookmark')) {
      p.i++;
      return kids(hidden ? mk(p, name as BlockType, { url: HIDDEN_REF }) : mediaBlock(p, name as BlockType, tag.attrs));
    }
    if (tag && name === 'database') {
      p.i++;
      return kids(mk(p, 'database', hidden ? { databaseId: HIDDEN_REF, linkId: '' } : { databaseId: tag.attrs.id ?? '', linkId: tag.attrs.link ?? '' }));
    }
    if (tag && (name === 'page-link' || name === 'page')) {
      p.i++;
      const b = mk(p, name === 'page' ? 'subpage' : 'pageLink', { pageId: hidden ? HIDDEN_REF : (tag.attrs.id ?? ''), label: unescapeText(innerOf(t, tag.end, name)) });
      return kids(b);
    }
  }
  p.i++;
  const heading = /^(#{1,6})(?:\s+(.*))?$/.exec(t);
  if (heading) {
    const { text, props } = splitTrailing(heading[2] ?? '');
    return kids(mk(p, 'heading', { ...own('heading', props), level: heading[1]!.length }, markdownToInline(headingTitle(text))));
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

/** The blocks owned by a line at `ownerIndent`, at nesting `level`. Past MAX_DEPTH it returns
 * nothing and leaves the lines to the caller, which reads them as siblings. */
function parseChildren(p: Parser, ownerIndent: number, closer: string | null, level: number): Block[] {
  const out: Block[] = [];
  if (level > MAX_DEPTH) return out;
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
    const b = parseBlock(p, line, level);
    if (Array.isArray(b)) out.push(...b);
    else if (b) out.push(b);
  }
  number(p, out);
  return out;
}

/** BlockNote's layout rules: a column only directly in a column list, a column list only outside
 * columns, with at least two columns, and with room for its columns' blocks under MAX_DEPTH; no
 * empty column, no table without rows. `level` is the nesting level of `blocks` (top level = 1).
 * It only flattens or fills at the level it is given, so the output never gets deeper than the input. */
function normalise(p: Parser, blocks: Block[], inColumn: boolean, level: number): Block[] {
  const out: Block[] = [];
  for (const b of blocks) {
    if (b.type === 'column') {
      out.push(...normalise(p, b.children, inColumn, level));
      continue;
    }
    if (b.type === 'columnList') {
      const cols: Block[] = [];
      const rest: Block[] = [];
      for (const c of b.children) (c.type === 'column' ? cols : rest).push(c);
      // columnList (level) > column (level + 1) > blocks (level + 2)
      if (inColumn || cols.length < 2 || level + 2 > MAX_DEPTH) out.push(...normalise(p, cols.flatMap((c) => c.children), inColumn, level));
      else
        out.push({
          ...b,
          children: cols.map((c) => {
            const children = normalise(p, c.children, true, level + 2);
            return { ...c, children: children.length > 0 ? children : [mk(p, 'paragraph')] };
          }),
        });
      out.push(...normalise(p, rest, inColumn, level));
      continue;
    }
    if (b.type === 'table') {
      const tc = b.content as TableContent;
      const rows = tc.rows.filter((r) => r.cells.length > 0);
      const kids = normalise(p, b.children, false, level + 1);
      out.push(rows.length === 0 ? { ...mk(p, 'paragraph'), children: kids } : { ...b, content: { ...tc, rows }, children: kids });
      continue;
    }
    out.push({ ...b, children: normalise(p, b.children, false, level + 1) });
  }
  return out;
}

function parseMarkdown(md: string, newId: () => string, inButton: boolean): Block[] {
  const lines = md.replace(/\r\n?/g, '\n').split('\n').map(toLine);
  const p: Parser = { lines, i: 0, newId, inButton, numbers: new Map(), closeOf: pairContainers(lines) };
  return normalise(p, parseChildren(p, -1, null, 1), false, 1);
}

export const markdownToBlocks = (md: string, newId: () => string): Block[] => parseMarkdown(md, newId, false);
