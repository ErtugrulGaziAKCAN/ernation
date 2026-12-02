import type { Option, PropertyDef } from '@ernation/shared';
import { normalizeForSearch } from '@ernation/shared';
import { Check, Plus, X } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import { useT } from '../../i18n';
import { Popover } from '../../ui/Popover';
import { CellButton, type EditProps } from './CellButton';
import { tagClass } from './index';

// Select, multi-select and status: a popover with the chosen tags (each removable), a search
// field that also names a new option ("Oluştur: …", not for status: its options are fixed in the
// property menu), and the options. A select or status takes one option and closes; a multi-select
// toggles options and writes the whole list each time (parity "yazma tüm listeyi değiştirir").
// A new option is written by name ({ name }); the server adds it to the schema.

type Pick = { kind: 'option'; option: Option } | { kind: 'create'; name: string };
/** A chosen option: its id, or a new one by name (written as `{ name }`, not in the schema yet). */
type Item = string | { name: string };
const itemKey = (c: Item) => (typeof c === 'string' ? c : `name:${c.name}`);
const isItem = (x: unknown): x is Item => typeof x === 'string' || (!!x && typeof x === 'object' && typeof (x as { name?: unknown }).name === 'string');

/** The options a value holds (ids, and new options by name while their write is in flight). */
export function chosenOf(value: unknown, multi: boolean): Item[] {
  if (multi) return Array.isArray(value) ? value.filter(isItem) : [];
  return isItem(value) ? [value] : [];
}

export function SelectCell({ prop, value, fixed = false, ...props }: EditProps & { prop: Extract<PropertyDef, { type: 'select' | 'multi_select' | 'status' }>; value: unknown; fixed?: boolean }) {
  const m = useT();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  return (
    <>
      <CellButton view={props.view} place={props.place} label={props.label} open={!!anchor} onOpen={(el) => setAnchor(anchor ? null : el)} />
      {anchor && <OptionPicker prop={prop} value={value} label={props.label} anchor={anchor} onWrite={props.onWrite} onClose={() => setAnchor(null)} m={m} fixed={fixed} />}
    </>
  );
}

/**
 * The option picker of a cell; a filter rule (Task 4) reuses it with `single` (one option, then
 * closed, even for a multi_select), `fixed` (no "Oluştur") and `extra` choices listed first (a
 * status's groups).
 */
export function OptionPicker({
  prop,
  value,
  label,
  anchor,
  onWrite,
  onClose,
  m,
  single = false,
  fixed = false,
  extra = [],
}: {
  prop: Extract<PropertyDef, { type: 'select' | 'multi_select' | 'status' }>;
  value: unknown;
  label: string;
  anchor: HTMLElement;
  onWrite(v: unknown): void;
  onClose(): void;
  m: ReturnType<typeof useT>;
  single?: boolean;
  fixed?: boolean;
  extra?: readonly Option[];
}) {
  const multi = prop.type === 'multi_select' && !single;
  // What the cell holds now (the store's latest value, this window's writes in flight included):
  // every change applies to it, never to a copy taken when the picker opened (another person's
  // tag added meanwhile stays).
  const chosen = chosenOf(value, multi);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const listId = useId();
  const options = useMemo(() => (extra.length ? [...extra, ...prop.config.options] : prop.config.options), [extra, prop.config.options]);
  const q = normalizeForSearch(query.trim());
  const picks: Pick[] = useMemo(() => {
    const list: Pick[] = options.filter((o) => !q || normalizeForSearch(o.name).includes(q)).map((option) => ({ kind: 'option', option }));
    const name = query.trim().replace(/,/g, '\uff0c');
    if (prop.type !== 'status' && !fixed && name && !options.some((o) => o.name === name) && !chosen.some((c) => typeof c !== 'string' && c.name === name)) list.push({ kind: 'create', name });
    return list;
  }, [options, q, query, prop.type, fixed, chosen]);
  const at = Math.min(active, Math.max(picks.length - 1, 0));

  const nameOf = (c: Item) => (typeof c === 'string' ? (options.find((o) => o.id === c)?.name ?? '') : c.name);
  const colorOf = (c: Item) => (typeof c === 'string' ? (options.find((o) => o.id === c)?.color ?? 'default') : 'default');

  const write = (next: Item[]) => onWrite(multi ? (next.length ? next : null) : (next[0] ?? null));
  const remove = (item: Item) => write(chosen.filter((c) => itemKey(c) !== itemKey(item)));
  const pick = (p: Pick) => {
    const item: Item = p.kind === 'option' ? p.option.id : { name: p.name };
    setQuery('');
    if (!multi) {
      write([item]);
      onClose();
      return;
    }
    const has = chosen.some((c) => itemKey(c) === itemKey(item));
    write(has ? chosen.filter((c) => itemKey(c) !== itemKey(item)) : [...chosen, item]);
  };

  return (
    <Popover anchor={anchor} onClose={onClose} label={label} className="db-popover" width={300}>
      {chosen.length > 0 && (
        <div className="db-chosen">
          {chosen.map((c, i) => (
            <span key={typeof c === 'string' ? c : `new-${i}`} className={tagClass(colorOf(c))}>
              {nameOf(c)}
              <button type="button" className="db-tag-remove" aria-label={m.database.remove(nameOf(c))} onClick={() => remove(c)}>
                <X size={12} aria-hidden />
              </button>
            </span>
          ))}
        </div>
      )}
      <input
        className="text-input db-search"
        value={query}
        placeholder={m.database.optionSearch}
        aria-label={m.database.optionSearch}
        role="combobox"
        aria-expanded
        aria-controls={listId}
        aria-activedescendant={picks.length ? `${listId}-${at}` : undefined}
        // The search takes the caret when the picker opens.
        autoFocus
        onChange={(e) => {
          setQuery(e.currentTarget.value);
          setActive(0);
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') setActive((a) => Math.min(a + 1, picks.length - 1));
          else if (e.key === 'ArrowUp') setActive((a) => Math.max(a - 1, 0));
          else if (e.key === 'Enter' && picks[at]) pick(picks[at]!);
          else if (e.key === 'Backspace' && !query && chosen.length) remove(chosen[chosen.length - 1]!);
          else return;
          e.preventDefault();
        }}
      />
      <div className="db-options" role="listbox" id={listId} aria-label={label} aria-multiselectable={multi || undefined}>
        {picks.map((p, i) => {
          const selected = p.kind === 'option' && chosen.includes(p.option.id);
          return (
            <div
              key={p.kind === 'option' ? p.option.id : 'create'}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={selected}
              className={`db-option${i === at ? ' active' : ''}`}
              onMouseEnter={() => setActive(i)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick(p)}
            >
              {p.kind === 'option' ? (
                <>
                  <span className={tagClass(p.option.color)}>{p.option.name}</span>
                  {selected && <Check size={14} className="db-option-check" aria-hidden />}
                </>
              ) : (
                <>
                  <Plus size={14} aria-hidden />
                  <span className="db-option-create">{m.database.optionCreate(p.name)}</span>
                </>
              )}
            </div>
          );
        })}
        {picks.length === 0 && <div className="menu-empty">{m.database.noResults}</div>}
      </div>
    </Popover>
  );
}
