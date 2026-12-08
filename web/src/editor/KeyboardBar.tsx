import { SuggestionMenu } from '@blocknote/core/extensions';
import { useEditorState } from '@blocknote/react';
import { AtSign, Bold, Check, Code, Ellipsis, IndentDecrease, IndentIncrease, Italic, Link, MessageSquare, Plus, Repeat2, Strikethrough, Table2, Underline } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { selectionInOneBlock } from '../comments/anchors';
import { useT } from '../i18n';
import { menuMove } from '../ui/menu-keys';
import { MenuItem, Popover } from '../ui/Popover';
import { useIsPhone } from '../ui/viewport';
import { useKeyboardInset } from '../ui/visual-viewport';
import { editorHost, turnIntoKeyOf, type AnyEditor } from './actions';
import { inTable, TABLE_ACTIONS, type TableAction } from './table-actions';

// The formatting bar above the on-screen keyboard (mobile web plan, Task 2.2). On a phone the
// selection toolbar collides with the native selection callout, so this bar replaces it: it
// shows while the text has the focus, sits on the keyboard's top edge (`--kb-inset`, see
// ui/visual-viewport.ts) and drives the same BlockNote and host actions as the toolbar and the
// block menu, so other people see ordinary edits. Every button cancels its pointerdown: the text
// keeps the focus and the keyboard stays up. In a table cell it adds "Tablo", a sheet of row and
// column actions (table-actions.ts): a phone has no hover, so BlockNote's table handles are off there.

const STYLES = [
  { style: 'bold', icon: Bold },
  { style: 'italic', icon: Italic },
  { style: 'underline', icon: Underline },
  { style: 'strike', icon: Strikethrough },
  { style: 'code', icon: Code },
] as const;

/** The glyph of the colour button (a letter mark, as the toolbar's). */
const COLOR_GLYPH = 'A';

type Item = { key: string; label: string; icon: ReactNode; run: (button: HTMLElement) => void; pressed?: boolean; disabled?: boolean };

const rectOf = (el: HTMLElement) => el.getBoundingClientRect();

/** Scrolls the line the caret is on into view (once, when the keyboard has just covered the lower part of the screen). */
function revealCaret() {
  const node = window.getSelection()?.anchorNode;
  const el = node && (node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement);
  el?.scrollIntoView({ block: 'nearest' });
}

