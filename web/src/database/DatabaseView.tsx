import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { EMBEDDED_LOAD_LIMIT, type FullView } from '@ernation/shared';
import { api, ApiError, type DatabaseInfo, type LinkedViews } from '../api';
import { errorText, messages, useLocale, useT } from '../i18n';
import { toast } from '../ui/toast';
import { startTypeAhead } from '../ui/type-ahead';
import { closeHistory, useHistoryOpen, usePageState } from '../page/page-state';
import { navigate, useRoute } from '../router';
import { openPage } from '../shell/actions';
import { treeModel } from '../shell/tree-store';
import type { CellCtx } from './cells';
import { DatabaseHistory, DatabasePreview, type ShownVersion } from './DatabaseHistory';
import type { DbEdit } from './PropertyMenu';
import { createSchemaEdit } from './schema-edit';
import { usePeople } from './cells/PeopleCell';
import { rememberTitles, useTitles } from './cells/RelationCell';
import { createDbStore, DraftContext, useDbState, viewerZone } from './db-store';
import { liveFor } from './live';
import { Board } from './board/Board';
import { addedId, ensureBoardGroup, uniqueName } from './AddProperty';
import { CalendarView } from './calendar/Calendar';
import { ChartView } from './chart/Chart';
import { DatabaseSettings } from './DatabaseSettings';
import { movePeek, openPeek, registerPeekSource, setPeekOpener, type PeekSource } from './peek/peek-nav';
import { FormView } from './form/FormBuilder';
import { List } from './list/List';
import { Gallery } from './gallery/Gallery';
import { Table } from './Table';
import { viewProperties } from './views/PropertiesPanel';
import { Toolbar } from './views/Toolbar';
import { openImport } from '../io/import-ui';
import { viewLabel } from './views/ViewTabs';
import { ExportDialog } from '../io/ExportDialog';
import { currentUser } from '../me';
import './database.css';
import { DatabaseDescription } from './DatabaseDescription';

// A database page's body (Plan 4 Task 10, Plan 5 Task 3): the view tabs and the view bar
// (views/Toolbar.tsx), then the view shown (`?v=<view>` in the address, else the first): its
// properties in the view's order without the hidden ones; a chart view draws its chart (Task 7); a
// form view shows its builder with `edit`, else the form to fill, which anyone who can see the
// database may answer (Task 8); a board and a list draw their own renderers (Task 6); a calendar
// view its calendar (Task 13); a gallery its cards (Task 12). Views whose renderer a later task adds show as the table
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
// Plan 5 Task 10: the same view in a page's body (a database block, `embedded`): see below.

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

/** Where a database block shows the database (Plan 5 Task 10): its page, its block, and whether this reader may edit that page. */
export type BlockPlace = { host: string; block: string; canEdit: boolean };
/** What a database block's view read found: the database, and a linked block's link. */
export type SourceSeen = { info: DatabaseInfo; link: LinkedViews | null };

/** Rows a database block's view loads when the view sets none (Notion's inline default is small; the server gives a block's first view the same, P5-R83). */
export { EMBEDDED_LOAD_LIMIT };

/**
 * A database's views and rows. On its own page (`db` only) the view shown follows the address
 * (`?v=`) and the topbar's history panel opens here. In a page's body (`embedded`, a database
 * block, Plan 5 Task 10, F13) it reads its own info (`?host=` says whether it is that page's
 * child), keeps the view shown to itself and loads EMBEDDED_LOAD_LIMIT rows a page; `onSource`
 * hears what the read found (or why it failed) and `override` shows instead of the view (the
 * block's "convert to linked view" prompt, a pasted link being copied). With `link`, the views are
 * that linked view block's own set (changed with `edit` on the block's page, `block.canEdit`; F25:
 * and `view` on the database); `readOnlyViews` changes neither views nor properties. A database
 * the reader cannot see shows only "Erişiminiz olmayan bir veritabanı" (no title, id or count); a
 * trashed one only "Bu veritabanı çöp kutusunda".
 */
