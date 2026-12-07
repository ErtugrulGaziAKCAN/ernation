import { groupChange, rowComparator, STATUS_GROUP_PREFIX, type FullView, type GroupBy, type OptionColor, type PropertyDef, type QueryRow, type Schema } from '@ernation/shared';
import { ChevronDown, ChevronRight, Eye } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { api, type Person, type QueryGroup } from '../../api';
import { currentPlatform } from '../../editor/shortcuts';
import { currentUser } from '../../me';
import { errorText, useLocale, useT } from '../../i18n';
import { toast } from '../../ui/toast';
import { tagClass, type CellCtx } from '../cells';
import { entryKey, formulaTypesOf, type DbState, type DbStore, type ListRow } from '../db-store';
import { anyRight, useRowActions, type RowRef } from '../RowActions';
import { rowEditable } from '../Table';
import { calcText } from '../table/CalcRow';
import { groupColor, useStoredSet } from '../table/TableGroups';
import { groupLabel } from '../views/GroupMenu';
import { canAddTo, canWriteGroup, cardDrop, columnDrop, columnSettings, keyTarget, LONG_PRESS_MS, moveKey, touchPress, type BoardGrouping, type BoardState, type DropOver } from './board-dnd';
import { ColumnCell, ColumnFoot, ColumnHeader, columnTone, type ColumnCalc } from './BoardColumn';
import { Card } from './Card';
import { cardPreviewSrc, createPreviewLoader, PREVIEW_BATCH, usePreviewLoader } from './card-preview';
import './board.css';

// The board view (Plan 5 Task 6, parity §2.12 "Pano", "Pano ayarları"): one column per visible
// group of the view (the server's groups, in the view's order and with its hidden ones left out:
// `group_settings`), each column's first cards (`per_group` = load limit ?? 25, F23) and "Daha fazla
// yükle" for its next ones; hidden groups listed at the end as "Gizli gruplar". A sub-grouped board
// shows the sub-groups as horizontal swimlanes with collapsible headers (kept per view in this
// browser). Counts and column calculations are the server's, over the reader's masked rows (F5).
// - Cards move by dragging (pointer events) or with ⌘/Ctrl+Shift+arrows; board-dnd.ts decides the
//   move (visible neighbours only, the source group always named, P5-R67) and refuses a sorted
//   column's reorder or a group the move cannot write before any request. The store shows the move
//   at once and takes it back with a toast when the server refuses it (F3). Escape during a drag
//   cancels it (as the gallery's, review M7).
// - A card's "⋯", a right click on it, or ContextMenu / Shift+F10 on its title opens its menu:
//   "Çoğalt" and "Sil" (RowActions.tsx, P5-R83 I3), as the reader's rights allow.
// - Columns move by dragging their header (`edit`): the view's manual order (`sort: 'manual'`).
// - Card previews (card-preview.ts): cover, first image of a files property, or the start of the
//   body from one batched previews call per window of cards coming into view.
// - The cards in view go to the store (`showRows`, P5-R83 I2): a notice re-reads them first, and a
//   card left stale by a notice's 300-row bound is read again by id once it comes into view.

type Drag = { key: string; id: string; x: number; y: number; dx: number; dy: number; width: number; over: DropOver | null };
type ColumnDrag = { key: string; x: number; index: number | null };
const MOVE_PX = 5;
/** A finger this close to the board's side scrolls it while a card is held, by EDGE_STEP px every frame. */
const EDGE_PX = 40;
const EDGE_STEP = 14;
const KEY_DIRS: Record<string, 'up' | 'down' | 'left' | 'right'> = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
const cellId = (column: string, lane: string) => `${column}\u0000${lane}`;

