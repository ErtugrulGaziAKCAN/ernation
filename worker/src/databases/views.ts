import {
  applyViewOps,
  defaultView,
  embeddedView,
  hiddenPageIds,
  maskHiddenIds,
  MAX_LINKED_VIEWS_PER_HOST,
  normalizeStoredViews,
  type ErrorCode,
  type FullView,
  type FType,
  type Schema,
} from '@ernation/shared';
import { rankOf, rankOnPageSql, templateFreeSql, UUID } from '../acl/acl';
import type { Role } from '../auth/http';
import { listableUserSql } from '../users/routes';
import { insertChangesSql } from '../changes';
import { targetsOfSchema, type DbCacheStore } from './cache';
import { ok, refuse, type DbResult } from './result';
import { formulaTypes } from './schema-ops';
import { guardWritable } from '../import/lock';
import { noTemplatesFor, type Caller } from './stub';

// View sets (spec §4, Plan 5 Task 1), written only by the Workspace DO under its lock: a
// database's views (`databases.views`) and a linked view block's (`linked_views`). One D1 batch
// reads the set with the caller's ranks, the ops are applied by the shared view model, and one D1
// batch writes the set guarded by the same rule the read checked. A write moves only its own
// counter (`databases.views_version`, `linked_views.version`), logs one 'schema' change and never
// touches `meta.seq`, `databases.version` or `schema_version` (F7). Answers carry the views with the
// page ids the caller cannot see masked (F6).

const EDIT = rankOf('edit');
const VIEW = rankOf('view');

export type ViewsTarget = { db: string } | { link: string };

/** The HTTP status of a view refusal. */
export function viewStatus(code: ErrorCode): number {
  if (code === 'view_not_found' || code === 'page_not_found') return 404;
  if (code === 'views_too_large') return 413;
  if (code === 'page_locked' || code === 'page_conflict') return 409;
  if (code === 'forbidden') return 403;
  return 400;
}

// D1 caps a LIKE or GLOB pattern at 50 bytes: `?` stands for each hex digit of an id.
const ID = '????????-????-????-????-????????????"';
/** SQL true when a JSON text may hold an id-shaped condition value or group key (no row read: a text scan). */
const mayNameIds = (text: string) => `(${text} GLOB '*"value":"${ID}*' OR ${text} GLOB '*[[,]"${ID}*')`;

/**
 * SQL true when the caller (?2, workspace role `role`) may see id `x` in a view: a page they can
 * see, or a person they may list (P4-R64/R65). Anything else, a hidden page, a person outside their
 * listable set or an id of nothing, reads `{ "$hidden": n }` alike (F6, review I1, P5-R61): no oracle.
 */
const seenSql = (x: string, role: Role) =>
  `(EXISTS (SELECT 1 FROM pages hp WHERE hp.id = ${x} AND ${rankOnPageSql('hp', '?2')} > 0)
    OR EXISTS (SELECT 1 FROM users u WHERE u.id = ${x} AND ${listableUserSql('u', '?2', role)}))`;

/** Where the group keys sit in a view, as path arguments (never compared with json_tree's `path`, see below). */
const GROUP_KEY_PATHS = ['$.group_settings.manual', '$.group_settings.hidden', '$.sub_group_settings.manual', '$.sub_group_settings.hidden'];
const groupKeyPathsSql = GROUP_KEY_PATHS.map((p, i) => (i === 0 ? `SELECT '${p}' AS p` : `SELECT '${p}'`)).join(' UNION ALL ');

