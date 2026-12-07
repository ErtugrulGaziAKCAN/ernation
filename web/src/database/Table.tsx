import { groupChange, type CalcFunction, type FullView, type PropertyDef, type PropertyType, type Schema } from '@ernation/shared';
import { ChevronDown, ChevronRight, Ellipsis, GripVertical, PanelTopOpen, Plus } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type CSSProperties, type DragEvent, type FocusEvent, type KeyboardEvent, type ReactNode } from 'react';
import type { DbRow } from '../api';
import { currentPlatform } from '../editor/shortcuts';
import { errorText, useT } from '../i18n';
import { openPage } from '../shell/actions';
import { DRAG_TYPE, endDrag, startDrag } from '../shell/drag-state';
import { claim } from '../ui/layers';
import { useIsPhone } from '../ui/viewport';
import { toast } from '../ui/toast';
import { AddProperty } from './AddProperty';
import { writable, type CellCtx } from './cells';
import { PropertyCell } from './cells/PropertyCell';
import { clearTyped, typeInto } from './cells/TextCell';
import { formulaTypesOf, type DbState, type DbStore } from './db-store';
import { PropertyMenu, type DbEdit } from './PropertyMenu';
import { anyRight, useRowActions } from './RowActions';
import { CalcCell } from './table/CalcRow';
import { cellText, gridMove, keyAction, navKey, pasteValue, seedPickerSearch } from './table/grid-keys';
import { DEFAULT_SIZES, offsetOf, readSizes, sameSizes, scrollParent, tableLayout, type TableSizes } from './table/layout';
import { dropTarget, moveKey } from './table/row-dnd';
import { GroupEndRows, GroupHeaderRow, useStoredSet, type GroupNaming } from './table/TableGroups';
import { ColumnViewItems, PropertyName, TableHeader } from './table/TableHeader';
import { unloadedOf, useStoreWindow } from './table/use-store-window';
import { flatten, heightsOf, OVERSCAN, windowOf, type Item } from './table/virtual-rows';
import { reorder, viewProperties } from './views/PropertiesPanel';

export { gridMove, keyAction, type KeyAction } from './table/grid-keys';
export { PropertyName } from './table/TableHeader';

// The table of a database view (Plan 4 Task 10, Plan 5 Task 5). Every property in the view's order,
// the title as each row's header with "Aç" (opens the row as the view says: a peek or the full page,
// Plan 5 Task 9; ⌘/Ctrl-click a new tab), cells edited in place.
// - Virtual rows (F4, table/virtual-rows.ts): only the rows near the scroll position are drawn;
//   group headers, sub-items and the rows not loaded yet (placeholders of a row's height) are items
//   of one flat list, so the scrollbar reflects the whole view. Every window change tells the store
//   (`setWindow`, list indexes); near the end of what is loaded the next page loads (one at a
//   time), or with a load limit "Daha fazla yükle" does.
// - Keyboard (F20): a grid with one tab stop (roving tabindex over the cells' controls, marked
//   `data-nav`; a cell may hold several). Arrows, Home and End move as in Plan 4; Tab and Shift+Tab
//   go cell to cell across rows; ⌘/Ctrl+↑/↓ to the first or last row (the last through `jumpToEnd`:
//   one page, never every row). Enter or a typed character edits (typing replaces the text); Space
//   on the title opens the row by the view's "Sayfaları şurada aç", elsewhere the cell's editor;
//   Backspace/Delete clears (not the title); ⌘/Ctrl+C copies the cell's text; Esc leaves editing,
//   then the cell.
//   ⌘/Ctrl+V pastes into the cell (table/grid-keys.ts).
// - Columns (`edit`, table/TableHeader.tsx): drag a header's edge to resize (saved on release),
//   drag a header to move it; its menu freezes the columns up to it, hides it, or wraps it; the
//   view's wrap and vertical lines (LayoutMenu).
// - Groups (table/TableGroups.tsx): collapsible headers with counts from the server; each group
//   ends with its calculations and "Yeni" (a row with the group's value). Calculations
//   (table/CalcRow.tsx) come from the server, under each column and each group.
// - Sub-items: nested under their parent with a disclosure triangle, flat, or off (the view's
//   `table.sub_items`).
// - Rows move by the handle at their left (`edit_content`, table/row-dnd.ts), never in a sorted view.
//   A click on the handle, "⋯" beside "Aç" (a grid control: Tab, the arrows, Enter or Space), a right
//   click on the row, or ContextMenu / Shift+F10 in it opens the row's menu: "Çoğalt" and "Sil"
//   (RowActions.tsx, P5-R83 I3), as the reader's rights allow.
// Sizes come from theme.css tokens (table/layout.ts; parity §3.1, §3.3: 14 px text, 33 px rows,
// 6 px 8 px cell padding).

const CONTENT_LEVELS = new Set(['edit_content', 'edit', 'full']);
/** The reader may write this row's values: their level, and the row page is not locked (P4-R76). */
export const rowEditable = (r: DbRow) => CONTENT_LEVELS.has(r.level) && !r.locked;

const ROW_DRAG = 'application/x-ernation-row';

type Win = { start: number; end: number; offsetTop: number; total: number };