export function DatabaseView({
  db,
  link,
  embedded = false,
  block,
  readOnlyViews = false,
  onSource,
  override = null,
  initialView = null,
  onView,
}: {
  db: string;
  link?: string;
  embedded?: boolean;
  block?: BlockPlace;
  readOnlyViews?: boolean;
  onSource?: (seen: SourceSeen | null, failure: unknown) => void;
  override?: ReactNode;
  /** Embedded: the view shown first (the block's last pick), and where a pick is kept (review M9). */
  initialView?: string | null;
  onView?: (viewId: string) => void;
}) {
  const m = useT();
  const ctx = useCellCtx();
  const detail = usePageState(embedded ? null : db).detail;
  const route = useRoute();
  const [localView, setLocalView] = useState<string | null>(initialView);
  const routeView = embedded ? localView : route.name === 'page' && route.pageId === db ? (route.view ?? null) : null;
  // What the source read answered (the block's gate) and why it failed (a 404 shows as no access).
  const [seen, setSeen] = useState<SourceSeen | null>(null);
  const [failure, setFailure] = useState<unknown>(null);
  const store = useMemo(
    () => {
      const note = <T,>(p: Promise<T>, pick: (v: T) => SourceSeen): Promise<T> =>
        p.then(
          (v) => (setSeen(pick(v)), setFailure(null), v),
          (e: unknown) => {
            setFailure(e);
            throw e;
          },
        );
      return createDbStore(
        db,
        {
          // Related pages' titles come with the rows (P4-R76).
          query: (body) => api.queryDatabase(db, body).then((r) => (rememberTitles(Object.entries(r.titles ?? {}).map(([id, title]) => ({ id, title }))), r)),
          database: () => note(api.database(db, embedded && block ? { host: block.host } : {}), (info) => ({ info, link: null })),
          linked: (id, database) => note(api.linkedViews.get(id, database), (r) => ({ info: r.database, link: r.link })),
          connect: (onMessage) => liveFor(db, onMessage),
          now: Date.now,
        },
        { viewId: routeView, ...(link ? { link } : {}), ...(embedded ? { limit: EMBEDDED_LOAD_LIMIT } : {}) },
      );
    },
    // The view in the address is the first one shown; later changes go through setViewId.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [db, link, embedded],
  );
  useEffect(() => {
    store.start();
    return () => store.stop();
  }, [store]);
  useEffect(() => store.setViewId(routeView), [store, routeView]);
  useEffect(() => {
    if (seen || failure) onSource?.(seen, failure);
    // The block's callback changes every render; what it hears is what changed here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seen, failure]);
  // A peek over this view moves through its rows (an embedded one too: its rows open as a peek over
  // the page, M9). Each view registers its own source, and a row opened here names it (N3).
  const viewRoot = useRef<HTMLDivElement>(null);
  const peekSource = useMemo((): PeekSource => ({ store, mode: () => store.getState().view?.open_in ?? 'side', root: () => viewRoot.current }), [store]);
  useEffect(() => registerPeekSource(peekSource), [peekSource]);
  const state = useDbState(store);
  // People cells name the people the reader may not list (placeholders of the Notion import, people
  // who left) from the answer's `people`; the pickers keep `ctx.users` (the listable set) only.
  const viewCtx = useMemo((): CellCtx => ({ ...ctx, names: state.people }), [ctx, state.people]);
  // An address naming a view that is gone (deleted meanwhile) shows the first: the address follows.
  const shownView = state.view?.id ?? null;
  useLayoutEffect(() => {
    if (embedded || state.status !== 'ready' || !routeView || !shownView || routeView === shownView) return;
    if (!state.views.some((v) => v.id === routeView)) navigate(`/p/${db}?v=${encodeURIComponent(shownView)}`, { replace: true });
  }, [embedded, state.status, state.views, routeView, shownView, db]);
  const [fresh, setFresh] = useState<string | null>(null);
  const [version, setVersion] = useState<ShownVersion | null>(null);
  const [settings, setSettings] = useState<HTMLElement | null>(null);
  // "⋯ › Dışa aktar" (Plan 6 Task 9): `view` on the database; a guest only with full access.
  const [exporting, setExporting] = useState(false);
  const historyOpen = useHistoryOpen(db);
  // The panel belongs to this database's page: leaving it closes the panel.
  useEffect(() => (embedded ? undefined : () => closeHistory(db)), [db, embedded]);
  const info = state.info;
  const live = !detail?.trashed_at && !info?.trashed;
  // The page's lock follows this tab's own lock changes at once (savePage), the database's read otherwise.
  const locked = detail ? detail.locked : !!info?.locked;
  const canEditSchema = !readOnlyViews && !!info && live && (info.level === 'edit' || info.level === 'full') && !locked;
  // A linked block's views are its own: `edit` on the block's page changes them (F25).
  const canEditViews = readOnlyViews ? false : link ? !!info && live && !!block?.canEdit : canEditSchema;
  const schema = info?.schema;
  const title = info?.title ?? '';
  // One schema writer per database for the page's life: its last save and its queue outlive renders.
  const schemaEdit = useMemo(
    () =>
      createSchemaEdit({
        patch: (ops, ifVersion) => api.patchSchema(db, ops, ifVersion).then((r) => ({ schema: r.schema, version: r.schema_version })),
        store: () => {
          const i = store.getState().info;
          return i ? { schema: i.schema, version: i.schema_version } : null;
        },
        refresh: () => store.refresh({ schema: true }),
        seen: () => store.getState().seenVersion,
        read: () => api.database(db).then((d) => ({ schema: d.schema, version: d.schema_version })),
        // The store reports a failed read itself (stale notice and toast); a read that came back
        // older than the save says the same.
        behind: () => {
          if (!store.getState().stale) toast(messages().database.stale);
        },
      }),
    [db, store],
  );
  const edit = useMemo((): DbEdit | null => {
    if (!canEditSchema || !schema) return null;
    return {
      id: db,
      title,
      schema,
      level: info?.level ?? 'none',
      latest: () => schemaEdit.newest()?.schema ?? schema,
      apply: schemaEdit.apply,
      enqueue: schemaEdit.enqueue,
      countRows: (filter) => api.queryDatabase(db, { filter, page_size: 1, properties: [] }).then((q) => q.total),
    };
  }, [canEditSchema, schema, db, title, schemaEdit, info?.level]);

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

  // In a page's body: a database the reader cannot see (or that is gone) looks the same as one
  // that never existed: one line, nothing of it (Review Focus 4).
  if (embedded && state.status === 'error' && override) return <div className="db-view db-embedded" data-testid="database-view">{override}</div>;
  if (embedded && state.status === 'error') {
    const hidden = failure instanceof ApiError && (failure.status === 404 || failure.status === 403);
    return (
      <div className="db-view db-embedded" data-testid="database-view">
        <p className="db-embed-note" data-testid={hidden ? 'db-no-access' : 'db-embed-error'}>
          {hidden ? m.database.inline.noAccess : state.error}
        </p>
      </div>
    );
  }
  if (embedded && info?.trashed) {
    return (
      <div className="db-view db-embedded" data-testid="database-view">
        <p className="db-embed-note" data-testid="db-trashed">
          {m.database.inline.trashed}
        </p>
      </div>
    );
  }
  if (embedded && override) return <div className="db-view db-embedded" data-testid="database-view">{override}</div>;
  if (state.status === 'error') {
    return (
      <div className="db-view" data-testid="database-view">
        <p className="db-empty-note">{state.error}</p>
      </div>
    );
  }
  if (!info) return <div className={`db-view${embedded ? ' db-embedded' : ''}`} data-testid="database-view" aria-busy="true" />;

  const canAddRows = live && CONTENT.has(info.level);
  const historyAllowed = !embedded && live && (info.level === 'edit' || info.level === 'full');
  const addRow = async (init?: { values?: Record<string, unknown>; group?: string; sub_group?: string; template?: string | 'none' }) => {
    // A table's new row opens its title cell. Keys typed while the row is being made go there, as in
    // Notion, never to what still has the focus: in a page's body that is the page's editor, so
    // they would land in the page around the database (Plan 6 Task 13, ui/type-ahead.ts).
    // The text goes to this row's title (a second "Yeni" meanwhile owns it for its own row).
    let made: string | null = null;
    const typed =
      state.view?.type === 'table'
        ? startTypeAhead({
            target: (el) => made !== null && el.classList.contains('db-cell-input') && !!viewRoot.current?.contains(el) && el.closest<HTMLElement>('tr[data-row]')?.dataset.row === made,
          })
        : null;
    const row = await store.addRow(undefined, init);
    made = row?.id ?? null;
    // A refused row says so itself (the store's notice).
    if (!row) return typed?.stop('failed');
    setFresh(row.id);
    // The cell takes the focus (and the kept keys) on its first render; never hold the keys longer.
    if (typed) setTimeout(() => typed.stop(), 3000);
  };
  /**
   * A row opened ("Aç", Space on its title, a board card or a list line, Task 6; a gallery card, Task
   * 12): as the view says, a peek over the view (`?peek=`) or the full page; `peek` (a card's Space)
   * always peeks.
   */
  const openRow = (rowId: string, peek = false) => {
    const v = state.view;
    if (!v || (v.open_in === 'full' && !peek)) return openPage(rowId);
    // A row of a database block opens as a peek over the page it is shown in, as in Notion (M9).
    const at = embedded && block ? block.host : db;
    const view = embedded ? null : v.id;
    setPeekOpener(peekSource);
    // A peek already open shows the row in place: Back still closes it (review m2).
    if (route.name === 'page' && route.pageId === at && route.peek) movePeek(at, view, rowId);
    else openPeek(at, view, rowId);
  };
  const selectView = (id: string) => {
    if (!embedded) return navigate(`/p/${db}?v=${encodeURIComponent(id)}`, { replace: true });
    setLocalView(id);
    onView?.(id);
  };
  // A database whose parent is a page may live inside it or as a page of its own (Task 10).
  const parentIsPage = treeModel()?.byId.get(db)?.parent_kind === 'page';
  const { shown: properties } = viewProperties(info.schema.properties, state.view);
  const searching = state.search.trim() !== '';

  return (
    <DraftContext.Provider value={store.beginDraft}>
      <div ref={viewRoot} className={`db-view${embedded ? ' db-embedded' : ''}`} data-testid="database-view" data-database={embedded ? db : undefined}>
        {embedded && <EmbedHead db={db} title={title} viewName={link && state.view ? viewLabel(m, state.view) : null} />}
        {/* Its description under the title (P7-R78): on the database's own page, and under an inline
            database's title when it has one (P7-R92 F8); `edit`, unlocked and live edits it. */}
        {(!embedded || !link) && (
          <DatabaseDescription
            db={db}
            value={info.description}
            canEdit={canEditSchema}
            schemaVersion={info.schema_version}
            offerAdd={!embedded}
            onStale={() => void store.refresh({ schema: true })}
          />
        )}
        <Toolbar
          store={store}
          state={state}
          canEdit={canEditViews}
          canAddRows={canAddRows}
          schema={info.schema}
          properties={info.schema.properties}
          place={link && block ? { host: block.host, block: block.block } : { db }}
          iconPage={link && block ? block.host : db}
          newView={embedded || info.inline ? { load_limit: EMBEDDED_LOAD_LIMIT } : undefined}
          onSelect={selectView}
          onAddRow={(template) => void addRow(template ? { template } : undefined)}
          canEditTemplates={live && (info.level === 'edit' || info.level === 'full')}
          onViewsChanged={() => void store.refresh({ schema: true })}
          onAddDateProperty={addDateProperty && (() => void addDateProperty())}
          onDatabaseSettings={setSettings}
          onBoardGroup={edit ? () => ensureBoardGroup(edit, m) : undefined}
          onExport={info && info.level !== 'none' && (currentUser()?.role !== 'guest' || info.level === 'full') ? () => setExporting(true) : undefined}
          onMergeCsv={canAddRows ? () => openImport({ target: null, merge: { id: db, schema: info.schema } }) : undefined}
        />
        {exporting && (
          <ExportDialog
            target={{ database: db, ...(state.view ? { view: state.view.id } : {}), ...(link ? { link } : {}) }}
            onClose={() => setExporting(false)}
          />
        )}
        {settings && (
          <DatabaseSettings
            anchor={settings}
            dbId={db}
            info={info}
            locked={locked}
            live={live}
            edit={readOnlyViews ? null : edit}
            // A linked block (a gone link's read-only fallback too, N2) only names its source.
            source={link || readOnlyViews ? { id: db, title } : undefined}
            placement={!link && !readOnlyViews && (embedded ? !!info.in_page : parentIsPage) ? { inline: !!info.inline } : undefined}
            onClose={() => setSettings(null)}
          />
        )}
        {state.stale && (
          <p className="db-stale" role="status" data-testid="db-stale">
            {m.database.stale}
          </p>
        )}
        {version ? (
          <DatabasePreview version={version} />
        ) : state.view?.type === 'chart' ? (
          <ChartView store={store} state={state} schema={info.schema} canEdit={canEditViews} ctx={viewCtx} />
        ) : state.view?.type === 'gallery' ? (
          <Gallery
            key={state.view.id}
            label={title || m.untitled}
            properties={properties}
            schema={info.schema}
            store={store}
            state={state}
            ctx={viewCtx}
            writable={live}
            canAddRows={canAddRows}
            canEditView={canEditViews}
            empty={state.status === 'ready' && state.rows.length === 0 && !searching && state.total === 0}
            fresh={fresh}
            onAddRow={(init) => void addRow(init)}
            onOpenRow={openRow}
          />
        ) : state.view?.type === 'form' && link ? (
          // A form in a linked view takes no answers here (P5-R68): it says where it does (N1).
          <p className="db-embed-note" data-testid="db-form-on-source">
            {m.database.inline.formOnSource}{' '}
            <a href={`/p/${db}`} onClick={(e) => (e.preventDefault(), openPage(db))}>
              {m.database.inline.openSource}
            </a>
          </p>
        ) : state.view?.type === 'board' ? (
          <Board
            store={store}
            state={state}
            schema={info.schema}
            properties={properties}
            ctx={viewCtx}
            writable={live}
            canAddRows={canAddRows}
            canEditView={canEditViews}
            onOpenRow={openRow}
          />
        ) : state.view?.type === 'list' ? (
          <List label={title || m.untitled} store={store} state={state} schema={info.schema} properties={properties} ctx={viewCtx} writable={live} canAddRows={canAddRows} onOpenRow={openRow} />
        ) : state.view?.type === 'calendar' ? (
          <CalendarView
            key={state.view.id}
            store={store}
            state={state}
            schema={info.schema}
            ctx={viewCtx}
            canEditView={canEditViews}
            canAddRows={canAddRows}
            writable={live}
            onOpenRow={openRow}
            onAddDateProperty={addDateProperty && (() => void addDateProperty())}
            onPatch={patchView}
          />
        ) : state.view?.type === 'form' ? (
          live ? (
            <FormView store={store} view={state.view} schema={info.schema} canEdit={canEditViews} canAddOptions={canAddRows} ctx={viewCtx} />
          ) : null
        ) : (
          <Table
            label={title || m.untitled}
            properties={properties}
            schema={info.schema}
            store={store}
            state={state}
            ctx={viewCtx}
            writable={live}
            canAddRows={canAddRows}
            edit={edit}
            canEditView={canEditViews}
            empty={state.status === 'ready' && state.rows.length === 0 && !searching && state.total === 0}
            fresh={fresh}
            onWrite={(rowId, propId, value) => void store.write(rowId, { [propId]: value })}
            onAddRow={(init) => void addRow(init)}
            onOpenRow={openRow}
          />
        )}
        {/* A grouped table, list or gallery past its 1000 groups (P5-R85); the board says its own. */}
        {!version && state.groupsTruncated && !['board', 'chart', 'calendar', 'form'].includes(state.view?.type ?? '') && (
          <p className="db-empty-note" role="note" data-testid="db-groups-truncated">
            {m.database.views.moreGroups(Math.max(0, (state.groupsTotal ?? state.groups.length) - state.groups.length))}
          </p>
        )}
        {!version && searching && state.status === 'ready' && state.rows.length === 0 && (
          <p className="db-empty-note db-search-empty" data-testid="db-search-empty">
            {m.database.views.emptySearch}
          </p>
        )}
        {historyOpen && historyAllowed && (
          <DatabaseHistory
            dbId={db}
            onPreview={setVersion}
            onRestored={() => void store.refresh({ schema: true })}
            onClose={() => closeHistory(db)}
          />
        )}
      </div>
    </DraftContext.Provider>
  );
}

/**
 * A database block's header: an inline database's title (a link to its page), or a linked view's
 * name and "↗ {source}" ("Kaynağı aç").
 */
function EmbedHead({ db, title, viewName }: { db: string; title: string; viewName: string | null }) {
  const m = useT();
  const href = `/p/${db}`;
  const go = (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    openPage(db);
  };
  if (viewName === null) {
    return (
      <div className="db-embed-head">
        <a className="db-embed-title" href={href} onClick={go} data-testid="db-embed-title">
          {title || m.untitled}
        </a>
      </div>
    );
  }
  return (
    <div className="db-embed-head">
      <span className="db-embed-title" data-testid="db-embed-title">
        {viewName}
      </span>
      <a className="db-embed-source" href={href} onClick={go} title={m.database.inline.openSource} aria-label={`${m.database.inline.openSource}: ${title || m.untitled}`} data-testid="db-embed-source">
        ↗ {title || m.untitled}
      </a>
    </div>
  );
}
