import type { PropertyDef } from '@ernation/shared';
import { Check, FileText, X } from 'lucide-react';
import { useEffect, useId, useState, useSyncExternalStore } from 'react';
import { api } from '../../api';
import { getLocale, useT } from '../../i18n';
import { Popover } from '../../ui/Popover';
import { hiddenCount, visibleIds } from '../db-store';

// The relation picker: the related pages (removable), the count of those the reader cannot see,
// and a search of the related database by title ("Sayfa ara"). Each change writes the list of
// the pages shown; the server keeps the ones the reader cannot see. Limit 1: one page, and it closes.

const SEARCH_MS = 200;

// Related pages' titles by id, for every table and row page of this window.
const titles = new Map<string, string>();
const listeners = new Set<() => void>();
let version = 0;
const emit = () => {
  version++;
  for (const l of [...listeners]) l();
};

/** Titles a read or a search just gave. */
export function rememberTitles(rows: { id: string; title: string }[]) {
  let changed = false;
  for (const r of rows) {
    if (titles.get(r.id) !== r.title) {
      titles.set(r.id, r.title);
      changed = true;
    }
  }
  if (changed) emit();
}

/** The related pages' titles known so far. */
export function useTitles(): ReadonlyMap<string, string> {
  useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => version,
    () => version,
  );
  return titles;
}


export function RelationPicker({
  prop,
  value,
  label,
  anchor,
  onWrite,
  onClose,
}: {
  prop: Extract<PropertyDef, { type: 'relation' }>;
  value: unknown;
  label: string;
  anchor: HTMLElement;
  onWrite(v: unknown): void;
  onClose(): void;
}) {
  const m = useT();
  const titles = useTitles();
  const hidden = hiddenCount(value);
  // What the cell holds now: every change applies to it, never to a copy taken when the picker opened.
  const chosen = visibleIds(value);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<{ id: string; title: string }[] | null>(null);
  const [active, setActive] = useState(0);
  const listId = useId();
  const target = prop.config.target;

  useEffect(() => {
    let live = true;
    const t = setTimeout(() => {
      const text = query.trim();
      api
        .queryDatabase(target, { properties: [], page_size: 50, locale: getLocale(), ...(text ? { filter: { property: 'title', condition: 'contains', value: text } } : {}) })
        .then((r) => {
          if (!live) return;
          rememberTitles(r.rows);
          setResults(r.rows.map((x) => ({ id: x.id, title: x.title })));
        })
        .catch(() => live && setResults([]));
    }, query ? SEARCH_MS : 0);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [query, target]);

  const list = results ?? [];
  const at = Math.min(active, Math.max(list.length - 1, 0));
  const write = (next: string[]) => onWrite(next.length ? next : null);
  const toggle = (id: string) => {
    if (prop.config.limit === 1) {
      write(chosen[0] === id ? [] : [id]);
      onClose();
      return;
    }
    write(chosen.includes(id) ? chosen.filter((x) => x !== id) : [...chosen, id]);
  };

  return (
    <Popover anchor={anchor} onClose={onClose} label={label} className="db-popover" width={320}>
      {(chosen.length > 0 || hidden > 0) && (
        <div className="db-chosen">
          {chosen.map((id) => (
            <span key={id} className="db-chip">
              <FileText size={14} aria-hidden />
              <span className="db-chip-label">{titles.get(id) || m.untitled}</span>
              <button type="button" className="db-tag-remove" aria-label={m.database.remove(titles.get(id) || m.untitled)} onClick={() => write(chosen.filter((x) => x !== id))}>
                <X size={12} aria-hidden />
              </button>
            </span>
          ))}
          {hidden > 0 && <span className="db-muted db-hidden-pages">{m.database.relationHidden(hidden)}</span>}
        </div>
      )}
      <input
        className="text-input db-search"
        value={query}
        placeholder={m.database.relationSearch}
        aria-label={m.database.relationSearch}
        role="combobox"
        aria-expanded
        aria-controls={listId}
        aria-activedescendant={list.length ? `${listId}-${at}` : undefined}
        // The search takes the caret when the picker opens.
        autoFocus
        onChange={(e) => {
          setQuery(e.currentTarget.value);
          setActive(0);
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') setActive((a) => Math.min(a + 1, list.length - 1));
          else if (e.key === 'ArrowUp') setActive((a) => Math.max(a - 1, 0));
          else if (e.key === 'Enter' && list[at]) toggle(list[at]!.id);
          else return;
          e.preventDefault();
        }}
      />
      <div className="db-options" role="listbox" id={listId} aria-label={label} aria-multiselectable={prop.config.limit === 1 ? undefined : true} aria-busy={results === null}>
        {list.map((p, i) => (
          <div
            key={p.id}
            id={`${listId}-${i}`}
            role="option"
            aria-selected={chosen.includes(p.id)}
            className={`db-option${i === at ? ' active' : ''}`}
            onMouseEnter={() => setActive(i)}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => toggle(p.id)}
          >
            <FileText size={14} aria-hidden />
            <span className="db-option-text">{p.title || m.untitled}</span>
            {chosen.includes(p.id) && <Check size={14} className="db-option-check" aria-hidden />}
          </div>
        ))}
        {results !== null && list.length === 0 && <div className="menu-empty">{m.database.noResults}</div>}
      </div>
    </Popover>
  );
}
