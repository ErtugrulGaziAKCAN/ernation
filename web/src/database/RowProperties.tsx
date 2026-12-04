import { layoutSections, normalizeLayout, type PropertyDef } from '@ernation/shared';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError, type DbRow, type RowProperties as RowRead, type TreePage } from '../api';
import { hasCommentValue, propertyTakesComments, setPropertySlot, setRowSchema } from '../comments/comment-state';
import { getLocale, useT } from '../i18n';
import { usePageState } from '../page/page-state';
import { loadOffTree } from '../shell/off-tree';
import type { CellCtx } from './cells';
import { PropertyCell } from './cells/PropertyCell';
import { rememberTitles } from './cells/RelationCell';
import { useCellCtx } from './DatabaseView';
import { createDbStore, DraftContext, useDbState, viewerZone, type DbStore } from './db-store';
import { liveFor } from './live';
import { RelationView } from './RelationView';
import { PropertyName, rowEditable } from './Table';
import './database.css';

// A database row's page (Plan 4 Task 10): its properties above the body (the title is the page's
// own), each value edited as in the table; an empty one reads "Boş". The values come from GET
// /api/pages/:id/properties (a reader who sees only the row still gets them) and stay fresh through
// the database's live notices when the reader can see the database.
// Plan 5 Task 9: the database's row page layout comes with them (F18): pinned properties in the
// header, under the title; then the sections (the first, unnamed one holds the properties in no
// section), a relation set to "table" as a table of its rows (RelationView); properties hidden
// always or when empty fold under "{n} alan daha". A `views` notice (a layout write) reads it again.
// Plan 6 Task 5: every property that takes comments (not the title, nothing computed) has a place
// for its comment button (PropertyComments, drawn by the row's editor: an icon on hover, its open
// count when it has threads); the schema's names and order go to the comments panel.