export function Table(props: {
  label: string;
  /** The view's shown properties, in its order. */
  properties: PropertyDef[];
  schema: Schema;
  store: DbStore;
  state: DbState;
  ctx: CellCtx;
  /** Rows may be written here at all (a live database the reader may write in). */
  writable: boolean;
  canAddRows: boolean;
  /** The database's properties as this reader may change them (`edit` on an unlocked live database), else null. */
  edit: DbEdit | null;
  /** The view's settings may be changed (`edit`): widths, order, freezing, calculations, group settings. */
  canEditView: boolean;
  empty: boolean;
  /** A row just added: its title starts as a field. */
  fresh: string | null;
  onWrite(rowId: string, propId: string, value: unknown): void;
  /** "Yeni": a row at the end, or (`init`) with a group's values. */
  onAddRow(init?: { values?: Record<string, unknown>; group?: string; sub_group?: string }): void;
  /** Opens a row as the view says (Space on its title). */
  onOpenRow(rowId: string): void;
}) {
  const m = useT();
  const mt = m.database.tableView;
  const { properties, store, state, ctx, edit, schema } = props;
  const view: FullView | null = state.view;
  const settings = view?.table ?? { wrap: false, vertical_lines: true, frozen: 1, sub_items: 'nested' as const, wrapped: [] as string[] };
  const [addMenu, setAddMenu] = useState<HTMLElement | null>(null);
  /** "+"'s dialog is open as of the last render (a save that ends after it closed opens no property menu). */
  const addOpen = useRef(false);
  addOpen.current = addMenu !== null;
  const [menu, setMenu] = useState<{ prop: string; anchor: HTMLElement; formula?: boolean } | null>(null);
  /** A property just added: its menu opens once its header is drawn. */
  const [added, setAdded] = useState<{ prop: string; type: PropertyType } | null>(null);
  const head = useRef<HTMLTableRowElement>(null);
  const body = useRef<HTMLTableSectionElement>(null);
  /** The control holding the rows' tab stop: row, property, index in the cell. */
  const active = useRef<string | null>(null);
  const types = formulaTypesOf(store.dbId, schema);
  const rowMenu = useRowActions(store, { writable: props.writable, canAddRows: props.canAddRows });
  const refOf = (r: DbRow) => ({ id: r.id, title: r.title, level: r.level, locked: r.locked });

  const patchView = (patch: Partial<FullView>) => {
    if (!view || !props.canEditView) return;
    void store.updateViews([{ op: 'update', id: view.id, patch }]).catch((e: unknown) => toast(errorText(e)));
  };

  // ---- columns: widths (a drag shows at once, saved on release), order, freezing ----
  const scrollBox = useRef<HTMLDivElement>(null);
  /** The theme's sizes, read from the table's own element (review M11). */
  const [sizes, setSizes] = useState<TableSizes>(DEFAULT_SIZES);
  useLayoutEffect(() => {
    if (!scrollBox.current) return;
    const read = readSizes(scrollBox.current);
    if (!sameSizes(read, DEFAULT_SIZES)) setSizes(read);
  }, []);
  const [live, setLive] = useState<{ prop: string; width: number } | null>(null);
  const widthOf = (p: PropertyDef) => (live?.prop === p.id ? live.width : (view?.widths[p.id] ?? (p.type === 'title' ? sizes.title : sizes.col)));
  const phone = useIsPhone();
  const { widths, frozen, lefts, tableWidth } = tableLayout(properties.map(widthOf), settings.frozen, sizes, phone);
  // Frozen cells stay above what scrolls under them, a column's resize line (z-index 2) included.
  const frozenStyle = (c: number): CSSProperties | undefined => (c < frozen ? { position: 'sticky', left: lefts[c], zIndex: 3 } : undefined);
  const frozenClass = (c: number) => (c < frozen ? ` db-frozen${c === frozen - 1 ? ' last' : ''}` : '');
  const gutterStyle: CSSProperties | undefined = frozen > 0 ? { position: 'sticky', left: 0, zIndex: 3 } : undefined;
  const colCount = properties.length + 2;
  /** Columns that wrap: every one with the view's wrap, else those its column menus wrap. */
  const wrappedCols = new Set(settings.wrap ? properties.map((p) => p.id) : settings.wrapped);
  const anyWrap = wrappedCols.size > 0;
  const allIds = () => {
    const v = viewProperties(schema.properties, view);
    return [...v.shown, ...v.hidden].map((p) => p.id);
  };

  // ---- the items: groups, rows, sub-items, placeholders ----
  const viewKey = `${store.dbId}:${view?.id ?? ''}`;
  const [collapsed, toggleCollapsed] = useStoredSet(`ern:table-collapsed:${viewKey}`);
  const [expanded, toggleExpanded] = useStoredSet(`ern:table-expanded:${viewKey}`);
  const limit = view?.load_limit ?? null;
  const grouped = !!view?.group_by && state.groups.length > 0;
  const subGrouped = grouped && !!view?.sub_group_by;
  const subMode = schema.sub_items ? settings.sub_items : null;
  const items = useMemo(
    () =>
      flatten(
        { rows: state.rows, gap: state.gap, total: state.total },
        grouped ? { groups: state.groups, ...(subGrouped ? { subGroups: state.subGroups } : {}) } : null,
        collapsed,
        subMode ? { mode: subMode, expanded } : undefined,
        { placeholders: limit === null },
      ),
    [state.rows, state.gap, state.total, state.groups, state.subGroups, grouped, subGrouped, collapsed, expanded, subMode, limit],
  );
  const itemByKey = useMemo(() => new Map(items.map((it) => [it.key, it])), [items]);
  const unloaded = unloadedOf(state);

  // ---- heights and the window ----
  const [rowHeight, setRowHeight] = useState(DEFAULT_SIZES.row);
  const [measured, setMeasured] = useState<ReadonlyMap<string, number>>(new Map());
  const canAddInGroup = props.canAddRows;
  const heights = useMemo(() => heightsOf(items, measured, { canAdd: canAddInGroup, row: rowHeight }), [items, measured, canAddInGroup, rowHeight]);
  const [win, setWin] = useState<Win>({ start: 0, end: Math.min(items.length, 40), offsetTop: 0, total: 0 });
  const scroller = useRef<HTMLElement | null>(null);
  const frame = useRef(0);
  const measureWindow = () => {
    const b = body.current;
    if (!b) return;
    const s = (scroller.current ??= scrollParent(b));
    const docScroll = s === document.scrollingElement || s === document.documentElement;
    const viewTop = docScroll ? 0 : s.getBoundingClientRect().top;
    const viewport = docScroll ? window.innerHeight : s.clientHeight;
    const next = windowOf({ heights, count: items.length, scrollTop: viewTop - b.getBoundingClientRect().top, viewport, overscan: OVERSCAN });
    setWin((w) => (w.start === next.start && w.end === next.end && w.offsetTop === next.offsetTop && w.total === next.total ? w : next));
  };
  const measureRef = useRef(measureWindow);
  measureRef.current = measureWindow;
  useLayoutEffect(() => measureRef.current(), [items, heights]);
  useEffect(() => {
    const later = () => {
      if (!frame.current) frame.current = requestAnimationFrame(() => ((frame.current = 0), measureRef.current()));
    };
    const s = body.current ? (scroller.current ??= scrollParent(body.current)) : null;
    const target: HTMLElement | Window = !s || s === document.scrollingElement || s === document.documentElement ? window : s;
    target.addEventListener('scroll', later, { passive: true });
    window.addEventListener('resize', later);
    return () => {
      if (frame.current) cancelAnimationFrame(frame.current);
      frame.current = 0;
      target.removeEventListener('scroll', later);
      window.removeEventListener('resize', later);
    };
  }, []);
  const start = Math.min(win.start, items.length);
  const end = Math.min(win.end, items.length);
  const offsetTop = typeof heights === 'number' ? start * heights : offsetOf(heights, start);
  const totalHeight = typeof heights === 'number' ? heights * items.length : offsetOf(heights, items.length);
  const drawnHeight = typeof heights === 'number' ? heights * (end - start) : offsetOf(heights, end) - offsetTop;

  // Drawn items are measured: a row's height (one for all with wrap off; each with wrap on), group
  // headers and ends. A change re-places the window. Rows growing (a wrapped text edited) re-measure.
  const [, setTick] = useState(0);
  useLayoutEffect(() => {
    const b = body.current;
    if (!b) return;
    const sums = new Map<string, number>();
    for (const tr of b.querySelectorAll<HTMLElement>(':scope > tr[data-key]')) {
      const k = tr.dataset.key!;
      sums.set(k, (sums.get(k) ?? 0) + tr.getBoundingClientRect().height);
    }
    let next: Map<string, number> | null = null;
    // Rows on fractional positions measure a fraction apart (collapsed borders): one row height is
    // the drawn rows' mean, and a measured item moves only by a whole pixel or more, so a window
    // move never measures differently and moves the window back (a render loop).
    let rowsHigh = 0;
    let rowsCount = 0;
    for (const [k, h] of sums) {
      const it = itemByKey.get(k);
      if (!it || it.kind === 'placeholder' || h <= 0) continue;
      if (it.kind === 'row' && !anyWrap) {
        rowsHigh += h;
        rowsCount++;
        continue;
      }
      if (Math.abs((measured.get(k) ?? -10) - h) >= 1.5) (next ??= new Map(measured)).set(k, h);
    }
    if (rowsCount > 0 && Math.abs(rowsHigh / rowsCount - rowHeight) >= 0.5) setRowHeight(Math.round((rowsHigh / rowsCount) * 4) / 4);
    if (!anyWrap) for (const [k, it] of itemByKey) if (it.kind === 'row' && measured.has(k)) (next ??= new Map(measured)).delete(k);
    if (next) setMeasured(next);
  });
  useEffect(() => {
    const b = body.current;
    if (!b || typeof ResizeObserver === 'undefined') return;
    const watch = new ResizeObserver(() => setTick((t) => t + 1));
    watch.observe(b);
    return () => watch.disconnect();
  }, []);

  // ---- the store: the window (list indexes, F4) and the next page (table/use-store-window.ts) ----
  useStoreWindow(store, state, items, start, end, limit);

  // ---- focus: the roving tab stop, a pending jump, a fresh row ----
  useLayoutEffect(() => {
    if (!added) return;
    const button = head.current?.querySelector<HTMLElement>(`th[data-property="${added.prop}"] .db-th-button`);
    if (!button) return;
    setAdded(null);
    setMenu({ prop: added.prop, anchor: button, formula: added.type === 'formula' });
  });
  const menuProp = menu && edit?.schema.properties.find((p) => p.id === menu.prop);
  // One control of the rows takes Tab: the one used last, else the first.
  useLayoutEffect(() => {
    const navs = [...(body.current?.querySelectorAll<HTMLElement>('[data-nav]') ?? [])];
    const current = navs.find((n) => navKey(n) === active.current) ?? navs[0];
    for (const n of navs) n.tabIndex = n === current ? 0 : -1;
  });
  /** A keyboard jump to the first or last row: its column and control, once that row is drawn. */
  const pending = useRef<{ to: 'first' | 'last'; prop: string; sub: number } | null>(null);
  const scrollToItem = (index: number, align: 'start' | 'end' | 'center') => {
    const b = body.current;
    const s = scroller.current ?? (b ? scrollParent(b) : null);
    if (!b || !s) return;
    const docScroll = s === document.scrollingElement || s === document.documentElement;
    const viewTop = docScroll ? 0 : s.getBoundingClientRect().top;
    const viewport = docScroll ? window.innerHeight : s.clientHeight;
    const listTop = b.getBoundingClientRect().top - viewTop + s.scrollTop;
    const y = offsetOf(heights, index);
    const h = typeof heights === 'number' ? heights : (heights[index] ?? rowHeight);
    s.scrollTop = Math.max(0, listTop + y - (align === 'start' ? 80 : align === 'end' ? viewport - h - 80 : viewport / 2));
    measureRef.current();
  };
  useLayoutEffect(() => {
    const p = pending.current;
    const b = body.current;
    if (!p || !b) return;
    if (p.to === 'last' && state.loadingMore) return;
    if (p.to === 'last' && limit === null && unloaded > 0 && items.at(-1)?.kind === 'placeholder') {
      // The last page is not held yet: a jump whose answer a notice's re-read made the store drop
      // (it moved the list meanwhile) is asked again, as the window's own load (its backoff applies).
      void store.jumpToEnd({ auto: true });
      return;
    }
    let at = -1;
    if (p.to === 'first') at = items.findIndex((i) => i.kind === 'row');
    else for (let i = items.length - 1; i >= 0 && at < 0; i--) if (items[i]!.kind === 'row') at = i;
    if (at < 0) return void (pending.current = null);
    const tr = b.querySelector<HTMLElement>(`:scope > tr[data-index="${at}"]`);
    if (!tr) return scrollToItem(at, p.to === 'first' ? 'start' : 'end');
    const navs = [...(tr.querySelector(`[data-property="${CSS.escape(p.prop)}"]`)?.querySelectorAll<HTMLElement>('[data-nav]') ?? [])];
    pending.current = null;
    (navs[Math.min(p.sub, navs.length - 1)] ?? tr.querySelector<HTMLElement>('[data-nav]'))?.focus();
  });
  // A row just added is scrolled to, so its title field shows.
  useLayoutEffect(() => {
    if (!props.fresh) return;
    const at = items.findIndex((i) => i.kind === 'row' && i.row.id === props.fresh);
    if (at >= 0 && (at < start || at >= end)) scrollToItem(at, 'center');
  }, [props.fresh]); // eslint-disable-line react-hooks/exhaustive-deps

  const [announce, setAnnounce] = useState('');
  const onFocus = (e: FocusEvent<HTMLTableSectionElement>) => {
    const nav = (e.target as HTMLElement).closest<HTMLElement>('[data-nav]');
    if (!nav || !body.current?.contains(nav)) return;
    active.current = navKey(nav);
    for (const n of body.current.querySelectorAll<HTMLElement>('[data-nav]')) n.tabIndex = n === nav ? 0 : -1;
  };
  const platform = currentPlatform();
  const onKeyDown = (e: KeyboardEvent<HTMLTableSectionElement>) => {
    const target = e.target as HTMLElement;
    const b = body.current;
    if (!b || !target.matches('[data-nav]') || !b.contains(target)) return;
    const mod = platform === 'mac' ? e.metaKey : e.ctrlKey;
    const cell = target.closest<HTMLElement>('[data-property]');
    const tr = target.closest<HTMLElement>('tr[data-row]');
    const prop = properties.find((p) => p.id === cell?.dataset.property);
    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'Tab'].includes(e.key)) {
      if (e.altKey || (mod && (e.key === 'ArrowLeft' || e.key === 'ArrowRight'))) return;
      if (mod && (e.key === 'ArrowDown' || e.key === 'ArrowUp') && cell) {
        e.preventDefault();
        const sub = [...cell.querySelectorAll('[data-nav]')].indexOf(target);
        pending.current = { to: e.key === 'ArrowDown' ? 'last' : 'first', prop: cell.dataset.property!, sub };
        // The last row: the last page alone, when it is not loaded (F4).
        if (e.key === 'ArrowDown' && limit === null && unloaded > 0) void store.jumpToEnd();
        setTick((t) => t + 1);
        return;
      }
      const next = gridMove(b, target, e.key, { shift: e.shiftKey, mod });
      if (!next) return;
      e.preventDefault();
      next.focus();
      // The row's place as the grid tells it (aria-rowindex, the header being 1), not the store's
      // list index, which skips rows a closed parent hides (review M12).
      const rowIndex = Number(next.closest<HTMLElement>('tr[aria-rowindex]')?.getAttribute('aria-rowindex'));
      const column = properties.find((p) => p.id === next.closest<HTMLElement>('[data-property]')?.dataset.property);
      if (rowIndex > 1 && column) setAnnounce(mt.cellPosition(rowIndex - 1, column.name));
      return;
    }
    if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'v' && pasteTarget(target) && pasteSink.current) {
      pasteFor.current = target;
      pasteSink.current.value = '';
      pasteSink.current.focus();
      return;
    }
    const row = tr ? state.rows.find((r) => r.id === tr.dataset.row) : undefined;
    // The row's menu from the keyboard (ContextMenu, Shift+F10), at the focused cell.
    if (row && rowMenu.onMenuKey(e, refOf(row))) return;
    const action = keyAction(target, e, platform);
    switch (action) {
      case 'open':
        e.preventDefault();
        if (row) props.onOpenRow(row.id);
        return;
      case 'type':
        e.preventDefault();
        typeInto(target, e.key);
        target.click();
        clearTyped();
        // A picker (select, status, people, relation) starts its search with the character (review M5).
        if (target.getAttribute('aria-haspopup')) seedPickerSearch(e.key);
        return;
      case 'clear':
        if (!row || !prop) return;
        e.preventDefault();
        props.onWrite(row.id, prop.id, prop.type === 'checkbox' ? false : null);
        return;
      case 'copy':
        if (!row || !prop) return;
        e.preventDefault();
        void navigator.clipboard?.writeText(cellText(prop, row, ctx)).catch(() => undefined);
        return;
      case 'leave':
        if (!claim(e.nativeEvent)) return;
        e.preventDefault();
        target.blur();
        return;
      default:
    }
  };
  /**
   * ⌘/Ctrl+V on a cell writes the pasted text through the cell's own parsing (Notion; review M3). A
   * button gets no paste event, so the key moves the focus to an invisible field for the paste and
   * back to the cell after it.
   */
  const pasteSink = useRef<HTMLTextAreaElement>(null);
  const pasteFor = useRef<HTMLElement | null>(null);
  const pasteTarget = (target: HTMLElement) => {
    if (!target.matches('[data-nav][data-testid="db-cell-value"]') || (target.tagName !== 'BUTTON' && !target.matches('input[type="checkbox"]'))) return null;
    const tr = target.closest<HTMLElement>('tr[data-row]');
    const prop = properties.find((p) => p.id === target.closest<HTMLElement>('[data-property]')?.dataset.property);
    const row = tr ? state.rows.find((r) => r.id === tr.dataset.row) : undefined;
    return row && prop && writable(prop) && props.writable && rowEditable(row) ? { row, prop } : null;
  };
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const target = pasteFor.current;
    pasteFor.current = null;
    e.preventDefault();
    target?.focus();
    const at = target && pasteTarget(target);
    if (!at) return;
    const text = e.clipboardData.getData('text/plain');
    const value = pasteValue(at.prop, text);
    if (value !== undefined) props.onWrite(at.row.id, at.prop.id, value);
    // Text naming no option of a select: the cell stays, and says why (re-review M-r2).
    else if (text.trim() !== '' && ['select', 'status', 'multi_select'].includes(at.prop.type)) toast(mt.pasteNoOption);
  };
  // Space on a title is the row's opening, never its button's press (the press comes on key up).
  const onKeyUp = (e: KeyboardEvent<HTMLTableSectionElement>) => {
    if (e.key === ' ' && keyAction(e.target as HTMLElement, e, platform) === 'open') e.preventDefault();
  };

  // ---- rows moved by their handle ----
  const sorted = (state.draft ? state.draft.sorts : (view?.sorts ?? [])).length > 0;
  const dragRow = useRef<{ id: string; group?: string; sub_group?: string } | null>(null);
  const [dropLine, setDropLine] = useState<{ index: number; after: boolean } | null>(null);
  const dropAt = (e: DragEvent<HTMLElement>) => {
    const tr = (e.target as HTMLElement).closest<HTMLElement>('tr[data-index]');
    const drag = dragRow.current;
    if (!tr || !drag) return null;
    const index = Number(tr.dataset.index);
    const rect = tr.getBoundingClientRect();
    const offsetY = e.clientY - rect.top;
    // A status grouped by its groups writes `group:<id>` keys (moveKey; the query names the bare id).
    const drop = dropTarget(items, index, offsetY, rect.height, drag, {
      sorted,
      group: view?.group_by?.property,
      subGroup: view?.sub_group_by?.property,
      groupKey: (k) => moveKey(groupProp, view?.group_by?.by, k),
      subGroupKey: (k) => moveKey(subProp, view?.sub_group_by?.by, k),
    });
    return drop && { drop, index, after: items[index]?.kind !== 'row' || offsetY >= rect.height / 2 };
  };
  const onDragOver = (e: DragEvent<HTMLTableSectionElement>) => {
    if (!e.dataTransfer.types.includes(ROW_DRAG)) return;
    const at = dropAt(e);
    if (!at) return setDropLine(null);
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    setDropLine((d) => (d && d.index === at.index && d.after === at.after ? d : { index: at.index, after: at.after }));
  };
  const onDrop = (e: DragEvent<HTMLTableSectionElement>) => {
    const at = dropAt(e);
    const drag = dragRow.current;
    setDropLine(null);
    dragRow.current = null;
    if (!at || !drag) return;
    e.preventDefault();
    void store.moveRows([{ id: drag.id, ...at.drop }]);
  };

  // ---- groups ----
  const groupProp = view?.group_by ? schema.properties.find((p) => p.id === view.group_by!.property) : undefined;
  const subProp = view?.sub_group_by ? schema.properties.find((p) => p.id === view.sub_group_by!.property) : undefined;
  const naming = (level: 0 | 1): GroupNaming => ({
    prop: level === 0 ? groupProp : subProp,
    by: level === 0 ? view?.group_by?.by : view?.sub_group_by?.by,
    people: [...ctx.users].map(([id, u]) => ({ id, name: u.name, email: u.email ?? '', role: 'member' as const })),
    names: state.people,
    titles: ctx.titles,
  });
  /** A new row in group `path` (and its sub-group): the grouped properties' values that put it there. */
  const addInGroup = (path: string) => {
    const at = path.indexOf('\u0000');
    const keys = at < 0 ? { group: path, sub: null } : { group: path.slice(0, at), sub: path.slice(at + 1) };
    const values: Record<string, unknown> = {};
    const init: { values?: Record<string, unknown>; group?: string; sub_group?: string } = {};
    for (const [prop, by, key, field] of [
      [groupProp, view?.group_by?.by, keys.group, 'group'],
      [subProp, view?.sub_group_by?.by, keys.sub, 'sub_group'],
    ] as const) {
      if (!prop || key === null) continue;
      const change = groupChange(prop, by, null, null, key);
      if (!change.ok) continue;
      if (change.value !== null && !(Array.isArray(change.value) && change.value.length === 0)) values[prop.id] = change.value;
      init[field] = key;
    }
    if (Object.keys(values).length) init.values = values;
    props.onAddRow(init);
  };
  const hideGroup = (level: 0 | 1, key: string) => {
    if (!view) return;
    const field = level === 0 ? 'group_settings' : 'sub_group_settings';
    const s = view[field];
    patchView({ [field]: { ...s, hidden: [...s.hidden.filter((k) => k !== key), key] } });
  };

  // ---- calculations ----
  const calcs = view?.calculations ?? {};
  const setCalc = (propId: string, fn: CalcFunction | null) => {
    const next = { ...calcs };
    if (fn) next[propId] = fn;
    else delete next[propId];
    patchView({ calculations: next });
  };
  const showCalcs = props.canEditView || Object.keys(calcs).some((id) => properties.some((p) => p.id === id));
  const calcCells = (values: Record<string, unknown> | undefined, inGroup: boolean): ReactNode => (
    <>
      <td className="db-td db-gutter" aria-hidden style={gutterStyle} />
      {properties.map((p, c) => (
        <td key={p.id} className={`db-td db-calc-cell${frozenClass(c)}`} style={frozenStyle(c)} data-property={p.id} aria-colindex={c + 1}>
          <CalcCell
            prop={p}
            fn={calcs[p.id]}
            value={values?.[p.id] as never}
            whole={inGroup ? (state.calculations[p.id] as never) : undefined}
            ctx={ctx}
            types={types}
            canEdit={props.canEditView && !inGroup}
            onChange={(fn) => setCalc(p.id, fn)}
          />
        </td>
      ))}
      <td className="db-td db-td-add" aria-hidden />
    </>
  );

  // ---- drawing ----
  const rowCell = (it: Extract<Item, { kind: 'row' }>, p: PropertyDef, c: number) => {
    const r = it.row;
    const editable = props.writable && rowEditable(r);
    if (p.type !== 'title') {
      return (
        <td key={p.id} className={`db-td db-td-${p.type}${frozenClass(c)}${wrappedCols.has(p.id) ? ' wraps' : ''}`} style={frozenStyle(c)} data-property={p.id} aria-colindex={c + 1}>
          <PropertyCell prop={p} row={r} ctx={ctx} place="table" editable={editable} onWrite={(k, v) => props.onWrite(r.id, k, v)} />
        </td>
      );
    }
    const Toggle = it.expanded ? ChevronDown : ChevronRight;
    return (
      <th key={p.id} scope="row" className={`db-td db-td-title${frozenClass(c)}${wrappedCols.has(p.id) ? ' wraps' : ''}`} style={frozenStyle(c)} data-property={p.id} aria-colindex={c + 1}>
        <div
          className="db-title-cell"
          style={it.depth ? { paddingLeft: it.depth * sizes.indent } : undefined}
          // On a phone a tap on the title opens the row (full screen); editing the title is the row page's job.
          onClickCapture={
            phone
              ? (e) => {
                  if (!(e.target as HTMLElement).closest('.db-cell-button, .db-cell-static')) return;
                  e.stopPropagation();
                  props.onOpenRow(r.id);
                }
              : undefined
          }
        >
          {it.children ? (
            <button
              type="button"
              className="db-subitem-toggle"
              data-testid="db-subitem-toggle"
              aria-expanded={it.expanded}
              aria-label={`${it.expanded ? mt.hideSubItems : mt.showSubItems}: ${r.title || m.untitled}`}
              onClick={() => toggleExpanded(r.id)}
            >
              <Toggle size={14} aria-hidden />
            </button>
          ) : (
            subMode === 'nested' && <span className="db-subitem-space" aria-hidden />
          )}
          <PropertyCell prop={p} row={r} ctx={ctx} place="table" editable={editable} onWrite={(k, v) => props.onWrite(r.id, k, v)} autoEdit={props.fresh === r.id} />
          <button
            type="button"
            className="db-open-row"
            data-testid="db-open-row"
            data-nav=""
            aria-label={`${m.database.openRow}: ${r.title || m.untitled}`}
            onClick={(e) => (e.metaKey || e.ctrlKey ? openPage(r.id, { newTab: true }) : props.onOpenRow(r.id))}
          >
            <PanelTopOpen size={14} aria-hidden />
            {m.database.openRow}
          </button>
          {anyRight(rowMenu.rightsOf(r)) && (
            // The row's menu from the keyboard too (re-review N5): beside "Aç", in the grid's roving
            // tab stop (Tab and the arrows reach it), shown on hover or focus; Enter or Space opens it.
            <button
              type="button"
              className="db-open-row db-row-menu"
              data-testid="db-row-menu"
              data-nav=""
              aria-label={m.database.rowActions.more(r.title || m.untitled)}
              title={m.database.rowActions.more(r.title || m.untitled)}
              aria-haspopup="menu"
              aria-expanded={rowMenu.openFor === r.id}
              onClick={(e) => rowMenu.open(e.currentTarget, refOf(r))}
            >
              <Ellipsis size={14} aria-hidden />
            </button>
          )}
        </div>
      </th>
    );
  };
  const canMove = props.writable && !!view;
  const drawItem = (it: Item, i: number): ReactNode => {
    const rowIndex = i + 2;
    if (it.kind === 'placeholder') {
      return (
        <tr key={it.key} className="db-placeholder" data-key={it.key} data-index={i} aria-hidden="true">
          <td colSpan={colCount} className="db-placeholder-cell">
            <span className="db-skeleton" />
          </td>
        </tr>
      );
    }
    if (it.kind === 'group') {
      return (
        <GroupHeaderRow
          key={it.key}
          itemKey={it.key}
          index={i}
          rowIndex={rowIndex}
          group={it.group}
          level={it.level}
          collapsed={it.collapsed}
          colSpan={colCount}
          naming={naming(it.level)}
          onToggle={() => toggleCollapsed(it.path)}
          onHide={props.canEditView ? () => hideGroup(it.level, it.group.key) : undefined}
        />
      );
    }
    if (it.kind === 'end') {
      // A sub-grouped group's own end holds only its calculations (its sub-groups add rows).
      const add = props.canAddRows && !(subGrouped && it.level === 0) ? () => addInGroup(it.path) : undefined;
      return (
        <GroupEndRows key={it.key} itemKey={it.key} index={i} groupKey={it.path} colSpan={colCount} onAdd={add} calcCells={showCalcs ? calcCells(it.group.calculations, true) : null} />
      );
    }
    const r = it.row;
    const line = dropLine?.index === i ? (dropLine.after ? ' drop-after' : ' drop-before') : '';
    const movable = canMove && rowEditable(r);
    const hasMenu = anyRight(rowMenu.rightsOf(r));
    return (
      <tr
        key={it.key}
        className={`db-tr${line}${rowMenu.openFor === r.id ? ' menu-open' : ''}`}
        data-row={r.id}
        data-key={it.key}
        data-index={i}
        aria-rowindex={rowIndex}
        // A right click on a cell being typed in keeps the browser's menu (copy, paste, spelling).
        onContextMenu={(e) => !(e.target as HTMLElement).closest('input, textarea, [contenteditable="true"]') && rowMenu.onContextMenu(e, refOf(r))}
      >
        <td className="db-td db-gutter" aria-hidden style={gutterStyle}>
          {(movable || hasMenu) && (
            <span
              className="db-row-handle"
              data-testid="db-row-handle"
              role="img"
              aria-label={movable ? mt.dragRow : m.database.rowActions.more(r.title || m.untitled)}
              title={movable ? `${mt.dragRow} · ${m.database.rowActions.more(r.title || m.untitled)}` : m.database.rowActions.more(r.title || m.untitled)}
              draggable={movable}
              onClick={(e) => rowMenu.open(e.currentTarget, refOf(r))}
              onDragStart={(e) => {
                if (!movable) return e.preventDefault();
                if (sorted) {
                  e.preventDefault();
                  toast(mt.sortedNoMove);
                  return;
                }
                dragRow.current = { id: r.id, ...(r.group !== undefined ? { group: r.group } : {}), ...(r.sub_group !== undefined ? { sub_group: r.sub_group } : {}) };
                e.dataTransfer.setData(ROW_DRAG, r.id);
                // The sidebar takes it too (Plan 7 Task 4b): dropped on a page, a teamspace or the
                // private section the row becomes a page; on another database, its row.
                e.dataTransfer.setData(DRAG_TYPE, r.id);
                startDrag(r.id, props.store.dbId);
                e.dataTransfer.effectAllowed = 'move';
                const rowEl = e.currentTarget.closest('tr');
                if (rowEl) e.dataTransfer.setDragImage(rowEl, 16, 16);
              }}
              onDragEnd={() => {
                dragRow.current = null;
                setDropLine(null);
                endDrag();
              }}
            >
              <GripVertical size={14} aria-hidden />
            </span>
          )}
        </td>
        {properties.map((p, c) => rowCell(it, p, c))}
        <td className="db-td db-td-add" aria-hidden />
      </tr>
    );
  };

  const menuIndex = menu ? properties.findIndex((p) => p.id === menu.prop) : -1;
  const viewItems =
    props.canEditView && view && menuIndex >= 0 ? (
      <ColumnViewItems view={view} prop={properties[menuIndex]!} index={menuIndex} onPatch={patchView} onDone={() => setMenu(null)} />
    ) : undefined;

  const bottom = Math.max(0, totalHeight - offsetTop - drawnHeight);
  const showLoadMore = limit !== null && state.hasMore && unloaded > 0;
  const classes = ['db-table', settings.wrap ? 'wrap' : 'nowrap', settings.vertical_lines ? 'vlines' : 'no-vlines'].join(' ');
  return (
    <div className="db-scroll" ref={scrollBox} data-testid="db-table" style={{ '--db-table-width': `${tableWidth}px` } as CSSProperties}>
      {/* Columns for assistive tech: the properties and "+" (the handle gutter and the add column's empty cells are hidden). */}
      <table className={classes} role="grid" aria-label={props.label} aria-rowcount={items.length + 1 + (showCalcs ? 1 : 0)} aria-colcount={properties.length + 1} style={{ width: tableWidth }}>
        <colgroup>
          <col style={{ width: sizes.gutter }} />
          {properties.map((p, c) => (
            <col key={p.id} style={{ width: widths[c] }} />
          ))}
          <col style={{ width: sizes.add }} />
        </colgroup>
        <TableHeader
          headRef={head}
          properties={properties}
          widths={widths}
          gutterStyle={gutterStyle}
          frozenStyle={frozenStyle}
          frozenClass={frozenClass}
          canEditSchema={!!edit}
          canEditView={props.canEditView}
          menuOpen={menu?.prop ?? null}
          addOpen={!!addMenu}
          onMenu={(prop, anchor) => setMenu(menu?.prop === prop ? null : { prop, anchor })}
          onAdd={(anchor) => setAddMenu(addMenu ? null : anchor)}
          onResize={(prop, width) => setLive(width === null ? null : { prop, width })}
          onResized={(prop, width) => view && patchView({ widths: { ...view.widths, [prop]: width } })}
          onMove={(from, to, side) => patchView({ order: reorder(allIds(), from, to, side) })}
        />
        <tbody ref={body} onFocus={onFocus} onKeyDown={onKeyDown} onKeyUp={onKeyUp} onDragOver={onDragOver} onDrop={onDrop} onDragLeave={(e) => e.currentTarget === e.target && setDropLine(null)}>
          {offsetTop > 0 && (
            <tr className="db-spacer" aria-hidden="true" style={{ height: offsetTop }}>
              <td colSpan={colCount} />
            </tr>
          )}
          {items.slice(start, end).map((it, k) => drawItem(it, start + k))}
          {bottom > 0 && (
            <tr className="db-spacer" aria-hidden="true" style={{ height: bottom }}>
              <td colSpan={colCount} />
            </tr>
          )}
        </tbody>
        {showCalcs && (
          <tfoot>
            <tr className="db-calc-row" aria-rowindex={items.length + 2} data-testid="db-calcs">
              {calcCells(state.calculations, false)}
            </tr>
          </tfoot>
        )}
      </table>
      <div className="db-sr-only" aria-live="polite">
        {announce}
      </div>
      <textarea
        ref={pasteSink}
        className="db-paste-sink"
        aria-hidden
        tabIndex={-1}
        onPaste={onPaste}
        onKeyUp={() => {
          // Nothing was pasted (an empty clipboard): the cell takes the focus back.
          const back = pasteFor.current;
          pasteFor.current = null;
          back?.focus();
        }}
      />
      {props.empty && (
        <p className="db-empty-note" data-testid="db-empty">
          {m.database.emptyDatabase}
        </p>
      )}
      {props.canAddRows && !grouped && (
        <button type="button" className="db-add-row" data-testid="db-add-row" onClick={() => props.onAddRow()}>
          <Plus size={16} aria-hidden />
          {m.database.addRow}
        </button>
      )}
      {showLoadMore && (
        <button type="button" className="db-load-more" data-testid="db-load-more" disabled={state.loadingMore} onClick={() => void store.loadMore()}>
          {m.database.loadMore}
        </button>
      )}
      {addMenu && edit && (
        <AddProperty
          anchor={addMenu}
          db={edit}
          onClose={() => setAddMenu(null)}
          // A property added after its dialog was dismissed (Esc while the save ran) opens no menu then.
          onAdded={(prop, type) => addOpen.current && setAdded({ prop, type })}
        />
      )}
      {rowMenu.node}
      {menu && menuProp && edit && (
        <PropertyMenu key={menu.prop} anchor={menu.anchor} prop={menuProp} db={edit} openFormula={menu.formula} viewItems={viewItems} onClose={() => setMenu(null)} />
      )}
    </div>
  );
}