/**
 * SQL listing the ids a view set names that the caller (?2) may not see (`seenSql`): every
 * id-shaped condition value (a rollup quantifier's too) and every id-shaped group key, whatever the
 * property's type and the view's grouping (P5-R43); the shared twin is `hiddenPageIds`. `from` and
 * `where` pick the one row whose views column is `views`. A text scan keeps the reads off the set
 * (2 rows read: the set's own, once per branch) unless it may hold such an id, then off every view
 * that does not; the walk covers only a view's filter (json_tree counts each node it visits as a
 * row read) and each group key list is read by its path (at most 2 × MAX_GROUP_KEYS keys). Group
 * keys are read by path argument because D1's SQLite writes json_tree's `path` with labels holding
 * `_` quoted (`$."group_settings".manual`): a comparison with `'$.group_settings.manual'` never
 * matched (review C1). An id may come back more than once (callers read a set): UNION's dedup
 * would read every row again.
 */
export function hiddenViewIdsSql(from: string, where: string, views: string, role: Role): string {
  const scope = `${where} AND ${mayNameIds(views)} AND ${mayNameIds('v.value')}`;
  return `SELECT t.value AS id FROM ${from}, json_each(${views}) v, json_tree(v.value, '$.filter') t
    WHERE ${scope} AND t.type = 'text' AND length(t.value) = 36 AND t.key = 'value' AND NOT ${seenSql('t.value', role)}
    UNION ALL
    SELECT k.value FROM ${from}, json_each(${views}) v, (${groupKeyPathsSql}) g, json_each(v.value, g.p) k
    WHERE ${scope} AND k.type = 'text' AND length(k.value) = 36 AND NOT ${seenSql('k.value', role)}`;
}

/** The ids of `candidates` (a JSON array bound as ?1) the caller (?2) may not see (`seenSql`). */
const unseenSql = (role: Role) => `SELECT j.value AS id FROM json_each(?1) j WHERE NOT ${seenSql('j.value', role)}`;

/** The statement answering which of `candidates` the caller may not see (`unseenSql`). */
export const unseenStatement = (d1: D1Database, candidates: string[], by: Caller) => d1.prepare(unseenSql(by.role)).bind(JSON.stringify(candidates), by.id);

export const idsOf = (r: D1Result | undefined) => new Set(((r?.results ?? []) as { id: string }[]).map((x) => x.id));
const union = (a: Set<string>, b: Set<string>) => new Set([...a, ...b]);

/** JSON text of `views` as the caller reads them (`hidden`: page ids they cannot see). */
function maskedText(views: FullView[], hidden: ReadonlySet<string>): string {
  return JSON.stringify(maskHiddenIds(views, hidden));
}

/** Masks the views inside a JSON object text (`{ ..., views }`) only when the caller cannot see some id: the text passes through otherwise. */
export function maskViewsIn(text: string, hidden: ReadonlySet<string>): string {
  if (hidden.size === 0) return text;
  const o = JSON.parse(text) as { views: FullView[] };
  o.views = maskHiddenIds(o.views, hidden);
  return JSON.stringify(o);
}

/** A database's relation targets' schemas (for the formula result types view conditions are checked with), as `?1`'s. */
const targetSchemasSql = (dbExpr: string) =>
  `SELECT d.page_id AS id, d.schema FROM databases d WHERE d.page_id IN (
     SELECT x.value ->> '$.config.target' FROM databases y, json_each(y.schema, '$.properties') x
     WHERE y.page_id = ${dbExpr} AND x.value ->> '$.type' = 'relation')`;

/** The schemas of `dbId`'s relation targets when the cache holds the database and every target, else null. */
function cachedTargets(store: DbCacheStore, dbId: string): Map<string, Schema> | null {
  const db = store.get(dbId);
  if (!db) return null;
  const out = new Map<string, Schema>();
  for (const t of targetsOfSchema(db.schema)) {
    const s = store.get(t)?.schema;
    if (!s) return null;
    out.set(t, s);
  }
  return out;
}

