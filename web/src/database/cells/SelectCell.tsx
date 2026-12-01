import type { Option, PropertyDef } from '@ernation/shared';
import { normalizeForSearch } from '@ernation/shared';
import { Check, Plus, X } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import { useT } from '../../i18n';
import { Popover } from '../../ui/Popover';
import { visibleIds } from '../db-store';
import { CellButton, type EditProps } from './CellButton';
import { tagClass } from './index';

// Select, multi-select and status: a popover with the chosen tags (each removable), a search
// field that also names a new option ("Oluştur: …", not for status: its options are fixed in the
// property menu), and the options. A select or status takes one option and closes; a multi-select
// toggles options and writes the whole list each time (parity "yazma tüm listeyi değiştirir").
// A new option is written by name ({ name }); the server adds it to the schema.

type Pick = { kind: 'option'; option: Option } | { kind: 'create'; name: string };

export function SelectCell({ prop, value, ...props }: EditProps & { prop: Extract<PropertyDef, { type: 'select' | 'multi_select' | 'status' }>; value: unknown }) {
  const m = useT();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  return (
    <>
      <CellButton view={props.view} place={props.place} label={props.label} open={!!anchor} onOpen={(el) => setAnchor(anchor ? null : el)} />
      {anchor && <OptionPicker prop={prop} value={value} label={props.label} anchor={anchor} onWrite={props.onWrite} onClose={() => setAnchor(null)} m={m} />}
    </>
  );
}

function OptionPicker({
  prop,
  value,
  label,
  anchor,
  onWrite,
  onClose,
  m,
}: {
  prop: Extract<PropertyDef, { type: 'select' | 'multi_select' | 'status' }>;
  value: unknown;
  label: string;
  anchor: HTMLElement;
  onWrite(v: unknown): void;
  onClose(): void;
  m: ReturnType<typeof useT>;
}) {
  const multi = prop.type === 'multi_select';
  const [chosen, setChosen] = useState<(string | { name: string })[]>(() => (multi ? visibleIds(value) : typeof value === 'string' ? [value] : []));
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const listId = useId();
  const options = prop.config.options;
  const q = normalizeForSearch(query.trim());
  const picks: Pick[] = useMemo(() => {
    const list: Pick[] = options.filter((o) => !q || normalizeForSearch(o.name).includes(q)).map((option) => ({ kind: 'option', option }));
    const name = query.trim().replace(/,/g, '，');
    if (prop.type !== 'status' && name && !options.some((o) => o.name === name) && !chosen.some((c) => typeof c !== 'string' && c.name === name)) list.push({ kind: 'create', name });
    return list;
  }, [options, q, query, prop.type, chosen]);
  const at = Math.min(active, Math.max(picks.length - 1, 0));

  const nameOf = (c: string | { name: string }) => (typeof c === 'string' ? (options.find((o) => o.id === c)?.name ?? '') : c.name);
  const colorOf = (c: string | { name: string }) => (typeof c === 'string' ? (options.find((o) => o.id === c)?.color ?? 'default') : 'default');

  const write = (next: (string | { name: string })[]) => {
    setChosen(next);
    onWrite(multi ? (next.length ? next : null) : (next[0] ?? null));
  };
  const pick = (p: Pick) => {
    const item = p.kind === 'option' ? p.option.id : { name: p.name };
    setQuery('');
    if (!multi) {
      write([item]);
      onClose();
      return;
    }
    const has = typeof item === 'string' && chosen.includes(item);
    write(has ? chosen.filter((c) => c !== item) : [...chosen, item]);
  };

  return (
    <Popover anchor={anchor} onClose={onClose} label={label} className="db-popover" width={300}>
      {chosen.length > 0 && (
        <div className="db-chosen">
          {chosen.map((c, i) => (
            <span key={typeof c === 'string' ? c : `new-${i}`} className={tagClass(colorOf(c))}>
              {nameOf(c)}
              <button type="button" className="db-tag-remove" aria-label={m.database.remove(nameOf(c))} onClick={() => write(chosen.filter((x) => x !== c))}>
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
          else if (e.key === 'Backspace' && !query && chosen.length) write(chosen.slice(0, -1));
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
