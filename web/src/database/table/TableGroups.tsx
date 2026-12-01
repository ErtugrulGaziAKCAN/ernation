import type { GroupBy, OptionColor, PropertyDef } from '@ernation/shared';
import { ChevronDown, ChevronRight, EyeOff, Plus } from 'lucide-react';
import { useCallback, useState, type ReactNode } from 'react';
import type { Person, QueryGroup } from '../../api';
import { useLocale, useT } from '../../i18n';
import { tagClass } from '../cells';
import { groupLabel } from '../views/GroupMenu';

// Groups in the table (Plan 5 Task 5, parity §2.12): each group's header (a disclosure triangle,
// its name as Plan 4's tag in its option's colour, F30, and its count from the server), its rows
// unless collapsed, then its end: the group's calculations and "Yeni", which adds a row with the
// group's value. A sub-grouped table nests the sub-groups the same way inside each group.
// Collapsed groups (and open sub-item parents) are kept per view in this browser
// (localStorage, read and written inside try/catch).

/** A set of keys kept in localStorage under `storageKey` (in memory when storage is refused). */
export function useStoredSet(storageKey: string): [ReadonlySet<string>, (key: string) => void] {
  const read = useCallback((): Set<string> => {
    try {
      const raw = window.localStorage.getItem(storageKey);
      const list = raw ? (JSON.parse(raw) as unknown) : [];
      return new Set(Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : []);
    } catch {
      return new Set();
    }
  }, [storageKey]);
  const [state, setState] = useState<{ key: string; set: Set<string> }>(() => ({ key: storageKey, set: read() }));
  const set = state.key === storageKey ? state.set : read();
  if (state.key !== storageKey) setState({ key: storageKey, set });
  const toggle = useCallback(
    (key: string) => {
      setState((s) => {
        const next = new Set(s.key === storageKey ? s.set : read());
        if (next.has(key)) next.delete(key);
        else next.add(key);
        try {
          if (next.size) window.localStorage.setItem(storageKey, JSON.stringify([...next]));
          else window.localStorage.removeItem(storageKey);
        } catch {
          // Storage refused (private mode, quota): the state lives in memory for this page.
        }
        return { key: storageKey, set: next };
      });
    },
    [storageKey, read],
  );
  return [set, toggle];
}

/** A status grouped by its groups: Notion's colours of To-do, In progress and Complete. */
const STATUS_GROUP_COLORS: Record<string, OptionColor> = { to_do: 'default', in_progress: 'blue', complete: 'green' };

/** The colour of a group's tag: its option's (select, status, multi_select), a status group's; none for other keys. */
export function groupColor(prop: PropertyDef | undefined, by: GroupBy['by'], key: string): OptionColor | null {
  if (!prop || key === '') return null;
  if (prop.type === 'status' && by === 'group') return STATUS_GROUP_COLORS[key] ?? null;
  if (prop.type === 'select' || prop.type === 'multi_select' || prop.type === 'status') return prop.config.options.find((o) => o.id === key)?.color ?? null;
  return null;
}

export type GroupNaming = {
  prop: PropertyDef | undefined;
  by: GroupBy['by'];
  people: readonly Person[];
  names: Readonly<Record<string, string>>;
  titles: ReadonlyMap<string, string>;
};

/** A group's heading: its toggle, its name (a tag when it has a colour), its count and, with `edit`, "Gizle" (the table's header row and the gallery's section header, Task 12). */
export function GroupHead(props: { group: QueryGroup; collapsed: boolean; naming: GroupNaming; onToggle(): void; onHide?(): void }) {
  const m = useT();
  const locale = useLocale();
  const mt = m.database.tableView;
  const { group, naming } = props;
  const name = naming.prop ? groupLabel(m, locale, naming.prop, naming.by, group, naming.people, naming.names, naming.titles) : group.key;
  const color = groupColor(naming.prop, naming.by, group.key);
  const Chevron = props.collapsed ? ChevronRight : ChevronDown;
  return (
    <div className="db-tgroup-head">
      <button
        type="button"
        className="db-tgroup-toggle"
        aria-expanded={!props.collapsed}
        aria-label={`${props.collapsed ? mt.expandGroup : mt.collapseGroup}: ${name}`}
        title={props.collapsed ? mt.expandGroup : mt.collapseGroup}
        data-testid="db-tgroup-toggle"
        onClick={props.onToggle}
      >
        <Chevron size={16} aria-hidden />
      </button>
      <span className={color ? tagClass(color) : 'db-tgroup-name'} data-testid="db-tgroup-name">
        {name}
      </span>
      <span className="db-tgroup-count" data-testid="db-tgroup-count">
        {mt.groupRows(group.count)}
      </span>
      {props.onHide && (
        <button type="button" className="db-tgroup-hide" data-testid="db-tgroup-hide" aria-label={`${mt.hideGroup}: ${name}`} onClick={props.onHide}>
          <EyeOff size={14} aria-hidden />
          {mt.hideGroup}
        </button>
      )}
    </div>
  );
}

/** A group's header row: its heading (GroupHead) across the table's columns. */
export function GroupHeaderRow(props: {
  itemKey: string;
  /** Its place among the table's items, and its row number for assistive tech. */
  index: number;
  rowIndex: number;
  group: QueryGroup;
  level: 0 | 1;
  collapsed: boolean;
  colSpan: number;
  naming: GroupNaming;
  onToggle(): void;
  onHide?(): void;
}) {
  return (
    <tr className={`db-tgroup-row level-${props.level}`} data-key={props.itemKey} data-index={props.index} aria-rowindex={props.rowIndex} data-testid="db-tgroup" data-group={props.group.key}>
      <th colSpan={props.colSpan} scope="rowgroup" className="db-tgroup-cell">
        <GroupHead group={props.group} collapsed={props.collapsed} naming={props.naming} onToggle={props.onToggle} onHide={props.onHide} />
      </th>
    </tr>
  );
}

/** A group's end: "Yeni" (a row with the group's value) and its calculation row. */
export function GroupEndRows(props: { itemKey: string; index: number; groupKey: string; colSpan: number; onAdd?(): void; calcCells: ReactNode }) {
  const m = useT();
  return (
    <>
      {props.onAdd && (
        <tr className="db-tgroup-add" data-key={props.itemKey} data-index={props.index}>
          <td colSpan={props.colSpan} className="db-tgroup-add-cell">
            <button type="button" className="db-add-row in-group" data-testid="db-tgroup-add-row" data-group={props.groupKey} onClick={props.onAdd}>
              <Plus size={16} aria-hidden />
              {m.database.addRow}
            </button>
          </td>
        </tr>
      )}
      {props.calcCells && (
        <tr className="db-calc-row in-group" data-key={props.itemKey} data-index={props.index} data-testid="db-tgroup-calcs">
          {props.calcCells}
        </tr>
      )}
      {!props.onAdd && !props.calcCells && (
        // Nothing to add or calculate here (a viewer, no calculation): a gap before the next group.
        <tr className="db-tgroup-gap" data-key={props.itemKey} data-index={props.index} aria-hidden="true">
          <td colSpan={props.colSpan} />
        </tr>
      )}
    </>
  );
}
