// Databases (Plan 8 Task 7): `GET /v1/databases/:id`, each data source (`GET /v1/data_sources/:id`)
// and its rows (`POST /v1/data_sources/:id/query`, 100 a page; in delta mode only rows edited on or
// after `since`), each row's blocks, page comments and files, and property items where the page object
// may be cut short: a relation, people, text or rollup value that reports `has_more` or holds 25 items,
// and every formula or rollup that reads a relation holding 25 or more ids (F15: Notion evaluates
// page-object formulas over the first 25 references — unverified, confirmed on the first extract).
import { uuidOf } from '@ernation/shared/src/notion/ids';
import { MigrateError } from '../config';
import type { NotionBlockTree, NotionDatabase, NotionDataSource, NotionPage, NotionPropertyItem, NotionPropertyItemList, NotionPropertyValue } from '../notion/types';
import { fetchBlockTree, richTextBlockIds } from './blocks';
import { extractPageComments } from './comments';
import { extractViews } from './views';
import { encodeQuery, pageFiles, pool, type Walk } from './walk';

/** Notion's page objects hold at most this many references per value. */
export const PAGE_OBJECT_REFS = 25;
/** Rows worked on at once; the client spaces the requests to `rps` across all of them. */
const ROW_LANES = 3;
const QUERY_PAGE = 100;
const LIST_TYPES = new Set(['relation', 'people', 'rich_text', 'title', 'rollup']);

export type PropertyItems = Record<string /* property id */, NotionPropertyItem | NotionPropertyItemList>;

export async function extractDatabase(w: Walk, id: string, via: 'root' | 'block'): Promise<void> {
  const key = `extract:database:${id}`;
  await w.unit(key, async () => {
    let db: NotionDatabase;
    try {
      db = await w.client.get<NotionDatabase>(`/v1/databases/${id}`);
    } catch (e) {
      // M10: a `child_database` block Notion will not serve is a linked view the inventory has no
      // override for (or a database not connected): named for preflight, not a failure of every run.
      if (via === 'block' && e instanceof MigrateError && (e.status === 404 || e.status === 400)) {
        w.note({ key: 'database:linked_without_override', id, detail: e.notionCode ?? e.code });
        return null;
      }
      throw e;
    }
    w.reached.databases.add(id);
    const fresh = w.isFresh(key, db.last_edited_time, 'databases', id) && w.store.has('views', id);
    // Always the object as read now: a move changes its parent, not always its edit time (review I3).
    await w.store.write('databases', id, db);
    if (db.in_trash !== true) {
      for (const ref of db.data_sources) {
        const ds = await w.client.get<NotionDataSource>(`/v1/data_sources/${ref.id}`);
        await w.store.write('data_sources', ds.id, ds);
        await extractRows(w, ds, id);
      }
      // Views cached as references (an extract before views were read whole) are read again (review 13).
      const cached = fresh ? await w.store.read<{ source?: string | null; views?: unknown[] | null }>('views', id) : null;
      const partial = cached?.source === 'rest' && (cached.views ?? []).some((v) => typeof (v as { type?: unknown }).type !== 'string');
      if (!fresh || partial) await extractViews(w, id);
    }
    return fresh ? null : db.last_edited_time;
  });
  await databaseFiles(w, id);
}

/** The database's icon and cover files, as their own unit keyed by the database's read. */
async function databaseFiles(w: Walk, id: string): Promise<void> {
  const db = w.ledger.get(`extract:database:${id}`);
  if (db?.stage !== 'extracted' || db.read === undefined || !w.store.has('databases', id)) return;
  const key = `extract:files:${id}`;
  const done = w.ledger.get(key);
  if (done?.stage === 'extracted' && done.edited === db.read) return;
  await w.unit(key, async () => {
    const cached = await w.store.read<NotionDatabase>('databases', id);
    await w.files.downloadAll([{ value: { icon: cached.icon, cover: cached.cover }, refresh: () => w.client.get(`/v1/databases/${id}`) }]);
    return db.read;
  });
}

