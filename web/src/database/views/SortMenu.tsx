import { MAX_SORTS, validateQuery, type FormulaTypes, type PropertyDef, type Schema, type Sort } from '@ernation/shared';
import { GripVertical, Plus, Trash2, X } from 'lucide-react';
import { useLayoutEffect, useRef, useState, type DragEvent, type KeyboardEvent } from 'react';
import { currentPlatform } from '../../editor/shortcuts';
import { useT } from '../../i18n';
import { Popover, type Anchor } from '../../ui/Popover';
import { moveItem } from '../filter-model';
import { PropertyMenu } from './FilterMenu';
import { reorderKeys, reorderStep } from './ViewTabs';

// The sort menu (Plan 5 Task 4, parity §2.12 "Sıralama": several sorts, drag to set priority,
// ascending or descending): one row per sort with its handle (drag, or ⌘⇧↑/↓ on the handle, Ctrl+Shift
// elsewhere), property and direction, "Sıralama ekle" (up to 10) and "Sıralamayı sil". Every change
// is the reader's draft (the caller's `onChange`).

const DRAG_TYPE = 'application/x-ernation-sort';

/** The properties a view can sort by (the query engine's own check: no relations, no list or per-group rollups). */
export function sortableProperties(schema: Schema, types?: FormulaTypes): PropertyDef[] {
  return schema.properties.filter((p) => validateQuery(schema, { sorts: [{ property: p.id, direction: 'ascending' }] }, types).ok);
}

const sortKey = (s: Sort) => ('property' in s ? s.property : s.timestamp);

export function SortMenu(props: { anchor: Anchor; schema: Schema; types?: FormulaTypes; sorts: Sort[]; onChange(sorts: Sort[]): void; onClose(): void }) {
  const m = useT();
  const s = m.database.sorts;
  const { sorts } = props;
  const sortable = sortableProperties(props.schema, props.types);
  const byId = new Map(props.schema.properties.map((p) => [p.id, p]));
  const nameOf = (x: Sort) => ('property' in x ? (byId.get(x.property)?.name ?? '') : m.database.types[x.timestamp]);
  const [adding, setAdding] = useState<HTMLElement | null>(null);
  const dragged = useRef<number | null>(null);
  const [drop, setDrop] = useState<number | null>(null);
  const list = useRef<HTMLUListElement>(null);
  const refocus = useRef<{ key: string; at: number } | null>(null);
  useLayoutEffect(() => {
    const r = refocus.current;
    if (!r || sorts.findIndex((x) => sortKey(x) === r.key) !== r.at) return;
    refocus.current = null;
    list.current?.querySelectorAll<HTMLElement>('[data-testid="db-sort-handle"]')[r.at]?.focus();
  });
  const unused = sortable.filter((p) => !sorts.some((x) => 'property' in x && x.property === p.id));
  const add = (p: PropertyDef) => props.onChange([...sorts, { property: p.id, direction: 'ascending' }]);

  // No sort yet: the properties to sort by, as Notion lists them.
  if (sorts.length === 0) {
    return <PropertyMenu anchor={props.anchor} label={m.database.views.sort} properties={sortable} onPick={add} onClose={props.onClose} />;
  }

  const onDragOver = (e: DragEvent<HTMLElement>, i: number) => {
    if (dragged.current === null || !e.dataTransfer.types.includes(DRAG_TYPE)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (drop !== i) setDrop(i);
  };
  const onDrop = (e: DragEvent<HTMLElement>, i: number) => {
    e.preventDefault();
    const from = dragged.current;
    dragged.current = null;
    setDrop(null);
    if (from !== null && from !== i) props.onChange(moveItem(sorts, from, i));
  };
  const onHandleKey = (e: KeyboardEvent<HTMLElement>, i: number) => {
    const step = reorderStep(e, currentPlatform(), 'ArrowUp', 'ArrowDown');
    if (step === 0) return;
    e.preventDefault();
    const to = i + step;
    if (to < 0 || to >= sorts.length) return;
    refocus.current = { key: sortKey(sorts[i]!), at: to };
    props.onChange(moveItem(sorts, i, to));
  };

  return (
    <Popover anchor={props.anchor} onClose={props.onClose} label={m.database.views.sort} width={420} className="db-popover db-sort-menu">
      <ul className="db-sort-list" ref={list} aria-label={m.database.views.sort}>
        {sorts.map((x, i) => (
          <li
            key={sortKey(x)}
            className={`db-sort-row${drop === i ? ' drop-target' : ''}`}
            data-testid="db-sort-row"
            data-property={sortKey(x)}
            onDragOver={(e) => onDragOver(e, i)}
            onDragLeave={() => setDrop((d) => (d === i ? null : d))}
            onDrop={(e) => onDrop(e, i)}
          >
            <button
              type="button"
              className="db-props-handle"
              draggable
              aria-label={s.move(nameOf(x))}
              title={s.move(nameOf(x))}
              aria-keyshortcuts={reorderKeys(currentPlatform(), 'ArrowUp', 'ArrowDown')}
              data-testid="db-sort-handle"
              onKeyDown={(e) => onHandleKey(e, i)}
              onDragStart={(e) => {
                dragged.current = i;
                e.dataTransfer.setData(DRAG_TYPE, String(i));
                e.dataTransfer.effectAllowed = 'move';
              }}
              onDragEnd={() => {
                dragged.current = null;
                setDrop(null);
              }}
            >
              <GripVertical size={14} aria-hidden />
            </button>
            {'property' in x ? (
              <select
                className="text-input db-rule-select"
                aria-label={m.database.filters.property}
                data-testid="db-sort-property"
                value={x.property}
                onChange={(e) => props.onChange(sorts.map((y, j) => (j === i ? { property: e.currentTarget.value, direction: x.direction } : y)))}
              >
                {sortable
                  .filter((p) => p.id === x.property || !sorts.some((y) => 'property' in y && y.property === p.id))
                  .map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
              </select>
            ) : (
              <span className="db-sort-name">{nameOf(x)}</span>
            )}
            <select
              className="text-input db-rule-select"
              aria-label={s.direction}
              data-testid="db-sort-direction"
              value={x.direction}
              onChange={(e) => props.onChange(sorts.map((y, j) => (j === i ? { ...y, direction: e.currentTarget.value as Sort['direction'] } : y)))}
            >
              <option value="ascending">{s.ascending}</option>
              <option value="descending">{s.descending}</option>
            </select>
            <button
              type="button"
              className="icon-button"
              aria-label={m.database.remove(nameOf(x))}
              title={m.database.remove(nameOf(x))}
              onClick={() => props.onChange(sorts.filter((_, j) => j !== i))}
            >
              <X size={14} aria-hidden />
            </button>
          </li>
        ))}
      </ul>
      <div className="db-filter-actions">
        <button
          type="button"
          className="link-button db-filter-add"
          data-testid="db-sort-add"
          disabled={sorts.length >= MAX_SORTS || unused.length === 0}
          onClick={(e) => setAdding(adding ? null : e.currentTarget)}
        >
          <Plus size={14} aria-hidden />
          {s.add}
        </button>
        <button type="button" className="link-button db-filter-add" data-testid="db-sort-delete" onClick={() => props.onChange([])}>
          <Trash2 size={14} aria-hidden />
          {s.delete}
        </button>
      </div>
      {adding && (
        <PropertyMenu
          anchor={adding}
          label={s.add}
          properties={unused}
          onPick={(p) => {
            setAdding(null);
            add(p);
          }}
          onClose={() => setAdding(null)}
        />
      )}
    </Popover>
  );
}
