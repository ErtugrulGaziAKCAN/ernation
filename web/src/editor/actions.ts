import type { BlockNoteEditor } from '@blocknote/core';
import { api } from '../api';
import { messages } from '../i18n';
import { refreshTree } from '../shell/tree-store';
import { toast } from '../ui/toast';
import { OPEN_SOURCE } from './blocks/source-popup';
import type { ToolbarMenu } from './EditorPopups';
import type { PastedUrl } from './paste';

// What the slash menu, the block menu, the selection toolbar and the shortcuts do to blocks
// (parity 2.8). Every action reads the block from the live document when it runs, never a copy
// a menu kept since it opened: a collaborator's edit made meanwhile must survive (the lesson of
// the table menu, table-ops.ts). The page the editor shows and its pickers come from the host
// that PageEditor registers for its editor.

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyEditor = BlockNoteEditor<any, any, any>;
type Block = { id: string; type: string; props: Record<string, unknown>; content?: unknown; children: Block[] };
type Anchor = HTMLElement | DOMRect;

/** What PageEditor offers the actions: its page and its pickers. */
export type EditorHost = {
  pageId: string;
  /** The page picker of "Taşı" / "Move to" for a block. */
  openMove(blockId: string, anchor: Anchor | null): void;
  /** The page picker of "Sayfaya bağlantı" / "Link to page". */
  openPageLink(blockId: string, anchor: Anchor | null): void;
  /** The block menu (⌘/). */
  openBlockMenu(blockId: string, anchor: Anchor | null): void;
  /** The date picker of the "@" menu; the date goes in at the caret. */
  openDatePicker(): void;
  /** The selection toolbar's Dönüştür / Bağlantı / Renk menus. */
  openToolbarMenu(menu: ToolbarMenu): void;
  /** The menu after a bare web address was pasted. */
  openPastedUrl(pasted: PastedUrl): void;
};

const hosts = new WeakMap<object, EditorHost>();
export const setEditorHost = (editor: AnyEditor, host: EditorHost | null) => (host ? hosts.set(editor, host) : hosts.delete(editor));
export const editorHost = (editor: AnyEditor): EditorHost | undefined => hosts.get(editor);

/** The 9 colours of text and block backgrounds (BlockNote's palette; "default" removes it). */
export const COLORS = ['gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red'] as const;
export type Color = (typeof COLORS)[number];

/** The block the caret is in, or the first selected block. */
export function currentBlockId(editor: AnyEditor): string {
  const sel = editor.getSelection();
  return (sel?.blocks[0] as Block | undefined)?.id ?? (editor.getTextCursorPosition().block as Block).id;
}

/** The plain text of inline content (text, links, mentions by their label, equations by their source). */
export function inlineText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((c: { type: string; text?: string; content?: unknown; props?: Record<string, unknown> }) => {
      if (c.type === 'text') return c.text ?? '';
      if (c.type === 'link') return inlineText(c.content);
      if (c.type === 'mention') return String(c.props?.label || c.props?.date || '');
      if (c.type === 'inlineEquation') return String(c.props?.latex ?? '');
      return '';
    })
    .join('');
}

/** A block's own text: its inline content, an equation's source, a code block's code. */
export function blockText(block: Block): string {
  if (block.type === 'equation') return String(block.props.latex ?? '');
  if (block.type === 'mermaid') return String(block.props.source ?? '');
  return inlineText(block.content);
}

/** A copy of blocks without their ids (BlockNote gives the copies new ones). */
function withoutIds(blocks: Block[]): Omit<Block, 'id'>[] {
  return blocks.map(({ id: _id, children, ...rest }) => ({ ...rest, children: withoutIds(children) as Block[] }));
}

export function deleteBlock(editor: AnyEditor, id: string) {
  if (editor.getBlock(id)) editor.removeBlocks([id]);
}

