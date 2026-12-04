// Edits of a page body that leave the rest of it alone (Plan 7 Task 4, P7-R24/F17), and the
// references in a body that its reader cannot see (P7-R12/F5, P7-R52).
//
// An AI reads a body as ErNation markdown and changes it in one of three ways:
// - `insert`: new blocks after (or before) the top-level block whose markdown starts with an
//   anchor, or at the end; existing blocks are never touched;
// - `update`: `old_str` → `new_str` inside the text of one block (a nested block counts as its
//   own block); the block's inline content is spliced in place, so its id, the marks outside the
//   replaced range and comment marks (Plan 6 threads) stay;
// - `replace`: the whole body.
//
// Hidden references. A mention of, a link to, a sub-page, page link or database block of, or a
// file of a page the reader cannot see is never shown: markdown holds a placeholder instead
// (`<hidden-page>Erişilemeyen sayfa</hidden-page>` for a mention, the link's text in it for a
// link, `<page hidden>`, `<page-link hidden>`, `<database hidden/>`, `<image hidden/>`…), with no
// id, title or address (Plan 6 F1). Matching and anchors run on that view, so an edit can neither
// find nor probe what is hidden. A write gives the stored references back where their
// placeholders stand, in the same order (rich text: mergeHiddenRefs); a placeholder removed,
// moved, altered or forged, or a new reference to a page the writer cannot see in any spelling
// (refsOfHref), refuses the write (`content_reference_changed`). A missing page reads as a hidden one.
import { refsOfHref, unseenHref } from '../notion/ids';
import { INACCESSIBLE_PAGE, mergeHiddenRefs, revealsTarget, type RichInline } from '../notion/rich-text';
import { buttonTemplate } from './button';
import { HIDDEN_REF, inlineToMarkdown, markdownToInline } from './markdown-inline';
import { markdownToBlocks } from './markdown-read';
import { blocksToMarkdown } from './markdown-write';
import { sameStyles } from './pm';
import { BLOCK_SPECS, PLAIN_TEXT_BLOCKS } from './spec';
import type { Block, InlineContent, Link, Mention, StyledText, Styles, TableContent } from './types';

export { HIDDEN_REF };

/** Updates per call (P7-R61): more is `too_many_edits`. */
export const MAX_MARKDOWN_UPDATES = 50;
/** Text ranges one call may replace in all (`replace_all` included): more is `too_many_edits`, so a call's work in the room stays bounded. */
export const MAX_EDIT_SPLICES = 1000;

export type MarkdownEdit =
  | { mode: 'insert'; markdown: string; after?: string; before?: string }
  | { mode: 'update'; updates: { old_str: string; new_str: string; replace_all?: boolean }[] };

/** A whole-body edit the room also takes: `replace` (hidden references merged back as for the others). */
export type ContentEdit = MarkdownEdit | { mode: 'replace'; markdown: string };

/**
 * What an edit does to the page, in order (applyBlockEdits in yjs.ts): `insert` puts top-level
 * blocks after block `after` (null: first); `splice` replaces positions `from..to` of block `id`'s
 * inline content (a character or an inline node each count 1, as in the block's Y.XmlText run)
 * with `inline`. Offsets of a splice count after the ops before it.
 */
export type BlockEditOp =
  | { op: 'insert'; after: string | null; blocks: Block[] }
  | { op: 'splice'; id: string; from: number; to: number; inline: InlineContent[] }
  /** A diagram's whole new source (a `mermaid` block keeps its text in a prop, not inline content; Task 9c round 1). */
  | { op: 'source'; id: string; source: string };

export type EditRefusal =
  | 'anchor_not_found' | 'anchor_ambiguous' | 'match_not_found' | 'match_spans_blocks' | 'content_reference_changed' | 'hidden_placeholder_in_body' | 'too_many_edits' | 'invalid_request';

/** `blocks`: the body once the ops are applied (for the size and structure checks). */
export type EditPlan =
  | { ok: true; ops: BlockEditOp[]; warnings: string[]; blocks: Block[] }
  | { ok: false; code: EditRefusal; params?: Record<string, string> };

/** Who reads or writes: whether they see page (or database, row) `id`, the workspace's origin, and the placeholder label's language. */
export type RefView = { visible(id: string): boolean; origin: string; lang: 'tr' | 'en' };

export type PlanOptions = { view?: RefView; newId?: () => string };

/** Without a view nothing is hidden, and a placeholder has nothing to stand for. */
const OPEN_VIEW: RefView = { visible: () => true, origin: 'https://workspace.invalid', lang: 'tr' };
const defaultId = () => crypto.randomUUID();

// ---------- references ----------

/** The page-reference props of blocks that name a page by address (files, links, bookmarks). */
const ADDRESS_PROPS: Partial<Record<string, readonly string[]>> = {
  image: ['url', 'link'],
  video: ['url'],
  audio: ['url'],
  file: ['url'],
  pdf: ['url'],
  bookmark: ['url', 'image', 'icon'],
};