/** Formula result types of `dbId` (its schema read now; its targets' schemas from D1 rows or the cache). */
function typesOf(dbId: string, schema: Schema, targets: D1Result | Map<string, Schema> | undefined): Map<string, FType> {
  const schemas = new Map<string, Schema>(targets instanceof Map ? targets : []);
  if (!(targets instanceof Map)) {
    for (const r of (targets?.results ?? []) as { id: string; schema: string }[]) {
      try {
        schemas.set(r.id, JSON.parse(r.schema) as Schema);
      } catch {
        // A broken schema types its formulas as unknown.
      }
    }
  }
  schemas.set(dbId, schema);
  return formulaTypes(dbId, schemas);
}

const parseViews = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return [];
  }
};

/**
 * PATCH /api/databases/:id/views and PATCH /api/linked-views/:id (Workspace.updateViews): `ops`
 * applied to the set. A database needs `edit` on it, unlocked and live; a link needs `edit` on its
 * host page (unlocked, live) and `view` on its database (live). Answers `{ views, views_version }`
 * (a link: `{ views, version }`) and, for the notice, the database and its views_version.
 */
export async function updateViews(
  d1: D1Database,
  store: DbCacheStore,
  by: Caller,
  target: ViewsTarget,
  ops: unknown,
): Promise<DbResult<{ text: string; db: string; views_version: number }>> {
  const now = Date.now();
  if ('db' in target) {
    const dbId = target.db;
    if (!UUID.test(dbId)) return refuse(404, 'page_not_found');
    // Read straight from D1 (the DO's lock serializes view writes): the cache's catch-up of the
    // rows stays with the calls that recompute what it finds.
    // The relation targets' schemas (formula result types) come from the cache when it holds them
    // all: only the DO writes schemas, so a cached one is current.
    const known = cachedTargets(store, dbId);
    const res = await d1.batch([
      d1.prepare(
        `SELECT p.kind, p.trashed_at, p.locked, p.import_run, ${rankOnPageSql('p', '?2')} AS r, d.schema, d.views, d.views_version
         FROM pages p LEFT JOIN databases d ON d.page_id = p.id WHERE p.id = ?1`,
      ).bind(dbId, by.id),
      // The stored ids the caller gets masked (P5-R41: an update keeps them).
      d1.prepare(hiddenViewIdsSql('databases d', 'd.page_id = ?1', 'd.views', by.role)).bind(dbId, by.id),
      ...(known ? [] : [d1.prepare(targetSchemasSql('?1')).bind(dbId)]),
    ]);
    type DbRead = { kind: string; trashed_at: number | null; locked: number; import_run: string | null; r: number; schema: string | null; views: string | null; views_version: number | null };
    const page = res[0]?.results[0] as DbRead | undefined;
    if (!page || page.r <= 0 || page.trashed_at !== null) return refuse(404, 'page_not_found');
    if (page.kind !== 'database' || page.schema === null) return refuse(400, 'not_a_database');
    const locked = guardWritable(store, [dbId], [], [page]);
    if (locked) return locked;
    if (page.r < EDIT) return refuse(403, 'forbidden');
    if (page.locked) return refuse(409, 'page_locked');
    const schema = parseSchema(page.schema);
    const types = typesOf(dbId, schema, known ?? res[2]);
    const r = applyViewOps(schema, normalizeStoredViews(schema, parseViews(page.views ?? '[]'), types), ops, () => crypto.randomUUID(), types, idsOf(res[1]));
    if (!r.ok) return 'params' in r && r.params ? refuse(viewStatus(r.code), r.code, r.params) : refuse(viewStatus(r.code), r.code);
    const candidates = hiddenPageIds(r.views);
    const guard = `EXISTS (SELECT 1 FROM pages g WHERE g.id = ?1 AND g.kind = 'database' AND g.trashed_at IS NULL AND g.locked = 0 AND ${rankOnPageSql('g', '?2')} >= ${EDIT})`;
    const out = await d1.batch([
      d1.prepare(`UPDATE databases SET views = ?3, views_version = views_version + 1 WHERE page_id = ?1 AND ${guard}`).bind(dbId, by.id, JSON.stringify(r.views)),
      // One change row when the update above wrote: under the DO's lock only it moves views_version
      // to the next value (cheaper than the guard again). meta.seq stays: views are not in the sidebar (F7, P4-R83 I5).
      d1.prepare(
        insertChangesSql(
          `SELECT p.id AS page_id, 'schema' AS kind, p.acl_id, ?2 AS actor_id, ?3 AS at FROM pages p
           WHERE p.id = ?1 AND EXISTS (SELECT 1 FROM databases w WHERE w.page_id = ?1 AND w.views_version = ?4)`,
          by,
        ),
      ).bind(dbId, by.id, now, (page.views_version ?? 0) + 1),
      d1.prepare(`SELECT views_version FROM databases WHERE page_id = ?1`).bind(dbId),
      ...(candidates.length ? [d1.prepare(unseenSql(by.role)).bind(JSON.stringify(candidates), by.id)] : []),
    ]);
    if ((out[0]?.meta.changes ?? 0) === 0) return refuse(409, 'page_conflict');
    const version = (out[2]?.results[0] as { views_version: number } | undefined)?.views_version ?? (page.views_version ?? 0) + 1;
    const cached = store.get(dbId);
    if (cached) {
      cached.views = r.views;
      cached.views_version = version;
    }
    // Masked with the stored unseen ids (those a save just kept) and the new set's (review N2).
    return ok({ text: `{"views":${maskedText(r.views, union(idsOf(res[1]), idsOf(out[3])))},"views_version":${version}}`, db: dbId, views_version: version });
  }

  const linkId = target.link;
  if (!UUID.test(linkId)) return refuse(404, 'page_not_found');
  const res = await d1.batch([
    d1.prepare(
      `SELECT l.views, l.version, l.database_id, l.host_id, h.locked AS h_locked, h.trashed_at AS h_trashed, h.import_run, ${rankOnPageSql('h', '?2')} AS hr,
              dp.trashed_at AS d_trashed, ${rankOnPageSql('dp', '?2')} AS dr, d.schema, d.views_version, NOT ${templateFreeSql('dp')} AS d_tpl
       FROM linked_views l JOIN pages h ON h.id = l.host_id JOIN pages dp ON dp.id = l.database_id JOIN databases d ON d.page_id = l.database_id
       WHERE l.id = ?1 AND l.deleted_at IS NULL`,
    ).bind(linkId, by.id),
    d1.prepare(targetSchemasSql('(SELECT database_id FROM linked_views WHERE id = ?1)')).bind(linkId),
    d1.prepare(hiddenViewIdsSql('linked_views l', 'l.id = ?1', 'l.views', by.role)).bind(linkId, by.id),
  ]);
  type LinkRead = {
    views: string; version: number; database_id: string; host_id: string; h_locked: number; h_trashed: number | null; import_run: string | null; hr: number;
    d_trashed: number | null; dr: number; schema: string; views_version: number; d_tpl: number;
  };
  const l = res[0]?.results[0] as LinkRead | undefined;
  // A host or database the caller cannot see answers as a link that does not exist (neither is named).
  // A link showing template content does not exist for a token (P7-R68, final review F2).
  if (!l || l.hr <= 0 || l.dr <= 0 || l.h_trashed !== null || l.d_trashed !== null || (l.d_tpl && noTemplatesFor(by))) return refuse(404, 'page_not_found');
  // A link's views live on its host: a host of the open import run is read-only (Plan 8 F6); a link of an imported database elsewhere is not.
  const hostLocked = guardWritable(store, [], [], [l]);
  if (hostLocked) return hostLocked;
  if (l.hr < EDIT) return refuse(403, 'forbidden');
  if (l.h_locked) return refuse(409, 'page_locked');
  const schema = parseSchema(l.schema);
  const types = typesOf(l.database_id, schema, res[1]);
  // Schema ops never write link sets: each write normalizes (and so prunes) the stored set afresh (review I4).
  const current = normalizeStoredViews(schema, parseViews(l.views), types);
  const r = applyViewOps(schema, current, ops, () => crypto.randomUUID(), types, idsOf(res[2]));
  if (!r.ok) return 'params' in r && r.params ? refuse(viewStatus(r.code), r.code, r.params) : refuse(viewStatus(r.code), r.code);
  const candidates = hiddenPageIds(r.views);
  const guard = `EXISTS (SELECT 1 FROM pages g WHERE g.id = ?4 AND g.trashed_at IS NULL AND g.locked = 0 AND ${rankOnPageSql('g', '?2')} >= ${EDIT})
    AND EXISTS (SELECT 1 FROM pages k WHERE k.id = ?5 AND k.kind = 'database' AND k.trashed_at IS NULL AND ${rankOnPageSql('k', '?2')} >= ${VIEW})`;
  const out = await d1.batch([
    d1.prepare(`UPDATE linked_views SET views = ?3, version = version + 1, edited_at = ?6 WHERE id = ?1 AND database_id = ?5 AND deleted_at IS NULL AND ${guard}`)
      .bind(linkId, by.id, JSON.stringify(r.views), l.host_id, l.database_id, now),
    // As for a database: the link's version moved to the next value only by the update above.
    d1.prepare(
      insertChangesSql(
        `SELECT p.id AS page_id, 'schema' AS kind, p.acl_id, ?2 AS actor_id, ?3 AS at FROM pages p
         WHERE p.id = ?4 AND EXISTS (SELECT 1 FROM linked_views w WHERE w.id = ?1 AND w.version = ?5)`,
        by,
      ),
    ).bind(linkId, by.id, now, l.host_id, l.version + 1),
    d1.prepare(`SELECT version FROM linked_views WHERE id = ?1`).bind(linkId),
    ...(candidates.length ? [d1.prepare(unseenSql(by.role)).bind(JSON.stringify(candidates), by.id)] : []),
  ]);
  if ((out[0]?.meta.changes ?? 0) === 0) return refuse(409, 'page_conflict');
  const version = (out[2]?.results[0] as { version: number } | undefined)?.version ?? l.version + 1;
  return ok({ text: `{"views":${maskedText(r.views, union(idsOf(res[2]), idsOf(out[3])))},"version":${version}}`, db: l.database_id, views_version: l.views_version });
}

