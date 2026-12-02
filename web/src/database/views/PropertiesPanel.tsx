import type { FullView, PropertyDef } from '@ernation/shared';
import { Eye, EyeOff, GripVertical } from 'lucide-react';
import { useLayoutEffect, useRef, useState, type DragEvent, type KeyboardEvent } from 'react';
import { currentPlatform } from '../../editor/shortcuts';
import { useT } from '../../i18n';
import { Popover, type Anchor } from '../../ui/Popover';
import { PropertyName } from '../Table';
import { reorderKeys, reorderStep } from './ViewTabs';

// "⋯ › Özellikler" of a view (Plan 5 Task 3, parity "Alan görünürlüğü ve sırası", `edit`): the
// properties shown, in the view's order, each with its drag handle (`order`; on the keyboard
// ⌘⇧↑/↓ on the handle, Ctrl+Shift elsewhere) and eye (`hidden`), then the hidden ones; "Tümünü gizle" / "Tümünü
// göster". The title is never hidden. A gallery's and a board's lists are "Kartlarda gösterilenler"
// and "Kartlarda gizli" (Task 12).

/** The view's properties in its order (ids `order` names first, the rest in schema order), and which of them it hides. */
export function viewProperties(properties: PropertyDef[], view: Pick<FullView, 'order' | 'hidden'> | null): { shown: PropertyDef[]; hidden: PropertyDef[] } {
  const byId = new Map(properties.map((p) => [p.id, p]));
  const ordered = [...(view?.order ?? []).flatMap((id) => byId.get(id) ?? []), ...properties.filter((p) => !(view?.order ?? []).includes(p.id))];
  const off = new Set(view?.hidden ?? []);
  return { shown: ordered.filter((p) => p.type === 'title' || !off.has(p.id)), hidden: ordered.filter((p) => p.type !== 'title' && off.has(p.id)) };
}

/** Every property id in its new order once `dragged` is dropped on `target`'s `side`. */
export function reorder(ids: string[], dragged: string, target: string, side: 'before' | 'after'): string[] {
  if (dragged === target) return ids;
  const rest = ids.filter((id) => id !== dragged);
  const at = rest.indexOf(target);
  if (at < 0) return ids;
  rest.splice(side === 'before' ? at : at + 1, 0, dragged);
  return rest;
}

const DRAG_TYPE = 'application/x-ernation-property';