/** "Çoğalt": a copy right after the block (read now), the caret in the copy. */
export function duplicateBlock(editor: AnyEditor, id: string): string | null {
  const block = editor.getBlock(id) as Block | undefined;
  if (!block) return null;
  const [copy] = editor.insertBlocks(withoutIds([block]) as never, id, 'after') as Block[];
  if (copy) placeCaret(editor, copy.id);
  return copy?.id ?? null;
}

/** The caret at the end of a block, when it has text; otherwise the block stays as it is. */
function placeCaret(editor: AnyEditor, id: string) {
  const block = editor.getBlock(id) as Block | undefined;
  if (!block) return;
  const content = editor.schema.blockSchema[block.type]?.content;
  if (content === 'inline' || content === 'plain') editor.setTextCursorPosition(id, 'end');
}

/** The block types of "Dönüştür" / "Turn into" and of ⌘⌥0–9. */
export const TURN_INTO = [
  'paragraph',
  'heading1',
  'heading2',
  'heading3',
  'toggleHeading1',
  'toggleHeading2',
  'toggleHeading3',
  'todo',
  'bullet',
  'numbered',
  'toggle',
  'quote',
  'callout',
  'code',
  'equation',
  'page',
] as const;
export type TurnIntoKey = (typeof TURN_INTO)[number];

/** The BlockNote type and props of a turn-into target (not "page"). */
export function targetOf(key: Exclude<TurnIntoKey, 'page'>): { type: string; props: Record<string, unknown> } {
  switch (key) {
    case 'paragraph':
      return { type: 'paragraph', props: {} };
    case 'heading1':
    case 'heading2':
    case 'heading3':
      return { type: 'heading', props: { level: Number(key.slice(-1)), isToggleable: false } };
    case 'toggleHeading1':
    case 'toggleHeading2':
    case 'toggleHeading3':
      return { type: 'heading', props: { level: Number(key.slice(-1)), isToggleable: true } };
    case 'todo':
      return { type: 'checkListItem', props: {} };
    case 'bullet':
      return { type: 'bulletListItem', props: {} };
    case 'numbered':
      return { type: 'numberedListItem', props: {} };
    case 'toggle':
      return { type: 'toggleListItem', props: {} };
    case 'quote':
      return { type: 'quote', props: {} };
    case 'callout':
      return { type: 'callout', props: {} };
    case 'code':
      return { type: 'codeBlock', props: {} };
    case 'equation':
      return { type: 'equation', props: {} };
  }
}

/** The turn-into key a block is now (the menu marks it), or null. */
export function turnIntoKeyOf(block: { type: string; props: Record<string, unknown> }): TurnIntoKey | null {
  switch (block.type) {
    case 'paragraph':
      return 'paragraph';
    case 'heading': {
      const level = Number(block.props.level);
      if (level < 1 || level > 3) return null;
      return `${block.props.isToggleable ? 'toggleHeading' : 'heading'}${level}` as TurnIntoKey;
    }
    case 'checkListItem':
      return 'todo';
    case 'bulletListItem':
      return 'bullet';
    case 'numberedListItem':
      return 'numbered';
    case 'toggleListItem':
      return 'toggle';
    case 'quote':
      return 'quote';
    case 'callout':
      return 'callout';
    case 'codeBlock':
      return 'code';
    case 'equation':
      return 'equation';
    default:
      return null;
  }
}

/** True when "Dönüştür" applies to the block: text blocks, code and equations. */
export const canTurnInto = (block: { type: string; props: Record<string, unknown> }) => turnIntoKeyOf(block) !== null;

