import type { PropertyDef, PropertyType } from '@ernation/shared';
import { PanelTopOpen, Plus } from 'lucide-react';
import { useLayoutEffect, useRef, useState, type CSSProperties, type FocusEvent, type KeyboardEvent } from 'react';
import type { DbRow } from '../api';
import { useT } from '../i18n';
import { openPage } from '../shell/actions';
import { AddProperty, TYPE_ICONS } from './AddProperty';
import type { CellCtx } from './cells';
import { PropertyCell } from './cells/PropertyCell';
import { PropertyMenu, type DbEdit } from './PropertyMenu';

// The minimal table of a database (Plan 4 Task 10; views, filters and widths are Plan 5): every
// property in schema order, the title as each row's header with "Aç" on hover (opens the row as a
// page), cells edited in place, "Yeni" below the rows and "Daha fazla yükle" while more rows match.
// For people who may change the properties (Task 11), a header opens its property menu
// (PropertyMenu.tsx) and "+" adds a property (AddProperty.tsx), whose menu then opens to name it.
// Sizes come from theme.css (parity §3.1: 14 px text, 33 px rows, 6 px 8 px cell padding).
// Keyboard (a grid): the rows are one tab stop (roving tabindex over the cells' controls, marked
// `data-nav`); the arrows move between cells and the controls inside one, Home and End to the
// row's ends; Enter or Space opens a cell's editor.

const CONTENT_LEVELS = new Set(['edit_content', 'edit', 'full']);
/** The reader may write this row's values: their level, and the row page is not locked (P4-R76). */
export const rowEditable = (r: DbRow) => CONTENT_LEVELS.has(r.level) && !r.locked;

/** A grid control's place: its row, its property, its index among the cell's controls. */
function navKey(n: HTMLElement): string {
  const cell = n.closest<HTMLElement>('[data-property]');
  const index = cell ? [...cell.querySelectorAll('[data-nav]')].indexOf(n) : 0;
  return `${n.closest<HTMLElement>('[data-row]')?.dataset.row}|${cell?.dataset.property}|${index}`;
}

/** The control an arrow, Home or End moves to from `from` in the rows of `body`, or null. */
export function gridMove(body: HTMLElement, from: HTMLElement, key: string): HTMLElement | null {
  const cell = from.closest('td, th');
  const tr = cell?.parentElement;
  if (!cell || !tr) return null;
  const navsIn = (c: Element | undefined) => (c ? [...c.querySelectorAll<HTMLElement>('[data-nav]')] : []);
  const cells = [...tr.children];
  const col = cells.indexOf(cell);
  const own = navsIn(cell);
  const sub = own.indexOf(from);
  const first = (list: Element[]) => list.map((c) => navsIn(c)[0]).find(Boolean) ?? null;
  const last = (list: Element[]) => list.map((c) => navsIn(c).at(-1)).find(Boolean) ?? null;
  switch (key) {
    case 'ArrowRight':
      return own[sub + 1] ?? first(cells.slice(col + 1));
    case 'ArrowLeft':
      return sub > 0 ? own[sub - 1]! : last(cells.slice(0, col).reverse());
    case 'ArrowDown':
    case 'ArrowUp': {
      const rows = [...body.children];
      const to = rows[rows.indexOf(tr) + (key === 'ArrowDown' ? 1 : -1)];
      const there = navsIn(to?.children[col]);
      return there[Math.min(sub, there.length - 1)] ?? null;
    }
    case 'Home':
      return first(cells);
    case 'End':
      return last([...cells].reverse());
    default:
      return null;
  }
}

export function PropertyName({ prop }: { prop: PropertyDef }) {
  const Icon = TYPE_ICONS[prop.type];
  return (
    <span className="db-prop-name">
      <Icon size={14} className="db-prop-icon" aria-hidden />
      <span className="db-prop-label">{prop.name}</span>
    </span>
  );
}

