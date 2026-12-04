import { boardGroupProperty, type Filter, type FullView, type PropertyDef, type Schema, type Sort, type ViewOp, type ViewType } from '@ernation/shared';
import { ArrowUpDown, ChevronDown, Database, Download, Ellipsis, Import, Link, ListChecks, ListFilter, Plus, Rows3, SlidersHorizontal } from 'lucide-react';
import { useMemo, useState } from 'react';
import { errorText, useT } from '../../i18n';
import { MenuItem, Popover } from '../../ui/Popover';
import { toast } from '../../ui/toast';
import { formulaTypesOf, type DbState, type DbStore } from '../db-store';
import { addRule, chipsOf, completeFilter, isStaleDraftRefusal, newRule, sameJson } from '../filter-model';
import { NewMenu } from '../templates/NewMenu';
import { AddViewMenu } from './AddViewMenu';
import { FilterChips, type FilterOpen } from './FilterChips';
import { AdvancedFilter, PropertyMenu } from './FilterMenu';
import { ruleEnv, type RuleEnv } from './FilterRule';
import { GroupMenu } from './GroupMenu';
import { LayoutMenu } from './LayoutMenu';
import { PropertiesPanel } from './PropertiesPanel';
import { SearchBox } from './SearchBox';
import { SortMenu } from './SortMenu';
import { copyViewLink, viewLink, ViewMenu } from './ViewMenu';
import { ViewTabs, viewLabel } from './ViewTabs';
import './views.css';

// A database's view bar (Plan 5 Task 3): the view tabs on the left; on the right, in Notion's
// order, "Filtre" and "Sırala" (for everyone: their changes are the reader's draft until "Herkes
// için kaydet", Task 4), the in-view search (from 3 rows, parity "En az 3 sayfada görünür"), "⋯"
// (Görünüm ayarları: Düzen, Özellikler and, for a table, board or list, Grupla, with `edit`; the
// view's link for everyone, the only "copy link" of a view, F32) and "Yeni". Under the bar, the
// quick filter chips (FilterChips.tsx). Every view change is a view operation through the store;
// group changes are saved at once, never drafts. "Yeni" is a split button (Plan 6 Task 8): its main
// part makes a row from the view's default template, its arrow opens the templates (NewMenu.tsx).

/** Views the group menu serves here (a chart's axes use it in its own settings, Task 7). */
const GROUPED_TYPES = new Set(['table', 'board', 'list']);