function parseSchema(text: string): Schema {
  try {
    const s = JSON.parse(text) as Schema;
    if (Array.isArray(s.properties)) return { properties: s.properties, sub_items: s.sub_items ?? null };
  } catch {
    // Falls through.
  }
  return { properties: [], sub_items: null };
}

/** A link as the API returns it, built by D1 (`l` is the linked_views row). */
export const linkJsonSql = (l: string) =>
  `json_object('id', ${l}.id, 'host', ${l}.host_id, 'block', ${l}.block_id, 'database', ${l}.database_id, 'views', json(${l}.views))`;

export type NewLink = { host: string; block: string; database: string; copy_from?: string };

/**
 * POST /api/linked-views (Workspace.createLinkedView): the link of block `block` on page `host`
 * to `database`, idempotent on (host, block): an existing link is answered unchanged (F15). Its
 * first view is a copy of the database's first view with a new id (with no load limit there, 25:
 * `embeddedView`, P5-R83); `copy_from` copies that link's set as it is instead, only when the caller can see that link's host and database and it shows the same
 * database (otherwise the database's first view). Needs `edit` on the host (unlocked, live) and
 * `view` on the database (live); at most 50 links on a host. Answers `{ link }`.
 */
export async function createLinkedView(d1: D1Database, by: Caller, input: NewLink, store?: DbCacheStore): Promise<DbResult<string>> {
  const { host, block, database } = input;
  if (!UUID.test(host) || !UUID.test(database)) return refuse(404, 'page_not_found');
  const copyFrom = input.copy_from !== undefined && UUID.test(input.copy_from) ? input.copy_from : null;
  const linkHidden = (where: string) => hiddenViewIdsSql('linked_views l', where, 'l.views', by.role);
  const res = await d1.batch([
    d1.prepare(`SELECT ${linkJsonSql('l')} AS j, l.database_id, l.deleted_at FROM linked_views l WHERE l.host_id = ?1 AND l.block_id = ?3`).bind(host, by.id, block),
    d1.prepare(
      `SELECT p.trashed_at, p.locked, p.import_run, ${rankOnPageSql('p', '?2')} AS r, (SELECT COUNT(*) FROM linked_views WHERE host_id = ?1 AND deleted_at IS NULL) AS n FROM pages p WHERE p.id = ?1`,
    ).bind(host, by.id),
    d1.prepare(
      `SELECT p.kind, p.trashed_at, ${rankOnPageSql('p', '?2')} AS r, d.schema, d.views FROM pages p JOIN databases d ON d.page_id = p.id WHERE p.id = ?1`,
    ).bind(database, by.id),
    d1.prepare(
      `SELECT l.views, l.database_id, ${rankOnPageSql('h', '?2')} AS hr, ${rankOnPageSql('dp', '?2')} AS dr
       FROM linked_views l JOIN pages h ON h.id = l.host_id JOIN pages dp ON dp.id = l.database_id WHERE l.id = ?1`,
    ).bind(copyFrom, by.id),
    d1.prepare(linkHidden('l.host_id = ?1 AND l.block_id = ?3')).bind(host, by.id, block),
    // The database's relation targets: the copied views are normalized with formula result types (review M1).
    d1.prepare(targetSchemasSql('?1')).bind(database),
  ]);
  const h = res[1]?.results[0] as { trashed_at: number | null; locked: number; import_run: string | null; r: number; n: number } | undefined;
  const d = res[2]?.results[0] as { kind: string; trashed_at: number | null; r: number; schema: string; views: string } | undefined;
  if (!h || h.r <= 0 || h.trashed_at !== null || !d || d.kind !== 'database' || d.r < VIEW || d.trashed_at !== null) return refuse(404, 'page_not_found');
  // An existing link is answered unchanged, even on a host locked since (review M5).
  const existing = res[0]?.results[0] as { j: string; database_id: string; deleted_at: number | null } | undefined;
  if (existing && existing.deleted_at === null) {
    // The block already shows another database: never answer with that one.
    if (existing.database_id !== database) return refuse(409, 'page_conflict');
    return ok(`{"link":${maskViewsIn(existing.j, idsOf(res[4]))}}`);
  }
  if (existing && existing.database_id !== database) return refuse(409, 'page_conflict');
  const locked = guardWritable(store, [], [], [h]);
  if (locked) return locked;
  if (h.r < EDIT) return refuse(403, 'forbidden');
  if (h.locked) return refuse(409, 'page_locked');
  if (h.n >= MAX_LINKED_VIEWS_PER_HOST) return refuse(400, 'linked_view_limit', { max: MAX_LINKED_VIEWS_PER_HOST });
  // The block came back (undo, a cut pasted on its page; P5-R77): its own row lives again, settings and all.
  if (existing) return reviveLink(d1, by, input, idsOf(res[4]));

  const schema = parseSchema(d.schema);
  const types = typesOf(database, schema, res[5]);
  const fresh = (list: FullView[]) => list.map((v) => ({ ...v, id: crypto.randomUUID() }));
  const source = res[3]?.results[0] as { views: string; database_id: string; hr: number; dr: number } | undefined;
  let views: FullView[];
  if (source && source.hr > 0 && source.dr > 0 && source.database_id === database) views = fresh(normalizeStoredViews(schema, parseViews(source.views), types));
  else {
    const all = parseViews(d.views);
    // The database's first view as a block shows it: 25 rows unless it set its own limit (P5-R83, review I1).
    views = fresh(normalizeStoredViews(schema, Array.isArray(all) ? all.slice(0, 1) : [], types)).map(embeddedView);
  }
  if (views.length === 0) views = [embeddedView(defaultView('table', schema, { id: crypto.randomUUID(), name: '' }))];

  const id = crypto.randomUUID();
  const now = Date.now();
  const guard = `EXISTS (SELECT 1 FROM pages g WHERE g.id = ?1 AND g.trashed_at IS NULL AND g.locked = 0 AND ${rankOnPageSql('g', '?2')} >= ${EDIT})
    AND EXISTS (SELECT 1 FROM pages k WHERE k.id = ?4 AND k.kind = 'database' AND k.trashed_at IS NULL AND ${rankOnPageSql('k', '?2')} >= ${VIEW})
    AND (SELECT COUNT(*) FROM linked_views WHERE host_id = ?1 AND deleted_at IS NULL) < ${MAX_LINKED_VIEWS_PER_HOST}`;
  const out = await d1.batch([
    d1.prepare(
      `INSERT OR IGNORE INTO linked_views (id, host_id, block_id, database_id, views, version, created_by, created_at, edited_at)
       SELECT ?5, ?1, ?3, ?4, ?6, 0, ?2, ?7, ?7 WHERE ${guard}`,
    ).bind(host, by.id, block, database, id, JSON.stringify(views), now),
    // One 'schema' change on the host, only when this call made the link.
    d1.prepare(insertChangesSql(`SELECT p.id AS page_id, 'schema' AS kind, p.acl_id, ?2 AS actor_id, ?3 AS at FROM pages p WHERE p.id = ?1 AND EXISTS (SELECT 1 FROM linked_views WHERE id = ?4)`, by))
      .bind(host, by.id, now, id),
    d1.prepare(`SELECT ${linkJsonSql('l')} AS j, l.database_id FROM linked_views l WHERE l.host_id = ?1 AND l.block_id = ?3`).bind(host, by.id, block),
    d1.prepare(linkHidden('l.host_id = ?1 AND l.block_id = ?3')).bind(host, by.id, block),
  ]);
  const made = out[2]?.results[0] as { j: string; database_id: string } | undefined;
  if (!made || made.database_id !== database) return refuse(409, 'page_conflict');
  return ok(`{"link":${maskViewsIn(made.j, idsOf(out[3]))}}`);
}