/** "Dönüştür": the block (read now) as another type; its text and children stay. */
export function turnInto(editor: AnyEditor, id: string, key: TurnIntoKey) {
  const block = editor.getBlock(id) as Block | undefined;
  if (!block) return;
  if (key === 'page') {
    void turnIntoPage(editor, id);
    return;
  }
  const { type, props } = targetOf(key);
  const fromContent = editor.schema.blockSchema[block.type]?.content;
  const toContent = editor.schema.blockSchema[type]?.content;
  if (block.type === type && Object.entries(props).every(([k, v]) => block.props[k] === v)) return;
  const update: Record<string, unknown> = { type, props };
  if (type === 'equation') update.props = { latex: blockText(block) };
  else if (toContent === 'inline' && fromContent !== 'inline') update.content = blockText(block);
  else if (toContent === 'plain' || (type === 'codeBlock' && fromContent !== 'plain')) update.content = blockText(block);
  editor.updateBlock(id, update as never);
  if (type === 'equation') openSourceOf(editor, id);
  else placeCaret(editor, id);
}

/** Colours of a block: text and background props, for the block types that have them. */
export function setBlockColor(editor: AnyEditor, id: string, color: { text?: string; background?: string }) {
  const block = editor.getBlock(id) as Block | undefined;
  if (!block) return;
  const schema = editor.schema.blockSchema[block.type]?.propSchema as Record<string, unknown> | undefined;
  const props: Record<string, string> = {};
  if (color.text !== undefined && schema && 'textColor' in schema) props.textColor = color.text;
  if (color.background !== undefined && schema && 'backgroundColor' in schema) props.backgroundColor = color.background;
  if (Object.keys(props).length === 0) return;
  editor.updateBlock(id, { props } as never);
}

/** The address of a block: the page's link with `#b-<block id>` (opening it scrolls there). */
export const blockLink = (pageId: string, blockId: string) => `${location.origin}/p/${pageId}#b-${blockId}`;

export async function copyBlockLink(editor: AnyEditor, id: string) {
  const host = editorHost(editor);
  if (!host) return;
  const m = messages();
  try {
    await navigator.clipboard.writeText(blockLink(host.pageId, id));
    toast(m.editor.blockMenu.linkCopied);
  } catch {
    toast(m.rowMenu.copyFailed);
  }
}

/**
 * "Taşı": the block (read now) is appended to another page through its room (PUT content,
 * append), and leaves this page only once that page took it.
 */
export async function moveBlockTo(editor: AnyEditor, id: string, dest: { id: string; title: string }) {
  const block = editor.getBlock(id) as Block | undefined;
  if (!block) return;
  try {
    await api.putContent(dest.id, { mode: 'append', blocks: [block] });
  } catch (e) {
    toast((e as Error).message || messages().unexpected);
    return;
  }
  deleteBlock(editor, id);
  toast(messages().editor.blockMenu.moved(dest.title || messages().untitled));
}

/**
 * A new child page in place of a block. Creating a child page makes its room append a subpage
 * block at the end of this page (worker appendSubpages); the one written here sits where the
 * block was, so the appended copy is removed when it arrives (within `wait` ms).
 */
export async function insertChildPage(editor: AnyEditor, replaceId: string, opts: { title: string; children?: Block[] }): Promise<string | null> {
  const host = editorHost(editor);
  if (!host) return null;
  let page: { id: string; title: string };
  try {
    page = await api.createPage({ kind: 'page', id: host.pageId }, { title: opts.title });
    if (opts.children?.length) await api.putContent(page.id, { mode: 'append', blocks: opts.children });
  } catch (e) {
    toast((e as Error).message || messages().unexpected);
    return null;
  }
  void refreshTree();
  const subpage = { type: 'subpage', props: { pageId: page.id, label: page.title } };
  let keep: string | undefined;
  if (editor.getBlock(replaceId)) keep = (editor.replaceBlocks([replaceId], [subpage as never]).insertedBlocks[0] as Block | undefined)?.id;
  else keep = (editor.insertBlocks([subpage as never], editor.document[editor.document.length - 1]!, 'after')[0] as Block | undefined)?.id;
  if (keep) await dropAppendedSubpage(editor, page.id, keep);
  return page.id;
}

