import type { FullView, PropertyDef, Schema, ViewOp } from '@ernation/shared';
import { Ellipsis, Link, ListChecks, Plus, SlidersHorizontal } from 'lucide-react';
import { useState } from 'react';
import { errorText, useT } from '../../i18n';
import { MenuItem, Popover } from '../../ui/Popover';
import { toast } from '../../ui/toast';
import type { DbState, DbStore } from '../db-store';
import { AddViewMenu } from './AddViewMenu';
import { LayoutMenu } from './LayoutMenu';
import { PropertiesPanel } from './PropertiesPanel';
import { SearchBox } from './SearchBox';
import { copyViewLink, viewLink, ViewMenu } from './ViewMenu';
import { ViewTabs, viewLabel } from './ViewTabs';
import './views.css';

// A database's view bar (Plan 5 Task 3): the view tabs on the left; on the right, in Notion's
// order, the in-view search (from 3 rows, parity "En az 3 sayfada görünür"), "⋯" (Görünüm
// ayarları: Düzen and Özellikler with `edit`, and the view's link for everyone; the only "copy
// link" of a view, F32) and "Yeni". Filter and sort ("Filtre", "Sırala") and the group menu come
// with their menus in Task 4. Every view change is a view operation through the store.

/** In-view search shows from this many rows (parity). */
const SEARCH_FROM = 3;

export function Toolbar(props: {
  store: DbStore;
  state: DbState;
  /** View controls (`edit` on an unlocked database): tabs, menus, properties. */
  canEdit: boolean;
  canAddRows: boolean;
  schema: Schema;
  properties: PropertyDef[];
  /** Where a view's link leads. */
  place: { db: string } | { host: string; block: string };
  /** The page an uploaded view icon is kept under. */
  iconPage: string;
  /** Settings a view added here starts with (inline and linked views load 25 rows). */
  newView?: Partial<FullView>;
  onSelect(id: string): void;
  onAddRow(): void;
}) {
  const m = useT();
  const mv = m.database.views;
  const { store, state, canEdit } = props;
  const view = state.view;
  const [adding, setAdding] = useState<HTMLElement | null>(null);
  const [menu, setMenu] = useState<{ view: FullView; anchor: HTMLElement | { x: number; y: number } } | null>(null);
  const [settings, setSettings] = useState<HTMLElement | null>(null);
  const [panel, setPanel] = useState<{ kind: 'layout' | 'properties'; anchor: HTMLElement } | null>(null);

  /** Sends view operations; a refusal is said in a toast (the views go back). */
  const run = (ops: ViewOp[]) => store.updateViews(ops).catch((e: unknown) => (toast(errorText(e)), null));
  const patch = (p: Partial<FullView>) => view && void run([{ op: 'update', id: view.id, patch: p }]);
  /** Shows the view the ops added (an id the set did not hold before). */
  const runAndShow = async (ops: ViewOp[]) => {
    const before = new Set(state.views.map((v) => v.id));
    const after = await run(ops);
    const made = after?.find((v) => !before.has(v.id));
    if (made) props.onSelect(made.id);
  };
  const link = (id: string) => viewLink(id, props.place);

  return (
    <div className="db-toolbar db-view-bar" data-testid="db-toolbar">
      {state.views.length > 0 && (
        <ViewTabs
          views={state.views}
          active={view?.id ?? null}
          canEdit={canEdit}
          onSelect={props.onSelect}
          onAdd={setAdding}
          onMenu={(v, anchor) => setMenu({ view: v, anchor })}
          onMove={(id, after) => void run([{ op: 'move', id, after }])}
        />
      )}
      <div className="db-tools">
        {(state.total >= SEARCH_FROM || state.search !== '') && <SearchBox value={state.search} count={state.search.trim() && state.search.trim() === state.searchApplied ? state.total : null} onChange={store.setSearch} />}
        {view && (
          <button
            type="button"
            className="icon-button db-tool"
            aria-label={mv.settings}
            title={mv.settings}
            aria-haspopup="menu"
            aria-expanded={!!settings}
            data-testid="db-view-settings"
            onClick={(e) => setSettings(settings ? null : e.currentTarget)}
          >
            <Ellipsis size={16} aria-hidden />
          </button>
        )}
        {props.canAddRows && (
          <button type="button" className="primary-button db-new" data-testid="db-new-row" onClick={props.onAddRow}>
            <Plus size={16} aria-hidden />
            {m.database.addRow}
          </button>
        )}
      </div>
      {settings && view && (
        <Popover anchor={settings} onClose={() => setSettings(null)} role="menu" label={mv.settings} placement="bottom-end" width={260}>
          {canEdit && (
            <>
              <MenuItem
                icon={<SlidersHorizontal size={16} />}
                label={mv.layout}
                hint={mv.types[view.type]}
                onSelect={() => {
                  setPanel({ kind: 'layout', anchor: settings });
                  setSettings(null);
                }}
              />
              <MenuItem
                icon={<ListChecks size={16} />}
                label={mv.properties}
                onSelect={() => {
                  setPanel({ kind: 'properties', anchor: settings });
                  setSettings(null);
                }}
              />
            </>
          )}
          <MenuItem
            icon={<Link size={16} />}
            label={mv.copyLink}
            onSelect={() => {
              setSettings(null);
              void copyViewLink(link(view.id), mv.linkCopied);
            }}
          />
        </Popover>
      )}
      {panel?.kind === 'layout' && view && canEdit && <LayoutMenu anchor={panel.anchor} view={view} schema={props.schema} onClose={() => setPanel(null)} onPatch={patch} />}
      {panel?.kind === 'properties' && view && canEdit && (
        <PropertiesPanel anchor={panel.anchor} view={view} properties={props.properties} onClose={() => setPanel(null)} onPatch={patch} />
      )}
      {adding && canEdit && (
        <AddViewMenu
          anchor={adding}
          onClose={() => setAdding(null)}
          onAdd={(type, name) => {
            setAdding(null);
            void runAndShow([{ op: 'add', view: { ...props.newView, type, name }, after: state.views.at(-1)?.id ?? null }]);
          }}
        />
      )}
      {menu && canEdit && (
        <ViewMenu
          view={menu.view}
          anchor={menu.anchor}
          last={state.views.length <= 1}
          link={link(menu.view.id)}
          pageId={props.iconPage}
          onClose={() => setMenu(null)}
          onRename={(name) => void run([{ op: 'update', id: menu.view.id, patch: { name } }])}
          onIcon={(icon) => void run([{ op: 'update', id: menu.view.id, patch: { icon } }])}
          onDuplicate={() => void runAndShow([{ op: 'duplicate', id: menu.view.id, name: menu.view.name || viewLabel(m, menu.view) }])}
          onDelete={async () => {
            await store.updateViews([{ op: 'delete', id: menu.view.id }]);
            setMenu(null);
          }}
        />
      )}
    </div>
  );
}