/** The guard of a link's host for writes: live, unlocked, `edit` for caller ?2. */
const hostEditSql = (host: string) =>
  `EXISTS (SELECT 1 FROM pages g WHERE g.id = ${host} AND g.trashed_at IS NULL AND g.locked = 0 AND ${rankOnPageSql('g', '?2')} >= ${EDIT})`;

/**
 * A soft-deleted link whose block came back (createLinkedView, P5-R77): `deleted_at` cleared, its
 * views as they were, one 'schema' change on the host. The caller's rights were checked; the
 * batch guards them again with the live-link limit. Answers `{ link }`.
 */
async function reviveLink(d1: D1Database, by: Caller, input: NewLink, unseen: ReadonlySet<string>): Promise<DbResult<string>> {
  const { host, block, database } = input;
  const now = Date.now();
  const guard = `${hostEditSql('?1')}
    AND EXISTS (SELECT 1 FROM pages k WHERE k.id = ?4 AND k.kind = 'database' AND k.trashed_at IS NULL AND ${rankOnPageSql('k', '?2')} >= ${VIEW})
    AND (SELECT COUNT(*) FROM linked_views WHERE host_id = ?1 AND deleted_at IS NULL) < ${MAX_LINKED_VIEWS_PER_HOST}`;
  const out = await d1.batch([
    d1.prepare(
      insertChangesSql(
        `SELECT p.id AS page_id, 'schema' AS kind, p.acl_id, ?2 AS actor_id, ?5 AS at FROM pages p
         WHERE p.id = ?1 AND ${guard} AND EXISTS (SELECT 1 FROM linked_views WHERE host_id = ?1 AND block_id = ?3 AND deleted_at IS NOT NULL)`,
        by,
      ),
    ).bind(host, by.id, block, database, now),
    d1.prepare(`UPDATE linked_views SET deleted_at = NULL, edited_at = ?5 WHERE host_id = ?1 AND block_id = ?3 AND database_id = ?4 AND deleted_at IS NOT NULL AND ${guard}`)
      .bind(host, by.id, block, database, now),
    d1.prepare(`SELECT ${linkJsonSql('l')} AS j, l.deleted_at FROM linked_views l WHERE l.host_id = ?1 AND l.block_id = ?3`).bind(host, by.id, block),
  ]);
  const made = out[2]?.results[0] as { j: string; deleted_at: number | null } | undefined;
  if (!made || made.deleted_at !== null) return refuse(409, 'page_conflict');
  return ok(`{"link":${maskViewsIn(made.j, unseen)}}`);
}

