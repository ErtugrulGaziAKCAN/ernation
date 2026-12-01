import type { PropertyDef, Schema } from '@ernation/shared';
import { Plus } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api, type DbRow } from '../api';
import { getLocale, useT } from '../i18n';
import { openPage } from '../shell/actions';
import { cellView, type CellCtx } from './cells';
import { CellContent } from './cells/ReadOnlyCell';
import { RelationPicker, rememberTitles } from './cells/RelationPicker';
import { hiddenCount, viewerZone, visibleIds } from './db-store';
import { PropertyName } from './Table';

// A relation shown as a table on a row page (Plan 5 Task 9, the row layout's "İlişkiyi tablo olarak
// göster"): the related rows the reader can see, read with POST /api/databases/<target>/rows/read
// (each row by its own visibility, so a reader who sees a related row but not its database still
// gets it, F19), the title and the target's first properties as columns; "Erişiminiz olmayan {n}
// sayfa" for the ones they cannot see. If that read fails, the related titles the row came with
// show as chips (P4-R76). "+" relates another row (Plan 4's RelationPicker), for a reader who may
// pick (one who sees the related database).

/** Columns besides the title a relation table shows. */
const MAX_COLUMNS = 3;
/** Rows read at once (the route's cap). */
export const MAX_READ = 100;

type Read = { rows: DbRow[]; schema: Schema } | 'failed' | null;

/**
 * How a relation's ids show (review I2): the first MAX_READ are read for the table; the rest show as
 * title chips. Only a requested id the answer left out counts with `hidden`: one never requested is
 * no statement about the reader's access.
 */
export function relationParts(ids: string[], answered: ReadonlySet<string> | null, hidden: number): { requested: string[]; rest: string[]; hidden: number } {
  const requested = ids.slice(0, MAX_READ);
  const missing = answered ? requested.filter((id) => !answered.has(id)).length : 0;
  return { requested, rest: ids.slice(MAX_READ), hidden: hidden + missing };
}

export function RelationView({
  prop,
  value,
  ctx,
  editable,
  hiddenTarget,
  onWrite,
}: {
  prop: Extract<PropertyDef, { type: 'relation' }>;
  value: unknown;
  ctx: CellCtx;
  editable: boolean;
  /** The relation's database when the schema leaves it unnamed (the reader sees some of its rows, not it: `relation_targets`). */
  hiddenTarget?: string | null;
  onWrite(v: unknown): void;
}) {
  const m = useT();
  // Picking needs the database (its search); reading the rows the reader sees needs only its id.
  const target = prop.config.target ?? hiddenTarget ?? null;
  const ids = visibleIds(value);
  const key = ids.join(',');
  const [read, setRead] = useState<Read>(null);
  const [picker, setPicker] = useState<HTMLElement | null>(null);

  useEffect(() => {
    if (!target || ids.length === 0) {
      setRead(null);
      return;
    }
    let live = true;
    api.readRows(target, relationParts(ids, null, 0).requested, { tz: viewerZone(), locale: getLocale() }).then(
      (r) => {
        if (!live) return;
        rememberTitles(Object.entries(r.titles ?? {}).map(([id, title]) => ({ id, title })));
        rememberTitles(r.rows.map((x) => ({ id: x.id, title: x.title })));
        setRead({ rows: r.rows, schema: r.database.schema });
      },
      () => live && setRead('failed'),
    );
    return () => void (live = false);
    // The ids are the read's key: a new list (added, removed) reads again.
  }, [target, key]);

  const loaded = read && read !== 'failed' ? read : null;
  // Requested rows gone or hidden since count with the ones the reader never saw; past the first MAX_READ, chips.
  const { rest, hidden } = relationParts(ids, loaded ? new Set(loaded.rows.map((r) => r.id)) : null, hiddenCount(value));
  const chips = (list: string[]) => <CellContent view={cellView(prop, { values: { [prop.id]: list } } as unknown as DbRow, ctx)} place="page" label={prop.name} />;
  const columns = loaded ? loaded.schema.properties.filter((p) => p.type !== 'title').slice(0, MAX_COLUMNS) : [];
  const title = loaded?.schema.properties.find((p) => p.type === 'title');

  return (
    <div className="db-relation-view" data-testid="relation-view" data-property={prop.id}>
      {loaded && loaded.rows.length > 0 && (
        <div className="db-relation-scroll">
          <table className="db-relation-table" data-testid="relation-table" aria-label={prop.name}>
            <thead>
              <tr>
                <th scope="col">{title ? <PropertyName prop={title} /> : null}</th>
                {columns.map((c) => (
                  <th key={c.id} scope="col">
                    <PropertyName prop={c} />
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {loaded.rows.map((r) => (
                <tr key={r.id} data-row={r.id}>
                  <th scope="row">
                    <button type="button" className="db-relation-open" onClick={(e) => openPage(r.id, { newTab: e.metaKey || e.ctrlKey })}>
                      {r.title || m.untitled}
                    </button>
                  </th>
                  {columns.map((c) => (
                    <td key={c.id}>
                      <CellContent view={cellView(c, r, ctx)} place="page" label={c.name} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {read === 'failed' && ids.length > 0 && (
        // The rows could not be read: their titles, as the row page's chips show them.
        <div className="db-relation-chips" data-testid="relation-chips">
          {chips(ids)}
        </div>
      )}
      {read !== 'failed' && rest.length > 0 && (
        <div className="db-relation-chips" data-testid="relation-more">
          {chips(rest)}
        </div>
      )}
      <div className="db-relation-foot">
        {ids.length === 0 && hidden === 0 && <span className="db-relation-empty">{m.database.empty}</span>}
        {hidden > 0 && (
          <span className="db-relation-hidden" data-testid="relation-hidden">
            {m.database.relationHidden(hidden)}
          </span>
        )}
        {editable && prop.config.target && (
          <button
            type="button"
            className="icon-button db-relation-add"
            aria-label={m.database.rowLayout.addRelated}
            title={m.database.rowLayout.addRelated}
            aria-haspopup="dialog"
            aria-expanded={!!picker}
            data-testid="relation-add"
            onClick={(e) => setPicker(picker ? null : e.currentTarget)}
          >
            <Plus size={16} aria-hidden />
          </button>
        )}
      </div>
      {picker && <RelationPicker prop={prop} value={value} label={prop.name} anchor={picker} onWrite={onWrite} onClose={() => setPicker(null)} />}
    </div>
  );
}
