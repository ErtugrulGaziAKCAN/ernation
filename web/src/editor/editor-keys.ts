import { createExtension, isTableCellSelection } from '@blocknote/core';
import { SuggestionMenu } from '@blocknote/core/extensions';
import { Plugin, PluginKey } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import { yUndoPluginKey } from 'y-prosemirror';
import {
  applyTextColor,
  copyBlockLink,
  currentBlockId,
  duplicateBlock,
  duplicateBlocks,
  editorHost,
  lastColor,
  openSourceOf,
  setBlockColor,
  turnInto,
  type AnyEditor,
  type TurnIntoKey,
} from './actions';
import { selectionInOneBlock } from '../comments/anchors';
import { fillCells } from './blocks/table-ops';
import { markPlainPaste } from './paste';
import { isBlockSelection, selectCurrentBlock, selectedBlocks } from './selection';
import { currentPlatform, ignoresHeldKey, linkTakesKey, shortcutFor, type BlockTypeKey, type EditorShortcut } from './shortcuts';

// Runs the editor shortcuts of shortcuts.ts on the live editor. It listens on the editor's
// element in the capture phase, ahead of BlockNote's own block-type keys (which use other
// digits), and only for keys typed in the text itself (not in a code caption or a popup). Undo
// and redo stay BlockNote's: with collaboration they are the Yjs undo manager, so a person
// undoes only their own changes; `beforeinput` historyUndo / historyRedo (the desktop app's
// Edit menu, the browser's own Undo) map to the same calls.

const BLOCK_TYPES: Record<Exclude<BlockTypeKey, 'page'>, TurnIntoKey> = {
  paragraph: 'paragraph',
  heading1: 'heading1',
  heading2: 'heading2',
  heading3: 'heading3',
  todo: 'todo',
  bullet: 'bullet',
  numbered: 'numbered',
  toggle: 'toggle',
  code: 'code',
};

type Block = { id: string; type: string; props: Record<string, unknown> };

/** The block's DOM element. */
const blockElement = (editor: AnyEditor, id: string) => editor.domElement?.querySelector<HTMLElement>(`.bn-block-outer[data-id="${CSS.escape(id)}"]`) ?? null;

/** The ids of the selected blocks (a block selection), else the caret's block. */
function targetIds(editor: AnyEditor, view: EditorView): string[] {
  const blocks = selectedBlocks(view.state);
  if (blocks.length) return blocks.map((b) => String(b.node.attrs.id));
  return [currentBlockId(editor)];
}

/** ⌘Enter: checks a to-do, or opens / closes a toggle. */
function toggleOrCheck(editor: AnyEditor, id: string): boolean {
  const block = editor.getBlock(id) as Block | undefined;
  if (!block) return false;
  if (block.type === 'checkListItem') {
    editor.updateBlock(id, { props: { checked: !block.props.checked } } as never);
    return true;
  }
  const button = blockElement(editor, id)?.querySelector<HTMLButtonElement>(':scope > .bn-block .bn-toggle-button');
  if (!button) return false;
  button.click();
  return true;
}

/** ⌘⌥T: every toggle opens, or (all open) every toggle closes. */
function toggleAll(editor: AnyEditor): boolean {
  const buttons = [...(editor.domElement?.querySelectorAll<HTMLButtonElement>('.bn-toggle-button') ?? [])];
  if (!buttons.length) return false;
  const closed = buttons.filter((b) => b.getAttribute('aria-expanded') !== 'true');
  for (const b of closed.length ? closed : buttons) b.click();
  return true;
}

/** ⌘⇧E: the selected text becomes an inline equation (its source), or an empty one opens. */
function inlineEquation(editor: AnyEditor): boolean {
  const latex = editor.getSelectedText();
  editor.insertInlineContent([{ type: 'inlineEquation', props: { latex } }] as never);
  if (!latex) openSourceOf(editor, null);
  return true;
}

