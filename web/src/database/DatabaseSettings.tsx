import type { PropertyDef, Schema } from '@ernation/shared';
import { Copy, ExternalLink, FileText, GripVertical, History, LayoutTemplate, ListTree, Lock, LockOpen, SlidersHorizontal, Table2, Trash2 } from 'lucide-react';
import { useLayoutEffect, useRef, useState, type DragEvent, type KeyboardEvent } from 'react';
import { api, type DatabaseInfo } from '../api';
import { refreshTree } from '../shell/tree-store';
import { currentPlatform } from '../editor/shortcuts';
import { errorText, useT } from '../i18n';
import { openHistory, savePage } from '../page/page-state';
import { duplicatePage, openPage, trashPage } from '../shell/actions';
import { MenuDivider, MenuItem, Popover, type Anchor } from '../ui/Popover';
import { toast } from '../ui/toast';
import { PropertyMenu, type DbEdit } from './PropertyMenu';
import { RowLayoutEditor } from './RowLayoutEditor';
import { PropertyName } from './Table';
import { reorder } from './views/PropertiesPanel';
import { reorderKeys, reorderStep } from './views/ViewTabs';

// "⋯ › Veritabanı ayarları" (Plan 5 Task 9, parity "Veritabanı ayar menüsü"): the database's own
// settings, beside the view's. "Alanları düzenle" lists the properties in schema order (a drag, or
// ⌘⇧↑/↓ on a handle, is a schema `move`; a click opens Plan 4's property menu), "Alt öğeler" turns
// sub-items on or off (`sub_items`), "Sayfa düzeni" edits the row page layout (RowLayoutEditor);
// these need `edit` on an unlocked database, and every schema write goes through the page's
// createSchemaEdit (`if_schema_version`, rebuilt on schema_conflict; F17). "Veritabanını kilitle"
// / "Veritabanı kilidini aç" needs full access; "Çoğalt" and "Sürüm geçmişi" `edit`; "Çöp kutusuna
// taşı" full access. Items the reader may not use are disabled, never hidden. No "Bağlantıyı
// kopyala": the view's "⋯" has it (F32). On a linked view the menu only names its source.
// Plan 5 Task 10: a database under a page adds "Tam sayfaya çevir" (inline) or "Satır içine çevir"
// (a page of its own), `edit` on an unlocked database; never on a linked view.

const EDIT = new Set(['edit', 'full']);

export function DatabaseSettings(props: {
  anchor: Anchor;
  dbId: string;
  info: DatabaseInfo;
  locked: boolean;
  /** The database is live (not in the trash). */
  live: boolean;
  /** Schema writes (`edit` on an unlocked, live database), else null. */
  edit: DbEdit | null;
  /** A linked view's source database: the menu opens it and offers nothing else. */
  source?: { id: string; title: string };
  /**
   * A database whose parent is a page (Plan 5 Task 10): "Tam sayfaya çevir" when it is inline,
   * "Satır içine çevir" when it is a page of its own (POST /api/databases/:id/placement).
   */
  placement?: { inline: boolean };
  onClose(): void;
}) {
  const m = useT();
  const ms = m.database.settings;
  const { info, edit, live } = props;
  const [panel, setPanel] = useState<'menu' | 'fields' | 'layout'>('menu');
  const level = info.level;
  const canEdit = live && EDIT.has(level);
  const full = live && level === 'full';
  const close = props.onClose;
  const run = (fn: () => unknown) => {
    close();
    void Promise.resolve(fn()).catch((e: unknown) => toast(errorText(e)));
  };

  if (panel === 'layout' && edit) {
    return <RowLayoutEditor dbId={props.dbId} schema={edit.schema} layout={info.layout} onClose={close} />;
  }
  if (panel === 'fields' && edit) return <FieldsPanel anchor={props.anchor} edit={edit} onClose={close} />;

  return (
    <Popover anchor={props.anchor} onClose={close} role="menu" label={ms.title} placement="bottom-end" width={260} className="db-settings-menu">
      {props.source ? (
        <MenuItem icon={<ExternalLink size={16} />} label={ms.source(props.source.title || m.untitled)} onSelect={() => (close(), openPage(props.source!.id))} />
      ) : (
        <>
          <MenuItem icon={<SlidersHorizontal size={16} />} label={ms.fields} disabled={!edit} onSelect={() => setPanel('fields')} />
          <MenuItem
            kind="checkbox"
            icon={<ListTree size={16} />}
            label={ms.subItems}
            checked={!!info.schema.sub_items}
            disabled={!edit}
            onSelect={() => edit && run(() => edit.apply((s: Schema) => [{ op: 'sub_items', on: !s.sub_items }]))}
          />
          <MenuItem icon={<LayoutTemplate size={16} />} label={ms.layout} disabled={!edit} onSelect={() => setPanel('layout')} />
          <MenuDivider />
          <MenuItem
            icon={props.locked ? <LockOpen size={16} /> : <Lock size={16} />}
            label={props.locked ? ms.unlock : ms.lock}
            disabled={!full}
            onSelect={() => run(() => savePage(props.dbId, { locked: !props.locked }))}
          />
          {props.placement && (
            <MenuItem
              icon={props.placement.inline ? <FileText size={16} /> : <Table2 size={16} />}
              label={props.placement.inline ? m.editor.blockMenu.turnIntoPage : m.editor.blockMenu.turnIntoInline}
              disabled={!canEdit || props.locked}
              onSelect={() => run(() => api.placeDatabase(props.dbId, !props.placement!.inline).then(() => refreshTree()))}
            />
          )}
          <MenuItem icon={<Copy size={16} />} label={ms.duplicate} disabled={!canEdit} onSelect={() => run(() => duplicatePage(props.dbId, { open: true }))} />
          <MenuItem icon={<History size={16} />} label={ms.history} disabled={!canEdit} onSelect={() => run(() => openHistory(props.dbId))} />
          <MenuDivider />
          <MenuItem icon={<Trash2 size={16} />} label={ms.trash} danger disabled={!full} onSelect={() => run(() => trashPage(props.dbId))} />
        </>
      )}
    </Popover>
  );
}