export function Table(props: {
  label: string;
  properties: PropertyDef[];
  rows: DbRow[];
  ctx: CellCtx;
  /** Rows may be written here at all (a live database the reader may write in). */
  writable: boolean;
  canAddRows: boolean;
  /** The database's properties as this reader may change them (`edit` on an unlocked live database), else null. */
  edit: DbEdit | null;
  hasMore: boolean;
  loadingMore: boolean;
  empty: boolean;
  /** A row just added: its title starts as a field. */
  fresh: string | null;
  onWrite(rowId: string, propId: string, value: unknown): void;
  onAddRow(): void;
  onLoadMore(): void;
}) {
  const m = useT();
  const [addMenu, setAddMenu] = useState<HTMLElement | null>(null);
  const [menu, setMenu] = useState<{ prop: string; anchor: HTMLElement; formula?: boolean } | null>(null);
  /** A property just added: its menu opens once its header is drawn. */
  const [added, setAdded] = useState<{ prop: string; type: PropertyType } | null>(null);
  const head = useRef<HTMLTableRowElement>(null);
  const { properties, rows, ctx, edit } = props;
  useLayoutEffect(() => {
    if (!added) return;
    const button = head.current?.querySelector<HTMLElement>(`th[data-property="${added.prop}"] .db-th-button`);
    if (!button) return;
    setAdded(null);
    setMenu({ prop: added.prop, anchor: button, formula: added.type === 'formula' });
  });
  const menuProp = menu && edit?.schema.properties.find((p) => p.id === menu.prop);
  const body = useRef<HTMLTableSectionElement>(null);
  /** The control holding the rows' tab stop: row, property, index in the cell. */
  const active = useRef<string | null>(null);
  // One control of the rows takes Tab: the one used last, else the first.
  useLayoutEffect(() => {
    const navs = [...(body.current?.querySelectorAll<HTMLElement>('[data-nav]') ?? [])];
    const current = navs.find((n) => navKey(n) === active.current) ?? navs[0];
    for (const n of navs) n.tabIndex = n === current ? 0 : -1;
  });
  const onFocus = (e: FocusEvent<HTMLTableSectionElement>) => {
    const nav = (e.target as HTMLElement).closest<HTMLElement>('[data-nav]');
    if (!nav || !body.current?.contains(nav)) return;
    active.current = navKey(nav);
    for (const n of body.current.querySelectorAll<HTMLElement>('[data-nav]')) n.tabIndex = n === nav ? 0 : -1;
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTableSectionElement>) => {
    const target = e.target as HTMLElement;
    if (!target.matches('[data-nav]') || !body.current?.contains(target)) return;
    const next = gridMove(body.current, target, e.key);
    if (!next) return;
    e.preventDefault();
    next.focus();
  };
  return (
    <div className="db-scroll" data-testid="db-table" style={{ '--db-cols': Math.max(properties.length - 1, 0) } as CSSProperties}>
      <table className="db-table" aria-label={props.label}>
        <colgroup>
          {properties.map((p) => (
            <col key={p.id} className={p.type === 'title' ? 'db-col-title' : 'db-col'} />
          ))}
          <col className="db-col-add" />
        </colgroup>
        <thead>
          <tr ref={head}>
            {properties.map((p) => (
              <th key={p.id} scope="col" className="db-th" data-property={p.id}>
                {edit ? (
                  <button
                    type="button"
                    className="db-th-button"
                    aria-label={m.database.menu.open(p.name)}
                    aria-haspopup="dialog"
                    aria-expanded={menu?.prop === p.id}
                    data-testid="db-prop-header"
                    onClick={(e) => setMenu(menu?.prop === p.id ? null : { prop: p.id, anchor: e.currentTarget })}
                  >
                    <PropertyName prop={p} />
                  </button>
                ) : (
                  <PropertyName prop={p} />
                )}
              </th>
            ))}
            <th className="db-th db-th-add">
              {edit && (
                <button
                  type="button"
                  className="db-add-property"
                  aria-label={m.database.menu.add}
                  title={m.database.menu.add}
                  aria-haspopup="menu"
                  aria-expanded={!!addMenu}
                  data-testid="db-add-property"
                  onClick={(e) => setAddMenu(addMenu ? null : e.currentTarget)}
                >
                  <Plus size={16} aria-hidden />
                </button>
              )}
            </th>
          </tr>
        </thead>
        <tbody ref={body} onFocus={onFocus} onKeyDown={onKeyDown}>
          {rows.map((r) => {
            const editable = props.writable && rowEditable(r);
            return (
              <tr key={r.id} className="db-tr" data-row={r.id}>
                {properties.map((p) =>
                  p.type === 'title' ? (
                    <th key={p.id} scope="row" className={`db-td db-td-${p.type}`} data-property={p.id}>
                      <div className="db-title-cell">
                        <PropertyCell prop={p} row={r} ctx={ctx} place="table" editable={editable} onWrite={(k, v) => props.onWrite(r.id, k, v)} autoEdit={props.fresh === r.id} />
                        <button
                          type="button"
                          className="db-open-row"
                          data-testid="db-open-row"
                          data-nav=""
                          aria-label={`${m.database.openRow}: ${r.title || m.untitled}`}
                          onClick={(e) => openPage(r.id, { newTab: e.metaKey || e.ctrlKey })}
                        >
                          <PanelTopOpen size={14} aria-hidden />
                          {m.database.openRow}
                        </button>
                      </div>
                    </th>
                  ) : (
                    <td key={p.id} className={`db-td db-td-${p.type}`} data-property={p.id}>
                      <PropertyCell prop={p} row={r} ctx={ctx} place="table" editable={editable} onWrite={(k, v) => props.onWrite(r.id, k, v)} />
                    </td>
                  ),
                )}
                <td className="db-td db-td-add" />
              </tr>
            );
          })}
        </tbody>
      </table>
      {props.empty && (
        <p className="db-empty-note" data-testid="db-empty">
          {m.database.emptyDatabase}
        </p>
      )}
      {props.canAddRows && (
        <button type="button" className="db-add-row" data-testid="db-add-row" onClick={props.onAddRow}>
          <Plus size={16} aria-hidden />
          {m.database.addRow}
        </button>
      )}
      {props.hasMore && (
        <button type="button" className="db-load-more" data-testid="db-load-more" disabled={props.loadingMore} onClick={props.onLoadMore}>
          {m.database.loadMore}
        </button>
      )}
      {addMenu && edit && (
        <AddProperty anchor={addMenu} db={edit} onClose={() => setAddMenu(null)} onAdded={(prop, type) => setAdded({ prop, type })} />
      )}
      {menu && menuProp && edit && (
        <PropertyMenu key={menu.prop} anchor={menu.anchor} prop={menuProp} db={edit} openFormula={menu.formula} onClose={() => setMenu(null)} />
      )}
    </div>
  );
}