const str = (v: unknown) => (typeof v === 'string' ? v : '');

/** The pages, databases and rows a block itself names (not its text or children). */
function blockRefIds(b: Block, origin: string): string[] {
  switch (b.type) {
    case 'subpage':
    case 'pageLink':
      return str(b.props.pageId) && b.props.pageId !== HIDDEN_REF ? [str(b.props.pageId)] : [];
    case 'database':
      return str(b.props.databaseId) && b.props.databaseId !== HIDDEN_REF ? [str(b.props.databaseId)] : [];
    default: {
      const props = ADDRESS_PROPS[b.type];
      if (!props || b.props.url === HIDDEN_REF) return [];
      return props.flatMap((k) => (str(b.props[k]) ? refsOfHref(str(b.props[k]), origin) : []));
    }
  }
}

/** The pages an inline item names: a page mention, or a link to a page, file or peeked row. */
function inlineRefIds(i: InlineContent, origin: string): string[] {
  if (i.type === 'mention') return i.props.kind === 'page' && i.props.id && i.props.id !== HIDDEN_REF ? [i.props.id] : [];
  if (i.type === 'link') return refsOfHref(i.href, origin);
  return [];
}

/** A block that names a page the reader cannot see. */
const blockHidden = (b: Block, view: RefView) => blockRefIds(b, view.origin).some((id) => !view.visible(id));

/** Per view, whether each link address names a page it cannot see (an address is resolved once per call). */
const hrefMemo = new WeakMap<RefView, Map<string, boolean>>();
function hiddenHref(href: string, view: RefView): boolean {
  let memo = hrefMemo.get(view);
  if (!memo) hrefMemo.set(view, (memo = new Map()));
  let v = memo.get(href);
  if (v === undefined) memo.set(href, (v = unseenHref(href, view.origin, view.visible)));
  return v;
}

/** An inline reference the reader cannot see: exactly what mergeHiddenRefs counts as one. */
function inlineHidden(i: InlineContent, view: RefView): boolean {
  if (i.type === 'mention') return i.props.kind === 'page' && !view.visible(i.props.id);
  if (i.type === 'link') return hiddenHref(i.href, view);
  return false;
}

const isPlaceholder = (i: InlineContent): i is Mention => i.type === 'mention' && i.props.kind === 'page' && i.props.id === HIDDEN_REF;

function blockPlaceholder(b: Block): boolean {
  if (b.type === 'subpage' || b.type === 'pageLink') return b.props.pageId === HIDDEN_REF;
  if (b.type === 'database') return b.props.databaseId === HIDDEN_REF;
  return ADDRESS_PROPS[b.type] !== undefined && b.props.url === HIDDEN_REF;
}

/** The inline arrays of a block, in reading order: its text, or its table's cells row by row. */
function inlineArrays(b: Block): InlineContent[][] {
  if (Array.isArray(b.content)) return [b.content];
  const tc = b.content as TableContent | undefined;
  if (tc?.type === 'tableContent') return tc.rows.flatMap((r) => r.cells.map((c) => c.content));
  return [];
}

/** Every block of a tree in reading order: the block, its button template, then its children. */
function eachBlock(blocks: Block[], fn: (b: Block) => void): void {
  for (const b of blocks) {
    fn(b);
    if (b.type === 'button') eachBlock(buttonTemplate(b), fn);
    eachBlock(b.children ?? [], fn);
  }
}

/** Every page, database and row id `blocks` name (mentions, links, sub-pages, databases, files; templates and tables included): what a view must know. */
export function refIdsOf(blocks: Block[], origin: string): string[] {
  const out = new Set<string>();
  eachBlock(blocks, (b) => {
    for (const id of blockRefIds(b, origin)) out.add(id);
    for (const list of inlineArrays(b)) for (const i of list) for (const id of inlineRefIds(i, origin)) out.add(id);
  });
  return [...out];
}

/** The ids an edit's own markdown names (its new references: the writer must see them). */
export function editRefIds(edit: ContentEdit, origin: string): string[] {
  if (edit.mode === 'update') {
    const out = new Set<string>();
    for (const u of edit.updates) for (const i of markdownToInline(typeof u.new_str === 'string' ? u.new_str : '')) for (const id of inlineRefIds(i, origin)) out.add(id);
    return [...out];
  }
  return refIdsOf(markdownToBlocks(typeof edit.markdown === 'string' ? edit.markdown : '', defaultId), origin);
}

// ---------- masking ----------

const placeholder = (label: string): Mention => ({ type: 'mention', props: { kind: 'page', id: HIDDEN_REF, date: '', label }, content: undefined });
const linkText = (l: Link) => l.content.map((c) => c.text).join('');