function run(editor: AnyEditor, view: EditorView, cmd: EditorShortcut, event: KeyboardEvent): boolean {
  const host = editorHost(editor);
  const sel = view.state.selection;
  switch (cmd.kind) {
    case 'blockType': {
      if (!editor.isEditable) return false;
      const id = currentBlockId(editor);
      if (cmd.block === 'page') turnInto(editor, id, 'page');
      else for (const target of targetIds(editor, view)) turnInto(editor, target, BLOCK_TYPES[cmd.block]);
      return true;
    }
    case 'duplicate': {
      if (!editor.isEditable) return false;
      // A held ⌘D duplicates once (P4-R83 I3): a subpage block's copy is a server write; repeats are kept from the browser.
      // Fill-down in a table cell selection stays a local edit, so a held key keeps repeating it.
      if (isTableCellSelection(sel)) return editor.transact((tr) => fillCells(tr, sel, 'down')) || true;
      if (ignoresHeldKey(cmd, event)) return true;
      const ids = targetIds(editor, view);
      if (ids.length > 1) duplicateBlocks(editor, ids);
      else duplicateBlock(editor, ids[0]!);
      return true;
    }
    case 'fillRight':
      if (!editor.isEditable || !isTableCellSelection(sel)) return false;
      editor.transact((tr) => fillCells(tr, sel, 'right'));
      return true;
    case 'blockMenu': {
      const id = targetIds(editor, view)[0]!;
      host?.openBlockMenu(id, blockElement(editor, id)?.getBoundingClientRect() ?? null);
      return !!host;
    }
    case 'toggleOrCheck':
      return toggleOrCheck(editor, currentBlockId(editor));
    case 'toggleAll':
      return toggleAll(editor);
    case 'reapplyColor': {
      const c = lastColor();
      if (!c || !editor.isEditable) return !!c;
      if (isBlockSelection(sel)) {
        for (const id of targetIds(editor, view)) setBlockColor(editor, id, c.kind === 'text' ? { text: c.color } : { background: c.color });
      } else if (!sel.empty) applyTextColor(editor, c);
      return true;
    }
    case 'inlineEquation':
      return editor.isEditable && inlineEquation(editor);
    case 'copyBlockLink':
      void copyBlockLink(editor, targetIds(editor, view)[0]!);
      return true;
    case 'moveTo': {
      if (!editor.isEditable || !host) return false;
      const id = targetIds(editor, view)[0]!;
      host.openMove(id, blockElement(editor, id)?.getBoundingClientRect() ?? null);
      return true;
    }
    case 'link': {
      if (!host || !linkTakesKey({ editable: editor.isEditable, empty: sel.empty, blockSelection: isBlockSelection(sel) })) return false;
      const view2 = editor.prosemirrorView;
      const start = view2?.coordsAtPos(sel.from);
      const end = view2?.coordsAtPos(sel.to);
      const anchor = start && end ? new DOMRect(start.left, start.top, Math.max(0, end.right - start.left), end.bottom - start.top) : new DOMRect();
      host.openToolbarMenu({ kind: 'link', anchor });
      return true;
    }
    case 'comment': {
      // ⌘⇧M: the composer for the selected text; across blocks (or with nothing selected) nothing happens.
      const comments = host?.comments;
      if (!comments?.can()) return false;
      if (selectionInOneBlock(sel)) comments.onSelection();
      return true;
    }
    case 'pastePlain':
      // The browser pastes plain text itself (Paste and Match Style); the next paste is kept as it is.
      markPlainPaste();
      void event;
      return false;
    case 'selectBlock':
      if (isBlockSelection(sel) || editor.getExtension(SuggestionMenu)?.shown()) return false;
      return selectCurrentBlock(view);
  }
}

type UndoManagerLike = {
  doc: { off: (name: string, f: unknown) => void; on: (name: string, f: unknown) => void };
  afterTransactionHandler?: unknown;
  destroy: unknown;
  trackedOrigins: Set<unknown>;
};

/**
 * Undo needs the Yjs UndoManager to see this person's edits. ProseMirror destroys and recreates
 * every plugin view when the plugin list changes (tiptap reconfigures right after creating the
 * view); y-prosemirror's undo plugin view then destroys the UndoManager its state keeps, so it
 * stops listening and ⌘Z does nothing. This restores what `UndoManager.destroy` took away (the
 * transaction and document listeners, its own tracked origin); both calls are idempotent. It
 * relies on yjs internals (pinned 13.6.33), so it does nothing if they are not there.
 */
export function reattachUndo(view: EditorView) {
  const um = (yUndoPluginKey.getState(view.state) as { undoManager?: UndoManagerLike } | undefined)?.undoManager;
  if (!um || typeof um.afterTransactionHandler !== 'function' || typeof um.destroy !== 'function') return;
  um.doc.off('afterTransaction', um.afterTransactionHandler);
  um.doc.on('afterTransaction', um.afterTransactionHandler);
  um.doc.off('destroy', um.destroy);
  um.doc.on('destroy', um.destroy);
  um.trackedOrigins.add(um);
}

/** Runs the repair whenever plugin views are (re)created: after every reconfigure and remount. */
const undoRepair = new Plugin({
  key: new PluginKey('ernUndoRepair'),
  view: (view) => {
    // After the other plugins' views exist (the undo plugin's own view is created in the same pass).
    queueMicrotask(() => {
      if (!view.isDestroyed) reattachUndo(view);
    });
    reattachUndo(view);
    return {};
  },
});

export const editorKeys = createExtension(({ editor }: { editor: AnyEditor }) => ({
  key: 'ernEditorKeys',
  prosemirrorPlugins: [undoRepair],
  mount({ signal }: { signal: AbortSignal }) {
    const view = editor.prosemirrorView;
    if (!view) return;
    // BlockNote marks the text box aria-expanded while a suggestion menu is open, an attribute the
    // textbox role does not take (axe aria-allowed-attr); aria-controls and
    // aria-activedescendant still tie the box to the open list.
    const strip = () => view.dom.hasAttribute('aria-expanded') && view.dom.removeAttribute('aria-expanded');
    strip();
    const observer = new MutationObserver(strip);
    observer.observe(view.dom, { attributes: true, attributeFilter: ['aria-expanded'] });
    signal.addEventListener('abort', () => observer.disconnect());
    const platform = currentPlatform();
    view.dom.addEventListener(
      'keydown',
      (e) => {
        if (e.defaultPrevented || e.isComposing || e.target !== view.dom) return;
        const cmd = shortcutFor(e, platform);
        if (!cmd) return;
        if (run(editor, view, cmd, e)) {
          e.preventDefault();
          e.stopPropagation();
        }
      },
      { capture: true, signal },
    );
    view.dom.addEventListener(
      'beforeinput',
      (e) => {
        if (e.inputType !== 'historyUndo' && e.inputType !== 'historyRedo') return;
        e.preventDefault();
        if (e.inputType === 'historyUndo') editor.undo();
        else editor.redo();
      },
      { signal },
    );
  },
}));
