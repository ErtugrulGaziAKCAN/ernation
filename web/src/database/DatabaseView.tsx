import { Plus, Table as TableIcon } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { api, type TreePage } from '../api';
import { messages, useLocale, useT } from '../i18n';
import { toast } from '../ui/toast';
import { closeHistory, useHistoryOpen, usePageState } from '../page/page-state';
import type { CellCtx } from './cells';
import { DatabaseHistory, DatabasePreview, type ShownVersion } from './DatabaseHistory';
import type { DbEdit } from './PropertyMenu';
import { createSchemaEdit } from './schema-edit';
import { usePeople } from './cells/PeopleCell';
import { rememberTitles, useTitles } from './cells/RelationCell';
import { createDbStore, DraftContext, useDbState, viewerZone } from './db-store';
import { liveConnect } from './live';
import { Table } from './Table';
import './database.css';

// A database page's body (Plan 4 Task 10): its one table view (the default view, "Tablo"), "Yeni"
// to add a row, the rows with their cells, live updates from other people (db-store.ts). Who may
// do what (spec §7): rows and values need `edit_content` (each row's own level for its values),
// properties need `edit` on an unlocked database; a viewer sees the same table read-only. With
// `edit`, the topbar opens the database's version history (Task 11, DatabaseHistory.tsx): a chosen
// version is previewed in place of the table.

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
  const store = useMemo(
    () =>
      createDbStore(page.id, {
        // Related pages' titles come with the rows (P4-R76).
        query: (body) => api.queryDatabase(page.id, body).then((r) => (rememberTitles(Object.entries(r.titles ?? {}).map(([id, title]) => ({ id, title }))), r)),
        database: () => api.database(page.id),
        connect: liveConnect(page.id),
        now: Date.now,
      }),
    [page.id],
  );
  useEffect(() => {
    store.start();
    return () => store.stop();
  }, [store]);
  const state = useDbState(store);
  const [fresh, setFresh] = useState<string | null>(null);
  const [version, setVersion] = useState<ShownVersion | null>(null);
  const historyOpen = useHistoryOpen(page.id);
  // The panel belongs to this database: leaving it closes the panel.
  useEffect(() => () => closeHistory(page.id), [page.id]);
  const info = state.info;
  const live = !detail?.trashed_at;
  const canEditSchema = !!info && live && (info.level === 'edit' || info.level === 'full') && !info.locked;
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
  const addRow = async () => {
    const row = await store.addRow();
    if (row) setFresh(row.id);
  };
  const viewName = info.views[0]?.name || m.database.defaultView;

  return (
    <DraftContext.Provider value={store.beginDraft}>
      <div className="db-view" data-testid="database-view">
        <div className="db-toolbar">
          <span className="db-view-tab" aria-current="page">
            <TableIcon size={16} aria-hidden />
            <span>{viewName}</span>
          </span>
          {canAddRows && (
            <button type="button" className="primary-button db-new" data-testid="db-new-row" onClick={() => void addRow()}>
              <Plus size={16} aria-hidden />
              {m.database.addRow}
            </button>
          )}
        </div>
        {state.stale && (
          <p className="db-stale" role="status" data-testid="db-stale">
            {m.database.stale}
          </p>
        )}
        {version ? (
          <DatabasePreview version={version} />
        ) : (
          <Table
            label={page.title || m.untitled}
            properties={info.schema.properties}
            rows={state.rows}
            ctx={ctx}
            writable={live}
            canAddRows={canAddRows}
            edit={edit}
            hasMore={state.hasMore}
            loadingMore={state.loadingMore}
            empty={state.status === 'ready' && state.rows.length === 0}
            fresh={fresh}
            onWrite={(rowId, propId, value) => void store.write(rowId, { [propId]: value })}
            onAddRow={() => void addRow()}
            onLoadMore={() => void store.loadMore()}
          />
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