/** A hidden link's placeholder text: its own text, unless that names the page (then the label, P7-R65). */
const hiddenLinkText = (l: Link, view: RefView) => {
  const text = linkText(l);
  return revealsTarget(text, l.href, view.origin) ? INACCESSIBLE_PAGE[view.lang] : text;
};

/** Inline content as its reader may see it: hidden references as placeholders (same item count). */
function maskInline(items: InlineContent[], view: RefView): InlineContent[] {
  return items.map((i) => (!inlineHidden(i, view) ? i : placeholder(i.type === 'link' ? hiddenLinkText(i, view) : INACCESSIBLE_PAGE[view.lang])));
}

function hiddenProps(b: Block, view: RefView): Block['props'] {
  if (b.type === 'subpage' || b.type === 'pageLink') return { pageId: HIDDEN_REF, label: INACCESSIBLE_PAGE[view.lang] };
  if (b.type === 'database') return { databaseId: HIDDEN_REF, linkId: '' };
  return { ...BLOCK_SPECS[b.type].props, url: HIDDEN_REF };
}

function maskBlock(b: Block, view: RefView): Block {
  const out: Block = { ...b, props: blockHidden(b, view) ? hiddenProps(b, view) : b.props, children: (b.children ?? []).map((c) => maskBlock(c, view)) };
  if (Array.isArray(b.content)) out.content = maskInline(b.content, view);
  else if (b.content?.type === 'tableContent') {
    out.content = { ...b.content, rows: b.content.rows.map((r) => ({ ...r, cells: r.cells.map((c) => ({ ...c, content: maskInline(c.content, view) })) })) };
  }
  if (b.type === 'button') {
    const template = buttonTemplate(b);
    if (refIdsOf(template, view.origin).some((id) => !view.visible(id))) out.props = { ...out.props, blocks: JSON.stringify(template.map((t) => maskBlock(t, view))) };
  }
  return out;
}

/** The body as its reader may see it (see the header): every hidden reference a placeholder. */
export function maskBlocks(blocks: Block[], view: RefView): Block[] {
  return blocks.map((b) => maskBlock(b, view));
}

/** The body's markdown as its reader may see it. */
export const maskedMarkdown = (blocks: Block[], view: RefView): string => blocksToMarkdown(maskBlocks(blocks, view));

// ---------- placeholders back to what they stand for ----------

type Slot = { block: Block } | { item: InlineContent };

/** The stored references the reader cannot see, in the order their placeholders are written. */
function hiddenSlots(blocks: Block[], view: RefView): Slot[] {
  const out: Slot[] = [];
  eachBlock(blocks, (b) => {
    if (blockHidden(b, view)) out.push({ block: b });
    for (const list of inlineArrays(b)) for (const i of list) if (inlineHidden(i, view)) out.push({ item: i });
  });
  return out;
}

class Refused extends Error {}

/**
 * `incoming` (parsed from markdown that may hold placeholders) with every placeholder replaced by
 * the stored reference of `slots` it stands for, in order; null when they do not line up, or when
 * `incoming` names a page the writer cannot see outside a placeholder (see the header).
 */
function resolveHidden(incoming: Block[], slots: Slot[], view: RefView): Block[] | null {
  let k = 0;
  const inline = (items: InlineContent[]): InlineContent[] => {
    const m = items.filter(isPlaceholder).length;
    const slice = slots.slice(k, k + m);
    if (slice.length !== m || slice.some((s) => !('item' in s))) throw new Refused();
    k += m;
    let n = 0;
    const rich: RichInline[] = items.map((i) => (isPlaceholder(i) ? { type: 'hidden', n: n++, text: { type: 'text', text: i.props.label, styles: {} } } : i));
    const r = mergeHiddenRefs(slice.map((s) => (s as { item: InlineContent }).item), rich, view);
    if (!r.ok) throw new Refused();
    return r.inline;
  };
  const block = (b: Block): Block => {
    let props = b.props;
    if (blockPlaceholder(b)) {
      const s = slots[k++];
      if (!s || !('block' in s) || s.block.type !== b.type) throw new Refused();
      props = { ...s.block.props };
    } else if (blockHidden(b, view)) throw new Refused();
    const out: Block = { ...b, props };
    if (Array.isArray(b.content)) out.content = inline(b.content);
    else if (b.content?.type === 'tableContent') {
      out.content = { ...b.content, rows: b.content.rows.map((r) => ({ ...r, cells: r.cells.map((c) => ({ ...c, content: inline(c.content) })) })) };
    }
    if (b.type === 'button') {
      const template = buttonTemplate(b);
      if (template.length > 0) out.props = { ...out.props, blocks: JSON.stringify(template.map(block)) };
    }
    out.children = (b.children ?? []).map(block);
    return out;
  };
  try {
    const out = incoming.map(block);
    return k === slots.length ? out : null;
  } catch (e) {
    if (e instanceof Refused) return null;
    throw e;
  }
}

