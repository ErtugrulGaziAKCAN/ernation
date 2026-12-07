import { useEditorState } from '@blocknote/react';
import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { keepPressFromEditor } from './page-ref';
import { useT } from '../../i18n';
import { Popover } from '../../ui/Popover';

// The source editor of a block drawn from its source (equation, inline equation, mermaid): a
// text field under the preview. ⌘/Ctrl+Enter, Escape, "Tamam" or a press outside close it;
// the error of the current source shows under the field. `onChange` sees every change (the
// preview follows it); the caller decides when it reaches the room.
//
// The preview opens it with a click, or from the keyboard: it is a button in the tab order
// (Enter or Space), and Enter on the block or inline equation selected in the text opens it
// too (source-keys.ts sends OPEN_SOURCE to the preview). Read-only, it is no button.

export function SourcePopup(props: {
  anchor: HTMLElement;
  value: string;
  label: string;
  placeholder: string;
  error: string | null;
  mono?: boolean;
  /** Every change, for the preview (the caller decides whether it reaches the room now). */
  onChange: (value: string) => void;
  onClose: (value: string) => void;
}) {
  const m = useT();
  const [value, setValue] = useState(props.value);
  const ref = useRef<HTMLTextAreaElement>(null);
  const latest = useRef(value);
  latest.current = value;
  useEffect(() => {
    const t = ref.current;
    if (!t) return;
    t.focus();
    t.setSelectionRange(t.value.length, t.value.length);
  }, []);
  const close = () => props.onClose(latest.current);
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      close();
    }
  };
  return (
    <Popover anchor={props.anchor} onClose={close} width={420} sheet="none" label={props.label} className="ern-source-popup">
      <textarea
        ref={ref}
        className={`ern-source-input${props.mono === false ? '' : ' mono'}`}
        value={value}
        placeholder={props.placeholder}
        aria-label={props.label}
        aria-invalid={props.error ? true : undefined}
        spellCheck={false}
        rows={Math.min(10, Math.max(2, value.split('\n').length))}
        onChange={(e) => {
          setValue(e.target.value);
          props.onChange(e.target.value);
        }}
        onKeyDown={onKeyDown}
      />
      <div className="ern-source-foot">
        {props.error ? (
          <span className="ern-source-error" role="alert">
            {props.error}
          </span>
        ) : (
          <span className="ern-source-hint">{m.editor.sourceHint}</span>
        )}
        <button type="button" className="ern-source-done" onClick={close}>
          {m.editor.done}
        </button>
      </div>
    </Popover>
  );
}

/** The event source-keys.ts sends to a preview to open its source popup. */
export const OPEN_SOURCE = 'ern-open-source';

type EditorLike = { isEditable: boolean };

/**
 * A preview that opens its source popup: the props for its element (button semantics, named
 * with its source, only while the page can be edited) and the popup's open state.
 */
export function useSourcePreview(editor: EditorLike, label: string, source: string) {
  const editable = useEditorState({ editor: editor as never, selector: ({ editor: e }) => !!(e as EditorLike | null)?.isEditable });
  const ref = useRef<HTMLElement | null>(null);
  const [open, setOpen] = useState(false);
  const openNow = () => {
    if (editor.isEditable) setOpen(true);
  };
  const latest = useRef(openNow);
  latest.current = openNow;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onOpen = () => latest.current();
    el.addEventListener(OPEN_SOURCE, onOpen);
    return () => el.removeEventListener(OPEN_SOURCE, onOpen);
  }, []);
  // The popup is a portal rendered inside the preview: React passes its events up to the
  // preview's handlers too. Only events whose DOM target is in the preview itself count, so a
  // press or "Tamam" in the popup never reopens it or reaches the editor guard.
  const own = (e: { target: EventTarget | null }) => e.target instanceof Node && !!ref.current?.contains(e.target);
  const props = {
    ref: (el: HTMLElement | null) => {
      ref.current = el;
    },
    'data-source-preview': '',
    ...(editable
      ? {
          role: 'button',
          tabIndex: 0,
          'aria-label': source ? `${label}: ${source}` : label,
          onMouseDownCapture: (e: MouseEvent) => own(e) && keepPressFromEditor(e),
          onClick: (e: MouseEvent) => {
            if (!own(e)) return;
            e.preventDefault();
            openNow();
          },
          // Before ProseMirror's own key handling (capture on the app root): Enter or Space opens.
          onKeyDownCapture: (e: KeyboardEvent) => {
            if (e.target !== ref.current || (e.key !== 'Enter' && e.key !== ' ')) return;
            e.preventDefault();
            e.stopPropagation();
            openNow();
          },
        }
      : {}),
  };
  return { anchor: ref, open, close: () => setOpen(false), props };
}