/** A form view asks for a new row: no filter, sort, search, properties or "Yeni" (Task 8). */
const isForm = (view: FullView | null) => view?.type === 'form';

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
  /** "Yeni": a row from the view's default template; with `template`, from that one ('none': an empty row; Plan 6 Task 8). */
  onAddRow(template?: string | 'none'): void;
  /** `edit` on the database: its templates are made and changed from the "Yeni ▾" menu. */
  canEditTemplates?: boolean;
  /** A view's default template was set: the view set is read again. */
  onViewsChanged?(): void;
  /** A calendar's "Tarih alanı ekle" in the Layout menu (Task 13; `edit`). */
  onAddDateProperty?: () => void;
  /** "Veritabanı ayarları" (Plan 5 Task 9): the database's own settings, opened at this anchor. */
  onDatabaseSettings?(anchor: HTMLElement): void;
  /**
   * A Board on a database with nothing to group by (Plan 6 Task 13): makes the "Durum" status it
   * groups by (AddProperty `ensureBoardGroup`) and gives its id. Only with the right to change the
   * schema; without it the board says it is not grouped.
   */
  onBoardGroup?(): Promise<string | null>;
  /** "Dışa aktar" (Plan 6 Task 9): the export window for this view; absent when the reader may not export. */
  onExport?(): void;
  /** "CSV ile birleştir" (Plan 6 Task 10, `edit_content`): a CSV's rows added to this database. */
  onMergeCsv?(): void;
}) {
  const m = useT();
  const mv = m.database.views;
  const { store, state, canEdit } = props;
  const view = state.view;
  const [adding, setAdding] = useState<HTMLElement | null>(null);
  const [menu, setMenu] = useState<{ view: FullView; anchor: HTMLElement | { x: number; y: number } } | null>(null);
  const [settings, setSettings] = useState<HTMLElement | null>(null);
  const [panel, setPanel] = useState<{ kind: 'layout' | 'properties' | 'group'; anchor: HTMLElement } | null>(null);
  const [filterOpen, setFilterOpen] = useState<FilterOpen | null>(null);
  const [newMenu, setNewMenu] = useState<HTMLElement | null>(null);
  // The filter and sorts shown: the reader's draft, else the saved view's.
  const filter: Filter | null = state.draft ? state.draft.filter : (view?.filter ?? null);
  const sorts: Sort[] = state.draft ? state.draft.sorts : (view?.sorts ?? []);
  // Formula rules by the formulas' result types as the server types them (review I1).
  const types = formulaTypesOf(store.dbId, props.schema);
  const env = useMemo((): RuleEnv => ruleEnv(store.dbId, props.schema, state.people), [store.dbId, props.schema, state.people]);
  const setFilter = (f: Filter | null) => store.setDraft({ filter: f, sorts });
  const setSorts = (s: Sort[]) => store.setDraft({ filter, sorts: s });
  /** A new rule on `p`: its chip's popover opens (an advanced filter's editor, when the filter is one). */
  const addFilterRule = (p: PropertyDef, anchor: HTMLElement) => {
    const next = addRule(filter, [], newRule(p, env.types.get(p.id)));
    setFilter(next);
    const chips = chipsOf(next);
    setFilterOpen(Array.isArray(chips) ? { kind: 'rule', index: chips.length - 1 } : { kind: 'advanced', anchor });
  };
  // The draft bar shows for a change a save would keep: a rule still missing its value is no change (review M10).
  const changed =
    !!state.draft && !!view && (!sameJson(completeFilter(props.schema, filter, types), completeFilter(props.schema, view.filter, types)) || !sameJson(sorts, view.sorts));
  // The advanced editor hangs from the chip row: the row stays while it is open (review M9).
  const showChips = !!view && (filter !== null || sorts.length > 0 || state.draft !== null || filterOpen?.kind === 'advanced');

  /** Sends view operations; a refusal is said in a toast (the views go back). */
  const run = (ops: ViewOp[]) => store.updateViews(ops).catch((e: unknown) => (toast(errorText(e)), null));
  const patch = (p: Partial<FullView>) => view && void run([{ op: 'update', id: view.id, patch: p }]);
  /** Shows the view the ops added (an id the set did not hold before). */
  const runAndShow = async (ops: ViewOp[]) => {
    const before = new Set(state.views.map((v) => v.id));
    const after = await run(ops);
    const made = after?.find((v) => !before.has(v.id));
    if (made) props.onSelect(made.id);
    return !!made;
  };
  const link = (id: string) => viewLink(id, props.place);
  /** A board needs a property to group by: on a database without one, Notion adds a Status first. */
  /** The board's group property, and whether it was just made for it (its name, for a notice when the board then fails). */
  const boardGroup = async (): Promise<{ patch: Partial<FullView>; made: string | null }> => {
    if (boardGroupProperty(props.schema) || !props.onBoardGroup) return { patch: {}, made: null };
    try {
      const id = await props.onBoardGroup();
      return id ? { patch: { group_by: { property: id } }, made: id } : { patch: {}, made: null };
    } catch (e) {
      toast(errorText(e));
      return { patch: {}, made: null };
    }
  };
  /** Says so when a status made for a board stays without it (the board could not be added). */
  const madeAlone = (id: string | null) => {
    const name = id ? store.getState().info?.schema.properties.find((p) => p.id === id)?.name : null;
    if (name) toast(m.database.boardView.statusKept(name));
  };
  const addView = async (type: ViewType, name: string) => {
    const group = type === 'board' ? await boardGroup() : { patch: {}, made: null };
    const added = await runAndShow([{ op: 'add', view: { ...props.newView, type, name, ...group.patch }, after: state.views.at(-1)?.id ?? null }]);
    if (!added) madeAlone(group.made);
  };
  /** A layout change to Board on a view grouped by nothing groups it as a new board would be. */
  const patchLayout = async (p: Partial<FullView>) => {
    if (!view) return;
    if (!(p.type === 'board' && !p.group_by && !view.group_by)) return patch(p);
    const group = await boardGroup();
    if (!(await run([{ op: 'update', id: view.id, patch: { ...p, ...group.patch } }]))) madeAlone(group.made);
  };

  return (
    <>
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
        {view && !isForm(view) && (
          <>
            <button
              type="button"
              className={`icon-button db-tool${filter ? ' active' : ''}`}
              aria-label={mv.filter}
              title={mv.filter}
              aria-haspopup="menu"
              aria-expanded={filterOpen?.kind === 'add' || filterOpen?.kind === 'advanced'}
              data-testid="db-filter-button"
              onClick={(e) => setFilterOpen(filterOpen?.kind === 'add' ? null : { kind: 'add', anchor: e.currentTarget })}
            >
              <ListFilter size={16} aria-hidden />
            </button>
            <button
              type="button"
              className={`icon-button db-tool${sorts.length ? ' active' : ''}`}
              aria-label={mv.sort}
              title={mv.sort}
              aria-haspopup="dialog"
              aria-expanded={filterOpen?.kind === 'sort'}
              data-testid="db-sort-button"
              onClick={(e) => setFilterOpen(filterOpen?.kind === 'sort' ? null : { kind: 'sort', anchor: e.currentTarget })}
            >
              <ArrowUpDown size={16} aria-hidden />
            </button>
          </>
        )}
        {!isForm(view) && (state.total >= SEARCH_FROM || state.search !== '') && <SearchBox value={state.search} count={state.search.trim() && state.search.trim() === state.searchApplied ? state.total : null} onChange={store.setSearch} />}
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
        {props.canAddRows && !isForm(view) && (
          <div className="db-new-split">
            <button type="button" className="primary-button db-new" data-testid="db-new-row" onClick={() => props.onAddRow()}>
              <Plus size={16} aria-hidden />
              {m.database.addRow}
            </button>
            <button
              type="button"
              className="primary-button db-new-more"
              aria-label={m.templates.more}
              title={m.templates.more}
              aria-haspopup="menu"
              aria-expanded={!!newMenu}
              data-testid="db-new-more"
              onClick={(e) => setNewMenu(newMenu ? null : e.currentTarget)}
            >
              <ChevronDown size={16} aria-hidden />
            </button>
          </div>
        )}
        {newMenu && (
          <NewMenu
            anchor={newMenu}
            dbId={store.dbId}
            view={view}
            canEdit={!!props.canEditTemplates}
            onUse={(t) => props.onAddRow(t)}
            onViewsChanged={() => props.onViewsChanged?.()}
            onClose={() => setNewMenu(null)}
          />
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
              {!isForm(view) && (
                <MenuItem
                  icon={<ListChecks size={16} />}
                  label={mv.properties}
                  onSelect={() => {
                    setPanel({ kind: 'properties', anchor: settings });
                    setSettings(null);
                  }}
                />
              )}
              {GROUPED_TYPES.has(view.type) && (
                <MenuItem
                  icon={<Rows3 size={16} />}
                  label={m.database.groups.group}
                  hint={(view.group_by && props.schema.properties.find((p) => p.id === view.group_by!.property)?.name) || undefined}
                  onSelect={() => {
                    setPanel({ kind: 'group', anchor: settings });
                    setSettings(null);
                  }}
                />
              )}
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
          {props.onExport && (
            <MenuItem
              icon={<Download size={16} />}
              label={m.exportDialog.title}
              onSelect={() => {
                setSettings(null);
                props.onExport!();
              }}
            />
          )}
          {props.onMergeCsv && (
            <MenuItem
              icon={<Import size={16} />}
              label={m.importer.merge}
              onSelect={() => {
                setSettings(null);
                props.onMergeCsv!();
              }}
            />
          )}
          {props.onDatabaseSettings && (
            <MenuItem
              icon={<Database size={16} />}
              label={m.database.settings.title}
              onSelect={() => {
                props.onDatabaseSettings!(settings);
                setSettings(null);
              }}
            />
          )}
        </Popover>
      )}
      {panel?.kind === 'layout' && view && canEdit && (
        <LayoutMenu anchor={panel.anchor} view={view} schema={props.schema} types={types} onClose={() => setPanel(null)} onPatch={(p) => void patchLayout(p)} onAddDateProperty={props.onAddDateProperty} />
      )}
      {panel?.kind === 'group' && view && canEdit && (
        <GroupMenu anchor={panel.anchor} view={view} schema={props.schema} types={types} groups={state.groups} names={state.people} onClose={() => setPanel(null)} onPatch={patch} />
      )}
      {panel?.kind === 'properties' && view && canEdit && (
        <PropertiesPanel anchor={panel.anchor} view={view} properties={props.properties} onClose={() => setPanel(null)} onPatch={patch} />
      )}
      {adding && canEdit && (
        <AddViewMenu
          anchor={adding}
          onClose={() => setAdding(null)}
          onAdd={(type, name) => {
            setAdding(null);
            void addView(type, name);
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
      {filterOpen?.kind === 'add' && view && (
        <PropertyMenu
          anchor={filterOpen.anchor}
          label={m.database.filters.add}
          properties={props.schema.properties}
          onPick={(p) => addFilterRule(p, filterOpen.anchor)}
          onAdvanced={() => {
            const first = props.schema.properties[0];
            if (filter === null && first) setFilter(addRule(null, [], newRule(first, env.types.get(first.id))));
            setFilterOpen({ kind: 'advanced', anchor: filterOpen.anchor });
          }}
          onClose={() => setFilterOpen(null)}
        />
      )}
      {filterOpen?.kind === 'advanced' && view && <AdvancedFilter anchor={filterOpen.anchor} env={env} filter={filter} onChange={setFilter} onClose={() => setFilterOpen(null)} />}
      {filterOpen?.kind === 'sort' && view && <SortMenu anchor={filterOpen.anchor} schema={props.schema} types={types} sorts={sorts} onChange={setSorts} onClose={() => setFilterOpen(null)} />}
    </div>
    {showChips && (
      <FilterChips
        env={env}
        filter={filter}
        sorts={sorts}
        draft={state.draft !== null}
        changed={changed}
        canEdit={canEdit}
        open={filterOpen}
        setOpen={setFilterOpen}
        onFilter={setFilter}
        onReset={() => {
          setFilterOpen(null);
          store.resetDraft();
        }}
        onSave={() => {
          setFilterOpen(null);
          const draft = state.draft;
          store.saveDraft().catch((e: unknown) => {
            // A draft read before the view changed: say so, and offer to start again from the view as it is now (review N3).
            if (!isStaleDraftRefusal(e, draft)) return toast(errorText(e));
            toast(m.database.drafts.stale, {
              label: m.database.drafts.reset,
              run: () => {
                store.resetDraft();
                void store.refresh({ schema: true });
              },
            });
          });
        }}
      />
    )}
    </>
  );
}