/**
 * Whether blocks hold a reference their reader cannot see (a mention, link, sub-page, page link,
 * database or file block; templates and table cells included): a write that removes them would
 * delete what the writer never saw (Plan 7 Task 5's block deletes refuse it).
 */
export function hasHiddenRefs(blocks: Block[], view: RefView): boolean {
  return hiddenSlots(blocks, view).length > 0;
}

/** Whether blocks hold a placeholder (a hidden reference's tag read from markdown), templates and table cells included. */
export function hasPlaceholder(blocks: Block[]): boolean {
  let found = false;
  eachBlock(blocks, (b) => {
    if (found) return;
    if (blockPlaceholder(b) || inlineArrays(b).some((list) => list.some(isPlaceholder))) found = true;
  });
  return found;
}

/**
 * A whole-body replace over `stored` (P7-R63): a body holding a placeholder is refused
 * (`hidden_placeholder_in_body`: a placeholder only stays where it stands, through `insert` or
 * `update`), and so is one that drops a stored reference the writer cannot see or names a page they
 * cannot see (`content_reference_changed`). The blocks to write otherwise.
 */
export function planReplace(
  stored: Block[],
  markdown: string,
  opts: PlanOptions = {},
): { ok: true; blocks: Block[] } | { ok: false; code: 'content_reference_changed' | 'hidden_placeholder_in_body' } {
  const view = opts.view ?? OPEN_VIEW;
  const incoming = markdownToBlocks(markdown, opts.newId ?? defaultId);
  if (hasPlaceholder(incoming)) return { ok: false, code: 'hidden_placeholder_in_body' };
  const resolved = resolveHidden(incoming, opts.view ? hiddenSlots(stored, view) : [], view);
  return resolved ? { ok: true, blocks: resolved } : { ok: false, code: 'content_reference_changed' };
}

// ---------- inline content by position ----------

/** An inline item's length in positions: its characters (a link's text), or 1 for an inline node. */
const plainLength = (i: InlineContent): number => (i.type === 'text' ? i.text.length : i.type === 'link' ? linkText(i).length : 1);

const contentLength = (items: InlineContent[]) => items.reduce((n, i) => n + plainLength(i), 0);

/** Positions `a..b` of a run list (texts cut, nodes whole). */
function cutRuns(runs: StyledText[], a: number, b: number): StyledText[] {
  const out: StyledText[] = [];
  let at = 0;
  for (const r of runs) {
    const s = Math.max(a, at);
    const e = Math.min(b, at + r.text.length);
    if (e > s) out.push({ ...r, text: r.text.slice(s - at, e - at) });
    at += r.text.length;
  }
  return out;
}

/** Positions `a..b` of inline content. */
function sliceInline(items: InlineContent[], a: number, b: number): InlineContent[] {
  const out: InlineContent[] = [];
  let at = 0;
  for (const i of items) {
    const len = plainLength(i);
    const s = Math.max(a, at);
    const e = Math.min(b, at + len);
    if (e > s) {
      if (i.type === 'text') out.push({ ...i, text: i.text.slice(s - at, e - at) });
      else if (i.type === 'link') out.push({ ...i, content: cutRuns(i.content, s - at, e - at) });
      else out.push(i);
    }
    at += len;
  }
  return out;
}

/** BlockNote's normal form: empty runs go, equal neighbours merge (texts by styles, links by address). */
function normalize(items: InlineContent[]): InlineContent[] {
  const out: InlineContent[] = [];
  for (const i of items) {
    if (i.type === 'text' && i.text === '') continue;
    if (i.type === 'link' && linkText(i) === '') continue;
    const last = out.at(-1);
    if (i.type === 'text' && last?.type === 'text' && sameStyles(last.styles, i.styles)) out[out.length - 1] = { ...last, text: last.text + i.text };
    else if (i.type === 'link' && last?.type === 'link' && last.href === i.href) out[out.length - 1] = { ...last, content: [...last.content, ...i.content] };
    else out.push(i);
  }
  return out;
}

const spliceInline = (items: InlineContent[], from: number, to: number, inserted: InlineContent[]) =>
  normalize([...sliceInline(items, 0, from), ...inserted, ...sliceInline(items, to, contentLength(items))]);