/** Rows a query page at a time, so their signed file URLs are used while fresh (M7). */
async function extractRows(w: Walk, ds: NotionDataSource, databaseId: string): Promise<void> {
  const delta = w.since === undefined ? {} : { filter: { timestamp: 'last_edited_time', last_edited_time: { on_or_after: w.since } } };
  const pages = w.client.paginate<{ object: string }>((cursor) =>
    w.client.query(ds.id, { page_size: QUERY_PAGE, ...delta, ...(cursor === undefined ? {} : { start_cursor: cursor }) }),
  );
  let batch: NotionPage[] = [];
  /** Notion's default order of the rows (P8-R87): kept only from a full listing, never a delta's. */
  const order: string[] = [];
  const flush = async () => {
    const rows = batch;
    batch = [];
    await pool(rows, ROW_LANES, (row) => extractRow(w, row, ds, databaseId));
  };
  for await (const r of pages) {
    if (r.object !== 'page') continue;
    batch.push(r as NotionPage);
    const rowId = uuidOf((r as NotionPage).id);
    if (rowId) order.push(rowId);
    if (batch.length >= QUERY_PAGE) await flush();
  }
  await flush();
  if (w.since === undefined) await w.store.write('row_order', ds.id, order);
  else {
    // A delta lists only rows edited since `since`; pages and databases inside the other rows are
    // still walked, from their cached trees (Task 10 review M2: a database in an unchanged row).
    const listed = new Set(order);
    const known = w.store.has('row_order', ds.id) ? await w.store.read<string[]>('row_order', ds.id) : [];
    for (const rowId of known) {
      if (listed.has(rowId) || !w.store.has('blocks', rowId)) continue;
      w.addTree(rowId, await w.store.read<NotionBlockTree[]>('blocks', rowId));
    }
  }
}

/**
 * One row: its object (always rewritten — the listing gave it for free), then, when it changed, its
 * tree (cached and its sub-pages queued first), property items and page comments; then its files.
 */
async function extractRow(w: Walk, row: NotionPage, ds: NotionDataSource, databaseId: string): Promise<void> {
  if (uuidOf(row.id) === null) {
    // M9: never a file name; counted and named instead of stopping the database.
    w.failures++;
    w.note({ key: 'row:bad_id', id: databaseId });
    return;
  }
  w.reached.rows.add(row.id);
  await w.store.write('pages', row.id, row);
  const key = `extract:page:${row.id}`;
  const found: { tree?: NotionBlockTree[] } = {};
  if (w.isFresh(key, row.last_edited_time, 'blocks', row.id)) {
    found.tree = await w.store.read<NotionBlockTree[]>('blocks', row.id);
  } else {
    await w.unit(key, async () => {
      const tree = await fetchBlockTree(w, row.id);
      await w.store.write('blocks', row.id, tree);
      found.tree = tree;
      const items = await fetchPropertyItems(w, row, ds);
      if (Object.keys(items).length > 0) await w.store.write('property_items', row.id, items);
      else await w.store.remove('property_items', row.id);
      await extractPageComments(w, row.id, []);
      return row.last_edited_time;
    });
    if (!found.tree && w.store.has('blocks', row.id)) found.tree = await w.store.read<NotionBlockTree[]>('blocks', row.id);
  }
  if (found.tree) {
    // A linked copy lists the same rows again: each row once (review 12).
    if (!w.rowIds.has(row.id)) {
      w.rowIds.add(row.id);
      w.rows.push({ row: row.id, database: databaseId, blocks: richTextBlockIds(found.tree) });
    }
    w.addTree(row.id, found.tree);
  }
  await pageFiles(w, row.id);
}

/** Every item list of the properties `propertyItemsToFetch` names, all pages. */
async function fetchPropertyItems(w: Walk, row: NotionPage, ds: NotionDataSource): Promise<PropertyItems> {
  const out: PropertyItems = {};
  for (const propId of propertyItemsToFetch(row, ds)) {
    const path = `/v1/pages/${row.id}/properties/${encodePropertyId(propId)}`;
    let single: NotionPropertyItem | undefined;
    let head: NotionPropertyItemList | undefined;
    const results: NotionPropertyItem[] = [];
    const pages = w.client.paginate<NotionPropertyItem>(async (cursor) => {
      const got = await w.client.get<NotionPropertyItem | NotionPropertyItemList>(cursor === undefined ? path : `${path}?start_cursor=${encodeQuery(cursor)}`);
      if (got.object !== 'list') {
        single = got as NotionPropertyItem;
        return { results: [], has_more: false, next_cursor: null };
      }
      const list = got as NotionPropertyItemList;
      // M5: a rollup's aggregate is taken from the last page, which has seen every item.
      head = list;
      return list;
    });
    try {
      for await (const item of pages) results.push(item);
    } catch (e) {
      // N4: the client refuses a path with an encoded separator or control character; if a real
      // property id ever decodes to one, the first extract names it here (the row stays failed).
      if (e instanceof MigrateError && e.code === 'notion_write_refused') w.note({ key: 'path_refused', id: row.id, detail: `property ${propId}` });
      throw e;
    }
    if (single) out[propId] = single;
    else if (head) out[propId] = { ...head, results, has_more: false, next_cursor: null };
    else throw new MigrateError('notion_bad_response', 'Notion bir özellik değeri için boş yanıt verdi.');
  }
  return out;
}

