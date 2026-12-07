import { groupChange, type Block, type PropertyDef, type RowMove, type Schema } from '@ernation/shared';
import { Plus } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { pagePath } from '../../router';
import { currentPlatform } from '../../editor/shortcuts';
import { errorText, useLocale, useT } from '../../i18n';
import { toast } from '../../ui/toast';
import { useIsPhone } from '../../ui/viewport';
import type { CellCtx } from '../cells';
import type { DbState, DbStore } from '../db-store';
import { anyRight, useRowActions } from '../RowActions';
import { rowEditable } from '../Table';
import { scrollParent } from '../table/layout';
import { GroupHead, useStoredSet, type GroupNaming } from '../table/TableGroups';
import { unloadedOf, useStoreWindow } from '../table/use-store-window';
import { moveKey } from '../table/row-dnd';
import { flatten, windowOf, type Item, type ListRow } from '../table/virtual-rows';
import { groupLabel } from '../views/GroupMenu';
import { reorderStep } from '../views/ViewTabs';
import { GalleryCard } from './GalleryCard';
import { cardRows, columnsFor, GALLERY_GAP, gridDrop, gridStep, PREVIEW_RATIO, sectionFirst } from './gallery-layout';
import { galleryPreviewSrc, useCardPreviews } from './gallery-preview';
import './gallery.css';

// The gallery view (Plan 5 Task 12, parity §2.12 "Galeri"): the view's rows as cards in a
// responsive grid (as many cards of the size's least width as fit, gallery-layout.ts), each with
// its preview, name and shown properties (GalleryCard.tsx). A click opens the row by the view's
// "Sayfaları şurada aç"; on the keyboard each card is a list item: Enter opens it, Space opens it
// in the peek. Groups are sections under Task 5's collapsible group headings.
// - Virtual (F4): the cards are Task 5's items (`flatten`: rows, placeholders for rows not loaded,
//   group headings and ends) laid out in rows of cards (`cardRows`) of a fixed height per card
//   size, so only the rows near the scroll position are drawn (`windowOf`); the drawn rows'
//   list indexes go to `store.setWindow`, and the next page loads near the end of what is loaded
//   (`loadAction`), or with a load limit "Daha fazla yükle" does.
// - Previews (F12): "Sayfa içeriği" asks the drawn cards' first blocks in one batched request per
//   window (gallery-preview.ts), which answers only pages the reader may see.
// - Reorder (`edit_content`, the view unsorted): drag a card (pointer events; a blue bar shows
//   where it lands: the left half of a card before it, the right half after it; a group heading
//   first in that group, which changes the grouped property), or ⌘/Ctrl+Shift+←/→ on a focused
//   card. A sorted view refuses with Task 5's toast. Writes go through `store.moveRows`
//   (optimistic; back with a toast when the server refuses, F3).
// - A card's "⋯", a right click on it, or ContextMenu / Shift+F10 on it opens its menu: "Çoğalt"
//   and "Sil" (RowActions.tsx, P5-R83 I3), as the reader's rights allow.
// Card sizes are theme.css tokens (--gallery-card-min-*, --gallery-gap, --gallery-preview-ratio).

/** A group heading's row, and a group end's ("Yeni" or a gap). */
const GROUP_ROW = 48;
const END_ROW_ADD = 44;
const END_ROW = 16;
/** A card's name line and each property line; the body's padding (top and bottom). */
const LINE = 24;
const BODY_PAD = 16;
/** Rows of cards drawn above and below the viewport. */
const OVERSCAN_ROWS = 2;
/** A drag starts once the pointer moved this far (a shorter press is a click). */
const DRAG_SLOP = 5;
/** Near the scroller's top or bottom edge a drag scrolls. */
const EDGE = 48;

type Drop = { key: string; side: 'before' | 'after' } | { group: string };
type Dragging = { id: string; key: string; path: string | null; group?: string; x: number; y: number; started: boolean };