/** Waits for the room's own subpage block for `pageId` and removes it (ours, `keep`, stays). */
function dropAppendedSubpage(editor: AnyEditor, pageId: string, keep: string, wait = 8000): Promise<void> {
  return new Promise((resolve) => {
    const others = () => {
      const out: string[] = [];
      editor.forEachBlock((b) => {
        const block = b as Block;
        if (block.type === 'subpage' && block.props.pageId === pageId && block.id !== keep) out.push(block.id);
        return true;
      });
      return out;
    };
    let off: (() => void) | undefined;
    const done = () => {
      clearTimeout(timer);
      off?.();
      resolve();
    };
    const check = () => {
      const found = others();
      if (found.length === 0) return false;
      editor.removeBlocks(found);
      done();
      return true;
    };
    const timer = setTimeout(done, wait);
    if (check()) return;
    off = editor.onChange(() => void check());
  });
}

/** "Dönüştür › Sayfa": a child page titled with the block's text, holding its children. */
export async function turnIntoPage(editor: AnyEditor, id: string) {
  const block = editor.getBlock(id) as Block | undefined;
  if (!block) return;
  const title = blockText(block).replace(/\s+/g, ' ').trim().slice(0, 500);
  await insertChildPage(editor, id, { title, children: (editor.getBlock(id) as Block | undefined)?.children ?? block.children });
}

/** Opens the source popup of an equation or diagram block (or the inline equation before the caret). */
export function openSourceOf(editor: AnyEditor, blockId: string | null) {
  let tries = 0;
  const tick = () => {
    const root = editor.domElement;
    let el: Element | null | undefined = null;
    if (blockId) el = root?.querySelector(`[data-id="${CSS.escape(blockId)}"] [data-source-preview]`);
    else {
      const view = editor.prosemirrorView;
      const pos = view?.state.selection.from ?? 0;
      const dom = pos > 0 ? view?.nodeDOM(pos - 1) : null;
      el = dom instanceof Element ? (dom.matches('[data-source-preview]') ? dom : dom.querySelector('[data-source-preview]')) : null;
    }
    if (el) el.dispatchEvent(new CustomEvent(OPEN_SOURCE));
    else if (++tries < 10) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

/** A text or highlight colour of the selection toolbar ("default" removes it). */
export type TextColor = { kind: 'text' | 'background'; color: Color | 'default' };
const LAST_COLOR = 'ern.lastColor';

/** The colour last picked in the toolbar (⌘⇧H applies it again), or null. */
export function lastColor(): TextColor | null {
  try {
    const v = JSON.parse(localStorage.getItem(LAST_COLOR) ?? 'null') as TextColor | null;
    if (!v || (v.kind !== 'text' && v.kind !== 'background')) return null;
    if (v.color !== 'default' && !(COLORS as readonly string[]).includes(v.color)) return null;
    return v;
  } catch {
    return null;
  }
}

/** Colours the selected text (a text or highlight colour) and remembers it for ⌘⇧H. */
export function applyTextColor(editor: AnyEditor, c: TextColor) {
  const style = c.kind === 'text' ? 'textColor' : 'backgroundColor';
  if (c.color === 'default') editor.removeStyles({ [style]: '' } as never);
  else editor.addStyles({ [style]: c.color } as never);
  try {
    localStorage.setItem(LAST_COLOR, JSON.stringify(c));
  } catch {
    // Storage blocked: ⌘⇧H has nothing to repeat.
  }
}

/** Duplicates several sibling blocks: the copies follow the last one, in order. */
export function duplicateBlocks(editor: AnyEditor, ids: string[]) {
  const blocks = ids.map((id) => editor.getBlock(id) as Block | undefined).filter((b): b is Block => !!b);
  const last = blocks[blocks.length - 1];
  if (!last) return;
  editor.insertBlocks(withoutIds(blocks) as never, last.id, 'after');
}
