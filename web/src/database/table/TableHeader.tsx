import type { FullView, PropertyDef } from '@ernation/shared';
import { Plus } from 'lucide-react';
import { useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { useT } from '../../i18n';
import { TYPE_ICONS } from '../AddProperty';
import { ColumnResize } from './ColumnResize';

// The table's header row (Plan 5 Task 5): each column's name (with `edit` a button that opens its
// property menu and, with the view's `edit`, drags to move the column), its resize edge, and "+";
// and the view items of a column's menu (`ColumnViewItems`): freeze up to it, hide it in this view,
// wrap it (Notion's column menu, review M13).

const COLUMN_DRAG = 'application/x-ernation-column';

export function PropertyName({ prop }: { prop: PropertyDef }) {
  const Icon = TYPE_ICONS[prop.type];
  return (
    <span className="db-prop-name">
      <Icon size={14} className="db-prop-icon" aria-hidden />
      <span className="db-prop-label">{prop.name}</span>
    </span>
  );
}

export function TableHeader(props: {
  headRef: RefObject<HTMLTableRowElement | null>;
  properties: PropertyDef[];
  widths: number[];
  gutterStyle: CSSProperties | undefined;
  frozenStyle(c: number): CSSProperties | undefined;
  frozenClass(c: number): string;
  /** The property menus may open (`edit` on the database). */
  canEditSchema: boolean;
  /** Widths and order may change (`edit` on the view). */
  canEditView: boolean;
  menuOpen: string | null;
  addOpen: boolean;
  onMenu(prop: string, anchor: HTMLElement): void;
  onAdd(anchor: HTMLElement): void;
  onResize(prop: string, width: number | null): void;
  onResized(prop: string, width: number): void;
  onMove(from: string, to: string, side: 'before' | 'after'): void;
}) {
  const m = useT();
  const { properties } = props;
  const [drop, setDrop] = useState<{ prop: string; side: 'before' | 'after' } | null>(null);
  const dragged = useRef<string | null>(null);
  return (
    <thead>
      <tr ref={props.headRef} aria-rowindex={1}>
        <td className="db-th db-gutter" aria-hidden style={props.gutterStyle} />
        {properties.map((p, c) => (
          <th
            key={p.id}
            scope="col"
            aria-colindex={c + 1}
            className={`db-th${props.frozenClass(c)}${drop?.prop === p.id ? ` drop-${drop.side}` : ''}`}
            style={props.frozenStyle(c)}
            data-property={p.id}
            onDragOver={(e) => {
              if (!dragged.current || !e.dataTransfer.types.includes(COLUMN_DRAG)) return;
              e.preventDefault();
              const r = e.currentTarget.getBoundingClientRect();
              const side = e.clientX < r.left + r.width / 2 ? 'before' : 'after';
              setDrop((d) => (d && d.prop === p.id && d.side === side ? d : { prop: p.id, side }));
            }}
            onDragLeave={() => setDrop((d) => (d?.prop === p.id ? null : d))}
            onDrop={(e) => {
              const from = dragged.current;
              const side = drop?.prop === p.id ? drop.side : 'before';
              setDrop(null);
              dragged.current = null;
              if (!from || from === p.id) return;
              e.preventDefault();
              props.onMove(from, p.id, side);
            }}
          >
            {props.canEditSchema ? (
              <button
                type="button"
                className="db-th-button"
                aria-label={m.database.menu.open(p.name)}
                aria-haspopup="dialog"
                aria-expanded={props.menuOpen === p.id}
                data-testid="db-prop-header"
                draggable={props.canEditView}
                onDragStart={(e) => {
                  dragged.current = p.id;
                  e.dataTransfer.setData(COLUMN_DRAG, p.id);
                  e.dataTransfer.effectAllowed = 'move';
                }}
                onDragEnd={() => {
                  dragged.current = null;
                  setDrop(null);
                }}
                onClick={(e) => props.onMenu(p.id, e.currentTarget)}
              >
                <PropertyName prop={p} />
              </button>
            ) : (
              <PropertyName prop={p} />
            )}
            {props.canEditView && (
              <ColumnResize name={p.name} width={props.widths[c]!} onResize={(w) => props.onResize(p.id, w)} onDone={(w) => (props.onResize(p.id, null), props.onResized(p.id, w))} />
            )}
          </th>
        ))}
        <th className="db-th db-th-add" aria-colindex={properties.length + 1}>
          {props.canEditSchema && (
            <button
              type="button"
              className="db-add-property"
              aria-label={m.database.menu.add}
              title={m.database.menu.add}
              aria-haspopup="menu"
              aria-expanded={props.addOpen}
              data-testid="db-add-property"
              onClick={(e) => props.onAdd(e.currentTarget)}
            >
              <Plus size={16} aria-hidden />
            </button>
          )}
        </th>
      </tr>
    </thead>
  );
}

/** One plain item of the property menu (a dialog, not a menu: no menu roles, as the rest of it). */
function ViewItem({ label, testId, pressed, onSelect }: { label: string; testId: string; pressed?: boolean; onSelect(): void }) {
  return (
    <button type="button" className="menu-item" data-testid={testId} aria-pressed={pressed} onClick={onSelect}>
      <span className="menu-icon" />
      <span className="menu-label">{label}</span>
    </button>
  );
}

/**
 * The view's items of a column's menu (with the view's `edit`): "Sütunları buraya kadar dondur"
 * (the first five columns), "Dondurmayı kaldır", "Görünümde gizle" (not the title) and "Sütunu
 * kaydır" (this column wraps while the table's wrap is off).
 */
export function ColumnViewItems(props: { view: FullView; prop: PropertyDef; index: number; onPatch(patch: Partial<FullView>): void; onDone(): void }): ReactNode {
  const m = useT();
  const mt = m.database.tableView;
  const { view, prop, index } = props;
  const t = view.table;
  const run = (patch: Partial<FullView>) => {
    props.onPatch(patch);
    props.onDone();
  };
  const wrapped = t.wrapped.includes(prop.id);
  return (
    <>
      {index < 5 && <ViewItem label={mt.freeze} testId="db-freeze" onSelect={() => run({ table: { ...t, frozen: (index + 1) as 1 } })} />}
      {t.frozen > 0 && <ViewItem label={mt.unfreeze} testId="db-unfreeze" onSelect={() => run({ table: { ...t, frozen: 0 } })} />}
      {prop.type !== 'title' && <ViewItem label={mt.hideInView} testId="db-hide-column" onSelect={() => run({ hidden: [...view.hidden.filter((id) => id !== prop.id), prop.id] })} />}
      {!t.wrap && (
        <ViewItem
          label={mt.wrapColumn}
          testId="db-wrap-column"
          pressed={wrapped}
          onSelect={() => run({ table: { ...t, wrapped: wrapped ? t.wrapped.filter((id) => id !== prop.id) : [...t.wrapped, prop.id] } })}
        />
      )}
    </>
  );
}