/** `blocks` with `ops` applied (what the room's document holds afterwards). */
export function applyEditOps(blocks: Block[], ops: BlockEditOp[]): Block[] {
  let out = blocks;
  for (const op of ops) {
    if (op.op === 'insert') {
      const at = op.after === null ? 0 : out.findIndex((b) => b.id === op.after) + 1;
      out = [...out.slice(0, at), ...op.blocks, ...out.slice(at)];
    } else if (op.op === 'source') {
      const edit = (list: Block[]): Block[] =>
        list.map((b) => (b.id === op.id && b.type === 'mermaid' ? { ...b, props: { ...b.props, source: op.source } } : b.children?.length ? { ...b, children: edit(b.children) } : b));
      out = edit(out);
    } else {
      const edit = (list: Block[]): Block[] =>
        list.map((b) => (b.id === op.id && Array.isArray(b.content) ? { ...b, content: spliceInline(b.content, op.from, op.to, op.inline) } : b.children?.length ? { ...b, children: edit(b.children) } : b));
      out = edit(out);
    }
  }
  return out;
}

// ---------- markdown positions → content positions ----------

/**
 * A piece of a block's inline markdown and the positions it stands for. A text segment (one line
 * of a run) knows where each of its characters is (`starts`, its end last); its markup around
 * them (`**`, `<span …>`, a code fence) is not text. A link holds its runs (`kids`). Anything else
 * (a mention, an equation, a line break, a placeholder) is one unit.
 */
type MapNode = { m0: number; m1: number; p0: number; p1: number; starts?: number[]; run?: { styles: Styles; href?: string }; kids?: MapNode[] };

/** Where the characters of `seg` are in `md` (its escaped form: `\*`, `&#0;`, edge spaces as `&#32;`), or null. */
function align(seg: string, md: string, base: number): number[] | null {
  const starts: number[] = [];
  let j = 0;
  for (const c of seg) {
    for (let u = 0; u < c.length; u++) {
      const ch = c[u]!;
      starts.push(base + j);
      if (ch === '\u0000' && md.startsWith('&#0;', j)) j += 4;
      else if (ch === ' ' && md.startsWith('&#32;', j)) j += 5;
      else if (ch === '\t' && md.startsWith('&#9;', j)) j += 4;
      else if (md[j] === '\\' && md[j + 1] === ch) j += 2;
      else if (md[j] === ch) j += 1;
      else return null;
    }
  }
  if (j !== md.length) return null;
  starts.push(base + j);
  return starts;
}

const MARK = '\u0001';

