import { createReactBlockSpec, useEditorState } from '@blocknote/react';
import type { Block } from '@ernation/shared';
import { Settings } from 'lucide-react';
import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { useT } from '../../i18n';
import { editorHost, type AnyEditor } from '../actions';
import { insertButtonBlocks } from '../button-insert';
import { ButtonSettings } from './ButtonSettings';
import { keepPressFromEditor } from './page-ref';

// The "Düğme" / "Button" block (Plan 6 Task 11, Notion's button with its "Blok ekle" action): a
// gray rounded button with an emoji and a name. A click inserts a copy of its template next to
// it (button-insert.ts). For anyone who may edit the page, a gear on hover (and on focus) opens
// the settings (ButtonSettings.tsx); a newly inserted button opens them at once. Everyone else
// (view, comment, a locked page, the trash, a read-only room) sees the button disabled: it says why in
// its tooltip and has no gear. Props: `name`, `icon`, `position` ('below' | 'above') and `blocks`
// (the template's JSON text), declared as shared/src/blocks BLOCK_SPECS.button.

/** The event openButtonSettings sends to a button block to open its settings. */
export const OPEN_BUTTON_SETTINGS = 'ern-open-button-settings';

/** Opens the settings of button block `blockId` once it is drawn (a block just inserted draws a moment later). */
export function openButtonSettings(editor: AnyEditor, blockId: string) {
  let tries = 0;
  const tick = () => {
    const el = editor.domElement?.querySelector(`[data-id="${CSS.escape(blockId)}"] [data-button-block]`);
    if (el) el.dispatchEvent(new CustomEvent(OPEN_BUTTON_SETTINGS));
    else if (++tries < 20) requestAnimationFrame(tick);
  };
  tick();
}

function ButtonBlock({ block, editor }: { block: Block; editor: AnyEditor }) {
  const m = useT();
  const t = m.editor.button;
  const editable = useEditorState({ editor: editor as never, selector: ({ editor: e }) => !!(e as { isEditable?: boolean } | null)?.isEditable });
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  // When the settings last closed: a press on the gear while they are open closes them (an outside press, which comes
  // before the click), and the click that follows must not open them again.
  const closedAt = useRef(0);

  const openNow = () => {
    if (editor.isEditable) setOpen(true);
  };
  const latest = useRef(openNow);
  latest.current = openNow;
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const on = () => latest.current();
    el.addEventListener(OPEN_BUTTON_SETTINGS, on);
    return () => el.removeEventListener(OPEN_BUTTON_SETTINGS, on);
  }, []);

  const run = () => {
    const host = editorHost(editor);
    if (editor.isEditable && host) void insertButtonBlocks(editor, block.id, host.pageId);
  };
  const name = String(block.props.name ?? '') || t.newName;
  const icon = String(block.props.icon ?? '');
  const host = editorHost(editor);
  return (
    <div ref={root} className="ern-button-block" contentEditable={false} data-button-block="" data-testid="button-block-wrap">
      <button
        ref={trigger}
        type="button"
        className="ern-button"
        data-testid="button-block"
        aria-disabled={editable ? undefined : true}
        title={editable ? undefined : t.disabled}
        onMouseDownCapture={keepPressFromEditor}
        onClick={(e: MouseEvent) => {
          e.preventDefault();
          if (editable) run();
        }}
        // Before ProseMirror's own key handling: Enter or Space presses the button.
        onKeyDownCapture={(e: KeyboardEvent) => {
          if (e.target !== trigger.current || (e.key !== 'Enter' && e.key !== ' ')) return;
          e.preventDefault();
          e.stopPropagation();
          if (editable) run();
        }}
        onKeyUp={(e: KeyboardEvent) => e.key === ' ' && e.preventDefault()}
      >
        {icon && (
          <span className="ern-button-icon" aria-hidden>
            {icon}
          </span>
        )}
        <span className="ern-button-name">{name}</span>
      </button>
      {editable && (
        <button
          type="button"
          className="ern-button-gear"
          aria-label={t.settings}
          aria-haspopup="dialog"
          data-testid="button-gear"
          onMouseDownCapture={keepPressFromEditor}
          onClick={() => {
            if (Date.now() - closedAt.current > 400) setOpen(true);
          }}
        >
          <Settings size={16} aria-hidden />
        </button>
      )}
      {open && editable && host && trigger.current && (
        <ButtonSettings editor={editor} block={editor.getBlock(block.id) as unknown as Block} pageId={host.pageId} anchor={trigger.current} onClose={() => {
            closedAt.current = Date.now();
            setOpen(false);
          }} />
      )}
    </div>
  );
}

export const button = createReactBlockSpec(
  {
    type: 'button',
    propSchema: { name: { default: '' }, icon: { default: '' }, position: { default: 'below' }, blocks: { default: '[]' } },
    content: 'none',
  },
  { render: ({ block, editor }) => <ButtonBlock block={block as unknown as Block} editor={editor as unknown as AnyEditor} /> },
)();
