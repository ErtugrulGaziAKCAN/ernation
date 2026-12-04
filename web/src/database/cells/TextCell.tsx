import { editInline, inlineText, type InlineContent, type PropertyDef } from '@ernation/shared';
import { useContext, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { DraftContext } from '../db-store';
import { CellButton, type EditProps } from './CellButton';

// Text-like cells edited in place (title, text, URL, e-mail, phone, number): a click turns the cell
// into a field. Enter or leaving it saves, Escape cancels; rich text is a multi-line field where
// Shift+Enter starts a new line (parity: "tablo hücresinde ve alan metninde de"). Only a field the
// user typed in writes, and only when its text changed: opening and leaving a value whose
// formatting or mentions the field cannot show leaves it as it is. A field being typed in counts
// as unsynced (the store's draft) and is saved when it goes away with the page (a tab closed,
// back), not only when it loses focus.

/** The text a field starts with. */
export function editText(prop: PropertyDef, value: unknown): string {
  if (prop.type === 'rich_text') return inlineText(value);
  if (typeof value === 'number') return String(value);
  return typeof value === 'string' ? value : '';
}

/**
 * The value a field's text writes; undefined when it is not one (an unreadable number). Rich text
 * typed over `before` (its value) keeps what the edit does not touch (P7-R92 F4: styles, links,
 * mentions, and a placeholder of a page the writer cannot see, which the server takes back).
 */
export function parseText(prop: PropertyDef, text: string, before?: unknown): unknown {
  const t = text.trim();
  switch (prop.type) {
    case 'title':
      return text.replace(/\n/g, ' ');
    case 'rich_text': {
      if (text === '') return null;
      if (!Array.isArray(before)) return [{ type: 'text', text, styles: {} }];
      const next = editInline(before as InlineContent[], text);
      return next.length ? next : null;
    }
    case 'number':
      return parseNumber(t);
    default:
      return t === '' ? null : t;
  }
}

/** "1234,5", "1.234,5", "1,234.5", "1234.5" → 1234.5; "" → null; anything else undefined. */
export function parseNumber(t: string): number | null | undefined {
  if (t === '') return null;
  let s = t.replace(/[\s  ]/g, '');
  const dot = s.lastIndexOf('.');
  const comma = s.lastIndexOf(',');
  if (dot >= 0 && comma >= 0) s = dot > comma ? s.replace(/,/g, '') : s.replace(/\./g, '').replace(',', '.');
  else if (comma >= 0) s = s.match(/,/g)!.length > 1 ? s.replace(/,/g, '') : s.replace(',', '.');
  const n = Number(s);
  return /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(s) && Number.isFinite(n) ? n : undefined;
}

/** A character typed on a cell (the table's keyboard, Plan 5 Task 5): the field it opens starts with it, replacing the value. */
let typed: { el: HTMLElement; text: string } | null = null;
export function typeInto(el: HTMLElement, text: string): void {
  typed = { el, text };
}
/** Forgets a typed character no field took (a cell that is not text). */
export function clearTyped(): void {
  typed = null;
}
/** The character typed on `el`, once (null when none). */
function takeTyped(el: HTMLElement): string | null {
  const t = typed;
  typed = null;
  return t && t.el === el ? t.text : null;
}

/** A field being typed in: counts as a draft of the store (DraftContext) from the first change until it ends. */
export function useDraft(): { touch(): void; release(): void } {
  const begin = useContext(DraftContext);
  const end = useRef<(() => void) | null>(null);
  return {
    touch() {
      if (!end.current && begin) end.current = begin();
    },
    release() {
      end.current?.();
      end.current = null;
    },
  };
}

export function TextCell({ prop, value, autoEdit = false, ...props }: EditProps & { prop: PropertyDef; value: unknown; autoEdit?: boolean }) {
  const [editing, setEditing] = useState(autoEdit);
  /** Typed on the cell to start editing: the field's text. */
  const [start, setStart] = useState<string | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  /** The field ended by a key: the cell takes the focus back (the grid's keyboard goes on from it). */
  const refocus = useRef(false);
  // A row added just now: its title becomes a field once it is known.
  useEffect(() => {
    if (autoEdit) setEditing(true);
  }, [autoEdit]);
  useEffect(() => {
    if (!editing && refocus.current) {
      refocus.current = false;
      button.current?.focus();
    }
  }, [editing]);
  if (!editing)
    return (
      <CellButton
        ref={button}
        view={props.view}
        place={props.place}
        label={props.label}
        popup={false}
        onOpen={(el) => {
          setStart(takeTyped(el));
          setEditing(true);
        }}
      />
    );
  return (
    <TextField
      prop={prop}
      value={value}
      initial={editText(prop, value)}
      typed={start}
      label={props.label}
      onWrite={props.onWrite}
      onDone={(byKey) => {
        refocus.current = byKey;
        setEditing(false);
      }}
    />
  );
}

function TextField({
  prop,
  value,
  initial,
  typed,
  label,
  onWrite,
  onDone,
}: {
  prop: PropertyDef;
  /** The value the field edits (rich text keeps what the edit does not touch). */
  value: unknown;
  initial: string;
  /** Typed on the cell: the field starts with it in place of the value. */
  typed: string | null;
  label: string;
  onWrite(v: unknown): void;
  onDone(byKey: boolean): void;
}) {
  const draft = useDraft();
  const text = useRef(typed ?? initial);
  const dirty = useRef(typed !== null);
  const done = useRef(false);
  const save = () => {
    if (!dirty.current || text.current === initial) return;
    const next = parseText(prop, text.current, value);
    if (next !== undefined) onWrite(next);
  };
  const finish = (commit: boolean, byKey = false) => {
    if (done.current) return;
    done.current = true;
    draft.release();
    if (commit) save();
    onDone(byKey);
  };
  // Gone with the page while typed in (no blur comes): saved now.
  useLayoutEffect(() => {
    done.current = false;
    if (dirty.current) draft.touch();
    return () => {
      if (done.current) return;
      done.current = true;
      draft.release();
      save();
    };
  }, []);

  const multiline = prop.type === 'rich_text';
  const common = {
    className: `db-cell-input${multiline ? ' multiline' : ''}`,
    'data-testid': 'db-cell-input',
    // A field the user just asked for takes the caret.
    autoFocus: true,
    defaultValue: typed ?? initial,
    'aria-label': label,
    // The caret starts after the text, as Notion's.
    onFocus: (e: { currentTarget: HTMLInputElement | HTMLTextAreaElement }) => e.currentTarget.setSelectionRange(e.currentTarget.value.length, e.currentTarget.value.length),
    onChange: (e: { currentTarget: HTMLInputElement | HTMLTextAreaElement }) => {
      text.current = e.currentTarget.value;
      dirty.current = true;
      draft.touch();
    },
    onBlur: () => finish(true),
    onKeyDown: (e: KeyboardEvent) => {
      if (e.key === 'Enter' && !(multiline && e.shiftKey) && !e.nativeEvent.isComposing) {
        e.preventDefault();
        finish(true, true);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        finish(false, true);
      }
    },
  };
  return multiline ? (
    <textarea {...common} rows={Math.max(1, initial.split('\n').length)} />
  ) : (
    <input {...common} inputMode={prop.type === 'number' ? 'decimal' : prop.type === 'email' ? 'email' : prop.type === 'phone' ? 'tel' : prop.type === 'url' ? 'url' : undefined} />
  );
}
