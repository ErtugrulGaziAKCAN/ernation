import type { PropertyType } from '@ernation/shared';
import { Plus, Table as TableIcon } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { api, type TreePage } from '../api';
import { errorText, useLocale, useT } from '../i18n';
import { usePageState } from '../page/page-state';
import { toast } from '../ui/toast';
import type { CellCtx } from './cells';
import { usePeople } from './cells/PeopleCell';
import { rememberTitles, useTitles } from './cells/RelationCell';
import { createDbStore, DraftContext, useDbState, viewerZone } from './db-store';
import { liveConnect } from './live';
import { Table } from './Table';
import './database.css';

// A database page's body (Plan 4 Task 10): its one table view (the default view, "Tablo"), "Yeni"
// to add a row, the rows with their cells, live updates from other people (db-store.ts). Who may
// do what (spec §7): rows and values need `edit_content` (each row's own level for its values),
// properties need `edit` on an unlocked database; a viewer sees the same table read-only.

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
  const info = state.info;

  if (state.status === 'error') {
    return (
      <div className="db-view" data-testid="database-view">
        <p className="db-empty-note">{state.error}</p>
      </div>
    );
  }
  if (!info) return <div className="db-view" data-testid="database-view" aria-busy="true" />;

  const live = !detail?.trashed_at;
  const canAddRows = live && CONTENT.has(info.level);
  const canAddProperty = live && (info.level === 'edit' || info.level === 'full') && !info.locked;
  const addRow = async () => {
    const row = await store.addRow();
    if (row) setFresh(row.id);
  };
  const addProperty = async (type: PropertyType) => {
    try {
      await api.patchSchema(page.id, [{ op: 'add', property: { name: m.database.types[type], type } }]);
      await store.refresh({ schema: true });
    } catch (e) {
      toast(errorText(e));
    }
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
        <Table
          label={page.title || m.untitled}
          properties={info.schema.properties}
          rows={state.rows}
          ctx={ctx}
          writable={live}
          canAddRows={canAddRows}
          canAddProperty={canAddProperty}
          hasMore={state.hasMore}
          loadingMore={state.loadingMore}
          empty={state.status === 'ready' && state.rows.length === 0}
          fresh={fresh}
          onWrite={(rowId, propId, value) => void store.write(rowId, { [propId]: value })}
          onAddRow={() => void addRow()}
          onLoadMore={() => void store.loadMore()}
          onAddProperty={(t) => void addProperty(t)}
        />
      </div>
    </DraftContext.Provider>
  );
}
