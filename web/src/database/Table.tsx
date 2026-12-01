import type { PropertyDef, PropertyType } from '@ernation/shared';
import {
  AlignLeft,
  ArrowUpRight,
  AtSign,
  Calendar,
  CircleChevronDown,
  CircleDashed,
  CircleUser,
  Clock,
  Fingerprint,
  Hash,
  Link,
  List,
  MapPin,
  PanelTopOpen,
  Paperclip,
  Phone,
  Plus,
  Search,
  Sigma,
  SquareCheck,
  Type,
  Users,
  type LucideIcon,
} from 'lucide-react';
import { useState, type CSSProperties } from 'react';
import type { DbRow } from '../api';
import { useT } from '../i18n';
import { openPage } from '../shell/actions';
import { MenuItem, Popover } from '../ui/Popover';
import type { CellCtx } from './cells';
import { PropertyCell } from './cells/PropertyCell';

// The minimal table of a database (Plan 4 Task 10; views, filters, widths and the property menu
// are Plan 5 and Task 11): every property in schema order, the title first-class with "Aç" on
// hover (opens the row as a page), cells edited in place, "Yeni" below the rows, "+" to add a
// property and "Daha fazla yükle" while more rows match. Sizes come from theme.css (parity §3.1:
// 14 px text, 33 px rows, 6 px 8 px cell padding).

export const TYPE_ICONS: Record<PropertyType, LucideIcon> = {
  title: Type,
  rich_text: AlignLeft,
  number: Hash,
  select: CircleChevronDown,
  multi_select: List,
  status: CircleDashed,
  date: Calendar,
  people: Users,
  files: Paperclip,
  checkbox: SquareCheck,
  url: Link,
  email: AtSign,
  phone: Phone,
  formula: Sigma,
  relation: ArrowUpRight,
  rollup: Search,
  created_time: Clock,
  created_by: CircleUser,
  last_edited_time: Clock,
  last_edited_by: CircleUser,
  unique_id: Fingerprint,
  place: MapPin,
};

/** Types "+" adds with their default settings; relations, rollups, formulas and statuses need the property menu (Task 11). */
export const QUICK_TYPES: PropertyType[] = [
  'rich_text', 'number', 'select', 'multi_select', 'date', 'people', 'files', 'checkbox', 'url', 'email', 'phone', 'place',
  'created_time', 'created_by', 'last_edited_time', 'last_edited_by',
];

const CONTENT_LEVELS = new Set(['edit_content', 'edit', 'full']);
/** The reader may write this row's values. */
export const rowEditable = (r: DbRow) => CONTENT_LEVELS.has(r.level);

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
  canAddProperty: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  empty: boolean;
  /** A row just added: its title starts as a field. */
  fresh: string | null;
  onWrite(rowId: string, propId: string, value: unknown): void;
  onAddRow(): void;
  onLoadMore(): void;
  onAddProperty(type: PropertyType): void;
}) {
  const m = useT();
  const [addMenu, setAddMenu] = useState<HTMLElement | null>(null);
  const { properties, rows, ctx } = props;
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
          <tr>
            {properties.map((p) => (
              <th key={p.id} scope="col" className="db-th" data-property={p.id}>
                <PropertyName prop={p} />
              </th>
            ))}
            <th className="db-th db-th-add">
              {props.canAddProperty && (
                <button
                  type="button"
                  className="db-add-property"
                  aria-label={m.database.addProperty}
                  title={m.database.addProperty}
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
        <tbody>
          {rows.map((r) => {
            const editable = props.writable && rowEditable(r);
            return (
              <tr key={r.id} className="db-tr" data-row={r.id}>
                {properties.map((p) => (
                  <td key={p.id} className={`db-td db-td-${p.type}`} data-property={p.id}>
                    {p.type === 'title' ? (
                      <div className="db-title-cell">
                        <PropertyCell prop={p} row={r} ctx={ctx} place="table" editable={editable} onWrite={(k, v) => props.onWrite(r.id, k, v)} autoEdit={props.fresh === r.id} />
                        <button type="button" className="db-open-row" data-testid="db-open-row" onClick={(e) => openPage(r.id, { newTab: e.metaKey || e.ctrlKey })}>
                          <PanelTopOpen size={14} aria-hidden />
                          {m.database.openRow}
                        </button>
                      </div>
                    ) : (
                      <PropertyCell prop={p} row={r} ctx={ctx} place="table" editable={editable} onWrite={(k, v) => props.onWrite(r.id, k, v)} />
                    )}
                  </td>
                ))}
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
      {addMenu && (
        <Popover anchor={addMenu} onClose={() => setAddMenu(null)} role="menu" label={m.database.addProperty} placement="bottom-end" className="db-type-menu">
          {QUICK_TYPES.map((t) => {
            const Icon = TYPE_ICONS[t];
            return (
              <MenuItem
                key={t}
                icon={<Icon size={16} />}
                label={m.database.types[t]}
                onSelect={() => {
                  setAddMenu(null);
                  props.onAddProperty(t);
                }}
              />
            );
          })}
        </Popover>
      )}
    </div>
  );
}