export function PropertiesPanel(props: { anchor: Anchor; view: FullView; properties: PropertyDef[]; onClose(): void; onPatch(patch: Partial<FullView>): void }) {
  const m = useT();
  const mv = m.database.views;
  const { view, properties } = props;
  const { shown, hidden } = viewProperties(properties, view);
  const all = [...shown, ...hidden].map((p) => p.id);
  // A gallery's and a board's lists name the cards (Task 12).
  const cards = view.type === 'gallery' || view.type === 'board';
  const shownTitle = cards ? mv.shownOnCards : mv.shown;
  const hiddenTitle = cards ? mv.hiddenOnCards : mv.hidden;
  const dragged = useRef<string | null>(null);
  const [drop, setDrop] = useState<{ id: string; side: 'before' | 'after' } | null>(null);
  const setHidden = (ids: string[]) => props.onPatch({ hidden: ids });
  const list = useRef<HTMLDivElement>(null);
  /** A property the keyboard just moved and its new place: focus follows its handle once it is drawn there. */
  const refocus = useRef<{ id: string; at: number } | null>(null);
  useLayoutEffect(() => {
    const r = refocus.current;
    if (!r || all.indexOf(r.id) !== r.at) return;
    refocus.current = null;
    list.current?.querySelector<HTMLElement>(`[data-property="${CSS.escape(r.id)}"] [data-testid="db-props-handle"]`)?.focus();
  });
  /** ⌘⇧↑/↓ (Ctrl+Shift elsewhere) on a handle: the property one place up or down in its list. */
  const onHandleKey = (e: KeyboardEvent<HTMLElement>, id: string, group: PropertyDef[]) => {
    const step = reorderStep(e, currentPlatform(), 'ArrowUp', 'ArrowDown');
    if (step === 0) return;
    e.preventDefault();
    const i = group.findIndex((p) => p.id === id);
    const other = group[i + step];
    if (!other) return;
    const order = reorder(all, id, other.id, step < 0 ? 'before' : 'after');
    refocus.current = { id, at: order.indexOf(id) };
    props.onPatch({ order });
  };

  const onDragOver = (e: DragEvent<HTMLElement>, id: string) => {
    if (!dragged.current || !e.dataTransfer.types.includes(DRAG_TYPE)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const r = e.currentTarget.getBoundingClientRect();
    const side = e.clientY < r.top + r.height / 2 ? 'before' : 'after';
    if (drop?.id !== id || drop.side !== side) setDrop({ id, side });
  };
  const onDrop = (e: DragEvent<HTMLElement>, id: string) => {
    e.preventDefault();
    const from = dragged.current;
    const r = e.currentTarget.getBoundingClientRect();
    const side = e.clientY < r.top + r.height / 2 ? 'before' : 'after';
    dragged.current = null;
    setDrop(null);
    if (!from) return;
    const next = reorder(all, from, id, side);
    if (next.join() !== all.join()) props.onPatch({ order: next });
  };

  const row = (p: PropertyDef, on: boolean, group: PropertyDef[]) => (
    <li
      key={p.id}
      className={`db-props-row${drop?.id === p.id ? ` drop-${drop.side}` : ''}`}
      data-testid="db-props-row"
      data-property={p.id}
      onDragOver={(e) => onDragOver(e, p.id)}
      onDragLeave={() => setDrop((d) => (d?.id === p.id ? null : d))}
      onDrop={(e) => onDrop(e, p.id)}
    >
      <button
        type="button"
        className="db-props-handle"
        draggable
        aria-label={mv.moveProperty(p.name)}
        aria-keyshortcuts={reorderKeys(currentPlatform(), 'ArrowUp', 'ArrowDown')}
        data-testid="db-props-handle"
        title={mv.moveProperty(p.name)}
        onKeyDown={(e) => onHandleKey(e, p.id, group)}
        onDragStart={(e) => {
          dragged.current = p.id;
          e.dataTransfer.setData(DRAG_TYPE, p.id);
          e.dataTransfer.effectAllowed = 'move';
        }}
        onDragEnd={() => {
          dragged.current = null;
          setDrop(null);
        }}
      >
        <GripVertical size={14} aria-hidden />
      </button>
      <PropertyName prop={p} />
      {p.type !== 'title' && (
        <button
          type="button"
          className="icon-button db-props-eye"
          aria-label={on ? mv.hideProperty(p.name) : mv.showProperty(p.name)}
          title={on ? mv.hideProperty(p.name) : mv.showProperty(p.name)}
          data-testid="db-props-eye"
          onClick={() => setHidden(on ? [...view.hidden, p.id] : view.hidden.filter((id) => id !== p.id))}
        >
          {on ? <Eye size={16} aria-hidden /> : <EyeOff size={16} aria-hidden />}
        </button>
      )}
    </li>
  );

  return (
    <Popover anchor={props.anchor} onClose={props.onClose} label={mv.properties} width={290} className="db-popover db-props-panel">
      <div ref={list}>
      <div className="db-props-head">
        <span className="db-menu-title">{shownTitle}</span>
        {shown.some((p) => p.type !== 'title') && (
          <button type="button" className="link-button db-props-all" onClick={() => setHidden(properties.filter((p) => p.type !== 'title').map((p) => p.id))}>
            {mv.hideAll}
          </button>
        )}
      </div>
      <ul className="db-props-list" aria-label={shownTitle}>
        {shown.map((p) => row(p, true, shown))}
      </ul>
      {hidden.length > 0 && (
        <>
          <div className="db-props-head">
            <span className="db-menu-title">{hiddenTitle}</span>
            <button type="button" className="link-button db-props-all" onClick={() => setHidden([])}>
              {mv.showAll}
            </button>
          </div>
          <ul className="db-props-list" aria-label={hiddenTitle}>
            {hidden.map((p) => row(p, false, hidden))}
          </ul>
        </>
      )}
      </div>
    </Popover>
  );
}
