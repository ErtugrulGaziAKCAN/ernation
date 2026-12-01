import { ChevronRight, FileText, MoreHorizontal, Plus } from 'lucide-react';
import { useState, type DragEvent, type MouseEvent } from 'react';
import type { ParentRef } from '../api';
import { useT } from '../i18n';
import { createPage, duplicatePage, movePage, openPage, setFavorite } from './actions';
import { dropOnPage, favoriteAfter, zoneAt, type Zone } from './dnd';
import { DRAG_TYPE, endDrag, getDragged, setHint, startDrag, useDropHint } from './drag-state';
import { RowMenu } from './RowMenu';
import { expandedRows, toggleRow } from './sidebar-prefs';
import { onTreeKey } from './tree-keys';
import { canEdit, childrenOf, type Model } from './tree-model';
import { PageIcon } from '../page/PageIcon';

// A sidebar page tree: rows with a chevron (shown over the icon on hover),
// the title, and hover "⋯" and "+" buttons; HTML5 drag and drop with a blue
// line between rows and a blue fill on a row (drop inside).

export type TreeContext = {
  model: Model;
  /** Section key for expanded-row state ("ts:<id>", "private", "shared", "favorites"). */
  section: string;
  activePageId: string | null;
  meId: string;
  /** Extra indent levels (pages inside a teamspace sit one level under its row). */
  indent?: number;
};

const isNewTabClick = (e: MouseEvent) => e.metaKey || e.ctrlKey || e.button === 1;

/** Accept a sidebar page drag over this element. */
export function acceptsDrag(e: DragEvent) {
  return e.dataTransfer.types.includes(DRAG_TYPE) && getDragged() !== null;
}

export function PageTree(props: { ctx: TreeContext; ids: string[]; depth: number; favoritesRoot?: boolean }) {
  const { ctx, ids, depth, favoritesRoot } = props;
  return (
    <>
      {ids.map((id) => (
        <PageNode key={id} ctx={ctx} id={id} depth={depth} favoritesRoot={favoritesRoot} />
      ))}
    </>
  );
}

function PageNode({ ctx, id, depth, favoritesRoot }: { ctx: TreeContext; id: string; depth: number; favoritesRoot?: boolean }) {
  const m = useT();
  const page = ctx.model.byId.get(id);
  const expandKey = `${ctx.section}:${id}`;
  const expanded = !!expandedRows.use()[expandKey];
  const hint = useDropHint(expandKey);
  const [menuAt, setMenuAt] = useState<HTMLElement | null>(null);
  if (!page) return null;
  const kids = childrenOf(ctx.model, id);
  const title = page.title || m.untitled;

  const zoneFor = (e: DragEvent<HTMLDivElement>): Zone => {
    const r = e.currentTarget.getBoundingClientRect();
    return zoneAt(e.clientY - r.top, r.height);
  };

  const onDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!acceptsDrag(e)) return;
    const dragged = getDragged()!;
    const zone = zoneFor(e);
    const ok = favoritesRoot && zone !== 'inside' ? dragged !== id : dropOnPage(ctx.model, dragged, id, zone) !== null;
    if (!ok) {
      setHint(null);
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'move';
    setHint({ key: expandKey, zone });
  };

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    if (!acceptsDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    const dragged = getDragged()!;
    const zone = zoneFor(e);
    endDrag();
    // At the top of Favorites, before/after reorders the favorites (or stars the page there).
    if (favoritesRoot && zone !== 'inside') {
      if (dragged !== id) void setFavorite(dragged, true, favoriteAfter(ctx.model.favorites, dragged, id, zone));
      return;
    }
    const target = dropOnPage(ctx.model, dragged, id, zone);
    if (!target) return;
    if (zone === 'inside') expandedRows.set((m) => ({ ...m, [expandKey]: true }));
    void movePage(dragged, target.parent, target.after);
  };

  const parentForNew: ParentRef = { kind: 'page', id };
  const active = ctx.activePageId === id;

  return (
    <div className="tree-node" data-testid="page-row" data-page-id={id} data-title={page.title} data-depth={depth}>
      <div
        className={`row page-row${active ? ' active' : ''}${hint ? ` drop-${hint}` : ''}`}
        style={{ paddingLeft: `calc(var(--sidebar-row-padding) + ${depth + (ctx.indent ?? 0)} * var(--sidebar-indent))` }}
        draggable
        role="treeitem"
        aria-selected={active}
        aria-expanded={expanded}
        tabIndex={0}
        onDragStart={(e) => {
          e.dataTransfer.setData(DRAG_TYPE, id);
          e.dataTransfer.setData('text/plain', `${location.origin}/p/${id}`);
          e.dataTransfer.effectAllowed = 'move';
          startDrag(id);
        }}
        onDragEnd={endDrag}
        onDragOver={onDragOver}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setHint(null);
        }}
        onDrop={onDrop}
        onClick={(e) => openPage(id, { newTab: isNewTabClick(e), title: page.title, icon: page.icon })}
        onAuxClick={(e) => {
          if (e.button === 1) {
            e.preventDefault();
            openPage(id, { newTab: true, title: page.title, icon: page.icon });
          }
        }}
        onMouseDown={(e) => {
          if (e.button === 1) e.preventDefault(); // no autoscroll on middle click
        }}
        onKeyDown={(e) =>
          onTreeKey(
            e,
            expanded,
            (open) => expandedRows.set((m) => (open ? { ...m, [expandKey]: true } : Object.fromEntries(Object.entries(m).filter(([k]) => k !== expandKey)))),
            () => openPage(id, { newTab: e.metaKey || e.ctrlKey, title: page.title, icon: page.icon }),
            () => void duplicatePage(id),
          )
        }
      >
        <span className="row-icon">
          <span className="row-icon-glyph"><PageIcon icon={page.icon} size={18} fallback={<FileText size={18} strokeWidth={1.8} />} /></span>
          <button
            type="button"
            className={`row-chevron${expanded ? ' open' : ''}`}
            aria-label={expanded ? m.sidebar.collapseRow : m.sidebar.expandRow}
            onClick={(e) => {
              e.stopPropagation();
              toggleRow(expandKey);
            }}
          >
            <ChevronRight size={16} strokeWidth={2} />
          </button>
        </span>
        <span className="row-title">{title}</span>
        <span className="row-actions">
          <button
            type="button"
            className="row-button"
            aria-label={m.sidebar.more}
            aria-haspopup="menu"
            aria-expanded={!!menuAt}
            onClick={(e) => {
              e.stopPropagation();
              setMenuAt(menuAt ? null : e.currentTarget);
            }}
          >
            <MoreHorizontal size={16} />
          </button>
          {canEdit(page) && (
            <button
              type="button"
              className="row-button"
              aria-label={m.sidebar.addInside}
              onClick={(e) => {
                e.stopPropagation();
                void createPage(parentForNew, { expandKey });
              }}
            >
              <Plus size={16} />
            </button>
          )}
        </span>
      </div>
      {menuAt && <RowMenu anchor={menuAt} page={page} model={ctx.model} meId={ctx.meId} onClose={() => setMenuAt(null)} />}
      {expanded && (
        <div className="children" role="group">
          {kids.length ? (
            <PageTree ctx={ctx} ids={kids.map((k) => k.id)} depth={depth + 1} />
          ) : (
            <div className="row-empty" style={{ paddingLeft: `calc(var(--sidebar-row-padding) + ${depth + 1 + (ctx.indent ?? 0)} * var(--sidebar-indent) + var(--sidebar-icon) + 8px)` }}>
              {m.sidebar.noPages}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
