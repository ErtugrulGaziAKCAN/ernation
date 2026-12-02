// In-view search (parity §2.9 "Veritabanı içi arama", Plan 5 Task 2, F5): a row matches when the
// folded search text is inside its folded title or the folded text of any of its values as the
// reader sees them. The Workspace DO runs it on masked rows, so a relation names only related pages
// the reader can see (`ctx.titles`), a value that read something hidden from them (`restricted`)
// has no text, and people match by name only, never by email (P4-R65).
import { displayText, type DisplayCtx, type PropertyDef, type Schema } from '../database';
import { normalizeForSearch } from '../search';
import type { QueryCtx, QueryRow } from './types';

/** The value displayText reads for a property: the page column for titles, ids, times and authors; the Computed for formulas and rollups. */
export function shownValue(prop: PropertyDef, row: QueryRow): unknown {
  switch (prop.type) {
    case 'title': return row.title;
    case 'unique_id': return row.unique_num;
    case 'created_time': return row.created_at;
    case 'last_edited_time': return row.edited_at;
    case 'created_by': return row.created_by;
    case 'last_edited_by': return row.edited_by;
    case 'formula':
    case 'rollup': return row.computed[prop.id];
    default: return row.values[prop.id];
  }
}

/** The display context of a search: account names only (displayText falls back to an email when a name is empty). */
function displayCtx(ctx: QueryCtx): DisplayCtx {
  const users = new Map<string, { name: string; email: string }>();
  for (const [id, u] of ctx.users) users.set(id, { name: u.name, email: '' });
  return { locale: ctx.locale, tz: ctx.tz, now: ctx.now, users, titles: ctx.titles };
}

/**
 * A row predicate for search text `q` (trimmed and folded once): null when `q` is blank, which
 * matches every row. Values are folded only until one matches.
 */
export function searcher(schema: Schema, q: string, ctx: QueryCtx): ((row: QueryRow) => boolean) | null {
  const needle = normalizeForSearch(q.trim());
  if (needle === '') return null;
  const dctx = displayCtx(ctx);
  const props = schema.properties.filter((p) => p.type !== 'title');
  return (row) => {
    if (normalizeForSearch(row.title).includes(needle)) return true;
    for (const p of props) {
      const v = shownValue(p, row);
      if (v === undefined || v === null) continue;
      const text = displayText(p, v, dctx);
      if (text !== '' && normalizeForSearch(text).includes(needle)) return true;
    }
    return false;
  };
}

/** Whether masked row `row` matches search text `q` (see the header); blank text matches every row. */
export function matchesSearch(schema: Schema, row: QueryRow, q: string, ctx: QueryCtx): boolean {
  const match = searcher(schema, q, ctx);
  return match === null || match(row);
}
