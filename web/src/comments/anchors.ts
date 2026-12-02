import { TextSelection, type Selection } from 'prosemirror-state';
import type { AnyEditor } from '../editor/actions';

// Where a comment on a block goes (Plan 6 Task 4, F42): a block with inline content takes a text
// comment on its text; any other block (image, file, video, PDF, bookmark, divider, equation,
// diagram, database, sub-page, page link, table of contents, breadcrumb, button) takes a comment
// on the block itself, drawn as a badge at its right edge. Derived from the editor's schema, so a
// block type added later follows its spec. Tables anchor as text (their cells hold the text).
//
// A button's template blocks (Task 11) live in the button's `blocks` prop and are edited in a
// nested editor of their own: they are not blocks of the page body, so they take no comment
// (Notion comments on none either). `bodyCommentTarget` answers null for them.

export type CommentAnchorKind = 'text' | 'block';

/** The anchor of a comment on a block of `type`, from its spec's content kind. */
export function commentAnchorFor(type: string, specs: Record<string, { content: string }>): CommentAnchorKind {
  if (type === 'table') return 'text';
  return specs[type]?.content === 'inline' ? 'text' : 'block';
}

type BodyBlock = { id: string; type: string; content?: unknown; children?: BodyBlock[] };

/** Block `id` of the page body (children and columns included), else null. */
export function findBodyBlock(blocks: readonly BodyBlock[], id: string): BodyBlock | null {
  const stack = [...blocks];
  while (stack.length > 0) {
    const b = stack.pop()!;
    if (b.id === id) return b;
    if (Array.isArray(b.children)) stack.push(...b.children);
  }
  return null;
}

/**
 * Where a comment on block `id` of the page body goes: its text (a block with text content that
 * is not empty; a table's cells cannot hold one, see below) or the block itself; null when the
 * block is not in the body (a button template's block, or one a collaborator just deleted).
 * Table cells: the room places text comments only in a block's own inline content, so a table
 * takes a block comment from the block menu.
 */
export function bodyCommentTarget(blocks: readonly BodyBlock[], specs: Record<string, { content: string }>, id: string): CommentAnchorKind | null {
  const block = findBodyBlock(blocks, id);
  if (!block) return null;
  if (block.type === 'table') return 'block';
  if (commentAnchorFor(block.type, specs) === 'block') return 'block';
  return Array.isArray(block.content) && block.content.length > 0 ? 'text' : 'block';
}

/**
 * Whether the selection is text inside one block's own inline content (parity "tek blok içinde"):
 * not empty, start and end in the same text block, which is a block's content (not a table cell).
 * The room places a text comment only there; "Yorum" and ⌘⇧M offer it only then.
 */
export function selectionInOneBlock(selection: Selection): boolean {
  if (selection.empty) return false;
  const { $from, $to } = selection;
  if (!$from.sameParent($to) || !$from.parent.isTextblock || $from.depth < 1) return false;
  return $from.node($from.depth - 1).type.name === 'blockContainer';
}

/** The comments extension as the entry points use it (looked up by its key, "comments"). */
type CommentsExt = {
  startPendingComment(): void;
  threadStore: {
    createThread(o: { initialComment: { body: unknown }; metadata: unknown; reaction: string }): Promise<{ id: string }>;
    addThreadToDocument?(o: { threadId: string; selection: { anchor: number; head: number }; editor: AnyEditor }): Promise<void>;
  };
};
const commentsOf = (editor: AnyEditor) => editor.getExtension('comments') as CommentsExt | undefined;

/**
 * Selects the whole text of block `blockId` (the block menu's "Yorum" on a text block), so the
 * composer opens under it. False when the block has no text to select.
 */
export function selectBlockText(editor: AnyEditor, blockId: string): boolean {
  const view = editor.prosemirrorView;
  if (!view) return false;
  let range = null as [number, number] | null;
  view.state.doc.descendants((node, pos) => {
    if (range) return false;
    if (node.type.name !== 'blockContainer' || node.attrs.id !== blockId) return true;
    const content = node.firstChild;
    // The container's content node starts one past the container; its text one past that.
    if (content?.isTextblock && content.content.size > 0) range = [pos + 2, pos + 2 + content.content.size];
    return false;
  });
  if (!range) return false;
  const [from, to] = range;
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)));
  return true;
}

/** Opens BlockNote's composer for the selected text. */
export function startTextComment(editor: AnyEditor): void {
  commentsOf(editor)?.startPendingComment();
}

/**
 * "Tepki ekle": a reaction-only text thread carrying the reader's reaction, placed on `selection`
 * (F41). A refusal is the store's toast.
 */
export async function reactToText(editor: AnyEditor, selection: { anchor: number; head: number }, emoji: string): Promise<void> {
  const store = commentsOf(editor)?.threadStore;
  if (!store?.addThreadToDocument) return;
  try {
    const thread = await store.createThread({ initialComment: { body: [] }, metadata: { anchor: 'text', quote: '', reaction_only: true }, reaction: emoji });
    await store.addThreadToDocument({ threadId: thread.id, selection, editor });
  } catch {
    // shown by the store
  }
}