export function Board(props: {
  store: DbStore;
  state: DbState;
  schema: Schema;
  /** The view's shown properties, in its order (the title among them). */
  properties: PropertyDef[];
  ctx: CellCtx;
  writable: boolean;
  canAddRows: boolean;
  canEditView: boolean;
  onOpenRow(rowId: string): void;
}) {
  const m = useT();
  const locale = useLocale();
  const mb = m.database.boardView;
  const { store, state, schema, ctx } = props;
  const view = state.view as FullView;
  const groupProp = view.group_by ? schema.properties.find((p) => p.id === view.group_by!.property) : undefined;
  const subProp = view.sub_group_by ? schema.properties.find((p) => p.id === view.sub_group_by!.property) : undefined;
  const gs = view.group_settings;
  const colored = gs.colored;
  const types = formulaTypesOf(store.dbId, schema);
  const sorted = (state.draft ? state.draft.sorts : view.sorts).length > 0;
  const people = useMemo((): Person[] => [...ctx.users].map(([id, u]) => ({ id, name: u.name, email: u.email ?? '', role: 'member' as const })), [ctx.users]);
  const labelOf = (prop: PropertyDef, by: GroupBy['by'], g: { key: string; value?: unknown }) => groupLabel(m, locale, prop, by, g, people, state.people, ctx.titles);
  const cardProps = props.properties.filter((p) => p.type !== 'title');
  // Kept across renders (a drag renders on every pointer move; review M7).
  const groupBy = view.group_by?.by;
  const subBy = view.sub_group_by?.by;
  const grouping = useMemo((): BoardGrouping | null => (groupProp ? { property: groupProp, by: groupBy } : null), [groupProp, groupBy]);
  const subGrouping = useMemo((): BoardGrouping | null => (subProp ? { property: subProp, by: subBy } : null), [subProp, subBy]);
  const columns = useMemo(() => (grouping ? state.groups : []), [grouping, state.groups]);
  const lanes = useMemo((): (QueryGroup | null)[] => (subGrouping ? state.subGroups : [null]), [subGrouping, state.subGroups]);
  const [collapsedLanes, toggleLane] = useStoredSet(`ern:board-lanes:${store.dbId}:${view.id}`);
  const rowMenu = useRowActions(store, { writable: props.writable, canAddRows: props.canAddRows });
  const refOf = (r: ListRow): RowRef => ({ id: r.id, title: r.title, level: r.level, locked: r.locked });

  // ---- cards by cell, in the store's order ----
  const cells = useMemo(() => {
    const map = new Map<string, ListRow[]>();
    for (const r of state.rows as ListRow[]) {
      if (r.context) continue;
      const k = cellId(r.group ?? '', subGrouping ? (r.sub_group ?? '') : '');
      const list = map.get(k);
      if (list) list.push(r);
      else map.set(k, [r]);
    }
    return map;
  }, [state.rows, subGrouping]);
  const rowsById = useMemo(() => new Map((state.rows as ListRow[]).map((r) => [r.id, r])), [state.rows]);
  const movable = (id: string) => {
    const r = rowsById.get(id);
    return props.writable && !!r && rowEditable(r);
  };
  const dnd: BoardState | null = grouping && {
    group: grouping,
    sub_group: subGrouping,
    sorted,
    cards: lanes.flatMap((lane) =>
      columns.flatMap((c) => (cells.get(cellId(c.key, lane?.key ?? '')) ?? []).map((r) => ({ key: entryKey(r), id: r.id, column: c.key, ...(lane ? { swimlane: lane.key } : {}) }))),
    ),
    canMove: movable,
    valueOf: (id, property) => rowsById.get(id)?.values[property] ?? null,
  };

  // ---- card previews ----
  const loader = useMemo(() => createPreviewLoader({ fetch: (ids) => api.pagePreviews(ids) }), [store]);
  usePreviewLoader(loader);
  const root = useRef<HTMLDivElement>(null);
  const contentPreview = view.board.preview === 'content';
  // The first window: the top cards of every cell, as many as one previews call takes, asked
  // together, so cards whose empty bodies leave no preview (and let more cards into view) are
  // already covered; cards further down are asked as they come into view.
  useEffect(() => {
    if (!contentPreview) return;
    const perCell = Math.max(1, Math.floor(PREVIEW_BATCH / Math.max(1, columns.length * lanes.length)));
    for (const lane of lanes) for (const c of columns) for (const r of (cells.get(cellId(c.key, lane?.key ?? '')) ?? []).slice(0, perCell)) loader.want(r.id, r.edited_at);
  }, [contentPreview, loader, cells, columns, lanes]);
  useEffect(() => {
    const el = root.current;
    if (!contentPreview || !el || typeof IntersectionObserver === 'undefined') return;
    const seen = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const card = e.target as HTMLElement;
          if (e.isIntersecting && card.dataset.row) loader.want(card.dataset.row, Number(card.dataset.edited));
        }
      },
      { rootMargin: '200px' },
    );
    for (const card of el.querySelectorAll<HTMLElement>('.board-cells .board-card[data-row]')) seen.observe(card);
    return () => seen.disconnect();
  }, [contentPreview, loader, state.rows]);

  // ---- the cards in view → the store (P5-R83 I2): a stale card shown is read again by id ----
  useEffect(() => {
    const el = root.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const inView = new Set<string>();
    let frame = 0;
    const report = () => {
      frame = 0;
      store.showRows(inView);
    };
    const seen = new IntersectionObserver((entries) => {
      for (const e of entries) {
        const id = (e.target as HTMLElement).dataset.row;
        if (!id) continue;
        if (e.isIntersecting) inView.add(id);
        else inView.delete(id);
      }
      if (!frame) frame = requestAnimationFrame(report);
    });
    for (const card of el.querySelectorAll<HTMLElement>('.board-cells .board-card[data-row]')) seen.observe(card);
    return () => {
      seen.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [store, state.rows]);

  // ---- moves ----
  const [announce, setAnnounce] = useState('');
  const refocus = useRef<{ id: string; column: string } | null>(null);
  /** Draws again once a focus target is set after the store's last emit (a new card's id). */
  const [, setTick] = useState(0);
  useLayoutEffect(() => {
    const r = refocus.current;
    if (!r || !root.current) return;
    const button = root.current.querySelector<HTMLElement>(`.board-cell[data-group="${CSS.escape(r.column)}"] .board-card[data-row="${CSS.escape(r.id)}"] .board-card-title`);
    if (!button) return;
    refocus.current = null;
    button.focus();
  });
  const columnName = (key: string) => (grouping ? labelOf(grouping.property, grouping.by, columns.find((c) => c.key === key) ?? { key }) : key);
  const drop = (card: string, over: DropOver): boolean => {
    if (!dnd || !grouping) return false;
    const res = cardDrop(dnd, card, over);
    if (!res) return false;
    if ('refused' in res) {
      if (res.refused === 'sorted') toast(mb.sortedNoMove);
      else {
        const from = dnd.cards.find((c) => c.key === card);
        const byGroup = !!from && !canWriteGroup(grouping, from.column, over.column);
        toast(mb.notWritable((byGroup || !subGrouping ? grouping : subGrouping).property.name));
      }
      return false;
    }
    // A sorted board's column change writes only the value (review M4), the card shown at its sorted
    // place (re-review N4); every other drop is a move.
    if ('values' in res) void store.write(res.id, res.values, { regroup: res.regroup, place: sortedOrder(res.id, res.values) });
    else void store.moveRows([res]);
    return true;
  };
  /** The view's sort order with row `id` holding `values` (where the server will put it). */
  const sortedOrder = (id: string, values: Record<string, unknown>) => {
    const sorts = state.draft ? state.draft.sorts : view.sorts;
    const computedTypes = new Set(['formula', 'rollup']);
    const asQueryRow = (r: ListRow, over?: Record<string, unknown>): QueryRow => {
      const all = over ? { ...r.values, ...over } : r.values;
      return {
        id: r.id, title: r.title, position: r.position, created_at: r.created_at, created_by: r.created_by, edited_at: r.edited_at, edited_by: r.edited_by,
        unique_num: r.unique_id ? Number(/\d+$/.exec(r.unique_id)?.[0] ?? NaN) : null,
        values: all,
        computed: Object.fromEntries(schema.properties.filter((p) => computedTypes.has(p.type)).map((p) => [p.id, all[p.id]])) as QueryRow['computed'],
        parent_item: r.parent_item,
      };
    };
    const byId = new Map((state.rows as ListRow[]).map((r) => [r.id, asQueryRow(r, r.id === id ? values : undefined)]));
    const compare = rowComparator(new Map(schema.properties.map((p) => [p.id, p])), sorts, [...byId.values()], {
      now: Date.now(), tz: ctx.tz, week_start: currentUser()?.prefs?.week_start ?? 'monday', locale: ctx.locale, me: currentUser()?.id ?? '',
      users: new Map([...ctx.users].map(([uid, u]) => [uid, { name: u.name }])), titles: ctx.titles,
    });
    return (a: ListRow, b: ListRow) => {
      const qa = byId.get(a.id);
      const qb = byId.get(b.id);
      return qa && qb ? compare(qa, qb) : 0;
    };
  };
  const platform = currentPlatform();
  const onCardKey = (e: KeyboardEvent<HTMLButtonElement>, r: ListRow) => {
    const dir = KEY_DIRS[e.key];
    const mod = platform === 'mac' ? e.metaKey : e.ctrlKey;
    if (!dir || !mod || !e.shiftKey || e.altKey || !dnd) return;
    e.preventDefault();
    const key = entryKey(r);
    const to = keyTarget(dnd, key, dir, columns.map((c) => c.key));
    if (!to) return;
    if (drop(key, to)) {
      refocus.current = { id: r.id, column: to.column };
      if (to.column !== (r.group ?? '')) setAnnounce(mb.cardMoved(columnName(to.column)));
    }
  };

  // Dragging a card: the card stays in place (dimmed), a copy follows the pointer, a line marks the place.
  const [drag, setDrag] = useState<Drag | null>(null);
  const suppressClick = useRef(false);
  const hitCell = (x: number, y: number, key: string): DropOver | null => {
    const el = root.current;
    if (!el) return null;
    const candidates = [...el.querySelectorAll<HTMLElement>('[data-drop-cell]')];
    const inside = candidates.find((c) => {
      const b = c.getBoundingClientRect();
      return x >= b.left && x <= b.right && (!subGrouping || (y >= b.top && y <= b.bottom));
    });
    if (!inside) return null;
    const cards = [...inside.querySelectorAll<HTMLElement>('.board-card[data-key]')].filter((c) => c.dataset.key !== key);
    const index = cards.filter((c) => {
      const b = c.getBoundingClientRect();
      return b.top + b.height / 2 < y;
    }).length;
    return { column: inside.dataset.group ?? '', index, ...(inside.dataset.lane !== undefined ? { swimlane: inside.dataset.lane } : {}) };
  };
  const startCardDrag = (e: PointerEvent<HTMLDivElement>, r: ListRow) => {
    if (e.button !== 0 || !movable(r.id) || (e.target as HTMLElement).closest('a, input, [data-row-more]')) return;
    const key = entryKey(r);
    const box = e.currentTarget.getBoundingClientRect();
    const start = { x: e.clientX, y: e.clientY };
    // A finger: the card is picked up by a long press (LONG_PRESS_MS at rest); a swipe before that scrolls the board
    // sideways, snapping column to column, and picks nothing up. A mouse or pen drags at once, after MOVE_PX.
    const touch = e.pointerType === 'touch';
    const t0 = Date.now();
    let armed = !touch;
    let active = false;
    let last: Drag | null = null;
    let at = { x: start.x, y: start.y };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let edge: ReturnType<typeof setInterval> | undefined;
    const lift = () => {
      active = true;
      last = { key, id: r.id, x: at.x, y: at.y, dx: start.x - box.left, dy: start.y - box.top, width: box.width, over: hitCell(at.x, at.y, key) };
      setDrag(last);
    };
    // While a finger holds a card, the page and the board do not scroll under it (touchmove is cancelled once the drag is active).
    const hold = (ev: TouchEvent) => {
      if (active && ev.cancelable) ev.preventDefault();
    };
    // The long press's own context menu (Android) and text selection stay away from the card.
    const noMenu = (ev: Event) => ev.preventDefault();
    const move = (ev: globalThis.PointerEvent) => {
      at = { x: ev.clientX, y: ev.clientY };
      const travel = Math.hypot(at.x - start.x, at.y - start.y);
      if (touch && !armed) {
        // Moving before the press is long enough is a swipe: let the browser scroll.
        if (touchPress(Date.now() - t0, travel) === 'scroll') end(null);
        return;
      }
      if (!active && travel < MOVE_PX) return;
      ev.preventDefault();
      lift();
    };
    const end = (ev: globalThis.PointerEvent | null) => {
      clearTimeout(timer);
      clearInterval(edge);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('touchmove', hold);
      window.removeEventListener('contextmenu', noMenu, true);
      setDrag(null);
      if (!active) return;
      suppressClick.current = true;
      setTimeout(() => (suppressClick.current = false), 0);
      const over = ev?.type === 'pointerup' ? hitCell(ev.clientX, ev.clientY, key) : null;
      if (over && last) drop(key, over);
    };
    // Escape cancels a drag (the card stays where it was; review M7).
    const onKey = (ev: globalThis.KeyboardEvent) => {
      if (ev.key !== 'Escape' || !active) return;
      ev.preventDefault();
      ev.stopPropagation();
      end(null);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
    window.addEventListener('keydown', onKey, true);
    if (touch) {
      window.addEventListener('touchmove', hold, { passive: false });
      window.addEventListener('contextmenu', noMenu, true);
      timer = setTimeout(() => {
        armed = true;
        lift();
        // Near the board's left or right edge the board scrolls on, so a column off screen can be reached.
        edge = setInterval(() => {
          const scroller = root.current?.querySelector<HTMLElement>('.board-scroll');
          if (!scroller) return;
          const b = scroller.getBoundingClientRect();
          const step = at.x < b.left + EDGE_PX ? -EDGE_STEP : at.x > b.right - EDGE_PX ? EDGE_STEP : 0;
          if (!step) return;
          scroller.scrollBy({ left: step, behavior: 'instant' });
          lift();
        }, 16);
      }, LONG_PRESS_MS);
    }
  };

  // Dragging a column by its header (`edit`): the view's manual order.
  const [colDrag, setColDrag] = useState<ColumnDrag | null>(null);
  const startColumnDrag = (e: PointerEvent<HTMLElement>, key: string) => {
    if (e.pointerType === 'touch' || e.button !== 0) return;
    const start = e.clientX;
    let active = false;
    let index: number | null = null;
    const heads = () => [...(root.current?.querySelectorAll<HTMLElement>('.board-head-row [data-testid="board-column-head"]') ?? [])].filter((h) => h.dataset.group !== key);
    const move = (ev: globalThis.PointerEvent) => {
      if (!active && Math.abs(ev.clientX - start) < MOVE_PX) return;
      active = true;
      ev.preventDefault();
      index = heads().filter((h) => {
        const b = h.getBoundingClientRect();
        return b.left + b.width / 2 < ev.clientX;
      }).length;
      setColDrag({ key, x: ev.clientX, index });
    };
    const end = (ev: globalThis.PointerEvent) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
      setColDrag(null);
      if (!active || index === null || ev.type !== 'pointerup') return;
      const order = columns.map((c) => c.key);
      const next = columnDrop(order, key, index);
      if (next.join('\u0000') !== order.join('\u0000')) patchView({ group_settings: columnSettings(gs, next) });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
  };

  /** A column to place `index` of the drawn columns (its menu's "Sola taşı" / "Sağa taşı"). */
  const moveColumn = (key: string, index: number) => {
    const order = columns.map((c) => c.key);
    const next = columnDrop(order, key, index);
    if (next.join('\u0000') !== order.join('\u0000')) patchView({ group_settings: columnSettings(gs, next) });
  };
  const patchView = (patch: Partial<FullView>) => {
    if (!props.canEditView) return;
    void store.updateViews([{ op: 'update', id: view.id, patch }]).catch((e: unknown) => toast(errorText(e)));
  };

  // ---- new cards ----
  const addIn = (column: string, lane: string | null, top: boolean) => {
    const values: Record<string, unknown> = {};
    const init: { values?: Record<string, unknown>; group?: string; sub_group?: string } = {};
    for (const [g, key, field] of [
      [grouping, column, 'group'],
      [subGrouping, lane, 'sub_group'],
    ] as const) {
      if (!g || key === null) continue;
      const to = moveKey(g, key);
      const change = groupChange(g.property, to?.startsWith(STATUS_GROUP_PREFIX) ? 'group' : g.by, null, null, to);
      if (change.ok && change.value !== null && !(Array.isArray(change.value) && change.value.length === 0)) values[g.property.id] = change.value;
      init[field] = key;
    }
    if (Object.keys(values).length) init.values = values;
    void store.addRow(top ? null : undefined, init).then((row) => {
      if (!row) return;
      refocus.current = { id: row.id, column };
      setTick((t) => t + 1);
    });
  };
  const columnAddable = (key: string) => !!grouping && props.canAddRows && canAddTo(grouping, key);

  if (!grouping) {
    return (
      <div className="board-ungrouped" data-testid="board-ungrouped">
        <p className="board-ungrouped-title">{mb.noGroup}</p>
        <p className="board-ungrouped-text">{mb.ungrouped}</p>
      </div>
    );
  }

  const calc: ColumnCalc = view.board.column_calc;
  const calcProp = calc ? schema.properties.find((p) => p.id === calc.property) : undefined;
  const figureOf = (g: QueryGroup) => (calc && calcProp ? calcText(m, calc.fn, calcProp, g.calculations?.[calc.property], ctx) : '');
  const colorOf = (key: string): OptionColor | null => groupColor(groupProp, view.group_by?.by, key);
  const hiddenKeys = gs.hidden.filter((k) => hiddenNamed(groupProp!, view.group_by?.by, k));
  const sizeVar = `var(--board-col-${view.board.size})`;
  const preview = { preview: view.board.preview, files_property: view.board.files_property };
  const ghost = drag && rowsById.get(drag.id);

  const cardOf = (r: ListRow, i: number, line: number | null): ReactNode => {
    const key = entryKey(r);
    const src = cardPreviewSrc(r, preview, { schema });
    return [
      line === i ? <div key="drop-line" className="board-drop-line" aria-hidden /> : null,
      <Card
        key={key}
        row={r}
        itemKey={key}
        properties={cardProps}
        ctx={ctx}
        preview={src}
        blocks={src?.kind === 'content' ? loader.get(r.id) : undefined}
        fit={view.board.fit_image}
        movable={movable(r.id)}
        dragging={drag?.key === key}
        menuOpen={rowMenu.openFor === r.id}
        onMenu={anyRight(rowMenu.rightsOf(r)) ? (anchor) => rowMenu.open(anchor, refOf(r)) : undefined}
        onContextMenu={(e) => rowMenu.onContextMenu(e, refOf(r))}
        onOpen={() => {
          if (!suppressClick.current) props.onOpenRow(r.id);
        }}
        onPointerDown={(e) => startCardDrag(e, r)}
        onKeyDown={(e) => {
          if (!rowMenu.onMenuKey(e, refOf(r))) onCardKey(e, r);
        }}
      />,
    ];
  };

  const cellOf = (c: QueryGroup, lane: QueryGroup | null, foot: boolean) => {
    const laneKey = lane?.key ?? null;
    const list = cells.get(cellId(c.key, laneKey ?? '')) ?? [];
    const over = drag?.over;
    const here = !!over && over.column === c.key && (!subGrouping || over.swimlane === laneKey);
    // The drop line's place among the cards drawn (the dragged one left out).
    const others = list.filter((r) => entryKey(r) !== drag?.key);
    const lineAt = here ? Math.min(over!.index, others.length) : null;
    const name = columnName(c.key);
    const addable = columnAddable(c.key) && (!subGrouping || canAddTo(subGrouping, laneKey ?? ''));
    const nodes: ReactNode[] = [];
    let k = 0;
    for (const r of list) {
      const isDragged = entryKey(r) === drag?.key;
      nodes.push(cardOf(r, isDragged ? -1 : k, lineAt));
      if (!isDragged) k++;
    }
    if (lineAt !== null && lineAt >= others.length) nodes.push(<div key="drop-line-end" className="board-drop-line" aria-hidden />);
    return (
      <ColumnCell key={c.key} groupKey={c.key} lane={laneKey} color={colorOf(c.key)} colored={colored} dropTarget={here}
        foot={
          <ColumnFoot
            name={name}
            onAdd={addable ? () => addIn(c.key, laneKey, false) : undefined}
            onMore={foot && c.next_cursor ? () => void store.loadMore(c.key) : undefined}
          />
        }
      >
        {nodes}
      </ColumnCell>
    );
  };

  const restHeads = colDrag ? columns.filter((c) => c.key !== colDrag.key) : [];
  return (
    <div className={`board size-${view.board.size}${drag ? ' dragging' : ''}`} ref={root} data-testid="board" style={{ '--board-col': sizeVar } as CSSProperties}>
      <div className="board-scroll">
        <div className="board-head-row">
          {columns.map((c, i) => {
            const name = columnName(c.key);
            const at = restHeads.findIndex((x) => x.key === c.key);
            return (
              <ColumnHeader
                key={c.key}
                groupKey={c.key}
                name={name}
                color={colorOf(c.key)}
                colored={colored}
                figure={figureOf(c)}
                dragging={colDrag?.key === c.key}
                dropBefore={!!colDrag && colDrag.index !== null && at === colDrag.index}
                onAdd={columnAddable(c.key) && !subGrouping ? () => addIn(c.key, null, true) : undefined}
                menu={
                  props.canEditView
                    ? {
                        onHide: () => patchView({ group_settings: { ...gs, hidden: [...gs.hidden.filter((k) => k !== c.key), c.key] } }),
                        calc,
                        properties: schema.properties,
                        types,
                        onCalc: (next) => patchView({ board: { ...view.board, column_calc: next } }),
                        onMove: {
                          ...(i > 0 ? { left: () => moveColumn(c.key, i - 1) } : {}),
                          ...(i < columns.length - 1 ? { right: () => moveColumn(c.key, i + 1) } : {}),
                        },
                      }
                    : undefined
                }
                onPointerDown={props.canEditView ? (e) => startColumnDrag(e, c.key) : undefined}
              />
            );
          })}
          {state.groupsTruncated && (
            <div className="board-truncated" data-testid="board-groups-truncated" role="note" title={mb.moreGroupsHint}>
              <div className="board-hidden-title">{mb.moreGroups(Math.max(0, (state.groupsTotal ?? columns.length) - columns.length))}</div>
              <p className="board-truncated-hint">{mb.moreGroupsHint}</p>
            </div>
          )}
          {hiddenKeys.length > 0 && (
            <div className="board-hidden" data-testid="board-hidden-groups">
              <div className="board-hidden-title">{mb.hiddenGroups}</div>
              <ul className="board-hidden-list" aria-label={mb.hiddenGroups}>
                {hiddenKeys.map((k) => {
                  const name = labelOf(groupProp!, view.group_by?.by, { key: k });
                  const color = colorOf(k);
                  const tag = <span className={color ? tagClass(color) : 'board-col-name'}>{name}</span>;
                  return (
                    <li key={k} data-testid="board-hidden-group" data-group={k}>
                      {props.canEditView ? (
                        <button
                          type="button"
                          className="board-hidden-show"
                          aria-label={mb.showGroup(name)}
                          title={mb.showGroup(name)}
                          onClick={() => patchView({ group_settings: { ...gs, hidden: gs.hidden.filter((x) => x !== k) } })}
                        >
                          {tag}
                          <Eye size={14} aria-hidden />
                        </button>
                      ) : (
                        tag
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </div>
        <div className="board-cells">
          {lanes.map((lane) => {
            const laneKey = lane?.key ?? '';
            const collapsed = !!lane && collapsedLanes.has(laneKey);
            const laneName = lane && subGrouping ? labelOf(subGrouping.property, subGrouping.by, lane) : '';
            const laneColor = lane && subGrouping ? groupColor(subGrouping.property, subGrouping.by, lane.key) : null;
            const Chevron = collapsed ? ChevronRight : ChevronDown;
            return (
              <section key={laneKey} className="board-lane" data-testid={lane ? 'board-lane' : undefined} data-lane={lane ? laneKey : undefined} aria-label={lane ? laneName : undefined}>
                {lane && (
                  <div className="board-lane-head">
                    <button
                      type="button"
                      className="board-lane-toggle"
                      data-testid="board-lane-toggle"
                      aria-expanded={!collapsed}
                      aria-label={`${collapsed ? mb.expandLane : mb.collapseLane}: ${laneName}`}
                      onClick={() => toggleLane(laneKey)}
                    >
                      <Chevron size={16} aria-hidden />
                      <span className={laneColor ? tagClass(laneColor) : 'board-col-name'} data-testid="board-lane-name">
                        {laneName}
                      </span>
                      <span className="board-col-count">{lane.count}</span>
                    </button>
                  </div>
                )}
                {!collapsed && <div className="board-lane-row">{columns.map((c) => cellOf(c, lane, !subGrouping))}</div>}
              </section>
            );
          })}
          {subGrouping && state.subGroupsTruncated && (
            <p className="board-truncated-hint board-lanes-truncated" role="note" data-testid="board-lanes-truncated">
              {mb.moreLanes(Math.max(0, (state.subGroupsTotal ?? state.subGroups.length) - state.subGroups.length))}
            </p>
          )}
          {subGrouping && columns.some((c) => c.next_cursor) && (
            <div className="board-lane-row board-more-row">
              {columns.map((c) => (
                <div key={c.key} className={`board-cell foot-only${columnTone(colored, colorOf(c.key))}`}>
                  <ColumnFoot name={columnName(c.key)} onMore={c.next_cursor ? () => void store.loadMore(c.key) : undefined} />
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
      {drag && ghost && (
        <div className="board-ghost" aria-hidden style={{ left: drag.x - drag.dx, top: drag.y - drag.dy, width: drag.width }}>
          <Card
            row={ghost}
            itemKey="ghost"
            properties={cardProps}
            ctx={ctx}
            preview={cardPreviewSrc(ghost, preview, { schema })}
            blocks={view.board.preview === 'content' ? loader.get(ghost.id) : undefined}
            fit={view.board.fit_image}
            movable={false}
            dragging={false}
            onOpen={() => undefined}
            onPointerDown={() => undefined}
            onKeyDown={() => undefined}
          />
        </div>
      )}
      <div className="db-sr-only" aria-live="polite">
        {announce}
      </div>
      {rowMenu.node}
    </div>
  );
}

/** A hidden group key worth listing: an option or status group the schema still has; any other key (people, pages, values) as it is. */
function hiddenNamed(prop: PropertyDef, by: GroupBy['by'], key: string): boolean {
  if (key === '') return true;
  if (prop.type === 'status' && by === 'group') return prop.config.groups.some((g) => g.id === key);
  if (prop.type === 'select' || prop.type === 'multi_select' || prop.type === 'status') return prop.config.options.some((o) => o.id === key);
  return true;
}
