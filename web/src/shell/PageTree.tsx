import { ChevronRight, FileText, MoreHorizontal, Plus } from 'lucide-react';
import { useRef, useState, type DragEvent, type MouseEvent } from 'react';
import type { ParentRef } from '../api';
import { useT } from '../i18n';
import { createPage, duplicatePage, movePage, openPage, setFavorite, useCreatingPage } from './actions';
import { dropOnPage, favoriteAfter, zoneAt, type Zone } from './dnd';
import { DRAG_TYPE, endDrag, getDragged, getDraggedRowDb, setHint, startDrag, useDropHint } from './drag-state';
import { RowMenu } from './RowMenu';
import { expandedRows, toggleRow } from './sidebar-prefs';
import { onTreeKey } from './tree-keys';
import { canEdit, childrenOf, type Model } from './tree-model';
import { PageIcon } from '../page/PageIcon';
import type { Anchor } from '../ui/Popover';

// A sidebar page tree: rows with a chevron (shown over the icon on hover),
// the title, and hover "⋯" and "+" buttons; HTML5 drag and drop with a blue
// line between rows and a blue fill on a row (drop inside). A right-click on a row
// opens the "⋯" menu at the pointer, Shift+F10 or the context-menu key under the
// row, as Notion's sidebar does (Plan 6 Task 13).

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
  const [menuAt, setMenuAt] = useState<Anchor | null>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  const addBusy = useCreatingPage({ kind: 'page', id });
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
    const rowDb = getDraggedRowDb();
    // A row dragged out of a table is no favorite to reorder; it drops as a page does (Task 4b).
    const ok = favoritesRoot && zone !== 'inside' ? rowDb === null && dragged !== id : dropOnPage(ctx.model, dragged, id, zone, rowDb) !== null;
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
    const rowDb = getDraggedRowDb();
    const zone = zoneFor(e);
    endDrag();
    // At the top of Favorites, before/after reorders the favorites (or stars the page there).
    if (favoritesRoot && zone !== 'inside') {
      if (dragged !== id && rowDb === null) void setFavorite(dragged, true, favoriteAfter(ctx.model.favorites, dragged, id, zone));
      return;
    }
    const target = dropOnPage(ctx.model, dragged, id, zone, rowDb);
    if (!target) return;
    // Inside a database the page becomes a row: the sidebar shows no rows to open.
    if (zone === 'inside' && page.kind !== 'database') expandedRows.set((m) => ({ ...m, [expandKey]: true }));
    void movePage(dragged, target.parent, target.after, { wasRow: rowDb !== null });
  };

  const parentForNew: ParentRef = { kind: 'page', id };
  const active = ctx.activePageId === id;
  /**
   * The menu closed: the focus goes back to the row. The popover gives it back to an element
   * anchor itself ("⋯"); a menu opened at the pointer has no element to give it back to.
   */
  const closeMenu = () => {
    const atPointer = !!menuAt && !(menuAt instanceof HTMLElement);
    setMenuAt(null);
    if (!atPointer) return;
    // A task, not an animation frame: a page in the background gets none (P6-R71 M6).
    setTimeout(() => {
      const now = document.activeElement;
      if ((!now || now === document.body) && rowRef.current?.isConnected) rowRef.current.focus({ preventScroll: true });
    });
  };

  return (
    <div
      className="tree-node"
      data-testid="page-row"
      data-page-id={id}
      data-title={page.title}
      data-depth={depth}
      onContextMenu={(e) => {
        // The context-menu key's own event (sent after the menu opened, to its focused item) shows
        // no browser menu over ours.
        if ((e.target as Element).closest?.('[role="menu"]')) {
          e.preventDefault();
          e.stopPropagation();
        }
      }}
    >
      <div
        ref={rowRef}
        className={`row page-row${active ? ' active' : ''}${hint ? ` drop-${hint}` : ''}`}
        style={{ paddingLeft: `calc(var(--sidebar-row-padding) + ${depth + (ctx.indent ?? 0)} * var(--sidebar-indent))` }}
        draggable
        role="treeitem"
        aria-keyshortcuts="Shift+F10 ContextMenu"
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
        onContextMenu={(e) => {
          // Notion's page menu, not the browser's: at the pointer for a right-click; under the row
          // when the keyboard sent it (no secondary button, no Control-click).
          e.preventDefault();
          e.stopPropagation();
          setMenuAt(e.button === 2 || e.ctrlKey ? { x: e.clientX, y: e.clientY } : e.currentTarget);
        }}
        onKeyDown={(e) =>
          onTreeKey(
            e,
            expanded,
            (open) => expandedRows.set((m) => (open ? { ...m, [expandKey]: true } : Object.fromEntries(Object.entries(m).filter(([k]) => k !== expandKey)))),
            () => openPage(id, { newTab: e.metaKey || e.ctrlKey, title: page.title, icon: page.icon }),
            () => void duplicatePage(id),
            () => setMenuAt(e.currentTarget),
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
        {/* A page of the open Notion import (Plan 8): read-only until the move ends. */}
        {page.imported && <span className="nav-badge" data-testid="import-badge">{m.sidebar.importing}</span>}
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
              aria-busy={addBusy}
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
      {menuAt && <RowMenu anchor={menuAt} page={page} model={ctx.model} meId={ctx.meId} onClose={closeMenu} />}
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
