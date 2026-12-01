import { Copy, Ellipsis, Trash2 } from 'lucide-react';
import { useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react';
import { api, type Level } from '../api';
import { errorText, messages, useT } from '../i18n';
import { MenuItem, Popover, type Anchor } from '../ui/Popover';
import { toast } from '../ui/toast';
import type { DbStore } from './db-store';

// A row's "Sil" and "Çoğalt" where a view shows it (P5-R83 I3, Notion parity): the table's row
// handle and right click, a board, list or gallery card's "⋯" and right click, a calendar event's
// right click (and ContextMenu or Shift+F10 on a focused row, card or event), and the peek's "⋯".
// Both call the row's own APIs (DELETE /api/pages/:id, POST /api/pages/:id/duplicate), which check
// the rights again; the menu shows only what the reader may do (a row's level `edit_content` and,
// on a locked row, `full`, to trash it; `edit_content` on a live database to copy it), and a reader
// who may do neither gets no menu at all. "Sil" moves the row to the trash with the pages' "Geri
// al" toast; the copy lands right after the row.

const CONTENT = new Set<Level>(['edit_content', 'edit', 'full']);

export type RowRights = { trash: boolean; duplicate: boolean };
/** A row as the menu needs it. */
export type RowRef = { id: string; title: string; level: Level; locked: boolean };

/** What the reader may do to `row` here: `writable` a live database, `canAddRows` its `edit_content`. */
export function rowRights(row: Pick<RowRef, 'level' | 'locked'>, opts: { writable: boolean; canAddRows: boolean }): RowRights {
  return {
    trash: opts.writable && CONTENT.has(row.level) && (!row.locked || row.level === 'full'),
    duplicate: opts.writable && opts.canAddRows,
  };
}
export const anyRight = (r: RowRights) => r.trash || r.duplicate;

/** "Sil": the row to the trash, with "Geri al"; false when refused (the server's reason shown). */
export async function trashRow(id: string, store?: DbStore | null): Promise<boolean> {
  const m = messages();
  try {
    await api.trashPage(id);
  } catch (e) {
    toast(errorText(e));
    return false;
  }
  store?.forgetRow(id);
  toast(m.database.rowActions.trashed, { label: m.rowMenu.undo, run: () => void restoreRow(id) });
  return true;
}

async function restoreRow(id: string): Promise<void> {
  try {
    await api.restorePage(id);
    toast(messages().database.rowActions.restored);
  } catch (e) {
    toast(errorText(e));
  }
}

/** Rows whose copy is being made (one at a time per row, as the pages' "Çoğalt"). */
const duplicating = new Set<string>();

/** "Çoğalt": a copy of the row right after it; the copy's id, or null when refused. */
export async function duplicateRow(id: string, store?: DbStore | null): Promise<string | null> {
  if (duplicating.has(id)) return null;
  duplicating.add(id);
  const m = messages();
  toast(m.rowMenu.duplicating);
  try {
    const page = await api.duplicatePage(id);
    if (page.rewrite_incomplete) toast(m.rowMenu.duplicateIncomplete);
    if (store) void store.showCopy(page.id, id);
    return page.id;
  } catch (e) {
    toast(errorText(e));
    return null;
  } finally {
    duplicating.delete(id);
  }
}

/** The menu: "Çoğalt" and "Sil", as `rights` allow. */
export function RowActionsMenu(props: {
  anchor: Anchor;
  row: RowRef;
  rights: RowRights;
  store?: DbStore | null;
  placement?: 'bottom-start' | 'bottom-end';
  onClose(): void;
  onTrashed?(): void;
  onDuplicated?(copy: string): void;
}) {
  const m = useT();
  const ma = m.database.rowActions;
  const { row, rights, store } = props;
  return (
    <Popover anchor={props.anchor} onClose={props.onClose} role="menu" label={ma.more(row.title || m.untitled)} width={220} placement={props.placement}>
      <RowActionItems row={row} rights={rights} store={store} onDone={props.onClose} onTrashed={props.onTrashed} onDuplicated={props.onDuplicated} />
    </Popover>
  );
}

/** The two items, for a menu of its own or another one (the peek's "⋯"). */
export function RowActionItems(props: { row: RowRef; rights: RowRights; store?: DbStore | null; onDone(): void; onTrashed?(): void; onDuplicated?(copy: string): void }) {
  const m = useT();
  const ma = m.database.rowActions;
  const { row, rights, store } = props;
  return (
    <>
      {rights.duplicate && (
        <MenuItem
          icon={<Copy size={16} />}
          label={ma.duplicate}
          onSelect={() => {
            props.onDone();
            void duplicateRow(row.id, store).then((copy) => copy && props.onDuplicated?.(copy));
          }}
        />
      )}
      {rights.trash && (
        <MenuItem
          icon={<Trash2 size={16} />}
          label={ma.delete}
          danger
          onSelect={() => {
            props.onDone();
            void trashRow(row.id, store).then((ok) => ok && props.onTrashed?.());
          }}
        />
      )}
    </>
  );
}

/** A card's or line's "⋯" (shown on hover and focus); its pointer and keys stay its own (no drag, no open). */
export function RowMoreButton(props: { title: string; open: boolean; className?: string; onOpen(anchor: HTMLElement): void }) {
  const m = useT();
  const label = m.database.rowActions.more(props.title || m.untitled);
  const stop = (e: PointerEvent | MouseEvent | KeyboardEvent) => e.stopPropagation();
  return (
    <button
      type="button"
      className={`db-row-more${props.className ? ` ${props.className}` : ''}`}
      data-testid="db-row-more"
      data-row-more=""
      aria-label={label}
      title={label}
      aria-haspopup="menu"
      aria-expanded={props.open}
      onPointerDown={stop}
      onMouseDown={stop}
      onKeyDown={stop}
      onClick={(e) => {
        e.stopPropagation();
        e.preventDefault();
        props.onOpen(e.currentTarget);
      }}
    >
      <Ellipsis size={16} aria-hidden />
    </button>
  );
}

/** The keys that open a context menu from the keyboard: the ContextMenu key and Shift+F10. */
export const isMenuKey = (e: { key: string; shiftKey: boolean; metaKey: boolean; ctrlKey: boolean; altKey: boolean }) =>
  !e.metaKey && !e.ctrlKey && !e.altKey && (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10'));

/**
 * A view's row menu: `open` at an element or a point for a row (nothing when the reader may do
 * neither), `node` the menu to draw, `openFor` the row whose menu is open.
 */
export function useRowActions(store: DbStore, opts: { writable: boolean; canAddRows: boolean }) {
  const [menu, setMenu] = useState<{ anchor: Anchor; row: RowRef } | null>(null);
  const rightsOf = (row: Pick<RowRef, 'level' | 'locked'>) => rowRights(row, opts);
  const open = (anchor: Anchor, row: RowRef): boolean => {
    if (!anyRight(rightsOf(row))) return false;
    setMenu({ anchor, row });
    return true;
  };
  /** A right click on a row, card or event: its menu at the pointer (the browser's own menu when the reader may do nothing). */
  const onContextMenu = (e: MouseEvent, row: RowRef) => {
    if (open({ x: e.clientX, y: e.clientY }, row)) e.preventDefault();
  };
  /** ContextMenu or Shift+F10 on a focused row, card or event: its menu at that element. */
  const onMenuKey = (e: KeyboardEvent<HTMLElement>, row: RowRef): boolean => {
    if (!isMenuKey(e) || !open(e.target as HTMLElement, row)) return false;
    e.preventDefault();
    e.stopPropagation();
    return true;
  };
  const node = menu && (
    <RowActionsMenu anchor={menu.anchor} row={menu.row} rights={rightsOf(menu.row)} store={store} onClose={() => setMenu(null)} />
  );
  return { rightsOf, open, onContextMenu, onMenuKey, node, openFor: menu?.row.id ?? null };
}
