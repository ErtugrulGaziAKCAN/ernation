import { inlineText, type PropertyDef } from '@ernation/shared';
import { useEffect, useState } from 'react';
import { CellButton, type EditProps } from './CellButton';

// Text-like cells edited in place (title, text, URL, e-mail, phone): a click turns the cell into a
// field; Enter or leaving it saves, Escape cancels. Text is saved as one plain run (formatting of
// a rich text value written elsewhere is kept until the text itself is changed here).

/** The text a field starts with. */
export function editText(prop: PropertyDef, value: unknown): string {
  if (prop.type === 'rich_text') return inlineText(value);
  if (typeof value === 'number') return String(value);
  return typeof value === 'string' ? value : '';
}

/** The value a field's text writes; undefined when it is not one (an unreadable number). */
export function parseText(prop: PropertyDef, text: string): unknown {
  const t = text.trim();
  switch (prop.type) {
    case 'title':
      return text.replace(/\n/g, ' ');
    case 'rich_text':
      return text === '' ? null : [{ type: 'text', text, styles: {} }];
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
  else if (comma >= 0) s = (s.match(/,/g)!.length > 1 ? s.replace(/,/g, '') : s.replace(',', '.'));
  const n = Number(s);
  return /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(s) && Number.isFinite(n) ? n : undefined;
}

export function TextCell({ prop, value, autoEdit = false, ...props }: EditProps & { prop: PropertyDef; value: unknown; autoEdit?: boolean }) {
  const [editing, setEditing] = useState(autoEdit);
  // A row added just now: its title becomes a field once it is known.
  useEffect(() => {
    if (autoEdit) setEditing(true);
  }, [autoEdit]);
  const initial = editText(prop, value);
  if (!editing) return <CellButton view={props.view} place={props.place} label={props.label} popup={false} onOpen={() => setEditing(true)} />;
  const commit = (text: string) => {
    setEditing(false);
    if (text === initial) return;
    const next = parseText(prop, text);
    if (next !== undefined) props.onWrite(next);
  };
  return (
    <input
      className="db-cell-input"
      data-testid="db-cell-input"
      // A field the user just asked for takes the caret.
      autoFocus
      defaultValue={initial}
      aria-label={props.label}
      inputMode={prop.type === 'number' ? 'decimal' : prop.type === 'email' ? 'email' : prop.type === 'phone' ? 'tel' : prop.type === 'url' ? 'url' : undefined}
      // The caret starts after the text, as Notion's.
      onFocus={(e) => e.currentTarget.setSelectionRange(e.currentTarget.value.length, e.currentTarget.value.length)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          commit(e.currentTarget.value);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          setEditing(false);
        }
      }}
      onBlur={(e) => editing && commit(e.currentTarget.value)}
    />
  );
}