export function RowProperties({ page }: { page: TreePage }) {
  const m = useT();
  const ml = m.database.rowLayout;
  const detail = usePageState(page.id).detail;
  const base = useCellCtx();
  // A template's page (Plan 6 Task 8): its cells offer "Ben", "Bugün" and "Şimdi" (ctx below).
  const dbId = page.parent_id ?? '';
  const [more, setMore] = useState(false);
  /** The hidden databases of relations holding rows the reader sees (the last read's `relation_targets`, F19). */
  const targets = useRef<Record<string, string>>({});
  const store = useMemo(() => {
    // GET …/properties answers both the schema and the row: one read serves the pair the store asks for.
    let stash: RowRead | null = null;
    let seesDatabase = false;
    // Related pages' titles come with the row (P4-R76). A row moved out of its database meanwhile
    // (Plan 7 Task 4b) is a page now: its page is read again, and the view shows it as one.
    const read = () =>
      api.rowProperties(page.id, { tz: viewerZone(), locale: getLocale() }).then(
        (r) => (rememberTitles(Object.entries(r.titles ?? {}).map(([id, title]) => ({ id, title }))), r),
        (e: unknown) => {
          if (e instanceof ApiError && e.code === 'not_a_row') void loadOffTree(page.id, true);
          throw e;
        },
      );
    let made: DbStore | null = null;
    made = createDbStore(dbId, {
      database: async () => {
        stash = await read();
        seesDatabase = stash.database.title !== null;
        targets.current = stash.relation_targets ?? {};
        const { database, row } = stash;
        return {
          id: database.id, title: database.title ?? '', icon: null, level: row.level, locked: false, schema: database.schema, views: [], version: 0, schema_version: 0,
          layout: database.layout ?? {},
        };
      },
      query: async () => {
        const r = stash ?? (await read());
        stash = null;
        return { version: 0, total: 1, rows: [r.row], next_cursor: null, people: r.people };
      },
      // Notices need `view` on the database; a reader of this row alone reads it on every open. A
      // row page shows no views, so the store leaves `views` notices: here they mean the layout moved.
      connect: (onMessage) =>
        seesDatabase
          ? liveFor(dbId, (msg) => {
              if (msg.t === 'views') void made?.refresh({ schema: true });
              onMessage(msg);
            })
          : () => {},
      now: Date.now,
    });
    return made;
  }, [page.id, dbId]);
  useEffect(() => {
    store.start();
    return () => store.stop();
  }, [store]);
  const state = useDbState(store);
  // People the reader may not list (placeholders of the Notion import) are named from the read's `people`.
  const ctx = useMemo((): CellCtx => ({ ...(detail?.template ? { ...base, template: true } : base), names: state.people }), [base, detail?.template, state.people]);
  const row = state.rows.find((r) => r.id === page.id);
  const schema = state.info?.schema;
  const props = schema?.properties.filter((p) => p.type !== 'title') ?? [];
  const names = useMemo(() => schema?.properties.map((p) => ({ id: p.id, name: p.name })) ?? null, [schema]);
  useEffect(() => {
    setRowSchema(page.id, names);
    return () => setRowSchema(page.id, null);
  }, [page.id, names]);
  if (!row || !schema || !props.length) return null;
  // A template's values need `edit` on its database (Plan 6 Task 8).
  const editable = rowEditable(row) && !detail?.trashed_at && !detail?.locked && (!detail?.template || row.level === 'edit' || row.level === 'full');
  const layout = normalizeLayout(schema, state.info?.layout);
  const { pinned, sections, hidden } = layoutSections(schema, layout, row.values);
  const write = (k: string, v: unknown) => void store.write(row.id, { [k]: v });
  const item = (p: PropertyDef) => (
    <PropertyRow key={p.id} pageId={page.id} prop={p} row={row} ctx={ctx} editable={editable} table={layout.relations[p.id] === 'table'} target={targets.current[p.id] ?? null} onWrite={write} />
  );

  return (
    <DraftContext.Provider value={store.beginDraft}>
      {pinned.length > 0 && (
        <section className="row-pinned" aria-label={ml.pinned} data-testid="row-pinned">
          {pinned.map((p) => (
            <div key={p.id} className="row-pinned-prop" data-property={p.id}>
              <div className="row-prop-name">
                <PropertyName prop={p} />
              </div>
              <div className="row-prop-value">
                <PropertyCell prop={p} row={row} ctx={ctx} place="page" editable={editable} onWrite={write} />
              </div>
              <PropertyCommentSlot pageId={page.id} prop={p} row={row} />
            </div>
          ))}
        </section>
      )}
      {(sections.length > 0 || hidden.length > 0) && (
      <section className="row-props" aria-label={m.database.properties} data-testid="row-properties">
        {sections.map((s) => (
          <div key={s.id ?? 'first'} className="row-section" data-testid="row-section">
            {s.name !== null && <h2 className="row-section-name">{s.name}</h2>}
            {s.properties.map(item)}
          </div>
        ))}
        {hidden.length > 0 && (
          <>
            <button type="button" className="row-more" aria-expanded={more} data-testid="row-more" onClick={() => setMore(!more)}>
              {more ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
              {more ? ml.fewer(hidden.length) : ml.more(hidden.length)}
            </button>
            {more && (
              <div className="row-section row-hidden" data-testid="row-hidden">
                {hidden.map(item)}
              </div>
            )}
          </>
        )}
      </section>
      )}
    </DraftContext.Provider>
  );
}

/** One property of the row page: its name and its value, a relation shown as a table under the layout's choice. */
function PropertyRow(props: { pageId: string; prop: PropertyDef; row: DbRow; ctx: CellCtx; editable: boolean; table: boolean; target: string | null; onWrite(k: string, v: unknown): void }) {
  const { prop, row } = props;
  return (
    <div className={`row-prop${props.table ? ' row-prop-table' : ''}`} data-property={prop.id}>
      <div className="row-prop-name">
        <PropertyName prop={prop} />
      </div>
      <div className="row-prop-value">
        {props.table && prop.type === 'relation' ? (
          <RelationView prop={prop} value={row.values[prop.id]} ctx={props.ctx} editable={props.editable} hiddenTarget={props.target} onWrite={(v) => props.onWrite(prop.id, v)} />
        ) : (
          <PropertyCell prop={prop} row={row} ctx={props.ctx} place="page" editable={props.editable} onWrite={props.onWrite} />
        )}
      </div>
      <PropertyCommentSlot pageId={props.pageId} prop={prop} row={row} />
    </div>
  );
}

/** Where a property's comment button goes (the row's editor draws it there, PropertyComments); nothing for a property that takes no comments. */
export function PropertyCommentSlot({ pageId, prop, row }: { pageId: string; prop: PropertyDef; row: DbRow }) {
  const ref = useRef<HTMLSpanElement>(null);
  const takes = propertyTakesComments(prop);
  const hasValue = hasCommentValue(row.values[prop.id]);
  // A property that stops taking comments (its type changed to a computed one) drops its place (review round 1, finding 8).
  useEffect(() => {
    const el = ref.current;
    setPropertySlot(pageId, prop.id, el && takes ? { el, hasValue } : null);
  }, [pageId, prop.id, hasValue, takes]);
  useEffect(() => () => setPropertySlot(pageId, prop.id, null), [pageId, prop.id]);
  return takes ? <span ref={ref} className="row-prop-comments" data-testid="row-prop-comments" /> : null;
}
