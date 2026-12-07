import type { FullView, ViewType } from '@ernation/shared';
import { Calendar, ChartColumn, ClipboardList, Ellipsis, LayoutGrid, List, Plus, SquareKanban, Table, type LucideIcon } from 'lucide-react';
import { useLayoutEffect, useRef, useState, type DragEvent, type KeyboardEvent, type MouseEvent } from 'react';
import { currentPlatform, type Platform } from '../../editor/shortcuts';
import { useT, type Messages } from '../../i18n';
import { PageIcon } from '../../page/PageIcon';
import { Popover } from '../../ui/Popover';
import { useIsPhone } from '../../ui/viewport';

// The view tabs of a database (Plan 5 Task 3, parity "Görünüm sekmeleri"): a tab list ("Görünümler")
// of each view's icon and name (an empty name reads as its type), the one shown underlined and
// selected. A click shows it (the address gets `?v=`); the arrows, Home and End move between the
// tabs. With `edit`: a drag or ⌘⇧←/→ (Ctrl+Shift elsewhere; Alt+← is the browser's Back on Windows
// and Linux) moves a view (`move`), "+" adds one, and a click on the shown
// tab (Enter, Space), a right-click or its "⋯" (a pointer shortcut, hidden from assistive tech: the
// tab itself opens the same menu) opens its menu. Tabs that do not fit collapse into "{n} daha",
// whose menu lists them; the shown tab always stays in the row.

export const VIEW_ICONS: Record<ViewType, LucideIcon> = {
  table: Table,
  board: SquareKanban,
  list: List,
  gallery: LayoutGrid,
  calendar: Calendar,
  chart: ChartColumn,
  form: ClipboardList,
};

/** A view's name as shown: its own, else its type's. */
export const viewLabel = (m: Messages, v: Pick<FullView, 'name' | 'type'>) => v.name || m.database.views.types[v.type];

export function ViewIcon({ view, size = 16 }: { view: Pick<FullView, 'icon' | 'type'>; size?: number }) {
  const Icon = VIEW_ICONS[view.type];
  return view.icon ? <PageIcon icon={view.icon} size={size} hidden fallback={<Icon size={size} aria-hidden />} /> : <Icon size={size} aria-hidden />;
}

/** Where a tab dropped on `target`'s `side` goes: after that view (null: first), or undefined when it stays. */
export function tabMoveAfter(ids: string[], dragged: string, target: string, side: 'before' | 'after'): string | null | undefined {
  if (dragged === target) return undefined;
  const rest = ids.filter((id) => id !== dragged);
  const i = rest.indexOf(target);
  if (i < 0) return undefined;
  const after = side === 'after' ? target : i > 0 ? rest[i - 1]! : null;
  const now = ids.indexOf(dragged);
  const before = now > 0 ? ids[now - 1]! : null;
  return after === before ? undefined : after;
}

/**
 * The keyboard move of a tab or a property (re-review): ⌘⇧ with `back`/`forward` on a Mac, Ctrl+Shift
 * elsewhere; −1, +1, or 0 for any other key.
 */
export function reorderStep(e: { key: string; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }, platform: Platform, back: string, forward: string): -1 | 0 | 1 {
  const mod = platform === 'mac' ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (!mod || !e.shiftKey || e.altKey) return 0;
  return e.key === back ? -1 : e.key === forward ? 1 : 0;
}

type Keys = { key: string; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean };

/**
 * What a key on a focused tab does: a move of its view (⌘⇧←/→, Ctrl+Shift elsewhere, `edit` only),
 * a focus step (plain ←/→, Home, End), or nothing. A chord with any other modifier is the browser's:
 * ⌘←/→ (Mac) and Alt+←/→ (Windows, Linux) are Back and Forward (re-review 2, M-a).
 */
export function tabKey(e: Keys, platform: Platform, canEdit: boolean): { move: -1 | 1 } | { focus: 'prev' | 'next' | 'first' | 'last' } | null {
  const step = reorderStep(e, platform, 'ArrowLeft', 'ArrowRight');
  if (step !== 0) return canEdit ? { move: step } : null;
  if (e.altKey || e.shiftKey || e.ctrlKey || e.metaKey) return null;
  const focus = ({ ArrowLeft: 'prev', ArrowRight: 'next', Home: 'first', End: 'last' } as const)[e.key as 'ArrowLeft'];
  return focus ? { focus } : null;
}

/** The keys of `reorderStep` as `aria-keyshortcuts` says them. */
export const reorderKeys = (platform: Platform, back: string, forward: string) => {
  const mod = platform === 'mac' ? 'Meta' : 'Control';
  return `${mod}+Shift+${back} ${mod}+Shift+${forward}`;
};

/** Width kept for "+" and "{n} daha" when tabs are counted (they are measured once drawn). */
const RESERVE = 120;
/** The shown tab's "⋯" button, added to its width until it was measured shown. */
const MENU_ALLOWANCE = 28;