const DRAG_TYPE = 'application/x-ernation-schema-property';

/** The `move` that puts `dragged` before or after `target` in `schema`'s order (null: no change). */
export function moveOp(schema: Schema, dragged: string, target: string, side: 'before' | 'after') {
  const ids = schema.properties.map((p) => p.id);
  if (!ids.includes(dragged) || !ids.includes(target)) return null;
  const next = reorder(ids, dragged, target, side);
  if (next.join() === ids.join()) return null;
  const at = next.indexOf(dragged);
  return [{ op: 'move' as const, id: dragged, after: at > 0 ? next[at - 1]! : null }];
}

/** "Alanları düzenle": the properties in schema order; drag or ⌘⇧↑/↓ moves one, a click opens its menu. */
function FieldsPanel({ anchor, edit, onClose }: { anchor: Anchor; edit: DbEdit; onClose(): void }) {
  const m = useT();
  const ms = m.database.settings;
  const properties = edit.schema.properties;
  const dragged = useRef<string | null>(null);
  const [drop, setDrop] = useState<{ id: string; side: 'before' | 'after' } | null>(null);
  const [menu, setMenu] = useState<{ prop: PropertyDef; anchor: HTMLElement } | null>(null);
  const list = useRef<HTMLUListElement>(null);
  /** A property the keyboard just moved, and the order before: once the new order is drawn, focus follows its handle. */
  const refocus = useRef<{ id: string; before: string } | null>(null);
  const order = properties.map((p) => p.id).join();
  useLayoutEffect(() => {
    const r = refocus.current;
    if (!r || r.before === order) return;
    refocus.current = null;
    list.current?.querySelector<HTMLElement>(`[data-property="${CSS.escape(r.id)}"] [data-testid="db-fields-handle"]`)?.focus();
  }, [order]);

  /** Sends the move (rebuilt on the schema the server holds when another edit came first, F17). */
  const move = (id: string, target: string, side: 'before' | 'after') => {
    void edit.apply((s) => moveOp(s, id, target, side)).catch((e: unknown) => toast(errorText(e)));
  };
  const onHandleKey = (e: KeyboardEvent<HTMLElement>, id: string) => {
    const step = reorderStep(e, currentPlatform(), 'ArrowUp', 'ArrowDown');
    if (step === 0) return;
    e.preventDefault();
    const i = properties.findIndex((p) => p.id === id);
    const other = properties[i + step];
    if (!other) return;
    refocus.current = { id, before: order };
    move(id, other.id, step < 0 ? 'before' : 'after');
  };
  const sideOf = (e: DragEvent<HTMLElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return e.clientY < r.top + r.height / 2 ? 'before' : 'after';
  };

  return (
    <>
      <Popover anchor={anchor} onClose={() => !menu && onClose()} label={ms.fields} placement="bottom-end" width={290} className="db-popover db-fields-panel">
        <div className="db-props-head">
          <span className="db-menu-title">{ms.fields}</span>
        </div>
        <ul ref={list} className="db-props-list" aria-label={ms.fields} data-testid="db-fields">
          {properties.map((p) => (
            <li
              key={p.id}
              className={`db-props-row${drop?.id === p.id ? ` drop-${drop.side}` : ''}`}
              data-testid="db-fields-row"
              data-property={p.id}
              onDragOver={(e) => {
                if (!dragged.current || !e.dataTransfer.types.includes(DRAG_TYPE)) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                const side = sideOf(e);
                if (drop?.id !== p.id || drop.side !== side) setDrop({ id: p.id, side });
              }}
              onDragLeave={() => setDrop((d) => (d?.id === p.id ? null : d))}
              onDrop={(e) => {
                e.preventDefault();
                const from = dragged.current;
                const side = sideOf(e);
                dragged.current = null;
                setDrop(null);
                if (from && from !== p.id) move(from, p.id, side);
              }}
            >
              <button
                type="button"
                className="db-props-handle"
                draggable
                aria-label={ms.moveField(p.name)}
                aria-keyshortcuts={reorderKeys(currentPlatform(), 'ArrowUp', 'ArrowDown')}
                title={ms.moveField(p.name)}
                data-testid="db-fields-handle"
                onKeyDown={(e) => onHandleKey(e, p.id)}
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
              <button type="button" className="db-fields-name" aria-haspopup="dialog" onClick={(e) => setMenu({ prop: p, anchor: e.currentTarget })}>
                <PropertyName prop={p} />
              </button>
            </li>
          ))}
        </ul>
      </Popover>
      {menu && (
        <PropertyMenu
          key={menu.prop.id}
          anchor={menu.anchor}
          prop={properties.find((p) => p.id === menu.prop.id) ?? menu.prop}
          db={edit}
          onClose={() => setMenu(null)}
        />
      )}
    </>
  );
}
