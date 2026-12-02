import type { FullView, PropertyDef, Schema } from '@ernation/shared';
import { ChevronDown, ChevronRight, FileText } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Person } from '../../api';
import { useLocale, useT } from '../../i18n';
import { PageIcon } from '../../page/PageIcon';
import { cellView, tagClass, type CellCtx } from '../cells';
import { CellContent } from '../cells/ReadOnlyCell';
import { PAGE_SIZE, type DbState, type DbStore, type ListRow } from '../db-store';
import { anyRight, RowMoreButton, useRowActions } from '../RowActions';
import { groupColor, useStoredSet } from '../table/TableGroups';
import { useStoreWindow } from '../table/use-store-window';
import { flatten } from '../table/virtual-rows';
import { groupLabel } from '../views/GroupMenu';
import '../board/board.css';

// The list view (Plan 5 Task 6, parity §2.12 "Liste"): one line per row, its icon and title, then
// the view's shown properties right-aligned as compact read-only chips; no column headers. Groups
// (collapsible, counts from the server) and sub-items (nested, flat or off, the view's
// `table.sub_items`) as in the table (table/virtual-rows.ts `flatten`). A click opens the row as the
// view says (`open_in`). The rows loaded so far are drawn; "Daha fazla yükle" reads the next page.
// The lines in view tell the store their list indexes (`useStoreWindow`, as the table and the
// gallery do; P5-R83 I2): a notice re-reads the rows near them, and a stale row scrolled to is read
// again by id. The list is not virtual, so an IntersectionObserver finds the lines in view.
// A line's "⋯", a right click on it, or ContextMenu / Shift+F10 on its title opens its menu:
// "Çoğalt" and "Sil" (RowActions.tsx, P5-R83 I3), as the reader's rights allow.

