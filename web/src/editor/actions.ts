import type { BlockNoteEditor } from '@blocknote/core';
import { api } from '../api';
import { errorText, messages } from '../i18n';
import { refreshTree } from '../shell/tree-store';
import { toast } from '../ui/toast';
import { OPEN_SOURCE } from './blocks/source-popup';
import { carryFiles } from '../page/file-copies';
import { isChildOf, linksIn, markSubpageLeaving, noteInlineHost } from './subpage-sync';
import { convertTable, RowTooLarge, TableChanged, TableTooLarge } from '../database/table-to-database';
import type { TableContent } from '@ernation/shared';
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
  /** The database picker of "Bağlantılı görünüm" / "Linked view of database" (Plan 5 Task 10). */
  openLinkedView(blockId: string, anchor: Anchor | null): void;
  /** The block menu (⌘/). */
  openBlockMenu(blockId: string, anchor: Anchor | null): void;
  /** The date picker of the "@" menu; the date goes in at the caret. */
  openDatePicker(): void;
  /** The selection toolbar's Dönüştür / Bağlantı / Renk menus. */
  openToolbarMenu(menu: ToolbarMenu): void;
  /** Puts back the text selection a toolbar menu was opened on (touch browsers collapse it when the menu takes the focus). */
  restoreSelection?(): void;
  /** The menu after a bare web address was pasted. */
  openPastedUrl(pasted: PastedUrl): void;
  /** Comments (Plan 6 Task 4): the entry points of the toolbar, the block menu, the media toolbar and ⌘⇧M. */
  comments?: CommentEntry;
};

export type CommentEntry = {
  /** Whether this reader may comment here now (`comment` and up on a live page, `edit` on a template; P6-R68). */
  can(): boolean;
  /** "Yorum" on text selected inside one block: the composer opens under it. */
  onSelection(): void;
  /** "Yorum" on a block (block menu, a media block's toolbar): its text, or the block itself (comments/anchors.ts). */
  onBlock(blockId: string): void;
  /** "Tepki ekle": the emoji picker at `anchor`, for the selected text. */
  react(anchor: DOMRect): void;
};

const hosts = new WeakMap<object, EditorHost>();
export const setEditorHost = (editor: AnyEditor, host: EditorHost | null) => (host ? hosts.set(editor, host) : hosts.delete(editor));
export const editorHost = (editor: AnyEditor): EditorHost | undefined => hosts.get(editor);

/**
 * After a menu action the caret goes back to the text, unless the action opened another of our
 * popovers (a page picker). BlockNote's own floating UI (side menu, toolbars) is also a
 * `data-layer`, so only our popovers (`.popover`) count.
 */
export function focusTextLater(editor: AnyEditor) {
  requestAnimationFrame(() => {
    if (!document.querySelector('.popover[data-layer]')) editor.focus();
  });
}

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

/** Whether the block has a neighbour to move past: not the first block of the page for "up", not the last for "down". */
export function canMoveBlock(editor: AnyEditor, id: string, direction: 'up' | 'down'): boolean {
  return !!(direction === 'up' ? editor.getPrevBlock(id) : editor.getNextBlock(id));
}

/** "Yukarı taşı" / "Aşağı taşı" (the block menu on touch, where a block cannot be dragged reliably): BlockNote's own move, so other people see an ordinary edit. */
export function moveBlockBy(editor: AnyEditor, id: string, direction: 'up' | 'down') {
  if (!editor.getBlock(id) || !canMoveBlock(editor, id, direction)) return;
  editor.setTextCursorPosition(id);
  if (direction === 'up') editor.moveBlocksUp();
  else editor.moveBlocksDown();
}

export function deleteBlock(editor: AnyEditor, id: string) {
  if (editor.getBlock(id)) editor.removeBlocks([id]);
}

/**
 * "Çoğalt": a copy right after the block (read now), the caret in the copy. A subpage block is its
 * page (P4-R17 c): the page is duplicated (POST /api/pages/:id/duplicate, the copy's parent block
 * written here) and a new subpage block after the original points at the copy; null then, as the
 * block comes later.
 */
export function duplicateBlock(editor: AnyEditor, id: string): string | null {
  const block = editor.getBlock(id) as Block | undefined;
  if (!block) return null;
  if (block.type === 'subpage' && typeof block.props.pageId === 'string' && block.props.pageId) {
    void duplicateSubpage(editor, block.id, block.props.pageId);
    return null;
  }
  // An inline database's own block is the database (F13): its duplicate is a real copy. A linked
  // view block's copy gets its own link when it is first drawn (database.tsx, F15).
  if (isRefDatabase(block) && isChildOf(String(block.props.databaseId), editorHost(editor)?.pageId)) {
    void duplicateInlineDatabase(editor, block.id, String(block.props.databaseId));
    return null;
  }
  const [copy] = editor.insertBlocks(withoutIds([block]) as never, id, 'after') as Block[];
  if (copy) placeCaret(editor, copy.id);
  return copy?.id ?? null;
}