/**
 * The property ids of a row whose page-object value may be incomplete: list values that report
 * `has_more` or hold 25 items, and formulas and rollups that read (directly or through other formulas
 * and rollups) a relation holding 25 or more ids on this row (F15).
 */
export function propertyItemsToFetch(row: NotionPage, ds: NotionDataSource): string[] {
  const out = new Set<string>();
  const heavy = new Set<string>();
  for (const v of Object.values(row.properties)) {
    if (!LIST_TYPES.has(v.type)) continue;
    const full = v.has_more === true || listLength(v) >= PAGE_OBJECT_REFS;
    if (full) out.add(v.id);
    if (full && v.type === 'relation') heavy.add(normalId(v.id));
  }
  if (heavy.size > 0) {
    const reads = relationReads(ds);
    for (const v of Object.values(row.properties)) {
      if (v.type !== 'formula' && v.type !== 'rollup') continue;
      const r = reads.get(normalId(v.id));
      if (r === undefined || r === 'unknown' || [...r].some((rel) => heavy.has(rel))) out.add(v.id);
    }
  }
  return [...out];
}

function listLength(v: NotionPropertyValue): number {
  const payload = v[v.type];
  if (Array.isArray(payload)) return payload.length;
  if (v.type === 'rollup' && typeof payload === 'object' && payload !== null) {
    const array = (payload as { array?: unknown }).array;
    return Array.isArray(array) ? array.length : 0;
  }
  return 0;
}

const TOKEN = /\{\{notion:block_property:([^:}]+):/g;
const PROP_CALL = /prop\(\s*"((?:[^"\\]|\\.)*)"\s*\)/g;

/** For each formula and rollup of the data source: the relation property ids it reads, or `unknown`. */
export function relationReads(ds: NotionDataSource): Map<string, Set<string> | 'unknown'> {
  const byName = new Map<string, string>();
  const defs = new Map<string, { type: string; deps: string[] | 'unknown' }>();
  for (const [name, def] of Object.entries(ds.properties)) byName.set(def.name ?? name, normalId(def.id));
  for (const def of Object.values(ds.properties)) {
    const config = def[def.type] as Record<string, unknown> | undefined;
    let deps: string[] | 'unknown' = [];
    if (def.type === 'rollup') {
      const rel = typeof config?.relation_property_id === 'string' ? normalId(config.relation_property_id) : typeof config?.relation_property_name === 'string' ? byName.get(config.relation_property_name) : undefined;
      deps = rel === undefined ? 'unknown' : [rel];
    } else if (def.type === 'formula') {
      const expression = config?.expression;
      if (typeof expression !== 'string') deps = 'unknown';
      else {
        deps = [...expression.matchAll(TOKEN)].map((m) => normalId(m[1]!));
        for (const m of expression.matchAll(PROP_CALL)) {
          const target = byName.get(m[1]!.replace(/\\(.)/g, '$1'));
          if (target !== undefined) deps.push(target);
        }
      }
    }
    defs.set(normalId(def.id), { type: def.type, deps });
  }
  const out = new Map<string, Set<string> | 'unknown'>();
  const resolve = (id: string, seen: Set<string>): Set<string> | 'unknown' => {
    const def = defs.get(id);
    if (!def) return new Set();
    if (def.type === 'relation') return new Set([id]);
    if (def.deps === 'unknown') return 'unknown';
    if (seen.has(id)) return new Set();
    seen.add(id);
    const acc = new Set<string>();
    for (const dep of def.deps) {
      const r = resolve(dep, seen);
      if (r === 'unknown') return 'unknown';
      r.forEach((x) => acc.add(x));
    }
    return acc;
  };
  for (const [id, def] of defs) if (def.type === 'formula' || def.type === 'rollup') out.set(id, resolve(id, new Set()));
  return out;
}

/** Notion property ids arrive percent-encoded (`%3AUPp`); compare them decoded. */
function normalId(id: string): string {
  try {
    return decodeURIComponent(id);
  } catch {
    return id;
  }
}

/** The property id as one path segment of letters, digits, `-`, `_`, `.` and `%XX` (the client refuses `%2E`). */
export function encodePropertyId(id: string): string {
  return encodeQuery(normalId(id)).replace(/%2E/g, '.');
}