export function Gallery(props: {
  label: string;
  /** The view's shown properties, in its order (the title among them). */
  properties: PropertyDef[];
  schema: Schema;
  store: DbStore;
  state: DbState;
  ctx: CellCtx;
  /** Rows may be written here at all (a live database). */
  writable: boolean;
  canAddRows: boolean;
  canEditView: boolean;
  empty: boolean;
  /** A row just added: its card is scrolled to. */
  fresh: string | null;
  onAddRow(init?: { values?: Record<string, unknown>; group?: string; sub_group?: string }): void;
  /** Opens a row as the view says; `peek`: in the peek whatever the view says (Space). */
  onOpenRow(rowId: string, peek?: boolean): void;
}) {
  const m = useT();
  const locale = useLocale();
  const mg = m.database.galleryView;
  const mt = m.database.tableView;
  const { store, state, schema, ctx } = props;
  const view = state.view!;
  const g = view.gallery;
  const box = useRef<HTMLDivElement>(null);

  // ---- the grid: columns from the width, a fixed card height ----
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const read = () => setWidth(Math.round(el.getBoundingClientRect().width));
    read();
    if (typeof ResizeObserver === 'undefined') return;
    const watch = new ResizeObserver(read);
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  const phone = useIsPhone();
  const columns = columnsFor(width || 900, g.size, phone);
  const cardWidth = width ? (width - (columns - 1) * GALLERY_GAP) / columns : 260;
  const previewHeight = g.preview === 'none' ? 0 : Math.round(cardWidth * PREVIEW_RATIO);
  const cardProps = useMemo(() => props.properties.filter((p) => p.type !== 'title'), [props.properties]);
  const lines = (g.show_title ? 1 : 0) + cardProps.length;
  const bodyHeight = lines > 0 ? BODY_PAD + lines * LINE : previewHeight > 0 ? 0 : BODY_PAD + LINE;
  // The card's border (1 px each side) is drawn as a shadow, outside its height.
  const cardHeight = previewHeight + bodyHeight;

  // ---- the items: groups, cards, placeholders ----
  const viewKey = `${store.dbId}:${view.id}`;
  const [collapsed, toggleCollapsed] = useStoredSet(`ern:gallery-collapsed:${viewKey}`);
  const limit = view.load_limit;
  const grouped = !!view.group_by && state.groups.length > 0;
  const items = useMemo(
    () => flatten({ rows: state.rows, gap: state.gap, total: state.total }, grouped ? { groups: state.groups } : null, collapsed, undefined, { placeholders: limit === null }),
    [state.rows, state.gap, state.total, state.groups, grouped, collapsed, limit],
  );
  const itemByKey = useMemo(() => new Map(items.map((it, i) => [it.key, { it, i }])), [items]);
  const rows = useMemo(() => cardRows(items, columns), [items, columns]);
  /** The first item index of each row of cards (and the item count at the end). */
  const starts = useMemo(() => {
    const out = [0];
    for (const r of rows) out.push(out.at(-1)! + r.length);
    return out;
  }, [rows]);
  const canAddInGroup = props.canAddRows;
  const heights = useMemo(() => {
    const out = new Float64Array(rows.length);
    rows.forEach((r, i) => {
      const k = r[0]!.kind;
      out[i] = k === 'group' ? GROUP_ROW : k === 'end' ? (canAddInGroup ? END_ROW_ADD : END_ROW) : cardHeight + GALLERY_GAP;
    });
    return out;
  }, [rows, cardHeight, canAddInGroup]);
  const unloaded = unloadedOf(state);

  // ---- the window: rows of cards near the scroll position ----
  const [win, setWin] = useState({ start: 0, end: 0 });
  const scroller = useRef<HTMLElement | null>(null);
  const frame = useRef(0);
  const viewportOf = (s: HTMLElement) => {
    const doc = s === document.scrollingElement || s === document.documentElement;
    return { top: doc ? 0 : s.getBoundingClientRect().top, height: doc ? window.innerHeight : s.clientHeight };
  };
  const measureWindow = () => {
    const el = box.current;
    if (!el) return;
    const s = (scroller.current ??= scrollParent(el));
    const vp = viewportOf(s);
    const next = windowOf({ heights, count: rows.length, scrollTop: vp.top - el.getBoundingClientRect().top, viewport: vp.height, overscan: OVERSCAN_ROWS });
    setWin((w) => (w.start === next.start && w.end === next.end ? w : { start: next.start, end: next.end }));
  };
  const measureRef = useRef(measureWindow);
  measureRef.current = measureWindow;
  useLayoutEffect(() => measureRef.current(), [heights, rows.length]);
  useEffect(() => {
    const later = () => {
      if (!frame.current) frame.current = requestAnimationFrame(() => ((frame.current = 0), measureRef.current()));
    };
    const s = box.current ? (scroller.current ??= scrollParent(box.current)) : null;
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
  const start = Math.min(win.start, rows.length);
  const end = Math.min(win.end, rows.length);
  const offsetTop = heights.subarray(0, start).reduce((a, b) => a + b, 0);
  const drawnHeight = heights.subarray(start, end).reduce((a, b) => a + b, 0);
  const totalHeight = heights.reduce((a, b) => a + b, 0);
  const itemStart = starts[start] ?? 0;
  const itemEnd = starts[end] ?? 0;

  // ---- the store: the window (list indexes, F4) and the next page (table/use-store-window.ts) ----
  useStoreWindow(store, state, items, itemStart, itemEnd, limit);

  // ---- previews: one batch per window of cards (F12) ----
  const previews = useCardPreviews();
  useEffect(() => {
    // Once the grid knows its width: the first window then asks once (the loader batches a frame).
    if (g.preview !== 'content' || !width) return;
    for (let i = itemStart; i < itemEnd; i++) {
      const it = items[i]!;
      if (it.kind === 'row') previews.want(it.row.id, it.row.edited_at);
    }
  }, [previews, g.preview, items, itemStart, itemEnd, width]);

  // ---- groups ----
  const groupProp = view.group_by ? schema.properties.find((p) => p.id === view.group_by!.property) : undefined;
  const groupBy = view.group_by?.by;
  const naming: GroupNaming = {
    prop: groupProp,
    by: groupBy,
    people: [...ctx.users].map(([id, u]) => ({ id, name: u.name, email: u.email ?? '', role: 'member' as const })),
    names: state.people,
    titles: ctx.titles,
  };
  const sectionName = (path: string | null) => {
    if (path === null || !groupProp) return props.label;
    const group = state.groups.find((x) => x.key === path) ?? { key: path };
    return `${props.label}: ${groupLabel(m, locale, groupProp, groupBy, group, naming.people, naming.names, naming.titles)}`;
  };
  const hideGroup = (key: string) => {
    if (!props.canEditView) return;
    const s = view.group_settings;
    void store.updateViews([{ op: 'update', id: view.id, patch: { group_settings: { ...s, hidden: [...s.hidden.filter((k) => k !== key), key] } } }]).catch((e: unknown) => toast(errorText(e)));
  };
  const addInGroup = (key: string) => {
    if (!groupProp) return props.onAddRow();
    const change = groupChange(groupProp, groupBy, null, null, moveKey(groupProp, groupBy, key));
    const init: { values?: Record<string, unknown>; group?: string } = { group: key };
    if (change.ok && change.value !== null && !(Array.isArray(change.value) && change.value.length === 0)) init.values = { [groupProp.id]: change.value };
    props.onAddRow(init);
  };

  // ---- reorder: drag and keys ----
  const sorted = (state.draft ? state.draft.sorts : view.sorts).length > 0;
  const canMove = (r: Item & { kind: 'row' }) => props.writable && rowEditable(r.row);
  const rowMenu = useRowActions(store, { writable: props.writable, canAddRows: props.canAddRows });
  const refOf = (r: ListRow) => ({ id: r.id, title: r.title, level: r.level, locked: r.locked });
  /** The loaded cards of a section, in order. */
  const sections = useMemo(() => {
    const out = new Map<string | null, string[]>();
    for (const i of items) if (i.kind === 'row') out.set(i.path, [...(out.get(i.path) ?? []), i.row.id]);
    return out;
  }, [items]);
  const sectionIds = (path: string | null) => sections.get(path) ?? [];
  /**
   * A grouped view's move names the moved entry's own group (`from` = `to` within it; a row in two
   * groups is two entries and the store moves the one dragged, Task 5 re-review I2b); into another
   * section it changes the grouped property.
   */
  const groupMove = (from: Dragging | { path: string | null; group?: string }, toPath: string | null): RowMove['group'] | undefined => {
    if (!grouped || !groupProp || toPath === null) return undefined;
    return { property: groupProp.id, from: moveKey(groupProp, groupBy, from.group ?? ''), to: moveKey(groupProp, groupBy, toPath) };
  };
  const drag = useRef<Dragging | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [drop, setDrop] = useState<Drop | null>(null);
  const clickBlocked = useRef(false);
  /** Where a drag held at (x, y) lands, and the bar that shows it. */
  const dropAt = (x: number, y: number): { mark: Drop; move: Pick<RowMove, 'after' | 'before' | 'group'> } | null => {
    const d = drag.current;
    const el = document.elementFromPoint(x, y) as HTMLElement | null;
    if (!d || !el || !box.current?.contains(el)) return null;
    const heading = el.closest<HTMLElement>('[data-gallery-group]');
    if (heading && grouped) {
      const key = heading.dataset.galleryGroup!;
      const group = groupMove(d, key);
      const place = sectionFirst(items, key, d.id, state.rows as readonly ListRow[], state.groups.find((x) => x.key === key)?.count ?? 0);
      if (!place) return null;
      return { mark: { group: key }, move: { ...place, ...(group ? { group } : {}) } };
    }
    let card = el.closest<HTMLElement>('[data-card]');
    // The empty places after a section's last card (a short last row) take the drop after that card (review M2).
    let pastLast = false;
    if (!card) {
      const rowEl = el.closest<HTMLElement>('.gallery-row');
      const cardsInRow = rowEl ? [...rowEl.querySelectorAll<HTMLElement>('[data-card]')] : [];
      const last = cardsInRow.at(-1);
      if (!rowEl || !last || cardsInRow.length >= columns || rowEl.querySelector('[data-testid="gallery-placeholder"]') || x < last.getBoundingClientRect().right) return null;
      card = last;
      pastLast = true;
    }
    const at = itemByKey.get(card.dataset.key ?? '');
    if (!at || at.it.kind !== 'row') return null;
    const over = at.it;
    const ids = sectionIds(over.path);
    const rect = card.getBoundingClientRect();
    const left = !pastLast && x - rect.left < rect.width / 2;
    // Beside rows not loaded yet (a placeholder) the neighbours are unknown: no drop (Task 5 review I4).
    const before = items[at.i - 1];
    if (left && before?.kind === 'placeholder' && before.path === over.path) return null;
    const same = over.path === d.path;
    const placed = gridDrop(ids, columns, pastLast ? { index: ids.length, offsetX: 0, width: rect.width } : { index: ids.indexOf(over.row.id), offsetX: x - rect.left, width: rect.width }, sorted, same ? d.id : undefined);
    if (!placed) return null;
    const group = groupMove(d, over.path);
    return { mark: { key: over.key, side: left ? 'before' : 'after' }, move: { ...placed, ...(group ? { group } : {}) } };
  };
  const autoScroll = useRef<{ v: number; frame: number; x: number; y: number }>({ v: 0, frame: 0, x: 0, y: 0 });
  const stepScroll = () => {
    const a = autoScroll.current;
    a.frame = 0;
    const s = scroller.current;
    if (!a.v || !s || !drag.current?.started) return;
    s.scrollTop += a.v;
    const at = dropAt(a.x, a.y);
    setDrop(at?.mark ?? null);
    a.frame = requestAnimationFrame(stepScroll);
  };
  /** The click that ends a press which dragged (or was refused) opens nothing; it comes right after pointerup. */
  const blockClick = () => {
    clickBlocked.current = true;
    setTimeout(() => (clickBlocked.current = false), 0);
  };
  const onCardPointerDown = (e: ReactPointerEvent<HTMLAnchorElement>, it: Item & { kind: 'row' }) => {
    if (e.button !== 0 || !canMove(it) || drag.current) return;
    drag.current = { id: it.row.id, key: it.key, path: it.path, ...(it.row.group !== undefined ? { group: it.row.group } : {}), x: e.clientX, y: e.clientY, started: false };
    /** The press no longer drags (a sorted view, Esc): its release only ends it. */
    let dropped = false;
    const stopDragging = () => {
      if (autoScroll.current.frame) cancelAnimationFrame(autoScroll.current.frame);
      autoScroll.current = { v: 0, frame: 0, x: 0, y: 0 };
      setDragId(null);
      setDrop(null);
    };
    const finish = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', finish);
      window.removeEventListener('keydown', onKey, true);
      stopDragging();
      drag.current = null;
    };
    const onMove = (ev: PointerEvent) => {
      const d = drag.current;
      if (!d || dropped) return;
      if (!d.started) {
        if (Math.hypot(ev.clientX - d.x, ev.clientY - d.y) < DRAG_SLOP) return;
        if (sorted) {
          toast(mt.sortedNoMove);
          dropped = true;
          return;
        }
        d.started = true;
        setDragId(d.id);
      }
      ev.preventDefault();
      setDrop(dropAt(ev.clientX, ev.clientY)?.mark ?? null);
      const s = scroller.current;
      if (s) {
        const vp = viewportOf(s);
        const a = autoScroll.current;
        a.x = ev.clientX;
        a.y = ev.clientY;
        a.v = ev.clientY < vp.top + EDGE ? -12 : ev.clientY > vp.top + vp.height - EDGE ? 12 : 0;
        if (a.v && !a.frame) a.frame = requestAnimationFrame(stepScroll);
      }
    };
    const onUp = (ev: PointerEvent) => {
      const d = drag.current;
      if (d?.started || dropped) blockClick();
      if (d?.started && !dropped) {
        const at = dropAt(ev.clientX, ev.clientY);
        if (at) void store.moveRows([{ id: d.id, ...at.move }]);
      }
      finish();
    };
    const onKey = (ev: globalThis.KeyboardEvent) => {
      if (ev.key !== 'Escape' || !drag.current?.started || dropped) return;
      ev.preventDefault();
      ev.stopPropagation();
      dropped = true;
      stopDragging();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', finish);
    window.addEventListener('keydown', onKey, true);
  };
  const refocus = useRef<string | null>(null);
  const [announce, setAnnounce] = useState('');
  const platform = currentPlatform();
  /** Arrow keys move the focus to the card beside, above or below (the drawn cards, in reading order; review M6). */
  const focusStep = (from: HTMLElement, key: string) => {
    const cards = [...(box.current?.querySelectorAll<HTMLElement>('[data-card]') ?? [])];
    const at = cards.indexOf(from);
    const to = key === 'ArrowLeft' ? at - 1 : key === 'ArrowRight' ? at + 1 : key === 'ArrowUp' ? at - columns : at + columns;
    const next = cards[Math.max(0, Math.min(cards.length - 1, to))];
    if (next && next !== from) next.focus();
  };
  // Enter is the link's own click (Gallery opens it); Space opens the peek.
  const onCardKey = (e: KeyboardEvent<HTMLAnchorElement>, it: Item & { kind: 'row' }) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === ' ' && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      return props.onOpenRow(it.row.id, true);
    }
    const step = reorderStep(e, platform, 'ArrowLeft', 'ArrowRight');
    if (step === 0) {
      if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        focusStep(e.currentTarget, e.key);
      }
      return;
    }
    if (!canMove(it)) return;
    e.preventDefault();
    if (sorted) return toast(mt.sortedNoMove);
    // Beside rows not loaded yet the neighbour is unknown: no move, as for a drop there (review M3, Task 5's I4).
    const at0 = itemByKey.get(it.key)?.i ?? -1;
    const near = step < 0 ? [items[at0 - 1], items[at0 - 2]] : [items[at0 + 1]];
    if (near.some((x) => x?.kind === 'placeholder' && x.path === it.path)) return;
    const ids = sectionIds(it.path);
    const placed = gridStep(ids, it.row.id, step);
    if (!placed) return;
    refocus.current = it.key;
    const at = ids.indexOf(it.row.id) + step;
    setAnnounce(mg.moved(it.row.title || m.untitled, at + 1));
    const group = groupMove({ path: it.path, ...(it.row.group !== undefined ? { group: it.row.group } : {}) }, it.path);
    void store.moveRows([{ id: it.row.id, ...placed, ...(group ? { group } : {}) }]);
  };
  useLayoutEffect(() => {
    const key = refocus.current;
    if (!key) return;
    const el = box.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`);
    if (!el) return;
    refocus.current = null;
    if (document.activeElement !== el) el.focus();
  });
  // A row just added: its card is scrolled into view.
  useLayoutEffect(() => {
    if (!props.fresh) return;
    const at = rows.findIndex((r) => r.some((i) => i.kind === 'row' && i.row.id === props.fresh));
    const s = scroller.current ?? (box.current ? scrollParent(box.current) : null);
    if (at < 0 || !s || !box.current || (at >= start && at < end)) return;
    const vp = viewportOf(s);
    const listTop = box.current.getBoundingClientRect().top - vp.top + s.scrollTop;
    s.scrollTop = Math.max(0, listTop + heights.subarray(0, at).reduce((a, b) => a + b, 0) - vp.height / 2);
    measureRef.current();
  }, [props.fresh]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- drawing ----
  const drawCard = (it: Item): ReactNode => {
    if (it.kind === 'placeholder') {
      return (
        <div key={it.key} className="gallery-card placeholder" style={{ height: cardHeight }} aria-hidden="true" data-testid="gallery-placeholder">
          <span className="db-skeleton" />
        </div>
      );
    }
    if (it.kind !== 'row') return null;
    const src = galleryPreviewSrc(it.row, g, schema);
    const mark = drop && 'key' in drop && drop.key === it.key ? drop.side : null;
    return (
      <GalleryCard
        key={it.key}
        itemKey={it.key}
        row={it.row}
        properties={cardProps}
        ctx={ctx}
        showTitle={g.show_title}
        previewHeight={previewHeight}
        height={cardHeight}
        source={src}
        blocks={src?.kind === 'content' ? (previews.get(it.row.id) as Block[] | undefined) : undefined}
        fit={g.fit_image}
        dragging={dragId === it.row.id}
        drop={mark}
        movable={canMove(it) && !sorted}
        href={pagePath(it.row.id)}
        onOpen={(e) => {
          // A click that ended a drag opens nothing; ⌘/Ctrl, Shift or Alt click is the link's (a new tab or window).
          if (clickBlocked.current) return e.preventDefault();
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
          e.preventDefault();
          props.onOpenRow(it.row.id);
        }}
        onKeyDown={(e) => {
          if (!rowMenu.onMenuKey(e, refOf(it.row))) onCardKey(e, it);
        }}
        onPointerDown={(e) => onCardPointerDown(e, it)}
        menuOpen={rowMenu.openFor === it.row.id}
        onMenu={anyRight(rowMenu.rightsOf(it.row)) ? (anchor) => rowMenu.open(anchor, refOf(it.row)) : undefined}
        onContextMenu={(e) => rowMenu.onContextMenu(e, refOf(it.row))}
      />
    );
  };
  const drawn: ReactNode[] = [];
  /** Consecutive rows of cards of one section make one list. */
  let list: { path: string | null; rows: ReactNode[]; first: number } | null = null;
  const closeList = () => {
    if (!list) return;
    drawn.push(
      <div key={`l${list.first}`} role="list" className="gallery-list" aria-label={sectionName(list.path)} data-testid="gallery-list">
        {list.rows}
      </div>,
    );
    list = null;
  };
  for (let r = start; r < end; r++) {
    const row = rows[r]!;
    const head = row[0]!;
    const h = heights[r]!;
    if (head.kind === 'group') {
      closeList();
      drawn.push(
        <div key={head.key} className="gallery-group" style={{ height: h }} data-testid="gallery-group" data-gallery-group={head.group.key} data-drop={drop && 'group' in drop && drop.group === head.group.key ? '' : undefined}>
          <GroupHead group={head.group} collapsed={head.collapsed} naming={naming} onToggle={() => toggleCollapsed(head.path)} onHide={props.canEditView ? () => hideGroup(head.group.key) : undefined} />
        </div>,
      );
      continue;
    }
    if (head.kind === 'end') {
      closeList();
      drawn.push(
        <div key={head.key} className="gallery-end" style={{ height: h }}>
          {canAddInGroup && (
            <button type="button" className="db-add-row in-group" data-testid="gallery-add-in-group" data-group={head.path} onClick={() => addInGroup(head.path)}>
              <Plus size={16} aria-hidden />
              {m.database.addRow}
            </button>
          )}
        </div>,
      );
      continue;
    }
    const path = head.kind === 'row' || head.kind === 'placeholder' ? head.path : null;
    if (!list || list.path !== path) {
      closeList();
      list = { path, rows: [], first: r };
    }
    list.rows.push(
      <div key={`r${r}:${head.key}`} className="gallery-row" style={{ height: h, gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}>
        {row.map(drawCard)}
      </div>,
    );
  }
  closeList();

  const bottom = Math.max(0, totalHeight - offsetTop - drawnHeight);
  const showLoadMore = limit !== null && state.hasMore && unloaded > 0;
  return (
    <div className={`gallery size-${g.size}${dragId ? ' dragging' : ''}`} ref={box} data-testid="gallery" data-columns={columns} style={{ '--gallery-columns': columns } as CSSProperties}>
      {offsetTop > 0 && <div className="gallery-spacer" aria-hidden="true" style={{ height: offsetTop }} />}
      {drawn}
      {bottom > 0 && <div className="gallery-spacer" aria-hidden="true" style={{ height: bottom }} />}
      <div className="db-sr-only" aria-live="polite">
        {announce}
      </div>
      {props.empty && (
        <p className="db-empty-note" data-testid="gallery-empty">
          {mg.empty}
        </p>
      )}
      {props.canAddRows && !grouped && (
        <button type="button" className="db-add-row" data-testid="gallery-add-row" onClick={() => props.onAddRow()}>
          <Plus size={16} aria-hidden />
          {m.database.addRow}
        </button>
      )}
      {showLoadMore && (
        <button type="button" className="db-load-more" data-testid="db-load-more" disabled={state.loadingMore} onClick={() => void store.loadMore()}>
          {m.database.loadMore}
        </button>
      )}
      {rowMenu.node}
    </div>
  );
}
