import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useT } from '../../i18n';
import { Popover } from '../../ui/Popover';

// The source editor of a block drawn from its source (equation, inline equation, mermaid): a
// text field under the preview. ⌘/Ctrl+Enter, Escape, "Tamam" or a press outside close it;
// the error of the current source shows under the field. Each change reaches the room at once
// (`onChange`), unless `commitOnClose` keeps it until the popup closes (an inline equation is
// replaced as a whole node on every change).

export function SourcePopup(props: {
  anchor: HTMLElement;
  value: string;
  label: string;
  placeholder: string;
  error: string | null;
  mono?: boolean;
  onChange: (value: string) => void;
  onClose: (value: string) => void;
  commitOnClose?: boolean;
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
    <Popover anchor={props.anchor} onClose={close} width={420} label={props.label} className="ern-source-popup">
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
          if (!props.commitOnClose) props.onChange(e.target.value);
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