export function KeyboardBar({ editor }: { editor: AnyEditor }) {
  const phone = useIsPhone();
  const m = useT();
  const t = m.editor.toolbar;
  const inset = useKeyboardInset();
  const [shown, setShown] = useState(false);
  const bar = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(0);
  // "Tablo"'s sheet: it takes the focus, so it outlives the bar while it is open.
  const [tableMenu, setTableMenu] = useState<HTMLElement | null>(null);

  // Visible while the focus is in the text (or on the bar itself, for a hardware keyboard).
  useEffect(() => {
    if (!phone) return;
    const inside = (n: EventTarget | null) => n instanceof Node && (!!editor.domElement?.contains(n) || !!bar.current?.contains(n));
    const onIn = (e: FocusEvent) => setShown(inside(e.target));
    const onOut = (e: FocusEvent) => {
      if (!inside(e.relatedTarget)) setShown(false);
    };
    setShown(inside(document.activeElement));
    document.addEventListener('focusin', onIn);
    document.addEventListener('focusout', onOut);
    return () => {
      document.removeEventListener('focusin', onIn);
      document.removeEventListener('focusout', onOut);
    };
  }, [editor, phone]);

  // The keyboard just opened over the caret: its line goes back in view, once.
  const lastInset = useRef(0);
  useEffect(() => {
    if (shown && inset > lastInset.current) revealCaret();
    lastInset.current = inset;
  }, [inset, shown]);

  const state = useEditorState({
    editor: editor as never,
    selector: ({ editor: ed }) => {
      const e = ed as unknown as AnyEditor;
      const block = e.getTextCursorPosition().block as { id: string; type: string; props: Record<string, unknown>; children: unknown[] };
      return {
        styles: e.getActiveStyles() as Record<string, unknown>,
        blockId: block.id,
        turnable: turnIntoKeyOf(block) !== null,
        link: e.getSelectedLinkUrl() ?? '',
        oneBlock: selectionInOneBlock(e.prosemirrorState.selection),
        canNest: e.canNestBlock(),
        canUnnest: e.canUnnestBlock(),
        table: inTable(e.prosemirrorState),
      };
    },
  });

  if (!phone || !editor.isEditable) return null;
  const sheet = tableMenu && (
    <Popover anchor={tableMenu} label={m.phone.table.label} role="menu" onClose={() => setTableMenu(null)}>
      {TABLE_ACTIONS.map((a: TableAction) => (
        <MenuItem
          key={a.key}
          label={m.phone.table[a.key]}
          danger={a.danger}
          disabled={!a.command(editor.prosemirrorState)}
          onSelect={() => {
            setTableMenu(null);
            editor.exec(a.command);
            editor.focus();
          }}
        />
      ))}
    </Popover>
  );
  if (!shown) return sheet || null;
  const host = editorHost(editor);
  const suggestion = () => editor.getExtension(SuggestionMenu);
  const comments = host?.comments?.can() ? host.comments : null;

  const add = () => {
    const now = editor.getBlock(state.blockId) as { id: string; content?: unknown } | undefined;
    if (!now) return;
    const empty = Array.isArray(now.content) && now.content.length === 0;
    if (empty) editor.setTextCursorPosition(now.id);
    else editor.setTextCursorPosition((editor.insertBlocks([{ type: 'paragraph' }] as never, now.id, 'after')[0] as { id: string }).id);
    suggestion()?.openSuggestionMenu('/');
  };

  const items: Item[] = [
    { key: 'add', label: m.editor.blockMenu.addBlock, icon: <Plus size={20} />, run: add },
    ...(state.turnable
      ? [{ key: 'turn', label: t.turnInto, icon: <Repeat2 size={20} />, run: (b: HTMLElement) => host?.openToolbarMenu({ kind: 'turnInto', anchor: rectOf(b), blockIds: [state.blockId] }) }]
      : []),
    ...STYLES.map(({ style, icon: Icon }) => ({
      key: style,
      label: t[style],
      icon: <Icon size={20} />,
      pressed: !!state.styles[style],
      run: () => {
        editor.focus();
        editor.toggleStyles({ [style]: true } as never);
      },
    })),
    { key: 'link', label: t.link, icon: <Link size={20} />, pressed: !!state.link, run: (b) => host?.openToolbarMenu({ kind: 'link', anchor: rectOf(b) }) },
    {
      key: 'color',
      label: t.color,
      icon: (
        <span
          className="ern-toolbar-color-glyph"
          data-text-color={typeof state.styles.textColor === 'string' ? state.styles.textColor : 'default'}
          data-background-color={typeof state.styles.backgroundColor === 'string' ? state.styles.backgroundColor : 'default'}
          aria-hidden
        >
          {COLOR_GLYPH}
        </span>
      ),
      run: (b) => host?.openToolbarMenu({ kind: 'color', anchor: rectOf(b) }),
    },
    { key: 'mention', label: m.phone.mention, icon: <AtSign size={20} />, run: () => suggestion()?.openSuggestionMenu('@') },
    ...(comments && state.oneBlock ? [{ key: 'comment', label: m.comments.comment, icon: <MessageSquare size={20} />, run: () => comments.onSelection() }] : []),
    ...(state.table ? [{ key: 'table', label: m.phone.table.label, icon: <Table2 size={20} />, run: (b: HTMLElement) => setTableMenu(b) }] : []),
    { key: 'block', label: m.editor.blockMenu.label, icon: <Ellipsis size={20} />, run: (b) => host?.openBlockMenu(state.blockId, b) },
    { key: 'indent', label: m.phone.indent, icon: <IndentIncrease size={20} />, disabled: !state.canNest, run: () => editor.nestBlock() },
    { key: 'outdent', label: m.phone.outdent, icon: <IndentDecrease size={20} />, disabled: !state.canUnnest, run: () => editor.unnestBlock() },
    { key: 'done', label: m.phone.done, icon: <Check size={20} />, run: () => (document.activeElement as HTMLElement | null)?.blur() },
  ];
  const at = Math.min(active, items.length - 1);

  // Left and right move along the bar (one tab stop, the active button).
  const onKeyDown = (e: React.KeyboardEvent) => {
    const key = e.key === 'ArrowRight' ? 'ArrowDown' : e.key === 'ArrowLeft' ? 'ArrowUp' : e.key;
    const buttons = [...(bar.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];
    const next = menuMove(key, buttons.indexOf(document.activeElement as HTMLButtonElement), buttons.length);
    if (next === null) return;
    e.preventDefault();
    buttons[next]?.focus();
  };

  return (
    <>
    <div ref={bar} className="kb-bar" role="toolbar" aria-label={m.phone.keyboardBar} onKeyDown={onKeyDown} data-testid="keyboard-bar">
      {items.map((item, i) => (
        <button
          key={item.key}
          type="button"
          className="kb-button"
          aria-label={item.label}
          title={item.label}
          aria-pressed={item.pressed === undefined ? undefined : item.pressed}
          disabled={item.disabled}
          tabIndex={i === at ? 0 : -1}
          onFocus={() => setActive(i)}
          // The text keeps the focus (and the keyboard stays up).
          onPointerDown={(e) => e.preventDefault()}
          onClick={(e) => item.run(e.currentTarget)}
        >
          {item.icon}
        </button>
      ))}
    </div>
    {sheet}
    </>
  );
}