/**
 * DELETE /api/linked-views/:id (Workspace.deleteLinkedView, Plan 5 Task 10, F15, P5-R77): a linked
 * view block deleted in the editor soft-deletes its own row: only the row of block `at.block` on
 * page `at.host` (a pasted copy naming another page's link deletes nothing). Needs `edit` on the
 * host (unlocked, live); no such live row, or a host the caller cannot see → 404 page_not_found.
 * Logs one 'schema' change on the host. One D1 call. Answers `{ ok: true }`.
 */
export async function deleteLinkedView(d1: D1Database, by: Caller, linkId: string, at: { block: string; host: string }, store?: DbCacheStore): Promise<DbResult<string>> {
  if (!UUID.test(linkId) || !UUID.test(at.host)) return refuse(404, 'page_not_found');
  const now = Date.now();
  // A link showing template content does not exist for a token (P7-R68, final review F2).
  const free = noTemplatesFor(by) ? ` AND EXISTS (SELECT 1 FROM pages t WHERE t.id = l.database_id AND ${templateFreeSql('t')})` : '';
  const mine = `l.id = ?1 AND l.block_id = ?4 AND l.host_id = ?5 AND l.deleted_at IS NULL${free}`;
  const res = await d1.batch([
    d1.prepare(`SELECT h.trashed_at, h.locked, h.import_run, ${rankOnPageSql('h', '?2')} AS hr FROM linked_views l JOIN pages h ON h.id = l.host_id WHERE ${mine}`)
      .bind(linkId, by.id, now, at.block, at.host),
    // The change first: it reads the link the update below marks.
    d1.prepare(
      insertChangesSql(
        `SELECT p.id AS page_id, 'schema' AS kind, p.acl_id, ?2 AS actor_id, ?3 AS at FROM linked_views l JOIN pages p ON p.id = l.host_id
         WHERE ${mine} AND ${hostEditSql('l.host_id')}`,
        by,
      ),
    ).bind(linkId, by.id, now, at.block, at.host),
    d1.prepare(
      `UPDATE linked_views SET deleted_at = ?3 WHERE id IN (SELECT l.id FROM linked_views l WHERE ${mine} AND ${hostEditSql('l.host_id')})`,
    ).bind(linkId, by.id, now, at.block, at.host),
  ]);
  const h = res[0]?.results[0] as { trashed_at: number | null; locked: number; import_run: string | null; hr: number } | undefined;
  if (!h || h.hr <= 0 || h.trashed_at !== null) return refuse(404, 'page_not_found');
  const locked = guardWritable(store, [], [], [h]);
  if (locked) return locked;
  if (h.hr < EDIT) return refuse(403, 'forbidden');
  if (h.locked) return refuse(409, 'page_locked');
  if ((res[2]?.meta.changes ?? 0) === 0) return refuse(409, 'page_conflict');
  return ok('{"ok":true}');
}