/** One line segment of a run (written by markdown-inline's runToMd) as a node at markdown offset `m`, position `p`. */
function segmentNode(seg: string, styles: Styles, href: string | undefined, m: number, p: number): { md: string; node: MapNode } | null {
  const md = inlineToMarkdown([{ type: 'text', text: seg, styles }]);
  const { code, ...outer } = styles;
  const probe = inlineToMarkdown([{ type: 'text', text: MARK, styles: outer }]);
  const at = probe.indexOf(MARK);
  if (at < 0) return null;
  const prefix = probe.slice(0, at);
  const suffix = probe.slice(at + 1);
  if (!md.startsWith(prefix) || !md.endsWith(suffix) || md.length < prefix.length + suffix.length) return null;
  const inner = md.slice(prefix.length, md.length - suffix.length);
  let starts: number[] | null;
  if (code) {
    // A code span: a backtick fence, a space on each side when needed, the text as it is.
    const fence = /^`+/.exec(inner)?.[0].length ?? 0;
    const pad = (inner.length - 2 * fence - seg.length) / 2;
    if (fence === 0 || (pad !== 0 && pad !== 1) || inner.slice(fence + pad, fence + pad + seg.length) !== seg) return null;
    starts = Array.from({ length: seg.length + 1 }, (_, k) => m + prefix.length + fence + pad + k);
  } else starts = align(seg, inner, m + prefix.length);
  if (!starts) return null;
  return { md, node: { m0: m, m1: m + md.length, p0: p, p1: p + seg.length, starts, run: { styles, ...(href !== undefined ? { href } : {}) } } };
}

/** A run's nodes: its line segments and the `<br>` between them. */
function runNodes(run: StyledText, href: string | undefined, m: number, p: number): { md: string; nodes: MapNode[] } | null {
  let md = '';
  const nodes: MapNode[] = [];
  for (const piece of run.text.split(/(\r\n|\r|\n)/)) {
    if (/^(?:\r\n|\r|\n)$/.test(piece)) {
      nodes.push({ m0: m + md.length, m1: m + md.length + 4, p0: p, p1: p + piece.length });
      md += '<br>';
    } else if (piece !== '') {
      const s = segmentNode(piece, run.styles, href, m + md.length, p);
      if (!s) return null;
      nodes.push(s.node);
      md += s.md;
    }
    p += piece.length;
  }
  return { md, nodes };
}

/**
 * A block's inline content as its reader sees it in markdown (`maskInline` + `inlineToMarkdown`),
 * with where each position is. A rendering this cannot follow is one unit (an edge inside it
 * widens to the whole block).
 */
function mapInline(items: InlineContent[], view: RefView, plain: boolean): { md: string; nodes: MapNode[]; length: number } {
  const length = contentLength(items);
  if (plain) {
    // A code block's text is written as it is.
    const text = items.map((i) => (i.type === 'text' ? i.text : '')).join('');
    if (!text.includes('\r')) return { md: text, nodes: [{ m0: 0, m1: text.length, p0: 0, p1: length, starts: Array.from({ length: text.length + 1 }, (_, k) => k), run: { styles: {} } }], length };
  }
  const masked = maskInline(items, view);
  const whole = inlineToMarkdown(masked);
  const atomic = { md: whole, nodes: [{ m0: 0, m1: whole.length, p0: 0, p1: length }], length };
  if (plain) return atomic;
  let md = '';
  let p = 0;
  const nodes: MapNode[] = [];
  for (let k = 0; k < items.length; k++) {
    const orig = items[k]!;
    const item = masked[k]!;
    const len = plainLength(orig);
    if (item.type === 'text') {
      const r = runNodes(item, undefined, md.length, p);
      if (!r) return atomic;
      nodes.push(...r.nodes);
      md += r.md;
    } else if (item.type === 'link') {
      const linkMd = inlineToMarkdown([item]);
      // markdown-inline escapes a `!` right before a link (it would make an image).
      if (md.endsWith('!')) {
        const last = nodes.at(-1);
        if (!last?.starts || last.m1 !== md.length) return atomic;
        md = md.slice(0, -1) + '\\!';
        last.m1 += 1;
        last.starts[last.starts.length - 1]! += 1;
      }
      const kids: MapNode[] = [];
      let inner = '';
      let q = p;
      for (const run of item.content) {
        const r = runNodes(run, item.href, md.length + 1 + inner.length, q);
        if (!r) return atomic;
        kids.push(...r.nodes);
        inner += r.md;
        q += run.text.length;
      }
      if (!linkMd.startsWith(`[${inner}](`)) return atomic;
      nodes.push({ m0: md.length, m1: md.length + linkMd.length, p0: p, p1: p + len, kids });
      md += linkMd;
    } else {
      const part = inlineToMarkdown([item]);
      nodes.push({ m0: md.length, m1: md.length + part.length, p0: p, p1: p + len });
      md += part;
    }
    p += len;
  }
  return md === whole ? { md, nodes, length } : atomic;
}

/** The content position of markdown offset `x`, a match's `start` or `end`; `leaf`: the text segment it falls in (null when it widened to a whole unit or run). */
function edgeOf(nodes: MapNode[], x: number, side: 'start' | 'end'): { p: number; leaf: MapNode | null } | null {
  for (const n of nodes) {
    if (n.m1 === n.m0) continue;
    const inside = side === 'start' ? x >= n.m0 && x < n.m1 : x > n.m0 && x <= n.m1;
    if (!inside) continue;
    if (n.kids && n.kids.length > 0) {
      const k0 = n.kids[0]!.m0;
      const k1 = n.kids.at(-1)!.m1;
      if (x >= k0 && x <= k1 && !(side === 'start' && x === k1) && !(side === 'end' && x === k0)) return edgeOf(n.kids, x, side);
    }
    if (n.starts) {
      const s = n.starts;
      if (x >= s[0]! && x <= s.at(-1)!) {
        let k = 0;
        while (k + 1 < s.length && s[k + 1]! <= x) k++;
        if (s[k] === x) return { p: n.p0 + k, leaf: n };
        // Inside an escaped character: the whole character.
        return { p: n.p0 + (side === 'start' ? k : k + 1), leaf: n };
      }
    }
    if (x === n.m0) return { p: n.p0, leaf: null };
    if (x === n.m1) return { p: n.p1, leaf: null };
    // Inside markup or a unit: the whole formatted run (or unit).
    return { p: side === 'start' ? n.p0 : n.p1, leaf: null };
  }
  return null;
}

/** Inserted content inside one formatted run takes its styles (and its link), as typing there does. */
function inherit(items: InlineContent[], run: { styles: Styles; href?: string }, keep: ReadonlySet<InlineContent>): InlineContent[] {
  return items.map((i): InlineContent => {
    if (keep.has(i)) return i;
    if (i.type === 'text') {
      const styled: StyledText = { ...i, styles: { ...run.styles, ...i.styles } };
      return run.href !== undefined ? { type: 'link', href: run.href, content: [styled] } : styled;
    }
    if (i.type === 'link') return { ...i, content: i.content.map((c) => ({ ...c, styles: { ...run.styles, ...c.styles } })) };
    return i;
  });
}

// ---------- planning ----------

/** Top-level blocks' markdown as the reader sees it, each with the number the page gives it. */
function topLevelMarkdown(blocks: Block[], view: RefView): string[] {
  let prev: number | null = null;
  return blocks.map((b) => {
    let one = b;
    if (b.type === 'numberedListItem') {
      const n = typeof b.props.start === 'number' ? b.props.start : prev === null ? 1 : prev + 1;
      one = { ...b, props: { ...b.props, start: n } };
      prev = n;
    } else prev = null;
    return blocksToMarkdown(maskBlocks([one], view));
  });
}

/** Every block with inline text (any depth, in reading order). */
/** A `mermaid` diagram: its text is its `source` prop (code-like: matched and replaced as plain text). */
const isDiagram = (b: Block) => b.type === 'mermaid' && typeof (b.props as { source?: unknown }).source === 'string';

function textBlocks(blocks: Block[]): Block[] {
  const out: Block[] = [];
  const walk = (list: Block[]) => {
    for (const b of list) {
      if (Array.isArray(b.content) || isDiagram(b)) out.push(b);
      walk(b.children ?? []);
    }
  };
  walk(blocks);
  return out;
}

const shown = (s: string) => (s.length > 100 ? `${s.slice(0, 100)}…` : s);

function planInsert(blocks: Block[], edit: Extract<MarkdownEdit, { mode: 'insert' }>, view: RefView, opts: PlanOptions): EditPlan {
  const parsed = markdownToBlocks(edit.markdown, opts.newId ?? defaultId);
  // New blocks hold no placeholder (P7-R63): one has no stored reference to stand for.
  if (hasPlaceholder(parsed)) return { ok: false, code: 'hidden_placeholder_in_body' };
  const incoming = resolveHidden(parsed, [], view);
  if (!incoming) return { ok: false, code: 'content_reference_changed' };
  const anchor = edit.after ?? edit.before;
  let after: string | null = blocks.at(-1)?.id ?? null;
  if (anchor !== undefined) {
    const want = anchor.trimStart();
    if (want.trim() === '') return { ok: false, code: 'anchor_not_found', params: { anchor: shown(anchor) } };
    const md = topLevelMarkdown(blocks, view);
    const hits = md.flatMap((m, i) => (m.trimStart().startsWith(want) ? [i] : []));
    if (hits.length === 0) return { ok: false, code: 'anchor_not_found', params: { anchor: shown(anchor) } };
    if (hits.length > 1) return { ok: false, code: 'anchor_ambiguous', params: { anchor: shown(anchor) } };
    const i = hits[0]!;
    after = edit.after !== undefined ? blocks[i]!.id : i > 0 ? blocks[i - 1]!.id : null;
  }
  if (incoming.length === 0) return { ok: true, ops: [], warnings: [], blocks };
  const ops: BlockEditOp[] = [{ op: 'insert', after, blocks: incoming }];
  return { ok: true, ops, warnings: [], blocks: applyEditOps(blocks, ops) };
}

/** The tree's block objects copied (inline content shared): a plan writes the copies' content in place. */
const cloneTree = (blocks: Block[]): Block[] => blocks.map((b) => ({ ...b, children: cloneTree(b.children ?? []) }));

/** A text block's inline markdown as its reader sees it (what `mapInline` maps). */
function blockMarkdown(b: Block, view: RefView): string {
  if (isDiagram(b)) return (b.props as { source: string }).source;
  const items = b.content as InlineContent[];
  if (PLAIN_TEXT_BLOCKS.has(b.type)) {
    const text = items.map((i) => (i.type === 'text' ? i.text : '')).join('');
    if (!text.includes('\r')) return text;
  }
  return inlineToMarkdown(maskInline(items, view));
}

function planUpdate(blocks: Block[], edit: Extract<MarkdownEdit, { mode: 'update' }>, view: RefView): EditPlan {
  if (edit.updates.length > MAX_MARKDOWN_UPDATES) return { ok: false, code: 'too_many_edits', params: { max: String(MAX_MARKDOWN_UPDATES) } };
  // One pass over the page (P7-R61): each text block's markdown is rendered once, its position map
  // built only when an update matches it, and both dropped only for a block an update changed.
  const work = cloneTree(blocks);
  const texts = textBlocks(work);
  const mdOf = new Map<Block, string>();
  const mapOf = new Map<Block, ReturnType<typeof mapInline>>();
  const md = (b: Block) => {
    let v = mdOf.get(b);
    if (v === undefined) mdOf.set(b, (v = blockMarkdown(b, view)));
    return v;
  };
  const mapped = (b: Block) => {
    let v = mapOf.get(b);
    if (v === undefined) mapOf.set(b, (v = mapInline(b.content as InlineContent[], view, PLAIN_TEXT_BLOCKS.has(b.type))));
    return v;
  };
  let whole: string | null = null;
  const ops: BlockEditOp[] = [];
  const warnings: string[] = [];
  let matched = 0;
  for (const u of edit.updates) {
    const old = u.old_str;
    // Where `old` stands, in every block with text as its reader sees it.
    const found: { b: Block; at: number[] }[] = [];
    let total = 0;
    for (const b of texts) {
      const text = md(b);
      if (old === '' || !text.includes(old)) continue;
      const at: number[] = [];
      for (let i = text.indexOf(old); i >= 0; i = text.indexOf(old, i + old.length)) at.push(i);
      found.push({ b, at });
      total += at.length;
      if (total > 1 && u.replace_all !== true) return { ok: false, code: 'anchor_ambiguous', params: { anchor: shown(old) } };
    }
    if (total === 0) {
      // The page as the reader sees it: rendered once, and again only after an update changed it.
      whole ??= maskedMarkdown(work, view);
      if (old !== '' && whole.includes(old)) return { ok: false, code: 'match_spans_blocks', params: { anchor: shown(old) } };
      warnings.push(`Not found: “${shown(old)}”`);
      continue;
    }
    matched++;
    for (const { b, at } of found) {
      if (isDiagram(b)) {
        // A diagram's source is plain text: each match replaced as written, the whole source one op.
        if (ops.length + at.length > MAX_EDIT_SPLICES) return { ok: false, code: 'too_many_edits', params: { max: String(MAX_EDIT_SPLICES) } };
        const text = md(b);
        let source = '';
        let from = 0;
        for (const i of at) {
          source += text.slice(from, i) + u.new_str;
          from = i + old.length;
        }
        source += text.slice(from);
        ops.push({ op: 'source', id: b.id, source });
        b.props = { ...b.props, source };
        mdOf.delete(b);
        whole = null;
        continue;
      }
      const plain = PLAIN_TEXT_BLOCKS.has(b.type);
      const map = mapped(b);
      // The ranges, widened where an edge falls in markup; later ones first, so earlier offsets hold.
      const ranges: { from: number; to: number; run: MapNode['run'] | null }[] = [];
      for (const i of at) {
        const s = edgeOf(map.nodes, i, 'start');
        const e = edgeOf(map.nodes, i + old.length, 'end');
        if (!s || !e) continue;
        const prev = ranges.at(-1);
        if (prev && s.p < prev.to) continue;
        ranges.push({ from: s.p, to: Math.max(s.p, e.p), run: s.leaf && s.leaf === e.leaf ? (s.leaf.run ?? null) : null });
      }
      if (ops.length + ranges.length > MAX_EDIT_SPLICES) return { ok: false, code: 'too_many_edits', params: { max: String(MAX_EDIT_SPLICES) } };
      let content = b.content as InlineContent[];
      for (const r of ranges.reverse()) {
        let inline: InlineContent[];
        if (plain) inline = u.new_str === '' ? [] : [{ type: 'text', text: u.new_str, styles: {} }];
        else {
          // The replaced range's hidden references come back only through their placeholders, in place (P7-R52, P7-R63).
          const stored = sliceInline(content, r.from, r.to);
          let n = 0;
          const rich: RichInline[] = markdownToInline(u.new_str).map((i) => (isPlaceholder(i) ? { type: 'hidden', n: n++, text: { type: 'text', text: i.props.label, styles: {} } } : i));
          const merged = mergeHiddenRefs(stored, rich, view);
          if (!merged.ok) return { ok: false, code: 'content_reference_changed' };
          inline = r.run ? inherit(merged.inline, r.run, new Set(stored)) : merged.inline;
        }
        ops.push({ op: 'splice', id: b.id, from: r.from, to: r.to, inline });
        content = spliceInline(content, r.from, r.to, inline);
      }
      // The copy holds the new text; only this block is rendered and mapped again.
      b.content = content;
      mdOf.delete(b);
      mapOf.delete(b);
      whole = null;
    }
  }
  if (matched === 0) return { ok: false, code: 'match_not_found' };
  return { ok: true, ops, warnings, blocks: work };
}

/**
 * Plans an `insert` or `update` edit of `blocks` (the page as the room holds it), as the reader
 * `opts.view` sees it (see the header):
 * - an `after`/`before` anchor must start exactly one top-level block's markdown (leading
 *   whitespace ignored; `anchor_not_found` / `anchor_ambiguous`); no anchor appends;
 * - each `old_str` must lie inside one block's text (else `match_spans_blocks`) and, without
 *   `replace_all`, match once (else `anchor_ambiguous`); an update that matches nothing is a
 *   warning, and none matching is `match_not_found`. A match edge inside markup (`**`, a tag, a
 *   link's address) widens to the formatted run around it; inside one run, the new text takes the
 *   run's styles and link.
 * Updates apply in order, each to the body the ones before it left.
 */
export function planMarkdownEdit(blocks: Block[], edit: MarkdownEdit, opts: PlanOptions = {}): EditPlan {
  const view = opts.view ?? OPEN_VIEW;
  if (edit.mode === 'insert') return planInsert(blocks, edit, view, opts);
  return planUpdate(blocks, edit, view);
}
