import { useEffect, useMemo } from 'react';
import { api, type RowProperties as RowRead, type TreePage } from '../api';
import { getLocale, useT } from '../i18n';
import { usePageState } from '../page/page-state';
import { PropertyCell } from './cells/PropertyCell';
import { rememberTitles } from './cells/RelationCell';
import { useCellCtx } from './DatabaseView';
import { createDbStore, DraftContext, useDbState, viewerZone } from './db-store';
import { liveConnect } from './live';
import { PropertyName, rowEditable } from './Table';
import './database.css';

// A database row's page (Plan 4 Task 10): its properties as a plain list above the body (the
// title is the page's own), each value edited as in the table; an empty one reads "Boş". The
// values come from GET /api/pages/:id/properties (a reader who sees only the row still gets them)
// and stay fresh through the database's live notices when the reader can see the database.

export function RowProperties({ page }: { page: TreePage }) {
  const m = useT();
  const ctx = useCellCtx();
  const detail = usePageState(page.id).detail;
  const dbId = page.parent_id ?? '';
  const store = useMemo(() => {
    // GET …/properties answers both the schema and the row: one read serves the pair the store asks for.
    let stash: RowRead | null = null;
    let seesDatabase = false;
    // Related pages' titles come with the row (P4-R76).
    const read = () =>
      api.rowProperties(page.id, { tz: viewerZone(), locale: getLocale() }).then((r) => (rememberTitles(Object.entries(r.titles ?? {}).map(([id, title]) => ({ id, title }))), r));
    return createDbStore(dbId, {
      database: async () => {
        stash = await read();
        seesDatabase = stash.database.title !== null;
        const { database, row } = stash;
        return { id: database.id, title: database.title ?? '', icon: null, level: row.level, locked: false, schema: database.schema, views: [], version: 0, schema_version: 0 };
      },
      query: async () => {
        const r = stash ?? (await read());
        stash = null;
        return { version: 0, total: 1, rows: [r.row], next_cursor: null };
      },
      // Notices need `view` on the database; a reader of this row alone reads it on every open.
      connect: (onMessage) => (seesDatabase ? liveConnect(dbId)(onMessage) : () => {}),
      now: Date.now,
    });
  }, [page.id, dbId]);
  useEffect(() => {
    store.start();
    return () => store.stop();
  }, [store]);
  const state = useDbState(store);
  const row = state.rows.find((r) => r.id === page.id);
  const props = state.info?.schema.properties.filter((p) => p.type !== 'title') ?? [];
  if (!row || !props.length) return null;
  const editable = rowEditable(row) && !detail?.trashed_at && !detail?.locked;
  return (
    <DraftContext.Provider value={store.beginDraft}>
      <section className="row-props" aria-label={m.database.properties} data-testid="row-properties">
        {props.map((p) => (
          <div key={p.id} className="row-prop" data-property={p.id}>
            <div className="row-prop-name">
              <PropertyName prop={p} />
            </div>
            <div className="row-prop-value">
              <PropertyCell prop={p} row={row} ctx={ctx} place="page" editable={editable} onWrite={(k, v) => void store.write(row.id, { [k]: v })} />
            </div>
          </div>
        ))}
      </section>
    </DraftContext.Provider>
  );
}