export function List(props: {
  label: string;
  store: DbStore;
  state: DbState;
  schema: Schema;
  /** The view's shown properties, in its order (the title among them). */
  properties: PropertyDef[];
  ctx: CellCtx;
  /** Rows may be written here (a live database), and added (its `edit_content`): the lines' "⋯" (P5-R83 I3). */
  writable: boolean;
  canAddRows: boolean;
  onOpenRow(rowId: string): void;
}) {
  const m = useT();
  const locale = useLocale();
  const { store, state, schema, ctx } = props;
  const view = state.view as FullView;
  const rowMenu = useRowActions(store, { writable: props.writable, canAddRows: props.canAddRows });
  const refOf = (r: ListRow) => ({ id: r.id, title: r.title, level: r.level, locked: r.locked });
  const viewKey = `${store.dbId}:${view.id}`;
  const [collapsed, toggleCollapsed] = useStoredSet(`ern:list-collapsed:${viewKey}`);
  const [expanded, toggleExpanded] = useStoredSet(`ern:list-expanded:${viewKey}`);
  const grouped = !!view.group_by && state.groups.length > 0;
  const subGrouped = grouped && !!view.sub_group_by;
  const subMode = schema.sub_items ? view.table.sub_items : null;
  const items = useMemo(
    () =>
      flatten(
        { rows: state.rows, gap: state.gap, total: state.total },
        grouped ? { groups: state.groups, ...(subGrouped ? { subGroups: state.subGroups } : {}) } : null,
        collapsed,
        subMode ? { mode: subMode, expanded } : undefined,
        { placeholders: false },
      ),
    [state.rows, state.gap, state.total, state.groups, state.subGroups, grouped, subGrouped, collapsed, expanded, subMode],
  );
  const groupProp = view.group_by ? schema.properties.find((p) => p.id === view.group_by!.property) : undefined;
  const subProp = view.sub_group_by ? schema.properties.find((p) => p.id === view.sub_group_by!.property) : undefined;
  const people = useMemo((): Person[] => [...ctx.users].map(([id, u]) => ({ id, name: u.name, email: u.email ?? '', role: 'member' as const })), [ctx.users]);
  const chipsOf = props.properties.filter((p) => p.type !== 'title');
  const unloaded = state.gap ? state.gap.size : Math.max(0, state.total - state.rows.length);

  // ---- the lines in view (items[start, end)) → the store's window ----
  const listRef = useRef<HTMLUListElement>(null);
  const [range, setRange] = useState({ start: 0, end: Math.min(items.length, 40) });
  useEffect(() => {
    const ul = listRef.current;
    if (!ul || typeof IntersectionObserver === 'undefined') return;
    const seen = new Set<number>();
    let frame = 0;
    const report = () => {
      frame = 0;
      if (!seen.size) return;
      let lo = Infinity;
      let hi = -Infinity;
      for (const i of seen) {
        lo = Math.min(lo, i);
        hi = Math.max(hi, i);
      }
      setRange((r) => (r.start === lo && r.end === hi + 1 ? r : { start: lo, end: hi + 1 }));
    };
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        const i = Number((e.target as HTMLElement).dataset.index);
        if (e.isIntersecting) seen.add(i);
        else seen.delete(i);
      }
      if (!frame) frame = requestAnimationFrame(report);
    });
    for (const li of ul.querySelectorAll<HTMLElement>(':scope > li[data-index]')) io.observe(li);
    return () => {
      io.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [items]);
  // "Daha fazla yükle" loads the next page here (a limit for the window hook: it never loads by itself).
  useStoreWindow(store, state, items, Math.min(range.start, items.length), Math.min(range.end, items.length), view.load_limit ?? PAGE_SIZE);

  return (
    <div className="db-list" data-testid="db-list">
      <ul className="db-list-items" aria-label={props.label} ref={listRef}>
        {items.map((it, index) => {
          if (it.kind === 'placeholder' || it.kind === 'end') return null;
          if (it.kind === 'group') {
            const prop = it.level === 0 ? groupProp : subProp;
            const by = it.level === 0 ? view.group_by?.by : view.sub_group_by?.by;
            const name = prop ? groupLabel(m, locale, prop, by, it.group, people, state.people, ctx.titles) : it.group.key;
            const color = groupColor(prop, by, it.group.key);
            const Chevron = it.collapsed ? ChevronRight : ChevronDown;
            return (
              <li key={it.key} className={`db-list-group level-${it.level}`} data-testid="db-list-group" data-group={it.group.key} data-index={index}>
                <button
                  type="button"
                  className="db-list-group-toggle"
                  aria-expanded={!it.collapsed}
                  aria-label={`${it.collapsed ? m.database.tableView.expandGroup : m.database.tableView.collapseGroup}: ${name}`}
                  onClick={() => toggleCollapsed(it.path)}
                >
                  <Chevron size={16} aria-hidden />
                  <span className={color ? tagClass(color) : 'db-list-group-name'}>{name}</span>
                  <span className="db-list-group-count" data-testid="db-list-group-count">
                    {it.group.count}
                  </span>
                </button>
              </li>
            );
          }
          const r = it.row;
          const Toggle = it.expanded ? ChevronDown : ChevronRight;
          const chips = chipsOf.flatMap((p) => {
            const v = cellView(p, r, ctx);
            return v.kind === 'empty' || (v.kind === 'check' && !v.checked) ? [] : [{ p, v }];
          });
          return (
            <li
              key={it.key}
              className={`db-list-row${rowMenu.openFor === r.id ? ' menu-open' : ''}`}
              data-testid="db-list-row"
              data-row={r.id}
              data-index={index}
              style={it.depth ? { paddingLeft: it.depth * 24 } : undefined}
              onContextMenu={(e) => rowMenu.onContextMenu(e, refOf(r))}
            >
              {it.children ? (
                <button
                  type="button"
                  className="db-subitem-toggle"
                  data-testid="db-subitem-toggle"
                  aria-expanded={it.expanded}
                  aria-label={`${it.expanded ? m.database.tableView.hideSubItems : m.database.tableView.showSubItems}: ${r.title || m.untitled}`}
                  onClick={() => toggleExpanded(r.id)}
                >
                  <Toggle size={14} aria-hidden />
                </button>
              ) : (
                subMode === 'nested' && <span className="db-subitem-space" aria-hidden />
              )}
              <button type="button" className="db-list-open" data-testid="db-list-open" onClick={() => props.onOpenRow(r.id)} onKeyDown={(e) => rowMenu.onMenuKey(e, refOf(r))}>
                <span className="db-list-icon">
                  <PageIcon icon={r.icon} size={16} hidden fallback={<FileText size={16} aria-hidden />} />
                </span>
                <span className="db-list-title">{r.title || m.untitled}</span>
              </button>
              {chips.length > 0 && (
                <span className="db-list-props">
                  {chips.map(({ p, v }) => (
                    <span key={p.id} className={`db-list-prop db-td-${p.type}`} data-property={p.id} title={p.name}>
                      <CellContent view={v} place="table" links={false} label={p.name} />
                    </span>
                  ))}
                </span>
              )}
              {anyRight(rowMenu.rightsOf(r)) && <RowMoreButton title={r.title} open={rowMenu.openFor === r.id} className="db-list-more" onOpen={(anchor) => rowMenu.open(anchor, refOf(r))} />}
            </li>
          );
        })}
      </ul>
      {rowMenu.node}
      {state.hasMore && unloaded > 0 && (
        <button type="button" className="db-load-more" data-testid="db-load-more" disabled={state.loadingMore} onClick={() => void store.loadMore()}>
          {m.database.loadMore}
        </button>
      )}
    </div>
  );
}
