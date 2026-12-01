import { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import type { FullView } from '@ernation/shared';
import { api, type TreePage } from '../api';
import { errorText, messages, useLocale, useT } from '../i18n';
import { toast } from '../ui/toast';
import { closeHistory, useHistoryOpen, usePageState } from '../page/page-state';
import { navigate, useRoute } from '../router';
import { openPage } from '../shell/actions';
import type { CellCtx } from './cells';
import { DatabaseHistory, DatabasePreview, type ShownVersion } from './DatabaseHistory';
import type { DbEdit } from './PropertyMenu';
import { createSchemaEdit } from './schema-edit';
import { usePeople } from './cells/PeopleCell';
import { rememberTitles, useTitles } from './cells/RelationCell';
import { createDbStore, DraftContext, useDbState, viewerZone } from './db-store';
import { liveFor } from './live';
import { Board } from './board/Board';
import { addedId, uniqueName } from './AddProperty';
import { CalendarView } from './calendar/Calendar';
import { ChartView } from './chart/Chart';
import { DatabaseSettings } from './DatabaseSettings';
import { movePeek, openPeek, registerPeekSource } from './peek/peek-nav';
import { FormView } from './form/FormBuilder';
import { List } from './list/List';
import { Table } from './Table';
import { viewProperties } from './views/PropertiesPanel';
import { Toolbar } from './views/Toolbar';
import './database.css';

// A database page's body (Plan 4 Task 10, Plan 5 Task 3): the view tabs and the view bar
// (views/Toolbar.tsx), then the view shown (`?v=<view>` in the address, else the first): its
// properties in the view's order without the hidden ones; a chart view draws its chart (Task 7); a
// form view shows its builder with `edit`, else the form to fill, which anyone who can see the
// database may answer (Task 8); a board and a list draw their own renderers (Task 6); a calendar
// view its calendar (Task 13). Views whose renderer a later task adds (gallery) show as the table
// until then (F22). "Yeni" adds a
// row; live updates from other people come through the store (db-store.ts), one socket per
// database (live.ts). Who may do what (spec §7): rows and values need `edit_content` (each row's
// own level for its values); properties and views need `edit` on an unlocked database; a viewer
// sees the same views read-only (their filter and sort changes stay theirs, Task 4). With `edit`,
// the topbar opens the database's version history (DatabaseHistory.tsx): a chosen version is
// previewed in place of the view.
// Plan 5 Task 9: a row opens as the view says (`open_in`): a peek over the view (`?peek=<row>`,
// peek/Peek.tsx, which moves through this view's rows: the view registers its store while it shows)
// or the full page. The view bar's "⋯" opens the database settings (DatabaseSettings.tsx). A locked
// database (the page's lock, read with the page) shows no view or property controls to anyone.

const CONTENT = new Set(['edit_content', 'edit', 'full']);

/** The cell context of a table or row page: language, zone, people and related titles. */
export function useCellCtx(): CellCtx {
  const m = useT();
  const locale = useLocale();
  const people = usePeople();
  const titles = useTitles();
  const users = useMemo(() => new Map(people.map((p) => [p.id, { name: p.name, email: p.email }])), [people]);
  return { m, locale, tz: viewerZone(), now: Date.now(), users, titles };
}

export function DatabaseView({ page }: { page: TreePage }) {
  const m = useT();
  const ctx = useCellCtx();
  const detail = usePageState(page.id).detail;
  const route = useRoute();
  const routeView = route.name === 'page' && route.pageId === page.id ? (route.view ?? null) : null;
  const store = useMemo(
    () =>
      createDbStore(
        page.id,
        {
          // Related pages' titles come with the rows (P4-R76).
          query: (body) => api.queryDatabase(page.id, body).then((r) => (rememberTitles(Object.entries(r.titles ?? {}).map(([id, title]) => ({ id, title }))), r)),
          database: () => api.database(page.id),
          connect: (onMessage) => liveFor(page.id, onMessage),
          now: Date.now,
        },
        { viewId: routeView },
      ),
    // The view in the address is the first one shown; later changes go through setViewId.
    [page.id],
  );
  useEffect(() => {
    store.start();
    return () => store.stop();
  }, [store]);
  useEffect(() => store.setViewId(routeView), [store, routeView]);
  // A peek over this view moves through its rows.
  useEffect(() => registerPeekSource({ store, mode: () => store.getState().view?.open_in ?? 'side' }), [store]);
  const state = useDbState(store);
  // An address naming a view that is gone (deleted meanwhile) shows the first: the address follows.
  const shownView = state.view?.id ?? null;
  useLayoutEffect(() => {
    if (state.status !== 'ready' || !routeView || !shownView || routeView === shownView) return;
    if (!state.views.some((v) => v.id === routeView)) navigate(`/p/${page.id}?v=${encodeURIComponent(shownView)}`, { replace: true });
  }, [state.status, state.views, routeView, shownView, page.id]);
  const [fresh, setFresh] = useState<string | null>(null);
  const [version, setVersion] = useState<ShownVersion | null>(null);
  const [settings, setSettings] = useState<HTMLElement | null>(null);
  const historyOpen = useHistoryOpen(page.id);
  // The panel belongs to this database: leaving it closes the panel.
  useEffect(() => () => closeHistory(page.id), [page.id]);
  const info = state.info;
  const live = !detail?.trashed_at;
  // The page's lock follows this tab's own lock changes at once (savePage), the database's read otherwise.
  const locked = detail ? detail.locked : !!info?.locked;
  const canEditSchema = !!info && live && (info.level === 'edit' || info.level === 'full') && !locked;
  const schema = info?.schema;
  // One schema writer per database for the page's life: its last save and its queue outlive renders.
  const schemaEdit = useMemo(
    () =>
      createSchemaEdit({
        patch: (ops, ifVersion) => api.patchSchema(page.id, ops, ifVersion).then((r) => ({ schema: r.schema, version: r.schema_version })),
        store: () => {
          const i = store.getState().info;
          return i ? { schema: i.schema, version: i.schema_version } : null;
        },
        refresh: () => store.refresh({ schema: true }),
        seen: () => store.getState().seenVersion,
        read: () => api.database(page.id).then((d) => ({ schema: d.schema, version: d.schema_version })),
        // The store reports a failed read itself (stale notice and toast); a read that came back
        // older than the save says the same.
        behind: () => {
          if (!store.getState().stale) toast(messages().database.stale);
        },
      }),
    [page.id, store],
  );
  const edit = useMemo((): DbEdit | null => {
    if (!canEditSchema || !schema) return null;
    return {
      id: page.id,
      title: page.title,
      schema,
      latest: () => schemaEdit.newest()?.schema ?? schema,
      apply: schemaEdit.apply,
      enqueue: schemaEdit.enqueue,
      countRows: (filter) => api.queryDatabase(page.id, { filter, page_size: 1, properties: [] }).then((q) => q.total),
    };
  }, [canEditSchema, schema, page.id, page.title, schemaEdit]);

  /** "Tarih alanı ekle" (a calendar with no date property, Task 13): a date property through the schema writer (F17), then the view shows by it. */
  const addDateProperty = edit
    ? async () => {
        const before = edit.latest();
        try {
          const schema = await edit.apply((s) => [{ op: 'add', property: { name: uniqueName(s.properties.map((p) => p.name), m.database.calendar.newDateName), type: 'date' } }]);
          const id = addedId(before, schema);
          const v = store.getState().view;
          if (id && v) await store.updateViews([{ op: 'update', id: v.id, patch: { calendar: { ...v.calendar, date_property: id } } }]);
        } catch (e) {
          toast(errorText(e));
        }
      }
    : undefined;
  const patchView = (patch: Partial<FullView>) => {
    const v = store.getState().view;
    if (v) void store.updateViews([{ op: 'update', id: v.id, patch }]).catch((e: unknown) => toast(errorText(e)));
  };

  if (state.status === 'error') {
    return (
      <div className="db-view" data-testid="database-view">
        <p className="db-empty-note">{state.error}</p>
      </div>
    );
  }
  if (!info) return <div className="db-view" data-testid="database-view" aria-busy="true" />;

  const canAddRows = live && CONTENT.has(info.level);
  const historyAllowed = live && (info.level === 'edit' || info.level === 'full');
  const addRow = async (init?: { values?: Record<string, unknown>; group?: string; sub_group?: string }) => {
    const row = await store.addRow(undefined, init);
    if (row) setFresh(row.id);
  };
  /** A row opened ("Aç", Space on its title, a board card or a list line, Task 6): as the view says, a peek over the view (`?peek=`) or the full page. */
  const openRow = (rowId: string) => {
    const v = state.view;
    if (!v || v.open_in === 'full') return openPage(rowId);
    // A peek already open shows the row in place: Back still closes it (review m2).
    if (route.name === 'page' && route.pageId === page.id && route.peek) movePeek(page.id, v.id, rowId);
    else openPeek(page.id, v.id, rowId);
  };
  const { shown: properties } = viewProperties(info.schema.properties, state.view);
  const searching = state.search.trim() !== '';

  return (
    <DraftContext.Provider value={store.beginDraft}>
      <div className="db-view" data-testid="database-view">
        <Toolbar
          store={store}
          state={state}
          canEdit={canEditSchema}
          canAddRows={canAddRows}
          schema={info.schema}
          properties={info.schema.properties}
          place={{ db: page.id }}
          iconPage={page.id}
          newView={info.inline ? { load_limit: 25 } : undefined}
          onSelect={(id) => navigate(`/p/${page.id}?v=${encodeURIComponent(id)}`, { replace: true })}
          onAddRow={() => void addRow()}
          onAddDateProperty={addDateProperty && (() => void addDateProperty())}
          onDatabaseSettings={setSettings}
        />
        {settings && (
          <DatabaseSettings anchor={settings} dbId={page.id} info={info} locked={locked} live={live} edit={edit} onClose={() => setSettings(null)} />
        )}
        {state.stale && (
          <p className="db-stale" role="status" data-testid="db-stale">
            {m.database.stale}
          </p>
        )}
        {version ? (
          <DatabasePreview version={version} />
        ) : state.view?.type === 'chart' ? (
          <ChartView store={store} state={state} schema={info.schema} canEdit={canEditSchema} ctx={ctx} />
        ) : state.view?.type === 'board' ? (
          <Board
            store={store}
            state={state}
            schema={info.schema}
            properties={properties}
            ctx={ctx}
            writable={live}
            canAddRows={canAddRows}
            canEditView={canEditSchema}
            onOpenRow={openRow}
          />
        ) : state.view?.type === 'list' ? (
          <List label={page.title || m.untitled} store={store} state={state} schema={info.schema} properties={properties} ctx={ctx} onOpenRow={openRow} />
        ) : state.view?.type === 'calendar' ? (
          <CalendarView
            key={state.view.id}
            store={store}
            state={state}
            schema={info.schema}
            ctx={ctx}
            canEditView={canEditSchema}
            canAddRows={canAddRows}
            writable={live}
            onOpenRow={openRow}
            onAddDateProperty={addDateProperty && (() => void addDateProperty())}
            onPatch={patchView}
          />
        ) : state.view?.type === 'form' ? (
          live ? (
            <FormView store={store} view={state.view} schema={info.schema} canEdit={canEditSchema} canAddOptions={canAddRows} ctx={ctx} />
          ) : null
        ) : (
          <Table
            label={page.title || m.untitled}
            properties={properties}
            schema={info.schema}
            store={store}
            state={state}
            ctx={ctx}
            writable={live}
            canAddRows={canAddRows}
            edit={edit}
            canEditView={canEditSchema}
            empty={state.status === 'ready' && state.rows.length === 0 && !searching && state.total === 0}
            fresh={fresh}
            onWrite={(rowId, propId, value) => void store.write(rowId, { [propId]: value })}
            onAddRow={(init) => void addRow(init)}
            onOpenRow={openRow}
          />
        )}
        {!version && searching && state.status === 'ready' && state.rows.length === 0 && (
          <p className="db-empty-note db-search-empty" data-testid="db-search-empty">
            {m.database.views.emptySearch}
          </p>
        )}
        {historyOpen && historyAllowed && (
          <DatabaseHistory
            dbId={page.id}
            onPreview={setVersion}
            onRestored={() => void store.refresh({ schema: true })}
            onClose={() => closeHistory(page.id)}
          />
        )}
      </div>
    </DraftContext.Provider>
  );
}