/** The tabs drawn for `fit`: the first `fit`, the shown one (`activeIndex`) in the last place when it is further. */
export function drawnTabs<T>(views: readonly T[], activeIndex: number, fit: number): T[] {
  return fit >= views.length ? [...views] : activeIndex < fit ? views.slice(0, fit) : [...views.slice(0, Math.max(0, fit - 1)), views[activeIndex]!];
}

/**
 * How many tabs fit in `room` px: the most for which the tabs drawn (the shown one in the last place
 * when it is further, `drawnTabs`) add up to `room` or less, each by `widthOf(view, shown)` (the
 * shown tab is wider: its "⋯"); at least one.
 */
export function tabsThatFit<T>(views: readonly T[], activeIndex: number, room: number, widthOf: (v: T, shown: boolean) => number): number {
  for (let n = views.length; n > 1; n--) {
    const used = drawnTabs(views, activeIndex, n).reduce((sum, v) => sum + widthOf(v, v === views[activeIndex]), 0);
    if (used <= room) return n;
  }
  return 1;
}
const DRAG_TYPE = 'application/x-ernation-view';

export function ViewTabs(props: {
  views: FullView[];
  active: string | null;
  canEdit: boolean;
  onSelect(id: string): void;
  onAdd(anchor: HTMLElement): void;
  onMenu(view: FullView, anchor: HTMLElement | { x: number; y: number }): void;
  onMove(id: string, after: string | null): void;
}) {
  const m = useT();
  const mv = m.database.views;
  const { views, active, canEdit } = props;
  const row = useRef<HTMLDivElement>(null);
  const widths = useRef(new Map<string, number>());
  const [fit, setFit] = useState(views.length);
  // The row's width: a change draws again, so the tabs are counted again.
  const [, setWidth] = useState(0);
  const [more, setMore] = useState<HTMLElement | null>(null);
  const [drop, setDrop] = useState<{ id: string; side: 'before' | 'after' } | null>(null);
  const dragged = useRef<string | null>(null);

  useLayoutEffect(() => {
    const el = row.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const watch = new ResizeObserver(() => setWidth(el.clientWidth));
    watch.observe(el);
    return () => watch.disconnect();
  }, []);

  const activeIndex = Math.max(0, views.findIndex((v) => v.id === active));
  /** The tabs drawn: the first `fit`, the shown one in the last place when it is further. */
  const phone = useIsPhone();
  // A phone draws every tab in a row that scrolls sideways: no "{n} daha" menu.
  const drawn = phone ? views : drawnTabs(views, activeIndex, fit);
  const hidden = views.filter((v) => !drawn.includes(v));
  const key = (v: FullView) => `${v.id}|${v.name}|${v.icon ?? ''}|${v.type}`;

  // Counts the tabs that fit from the widths drawn so far; a tab not drawn yet counts as the widest seen.
  useLayoutEffect(() => {
    const el = row.current;
    if (!el || phone) return;
    // Widths per tab and state: the shown tab is wider by its "⋯" (Task 12 merge: a shown tab
    // measured unshown made the strip run under "{n} daha").
    for (const tab of el.querySelectorAll<HTMLElement>('[data-view-tab]')) widths.current.set(`${tab.dataset.viewTab!}|${tab.classList.contains('active') ? 1 : 0}`, tab.offsetWidth);
    const room = el.clientWidth - RESERVE;
    if (room <= 0) return;
    const guess = Math.max(96, ...widths.current.values());
    const widthOf = (v: FullView, shown: boolean) =>
      widths.current.get(`${key(v)}|${shown ? 1 : 0}`) ?? (shown ? (widths.current.get(`${key(v)}|0`) ?? guess) + MENU_ALLOWANCE : (widths.current.get(`${key(v)}|1`) ?? guess));
    const next = tabsThatFit(views, activeIndex, room, widthOf);
    if (next !== fit) setFit(next);
  });

  const onDragOver = (e: DragEvent<HTMLElement>, id: string) => {
    if (!dragged.current || !e.dataTransfer.types.includes(DRAG_TYPE)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const r = e.currentTarget.getBoundingClientRect();
    const side = e.clientX < r.left + r.width / 2 ? 'before' : 'after';
    if (drop?.id !== id || drop.side !== side) setDrop({ id, side });
  };
  const onDrop = (e: DragEvent<HTMLElement>, id: string) => {
    e.preventDefault();
    const from = dragged.current;
    const r = e.currentTarget.getBoundingClientRect();
    const side = e.clientX < r.left + r.width / 2 ? 'before' : 'after';
    dragged.current = null;
    setDrop(null);
    if (!from) return;
    const after = tabMoveAfter(
      views.map((v) => v.id),
      from,
      id,
      side,
    );
    if (after !== undefined) props.onMove(from, after);
  };
  /**
   * A tab the keyboard just moved and the place it goes to: focus follows it once it is drawn there
   * (drawing it in its new place may take its focus); the next key or press forgets it.
   */
  const refocus = useRef<{ id: string; at: number } | null>(null);
  useLayoutEffect(() => {
    const r = refocus.current;
    if (!r || views.findIndex((v) => v.id === r.id) !== r.at) return;
    refocus.current = null;
    row.current?.querySelector<HTMLElement>(`[data-testid="db-view-tab"][data-view="${CSS.escape(r.id)}"]`)?.focus();
  });
  const onKeys = (e: KeyboardEvent<HTMLElement>) => {
    const tab = (e.target as HTMLElement).closest<HTMLElement>('[role="tab"]');
    if (!tab) return;
    const id = tab.dataset.view!;
    refocus.current = null;
    const action = tabKey(e, currentPlatform(), canEdit);
    if (!action) return;
    e.preventDefault();
    if ('move' in action) {
      const step = action.move;
      const ids = views.map((v) => v.id);
      const i = ids.indexOf(id);
      const to = i + step;
      if (to < 0 || to >= ids.length) return;
      refocus.current = { id, at: to };
      props.onMove(id, step < 0 ? (i >= 2 ? ids[i - 2]! : null) : ids[i + 1]!);
      return;
    }
    const list = [...(row.current?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])];
    const at = list.indexOf(tab);
    const to = { prev: at - 1, next: at + 1, first: 0, last: list.length - 1 }[action.focus];
    list[Math.max(0, Math.min(list.length - 1, to))]?.focus();
  };
  const contextMenu = (e: MouseEvent, v: FullView) => {
    if (!canEdit) return;
    e.preventDefault();
    props.onMenu(v, { x: e.clientX, y: e.clientY });
  };

  return (
    <div className="db-tabs" ref={row} data-testid="db-view-tabs">
      <div className="db-tablist" role="tablist" aria-label={mv.views} onKeyDown={onKeys}>
      {drawn.map((v) => {
        const current = v.id === (views[activeIndex]?.id ?? null);
        const name = viewLabel(m, v);
        return (
          <div
            key={v.id}
            className={`db-tab${current ? ' active' : ''}${drop?.id === v.id ? ` drop-${drop.side}` : ''}`}
            role="presentation"
            data-view-tab={key(v)}
            onDragOver={canEdit ? (e) => onDragOver(e, v.id) : undefined}
            onDragLeave={() => setDrop((d) => (d?.id === v.id ? null : d))}
            onDrop={canEdit ? (e) => onDrop(e, v.id) : undefined}
          >
            <button
              type="button"
              className="db-tab-button"
              role="tab"
              aria-selected={current}
              tabIndex={current ? 0 : -1}
              aria-haspopup={current && canEdit ? 'menu' : undefined}
              aria-keyshortcuts={canEdit ? reorderKeys(currentPlatform(), 'ArrowLeft', 'ArrowRight') : undefined}
              data-testid="db-view-tab"
              data-view={v.id}
              draggable={canEdit}
              onDragStart={(e) => {
                dragged.current = v.id;
                e.dataTransfer.setData(DRAG_TYPE, v.id);
                e.dataTransfer.effectAllowed = 'move';
              }}
              onDragEnd={() => {
                dragged.current = null;
                setDrop(null);
              }}
              onClick={(e) => (current && canEdit ? props.onMenu(v, e.currentTarget) : props.onSelect(v.id))}
              onContextMenu={(e) => contextMenu(e, v)}
            >
              <ViewIcon view={v} />
              <span className="db-tab-name">{name}</span>
            </button>
            {current && canEdit && (
              <button
                type="button"
                className="db-tab-menu icon-button"
                aria-hidden
                tabIndex={-1}
                title={mv.tabMenu(name)}
                data-testid="db-view-tab-menu"
                onClick={(e) => props.onMenu(v, e.currentTarget)}
              >
                <Ellipsis size={14} aria-hidden />
              </button>
            )}
          </div>
        );
      })}
      </div>
      {hidden.length > 0 && (
        <button
          type="button"
          className="db-tab-more"
          aria-haspopup="menu"
          aria-expanded={!!more}
          data-testid="db-view-more"
          onClick={(e) => setMore(more ? null : e.currentTarget)}
        >
          {mv.more(hidden.length)}
        </button>
      )}
      {canEdit && (
        <button type="button" className="db-tab-add icon-button" aria-label={mv.addView} title={mv.addView} aria-haspopup="dialog" data-testid="db-add-view" onClick={(e) => props.onAdd(e.currentTarget)}>
          <Plus size={16} aria-hidden />
        </button>
      )}
      {more && (
        <Popover anchor={more} onClose={() => setMore(null)} role="menu" label={mv.views} width={240}>
          {hidden.map((v) => (
            <button
              key={v.id}
              type="button"
              role="menuitem"
              className="menu-item"
              onClick={() => {
                setMore(null);
                props.onSelect(v.id);
              }}
            >
              <span className="menu-icon">
                <ViewIcon view={v} />
              </span>
              <span className="menu-label">{viewLabel(m, v)}</span>
            </button>
          ))}
        </Popover>
      )}
    </div>
  );
}
