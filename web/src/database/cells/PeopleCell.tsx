import { normalizeForSearch, TEMPLATE_ME } from '@ernation/shared';
import { Check, X } from 'lucide-react';
import { useEffect, useId, useState, useSyncExternalStore } from 'react';
import { api, type Person } from '../../api';
import { useT } from '../../i18n';
import { Avatar } from '../../ui/Avatar';
import { Popover } from '../../ui/Popover';
import { visibleIds } from '../db-store';
import { CellButton, type EditProps } from './CellButton';

// People: a picker of the people the reader may list (GET /api/users, the same set the server
// accepts new ids from, P4-R65); people already in the cell stay until removed, even ones the
// reader cannot list. Each change writes the whole list (limit 1: one person, and it closes).

let people: Person[] | null = null;
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();

/** Loads the people list once per page load (again with `fresh`). */
export function loadPeople(fresh = false): Promise<void> {
  if (loading) return loading;
  if (people && !fresh) return Promise.resolve();
  loading = api
    .users()
    .then(
      (list) => void (people = list),
      () => void (people ??= []),
    )
    .finally(() => {
      loading = null;
      for (const l of [...listeners]) l();
    });
  return loading;
}

/** The people the reader may list (empty until loaded). */
export function usePeople(): Person[] {
  const list = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => people,
    () => people,
  );
  useEffect(() => void loadPeople(), []);
  return list ?? [];
}

export function PeopleCell({ value, limit, template, ...props }: EditProps & { value: unknown; limit: 1 | null; template?: boolean }) {
  const m = useT();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  // A template's page offers "Ben": the person who uses the template (Plan 6 Task 8).
  const me: Person[] = template ? [{ id: TEMPLATE_ME, name: m.templates.me, email: m.templates.meHint, role: 'member' }] : [];
  return (
    <>
      <CellButton view={props.view} place={props.place} label={props.label} open={!!anchor} onOpen={(el) => setAnchor(anchor ? null : el)} />
      {anchor && <PeoplePicker value={value} limit={limit} label={props.label} anchor={anchor} extra={me} onWrite={props.onWrite} onClose={() => setAnchor(null)} />}
    </>
  );
}

/**
 * The people picker of a cell; a filter rule (Task 4) reuses it with `extra` people listed first
 * ("Ben") and `names` for people in the value whom the reader cannot list (the query's `people`, F29).
 */
export function PeoplePicker({
  value,
  limit,
  label,
  anchor,
  onWrite,
  onClose,
  extra = [],
  names = {},
}: {
  value: unknown;
  limit: 1 | null;
  label: string;
  anchor: HTMLElement;
  onWrite(v: unknown): void;
  onClose(): void;
  extra?: readonly Person[];
  names?: Readonly<Record<string, string>>;
}) {
  const m = useT();
  const listed = usePeople();
  const all = extra.length ? [...extra, ...listed] : listed;
  // What the cell holds now: every change applies to it, never to a copy taken when the picker opened.
  const chosen = visibleIds(value);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const listId = useId();
  const q = normalizeForSearch(query.trim());
  const matches = all.filter((p) => !q || normalizeForSearch(p.name).includes(q) || normalizeForSearch(p.email).includes(q));
  const at = Math.min(active, Math.max(matches.length - 1, 0));
  const nameOf = (id: string) => all.find((p) => p.id === id)?.name ?? names[id] ?? '';

  const write = (next: string[]) => onWrite(next.length ? next : null);
  const toggle = (id: string) => {
    if (limit === 1) {
      write(chosen[0] === id ? [] : [id]);
      onClose();
      return;
    }
    write(chosen.includes(id) ? chosen.filter((x) => x !== id) : [...chosen, id]);
  };

  return (
    <Popover anchor={anchor} onClose={onClose} label={label} className="db-popover" width={300}>
      {chosen.length > 0 && (
        <div className="db-chosen">
          {chosen.map((id) => (
            <span key={id} className="db-chip">
              <Avatar id={id} name={nameOf(id) || '?'} small />
              {nameOf(id) && <span className="db-chip-label">{nameOf(id)}</span>}
              <button type="button" className="db-tag-remove" aria-label={m.database.remove(nameOf(id) || label)} onClick={() => write(chosen.filter((x) => x !== id))}>
                <X size={12} aria-hidden />
              </button>
            </span>
          ))}
        </div>
      )}
      <input
        className="text-input db-search"
        value={query}
        placeholder={m.database.personSearch}
        aria-label={m.database.personSearch}
        role="combobox"
        aria-expanded
        aria-controls={listId}
        aria-activedescendant={matches.length ? `${listId}-${at}` : undefined}
        // The search takes the caret when the picker opens.
        autoFocus
        onChange={(e) => {
          setQuery(e.currentTarget.value);
          setActive(0);
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') setActive((a) => Math.min(a + 1, matches.length - 1));
          else if (e.key === 'ArrowUp') setActive((a) => Math.max(a - 1, 0));
          else if (e.key === 'Enter' && matches[at]) toggle(matches[at]!.id);
          else return;
          e.preventDefault();
        }}
      />
      <div className="db-options" role="listbox" id={listId} aria-label={label} aria-multiselectable={limit === 1 ? undefined : true}>
        {matches.map((p, i) => (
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
            <Avatar id={p.id} name={p.name} emoji={p.avatar} small />
            <span className="db-option-text">{p.name}</span>
            {chosen.includes(p.id) && <Check size={14} className="db-option-check" aria-hidden />}
          </div>
        ))}
        {matches.length === 0 && <div className="menu-empty">{m.database.noResults}</div>}
      </div>
    </Popover>
  );
}