/**
 * A subpage block's "Çoğalt": the page's copy, then a block after the original (or at the end, when
 * the original went meanwhile). In the page's parent the copy's subpage block is written here
 * (`subpage_block: false`); a subpage block elsewhere is a link (P4-R17 a), so the copy gets its
 * subpage block in its own parent (the server's) and this page a link to it (P4-R73 M4).
 */
async function duplicateSubpage(editor: AnyEditor, blockId: string, pageId: string): Promise<void> {
  // One copy of a page at a time (P4-R83 I3): another ⌘D on the block while it runs does nothing.
  if (duplicatingPages.has(pageId)) return;
  duplicatingPages.add(pageId);
  toast(messages().rowMenu.duplicating);
  const inParent = isChildOf(pageId, editorHost(editor)?.pageId);
  try {
    const page = await api.duplicatePage(pageId, inParent ? { subpage_block: false } : {});
    if (page.rewrite_incomplete) toast(messages().rowMenu.duplicateIncomplete);
    // By id only (P5b-R45): every reader's editor draws the page's title from what they may see.
    const block = { type: inParent ? 'subpage' : 'pageLink', props: { pageId: page.id } };
    if (editor.getBlock(blockId)) editor.insertBlocks([block as never], blockId, 'after');
    else editor.insertBlocks([block as never], editor.document[editor.document.length - 1]!, 'after');
    void refreshTree();
  } catch (e) {
    toast(errorText(e));
  } finally {
    duplicatingPages.delete(pageId);
  }
}
/** Pages a subpage block's duplicate is copying now. */
const duplicatingPages = new Set<string>();

/** A `database` block with no link: an inline database's own block (Plan 5 Task 10). */
export const isRefDatabase = (b: { type: string; props: Record<string, unknown> }) => b.type === 'database' && !b.props.linkId && !!b.props.databaseId;

/** "Çoğalt" of an inline database's block: the database is duplicated and its copy's block goes after the original. */
async function duplicateInlineDatabase(editor: AnyEditor, blockId: string, dbId: string): Promise<void> {
  if (duplicatingPages.has(dbId)) return;
  duplicatingPages.add(dbId);
  toast(messages().rowMenu.duplicating);
  try {
    const page = await api.duplicatePage(dbId, { subpage_block: false });
    if (page.rewrite_incomplete) toast(messages().rowMenu.duplicateIncomplete);
    const block = { type: 'database', props: { databaseId: page.id, linkId: '' } };
    if (editor.getBlock(blockId)) editor.insertBlocks([block as never], blockId, 'after');
    else editor.insertBlocks([block as never], editor.document[editor.document.length - 1]!, 'after');
    void refreshTree();
  } catch (e) {
    toast(errorText(e));
  } finally {
    duplicatingPages.delete(dbId);
  }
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

const sameBlock = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const failToast = (e: unknown) => toast((e as Error).message || messages().unexpected);

/**
 * "Taşı": the block (read now) is appended to another page through its room (PUT content,
 * append), and leaves this page only once that page took it. A block a collaborator changed while
 * it travelled stays here too, so their edit is not lost. A subpage block is its page (F7): the
 * page moves to the new parent, and the server moves its block (out of the old parent's body,
 * into the new one's); a copy left here (the block was not in its parent's body) is removed
 * without trashing the page.
 */
export async function moveBlockTo(editor: AnyEditor, id: string, dest: { id: string; title: string }) {
  const block = editor.getBlock(id) as Block | undefined;
  if (!block) return;
  const m = messages();
  // A subpage block or an inline database's block is its page: the page moves, the server moves the block.
  const own = block.type === 'subpage' ? block.props.pageId : isRefDatabase(block) && isChildOf(String(block.props.databaseId), editorHost(editor)?.pageId) ? block.props.databaseId : null;
  if (typeof own === 'string' && own) {
    const pageId = own;
    // It lives under the destination now: this page's note of it goes (review M1).
    if (block.type === 'database') noteInlineHost(pageId, null);
    try {
      await api.movePage(pageId, { kind: 'page', id: dest.id });
    } catch (e) {
      failToast(e);
      return;
    }
    void refreshTree({ masking: true });
    const done = markSubpageLeaving(pageId);
    try {
      deleteBlock(editor, id);
    } finally {
      done();
    }
    toast(m.editor.blockMenu.moved(dest.title || m.untitled));
    return;
  }
  try {
    // Its files are copied under the destination first (they would follow this page otherwise).
    await api.putContent(dest.id, { mode: 'append', blocks: await carryFiles([block], dest.id) });
  } catch (e) {
    failToast(e);
    return;
  }
  const now = editor.getBlock(id);
  if (now && !sameBlock(now, block)) {
    toast(m.editor.blockMenu.changedWhileMoving);
    return;
  }
  // A linked view block carried away: its link stays for the copy the destination makes of it (F15).
  const links = linksIn(block as never, new Set<string>());
  const done = [...links].map((l) => markSubpageLeaving(l));
  try {
    deleteBlock(editor, id);
  } finally {
    for (const d of done) d();
  }
  toast(m.editor.blockMenu.moved(dest.title || m.untitled));
}

/**
 * "/Veritabanı - Satır içi" (Plan 5 Task 10): a new inline database under this page, no rows; its
 * block goes in place of an empty line, else after the line (the room appends none:
 * `subpage_block: false`).
 */
export async function insertInlineDatabase(editor: AnyEditor, blockId: string): Promise<string | null> {
  const host = editorHost(editor);
  if (!host) return null;
  let page: { id: string };
  try {
    page = await api.createDatabase({ kind: 'page', id: host.pageId }, { title: '', title_name: messages().database.defaultTitle, inline: true, subpage_block: false });
  } catch (e) {
    failToast(e);
    return null;
  }
  noteInlineHost(page.id, host.pageId);
  void refreshTree();
  placeAtLine(editor, blockId, { type: 'database', props: { databaseId: page.id, linkId: '' } });
  return page.id;
}

/**
 * "/Bağlantılı görünüm" › a database: a linked view block of it (POST /api/linked-views, `edit` on
 * this page, `view` on the database) at the line; its block id is the link's `block` (F15).
 */
export async function insertLinkedView(editor: AnyEditor, blockId: string, databaseId: string): Promise<void> {
  const host = editorHost(editor);
  if (!host) return;
  const id = crypto.randomUUID();
  try {
    const link = await api.linkedViews.create({ host: host.pageId, block: id, database: databaseId });
    placeAtLine(editor, blockId, { id, type: 'database', props: { databaseId, linkId: link.id } });
  } catch (e) {
    failToast(e);
  }
}

/** A new block in place of `blockId` when it is an empty line, else after it (at the end when it is gone). */
function placeAtLine(editor: AnyEditor, blockId: string, block: Record<string, unknown>) {
  const now = editor.getBlock(blockId) as Block | undefined;
  const empty = !!now && Array.isArray(now.content) && now.content.length === 0 && now.children.length === 0;
  if (now && empty) editor.replaceBlocks([blockId], [block as never]);
  else if (now) editor.insertBlocks([block as never], blockId, 'after');
  else editor.insertBlocks([block as never], editor.document[editor.document.length - 1]!, 'after');
}

/** A table being turned into a database, its rows sent so far (the progress line, EditorPopups). */
type Conversion = { done: number; total: number };
let conversion: Conversion | null = null;
const conversionListeners = new Set<() => void>();
const setConversion = (c: Conversion | null) => {
  conversion = c;
  for (const l of conversionListeners) l();
};
export const conversionNow = () => conversion;
export const onConversion = (l: () => void) => (conversionListeners.add(l), () => void conversionListeners.delete(l));

/**
 * "Veritabanına dönüştür" on a table (table-to-database.ts, F14): an inline database under this
 * page from the table read now, its rows imported 200 at a time; only after the last import the
 * table becomes the database's block in one transaction. On any failure the new database goes to
 * the trash and the table stays: "Tablo çevrilemedi; tablo yerinde kaldı."
 */
export async function turnTableIntoDatabase(editor: AnyEditor, id: string): Promise<void> {
  const host = editorHost(editor);
  const block = editor.getBlock(id) as Block | undefined;
  if (!host || !block || block.type !== 'table' || conversion) return;
  const m = messages();
  // The table as it is now: the swap happens only if it is still exactly this (review I4).
  const snapshot = JSON.stringify(block.content);
  try {
    await convertTable(
      block.content as TableContent,
      m,
      {
        createDatabase: async (input) => {
          const made = await api.createDatabase({ kind: 'page', id: host.pageId }, { title: '', ...input, inline: true, subpage_block: false });
          noteInlineHost(made.id, host.pageId);
          return made;
        },
        importRows: api.importRows,
        trash: (db) => api.trashPage(db),
        progress: (done, total) => setConversion({ done, total }),
      },
      (db) => {
        const now = editor.getBlock(id) as Block | undefined;
        // Typed into or deleted meanwhile (here or by someone else): nothing of it is lost.
        if (!now || now.type !== 'table' || JSON.stringify(now.content) !== snapshot) throw new TableChanged(m);
        editor.replaceBlocks([id], [{ type: 'database', props: { databaseId: db, linkId: '' } } as never]);
      },
    );
    void refreshTree();
  } catch (e) {
    toast(e instanceof TableTooLarge || e instanceof TableChanged || e instanceof RowTooLarge ? e.message : `${m.database.inline.convertFailed} ${errorText(e)}`);
    void refreshTree();
  } finally {
    setConversion(null);
  }
}

/**
 * A new child page of this page, its subpage block written by the editor itself (the room
 * appends none: `subpage_block: false`). "/Sayfa" (`at: 'line'`) puts the block in place of an
 * empty line, else after the line; "Dönüştür › Sayfa" (`at: 'replace'`) puts it in place of the
 * block, whose children become the page's content (read again just before, so an edit made
 * meanwhile goes along). If the content cannot be written, the new page goes to the trash. With
 * `database`, a full-page database instead ("/Veritabanı - Tam sayfa", Plan 4 Task 10).
 */
export async function insertChildPage(editor: AnyEditor, blockId: string, opts: { title: string; at: 'line' | 'replace'; database?: boolean }): Promise<string | null> {
  const host = editorHost(editor);
  if (!host) return null;
  let page: { id: string; title: string };
  try {
    // "/Veritabanı - Tam sayfa": a full-page database (its title property named in the interface language).
    page = opts.database
      ? await api.createDatabase({ kind: 'page', id: host.pageId }, { title: opts.title, title_name: messages().database.defaultTitle, subpage_block: false })
      : await api.createPage({ kind: 'page', id: host.pageId }, { title: opts.title, subpage_block: false });
  } catch (e) {
    failToast(e);
    return null;
  }
  if (opts.at === 'replace') {
    try {
      // The children as they are now; again if a collaborator changed them during the write.
      let sent: Block[] = [];
      for (let i = 0; i < 3; i++) {
        const children = (editor.getBlock(blockId) as Block | undefined)?.children ?? sent;
        if (i > 0 && sameBlock(children, sent)) break;
        // The children's files are copied under the new page (they would follow this page otherwise).
        if (children.length || i > 0) await api.putContent(page.id, { mode: i === 0 ? 'append' : 'replace', blocks: await carryFiles(children, page.id) });
        sent = children;
        if (!children.length && i === 0) break;
      }
    } catch (e) {
      failToast(e);
      await api.trashPage(page.id).catch(() => undefined);
      void refreshTree({ masking: true });
      return null;
    }
  }
  void refreshTree({ masking: true });
  const subpage = { type: 'subpage', props: { pageId: page.id } };
  const now = editor.getBlock(blockId) as Block | undefined;
  const empty = !!now && Array.isArray(now.content) && now.content.length === 0 && now.children.length === 0;
  let placed: Block | undefined;
  if (now && (opts.at === 'replace' || empty)) placed = editor.replaceBlocks([blockId], [subpage as never]).insertedBlocks[0] as Block | undefined;
  else if (now) placed = editor.insertBlocks([subpage as never], blockId, 'after')[0] as Block | undefined;
  else placed = editor.insertBlocks([subpage as never], editor.document[editor.document.length - 1]!, 'after')[0] as Block | undefined;
  // The caret goes after the new block, not onto the subpage itself (a selected subpage block
  // would take the next keys). "/Sayfa" puts it on an empty line there, as Notion does: the empty
  // line that follows, else a new one, never the start of the next line's text. "Dönüştür › Sayfa"
  // goes on to the next text line (a new line at the end of the page).
  if (placed && editor.getBlock(placed.id)) {
    const next = editor.getNextBlock(placed.id) as Block | undefined;
    const inline = !!next && editor.schema.blockSchema[next.type]?.content === 'inline';
    const emptyLine = inline && next!.type === 'paragraph' && Array.isArray(next!.content) && next!.content.length === 0 && next!.children.length === 0;
    const reuse = opts.at === 'line' ? emptyLine : inline;
    const target = reuse ? next! : (editor.insertBlocks([{ type: 'paragraph' } as never], placed.id, 'after')[0] as Block);
    editor.setTextCursorPosition(target.id, 'start');
  }
  return page.id;
}

/** "Dönüştür › Sayfa": a child page titled with the block's text, holding its children. */
export async function turnIntoPage(editor: AnyEditor, id: string) {
  const block = editor.getBlock(id) as Block | undefined;
  if (!block) return;
  const title = blockText(block).replace(/\s+/g, ' ').trim().slice(0, 500);
  await insertChildPage(editor, id, { title, at: 'replace' });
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
