import {
  cleanName,
  convertValue,
  createTypeEnv,
  foldCase,
  nameOf,
  randomId,
  PROPERTY_TYPES,
  renameInFormula,
  ROLLUP_FUNCTIONS_BY_TYPE,
  hiddenPageIds,
  maskHiddenIds,
  rowAccessChanged,
  rowAccessSpec,
  normalizeLayout,
  pruneViews,
  validateSchema,
  type View,
  type ConvertCtx,
  type ErrorCode,
  type FType,
  type Option,
  type PropertyDef,
  type PropertyType,
  type RowLayout,
  type Schema,
  type StatusConfig,
  isObj,
  SEARCHED_TYPES,
  searchPropsText,
  TEMPLATE_ME,
  TEMPLATE_NOW,
  TEMPLATE_TODAY,
} from '@ernation/shared';
import { myAclsSql, pageAccess, rankOf, rankOnPageSql, UUID } from '../acl/acl';
import { guardWritable } from '../import/lock';
import { listableUserSql } from '../users/routes';
import { insertChangesSql } from '../changes';
import { parentItemOf, ROW_COLUMNS, type DbCacheStore, type PageRowOut } from './cache';
import { formulaCycles } from './compute';
import { hiddenViewIdsSql, idsOf, unseenStatement } from './views';
import { hideTargets } from './schema-mask';
import { mirror, type RowLookup } from './relations';
import { grantRefusal, GRANT_ROWS_PER_PAIR, pairsOf, ROW_ACCESS_MAX_GRANTS, rowAccessPairsStatement, type GrantBudget } from './row-access';
import { ok, refuse, type DbResult } from './result';
import type { Caller } from './stub';

// Schema changes of a database (spec §4, Plan 4 Task 5), run inside the Workspace DO's lock. One
// call takes up to 20 operations and applies them all or none: one D1 batch reads what they need
// (the database, its relation targets, the databases that can reach it, its rows), the new
// schemas are built and validated here, and one D1 batch writes them, guarded by the same rule
// the read checked (`edit` on the database, unlocked, live). Each written database moves its
// `version` once and logs one 'schema' change.

/** The view type lives in shared/src/views (Plan 5 F9); re-exported for Plan 4's importers. */
export type { View } from '@ernation/shared';

export type PropertyInput = { name: string; type: PropertyType; config?: object; two_way?: boolean; partner_name?: string };
export type SchemaOp =
  | { op: 'add'; property: PropertyInput; after?: string | null }
  | { op: 'update'; id: string; name?: string; description?: string | null; config?: object; two_way?: boolean; partner_name?: string }
  | { op: 'change_type'; id: string; type: PropertyType; config?: object; two_way?: boolean; partner_name?: string }
  | { op: 'delete'; id: string }
  | { op: 'move'; id: string; after: string | null }
  | { op: 'sub_items'; on: boolean; parent_name?: string; children_name?: string };

export const MAX_SCHEMA_OPS = 20;
/** The JSON of one bulk row statement (a D1 value holds at most 2 MB); schema ops and row writes share it. */
export const CHUNK_JSON = 1_500_000;
const EDIT = rankOf('edit');
const FULL = rankOf('full');
/** Plan 5b Task 5: the grant cap and the pair count (databases/row-access.ts), here where the plan names them. */
export { ROW_ACCESS_MAX_GRANTS, rowAccessPairsStatement };
const DEFAULT_PARENT_NAME = 'Üst öğe';
const DEFAULT_CHILDREN_NAME = 'Alt öğeler';
const UNTITLED = 'Adsız';

/** The HTTP status of a schema refusal (Task 1's codes). */
export function schemaStatus(code: ErrorCode): number {
  if (code === 'property_name_taken' || code === 'unique_id_exists' || code === 'unique_id_prefix_taken' || code === 'page_locked' || code === 'conversion_restricted' || code === 'schema_conflict' || code === 'import_locked') return 409;
  if (code === 'property_not_found' || code === 'page_not_found') return 404;
  if (code === 'forbidden') return 403;
  return 400;
}

class Refused extends Error {
  constructor(readonly code: ErrorCode, readonly params?: Record<string, string | number>) {
    super(code);
  }
}
function stop(code: ErrorCode, params?: Record<string, string | number>): never {
  throw new Refused(code, params);
}

const isType = (v: unknown): v is PropertyType => (PROPERTY_TYPES as readonly unknown[]).includes(v);
const optStr = (v: unknown) => v === undefined || typeof v === 'string';
/** The two-way fields of `update` and `change_type` (Plan 5 Task 9b): shapes only. */
const twoWayOk = (o: Record<string, unknown>) => (o.two_way === undefined || typeof o.two_way === 'boolean') && optStr(o.partner_name);

/** Untrusted ops → SchemaOp[] (shapes only; meaning is checked against the schema). */
export function parseOps(raw: unknown): SchemaOp[] | null {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_SCHEMA_OPS) return null;
  const out: SchemaOp[] = [];
  for (const o of raw) {
    if (!isObj(o)) return null;
    const idOk = typeof o.id === 'string' && o.id.length > 0;
    const cfgOk = o.config === undefined || isObj(o.config);
    switch (o.op) {
      case 'add': {
        const p = o.property;
        if (!isObj(p) || typeof p.name !== 'string' || !isType(p.type) || !(p.config === undefined || isObj(p.config))) return null;
        if (!(p.two_way === undefined || typeof p.two_way === 'boolean') || !optStr(p.partner_name)) return null;
        if (!(o.after === undefined || o.after === null || typeof o.after === 'string')) return null;
        out.push({ op: 'add', property: p as PropertyInput, after: o.after as string | null | undefined });
        break;
      }
      case 'update':
        if (!idOk || !cfgOk || !optStr(o.name) || !(o.description === undefined || o.description === null || typeof o.description === 'string') || !twoWayOk(o)) return null;
        out.push(o as SchemaOp);
        break;
      case 'change_type':
        if (!idOk || !cfgOk || !isType(o.type) || !twoWayOk(o)) return null;
        out.push(o as SchemaOp);
        break;
      case 'delete':
        if (!idOk) return null;
        out.push({ op: 'delete', id: o.id as string });
        break;
      case 'move':
        if (!idOk || !(o.after === null || typeof o.after === 'string')) return null;
        out.push({ op: 'move', id: o.id as string, after: o.after as string | null });
        break;
      case 'sub_items':
        if (typeof o.on !== 'boolean' || !optStr(o.parent_name) || !optStr(o.children_name)) return null;
        out.push(o as SchemaOp);
        break;
      default:
        return null;
    }
  }
  return out;
}

/** A database the batch read, and the copies the ops change. */
type Work = {
  id: string;
  title: string;
  trashed: boolean;
  locked: boolean;
  /** The open Notion import run that made it (Plan 8 F6): its schema is read-only, a two-way partner included. */
  import_run: string | null;
  /** The caller's rank on it (0 for databases read only as dependants). */
  r: number;
  version: number;
  /** `layout`: the stored layout normalized for the schema read, `layoutText` the stored text itself. */
  before: { schema: string; views: string; layout: string; layoutText: string };
  schema: Schema;
  views: View[];
  /** The row page layout (Plan 5 Task 9): a deleted or retyped property leaves it. */
  layout: RowLayout;
  /** Property ids whose deletion or new type may break view conditions. */
  touched: Set<string>;
};

type DbRead = {
  id: string; schema: string; views: string; layout: string | null; version: number; title: string; trashed_at: number | null; locked: number; r: number; uid_prefix?: string | null; schema_version?: number;
  import_run: string | null;
};
/** An account; `listable`: 1 when the actor may list it (list-users' set, P4-R64). */
type UserRead = { id: string; name: string; email: string; listable: number | null };
type RowRead = PageRowOut & { search_props?: string | null };
/** A row as the ops change it: its stored values (`props`), and the columns automatic and computed properties read. */
type RowWork = Omit<RowRead, 'props' | 'computed'> & { props: Record<string, unknown>; computed: Record<string, unknown>; before: string; num?: number };

const parse = <T>(text: string, fallback: T): T => {
  try {
    const v = JSON.parse(text) as unknown;
    return v !== null && typeof v === 'object' ? (v as T) : fallback;
  } catch {
    return fallback;
  }
};

function workOf(d: DbRead): Work {
  const schema = parse<Schema>(d.schema, { properties: [], sub_items: null });
  if (!Array.isArray(schema.properties)) schema.properties = [];
  if (schema.sub_items === undefined) schema.sub_items = null;
  const views = parse<View[]>(d.views, []);
  const layout = normalizeLayout(schema, parse<Record<string, unknown>>(d.layout ?? '{}', {}));
  return {
    id: d.id, title: d.title, trashed: d.trashed_at !== null, locked: !!d.locked, import_run: d.import_run ?? null, r: d.r, version: d.version,
    before: { schema: JSON.stringify(schema), views: JSON.stringify(Array.isArray(views) ? views : []), layout: JSON.stringify(layout), layoutText: d.layout ?? '{}' },
    schema, views: Array.isArray(views) ? views : [], layout, touched: new Set(),
  };
}

/** The schema of a database that no longer exists: enough for its old relations to validate. */
const GONE: Schema = { properties: [{ id: 'title', name: UNTITLED, type: 'title', config: {} }], sub_items: null };

/** Relation, rollup and formula properties go through the schema route (POST /api/databases refuses them). */
export const LINKED_TYPES: ReadonlySet<PropertyType> = new Set(['relation', 'rollup', 'formula']);

/**
 * The computed values of a database's rows as the actor reads them (P4-R68; query.ts `actorView`):
 * `change_type` from a formula or rollup converts these, so a value the actor could not read (a
 * hidden row's title, the email of someone they may not list, a hidden page) converts as empty, and
 * one they can read converts as if they had typed it.
 */
export type ActorView = {
  /**
   * Statements for the op's read batch, when the DO already holds the database and one of `retyped`
   * is computed there; `options`: a type change goes into options (the ranks it checks ride too).
   */
  stmts(retyped: string[], options: boolean): D1PreparedStatement[];
  /**
   * After the access check (`own`: the actor's rank on the database's ACL, which most rows share):
   * per row of `rows`, the values of `props` the actor may read (`values`; a masked one is absent).
   * For each of `options` (computed properties going into options, P4-R70), from the schemas and
   * ACLs only: whether the actor sees every row of every database its dependency paths reach, and
   * whether it calls email() (`reach`).
   */
  values(
    res: D1Result[],
    props: ReadonlySet<string>,
    rows: PageRowOut[],
    own: { acl: string; rank: number },
    options: ReadonlySet<string>,
  ): Promise<{ values: Map<string, Record<string, unknown>>; reach: Map<string, { seesAll: boolean; emails: boolean }> }>;
};

/**
 * Applies `ops` to database `dbId` for `by`. Reads in one D1 batch and writes in one; the cache
 * entries of every database written are updated in place (P4-R31). `onWritten` gets the
 * databases written with their new schemas (the DO recomputes their formulas and rollups).
 * `view`: the actor's masking of computed values a `change_type` converts; without it they convert as empty.
 * `ifVersion`: the databases.schema_version the caller built the ops on; another answers 409 schema_conflict.
 */
export async function updateSchema(
  d1: D1Database,
  cache: DbCacheStore,
  by: Caller,
  dbId: string,
  rawOps: unknown,
  onWritten?: (written: { id: string; schema: Schema; schema_version?: number; views_version?: number }[]) => void,
  view?: ActorView,
  ifVersion?: number,
  /** The workspace's zone (WORKSPACE_TZ): instants a conversion makes carry it (P5-R75). */
  tz = 'UTC',
  /**
   * The person's hour budget of rows written by copies (P5b-R42): grants the ops make are asked
   * about first, at GRANT_ROWS_PER_PAIR rows a pair, and `rows` is set to what to log once written.
   */
  grant?: { budget: GrantBudget; rows?: number },
): Promise<DbResult<{ schema: Schema; views: View[]; version: number; schema_version: number }>> {
  const list = parseOps(rawOps);
  if (!UUID.test(dbId)) return refuse(404, 'page_not_found');
  if (!list) return refuse(400, 'invalid_schema');

  // What the ops need to read.
  const newTargets = new Set<string>();
  const prefixes = new Set<string>();
  let renames = false;
  let reshapes = false; // deletes and type changes: dependants' rollups may need repair
  let needRows = false;
  const retyped: string[] = [];
  for (const o of list) {
    const cfg = 'config' in o && isObj(o.config) ? (o.config as Record<string, unknown>) : o.op === 'add' && isObj(o.property.config) ? (o.property.config as Record<string, unknown>) : {};
    const type = o.op === 'add' ? o.property.type : o.op === 'change_type' ? o.type : null;
    if (type === 'relation' && typeof cfg.target === 'string') newTargets.add(cfg.target);
    if (typeof cfg.prefix === 'string') prefixes.add(cfg.prefix);
    if (type === 'unique_id') needRows = true;
    if (o.op === 'update' && o.name !== undefined) renames = true;
    // Removed options leave the rows' cells (I3): an options edit reads the rows.
    if (o.op === 'update' && 'options' in cfg) needRows = true;
    if (o.op === 'delete' || o.op === 'change_type') reshapes = true;
    // A text value search reads leaves search_props with its property (Plan 6 F11): the rows are read
    // to rewrite it (an uncached schema cannot tell the type, so they are read then too).
    if (o.op === 'delete') {
      const known = cache.get(dbId)?.schema.properties.find((p) => p.id === o.id);
      if (!known || SEARCHED_TYPES.has(known.type)) needRows = true;
    }
    // Switching two-way on fills the partner from every row's links; off may clear a partner
    // within this database, and drops one elsewhere (its dependants' rollups are repaired).
    if (o.op === 'update' && o.two_way !== undefined) {
      needRows = true;
      if (!o.two_way) reshapes = true;
    }
    if (o.op === 'change_type') {
      needRows = true;
      retyped.push(o.id);
    }
  }
  for (const t of newTargets) if (!UUID.test(t)) return refuse(404, 'page_not_found');

  const dbCols = (rank: string) =>
    `d.page_id AS id, d.schema, d.views, d.layout, d.version, p.title, p.trashed_at, p.locked, p.import_run, ${rank} AS r`;
  const extra: D1PreparedStatement[] = [
    d1.prepare(`SELECT ${dbCols('0')}, d.uid_prefix, d.schema_version FROM databases d JOIN pages p ON p.id = d.page_id WHERE d.page_id = ?1`).bind(dbId),
    // Its relation targets and the new ones, with the caller's rank on each.
    d1.prepare(
      `SELECT ${dbCols(rankOnPageSql('p', '?3'))} FROM databases d JOIN pages p ON p.id = d.page_id AND p.kind = 'database'
       WHERE d.page_id <> ?1 AND d.page_id IN (
         SELECT x.value ->> '$.config.target' FROM databases y, json_each(y.schema, '$.properties') x
         WHERE (y.page_id = ?1 OR y.page_id IN (SELECT value FROM json_each(?2))) AND x.value ->> '$.type' = 'relation'
         UNION SELECT value FROM json_each(?2))`,
    ).bind(dbId, JSON.stringify([...newTargets]), by.id),
  ];
  const at = { dependants: -1, rows: -1, titles: -1, users: -1, prefixes: -1, view: -1, ranks: -1, everyone: -1, hidden: -1 };
  if (renames || reshapes) {
    // Every database that can reach this one through relations (P4-R31: read in the op's batch,
    // cached or not), with the caller's rank on each (P4-R83 I4: one the ops alter needs `edit`).
    // The LIKE prefilter keeps json_each off schemas that never name the id.
    at.dependants = extra.length;
    extra.push(
      d1.prepare(
        `WITH RECURSIVE reach(id) AS (
           SELECT ?1
           UNION SELECT d.page_id FROM reach r JOIN databases d ON d.schema LIKE '%' || r.id || '%'
             AND EXISTS (SELECT 1 FROM json_each(d.schema, '$.properties') x WHERE x.value ->> '$.config.target' = r.id))
         SELECT ${dbCols(rankOnPageSql('p', '?2'))} FROM reach JOIN databases d ON d.page_id = reach.id JOIN pages p ON p.id = d.page_id WHERE reach.id <> ?1`,
      ).bind(dbId, by.id),
    );
  }
  if (needRows) {
    at.rows = extra.length;
    extra.push(
      d1.prepare(`SELECT ${ROW_COLUMNS}, search_props FROM pages WHERE parent_id = ?1 AND kind = 'row'`).bind(dbId),
    );
  }
  if (retyped.length > 0) {
    // A relation turned into text shows the titles of the pages the caller can see.
    at.titles = extra.length;
    extra.push(
      d1.prepare(
        `SELECT p.id, p.title FROM pages p WHERE p.kind = 'row' AND p.trashed_at IS NULL AND p.template = 0 AND p.parent_id IN (
           SELECT x.value ->> '$.config.target' FROM databases y, json_each(y.schema, '$.properties') x
           WHERE y.page_id = ?1 AND x.value ->> '$.type' = 'relation' AND x.value ->> '$.id' IN (SELECT value FROM json_each(?2)))
         AND ${rankOnPageSql('p', '?3')} > 0`,
      ).bind(dbId, JSON.stringify(retyped), by.id),
    );
    at.users = extra.length;
    // Every account: a cell keeps a disabled member's name (display, ids). Only text → people
    // picks, and only among the people the actor may list (`listable`, convertRows).
    extra.push(d1.prepare(`SELECT u.id, u.name, u.email, ${listableUserSql('u', '?1', by.role)} AS listable FROM users u`).bind(by.id));
  }
  if (prefixes.size > 0) {
    at.prefixes = extra.length;
    extra.push(d1.prepare(`SELECT uid_prefix FROM databases WHERE page_id <> ?1 AND uid_prefix IN (SELECT value FROM json_each(?2))`).bind(dbId, JSON.stringify([...prefixes])));
  }

  // A type change into options is decided from ACLs and schemas only (P4-R69, P4-R70): the actor's
  // rank on every row ACL of the database, and for a guest whether they may list every active
  // account, ride in this batch.
  const intoOptions = list.some((o) => o.op === 'change_type' && OPTION_TYPES.has(o.type));
  if (intoOptions) {
    at.ranks = extra.length;
    extra.push(
      // The `r:` entries (the caller's row grants in this database) ride along for the DO (Task 4).
      d1.prepare(`SELECT acl_id, r FROM (${myAclsSql('?1', { databases: 'json_array(?2)' })}) WHERE substr(acl_id, 1, 2) = 'r:' OR acl_id IN (SELECT acl_id FROM pages WHERE parent_id = ?2 AND kind = 'row')`).bind(by.id, dbId),
    );
    if (by.role === 'guest') {
      at.everyone = extra.length;
      extra.push(
        d1.prepare(
          `SELECT NOT EXISTS (SELECT 1 FROM users u WHERE +u.disabled_at IS NULL AND +u.status = 'active' AND COALESCE((${listableUserSql('u', '?1', by.role)}), 0) = 0) AS everyone`,
        ).bind(by.id),
      );
    }
  }
  // The stored views' ids the caller may not see: the answer masks them (F6, review I2).
  at.hidden = extra.length;
  extra.push(d1.prepare(hiddenViewIdsSql('databases d', 'd.page_id = ?1', 'd.views', by.role)).bind(dbId, by.id));
  // A computed value the type change converts is read as the actor reads it (P4-R68); on a warm
  // DO its catch-up and the actor's ranks ride in this batch.
  const viewStmts = retyped.length > 0 && view ? view.stmts(retyped, intoOptions) : [];
  if (viewStmts.length > 0) {
    at.view = extra.length;
    extra.push(...viewStmts);
  }

  const { access, extra: res } = await pageAccess(d1, by, dbId, extra);
  if (!access || access.level === 'none' || access.page.trashed_at !== null) return refuse(404, 'page_not_found');
  const self = res[0]?.results[0] as DbRead | undefined;
  if (access.page.kind !== 'database' || !self) return refuse(400, 'not_a_database');
  const locked = guardWritable(cache, [dbId], [], [access.page]);
  if (locked) return locked;
  if (rankOf(access.level) < EDIT) return refuse(403, 'forbidden');
  if (access.page.locked) return refuse(409, 'page_locked');
  // Built on another schema (P4-R81, P4-R82: `schema_version`, which only a schema change moves):
  // nothing is written; the current schema comes back to rebuild the edit on. Checked inside the
  // DO's lock, which every schema and row write of the database takes.
  const sv = self.schema_version ?? 0;
  if (ifVersion !== undefined && sv !== ifVersion) {
    const current = workOf({ ...self, r: rankOf(access.level) });
    // As GET /api/databases/:id: a related database the caller cannot see is not named (P4-R83 m1).
    const seen = new Set(((res[1]?.results ?? []) as DbRead[]).filter((d) => d.r > 0).map((d) => d.id));
    const schema = hideTargets(current.schema, (t) => t !== dbId && !seen.has(t));
    return { ...refuse(409, 'schema_conflict', { schema_version: sv }), extra: { current_schema: schema, schema_version: sv } };
  }

  const work = new Map<string, Work>();
  const A = workOf({ ...self, r: rankOf(access.level) });
  work.set(dbId, A);
  for (const d of (res[1]?.results ?? []) as DbRead[]) work.set(d.id, workOf(d));
  if (at.dependants >= 0) {
    for (const d of (res[at.dependants]?.results ?? []) as DbRead[]) if (!work.has(d.id)) work.set(d.id, workOf(d));
  }
  const rows = new Map<string, RowWork>();
  const read = (at.rows >= 0 ? res[at.rows]?.results ?? [] : []) as RowRead[];
  for (const r of read) {
    const props = parse<Record<string, unknown>>(r.props ?? '{}', {});
    rows.set(r.id, { ...r, props, computed: parse<Record<string, unknown>>(r.computed ?? '{}', {}), before: JSON.stringify(props) });
  }
  // Formulas and rollups a type change converts: each row's value as the actor reads it (P4-R68).
  const computedRetyped = new Set(
    list.flatMap((o) => {
      const p = o.op === 'change_type' ? find(A.schema, o.id) : undefined;
      return p && (p.type === 'formula' || p.type === 'rollup') ? [p.id] : [];
    }),
  );
  // Computed properties going into options (P4-R70: their reach is checked).
  const optionComputed = new Set(
    list.flatMap((o) => (o.op === 'change_type' && OPTION_TYPES.has(o.type) && computedRetyped.has(o.id) ? [o.id] : [])),
  );
  const seen = computedRetyped.size === 0
    ? { values: new Map<string, Record<string, unknown>>(), reach: new Map<string, { seesAll: boolean; emails: boolean }>() }
    : view
      ? await view.values(at.view >= 0 ? res.slice(at.view, at.view + viewStmts.length) : [], computedRetyped, read, { acl: access.page.acl_id, rank: rankOf(access.level) }, optionComputed)
      : null;
  // Into options (P4-R69, P4-R70): a value the actor cannot see would become an option every reader
  // of the schema sees, and emptying it would destroy what others see. So the conversion is allowed
  // only when, from ACLs and schemas alone (never a value, which the actor's own formula could probe):
  // - the actor sees every row of this database;
  // - for a formula or rollup, every row of every database its dependency paths reach;
  // - for one that calls email() anywhere it reads, the actor may list every active account.
  // Every source needs the first rule: a people source's cells of hidden rows would otherwise become
  // options naming who is on those rows (P4-R71). A same-type change keeps the values.
  if (at.ranks >= 0) {
    const seeing = new Set(((res[at.ranks]?.results ?? []) as { acl_id: string; r: number }[]).filter((x) => x.r > 0).map((x) => x.acl_id));
    const seesOwn = read.every((r) => seeing.has(r.acl_id));
    const everyone = at.everyone < 0 || (res[at.everyone]?.results[0] as { everyone?: number } | undefined)?.everyone === 1;
    for (const o of list) {
      if (o.op !== 'change_type' || !OPTION_TYPES.has(o.type)) continue;
      const p = find(A.schema, o.id);
      if (!p || p.type === o.type) continue;
      const reach = optionComputed.has(p.id) ? seen?.reach.get(p.id) : undefined;
      const allowed = seesOwn && (!optionComputed.has(p.id) || (reach !== undefined && reach.seesAll && (!reach.emails || everyone)));
      if (!allowed) return refuse(409, 'conversion_restricted', { property: p.name });
    }
  }
  if (computedRetyped.size > 0) {
    for (const [id, r] of rows) {
      const mine = seen?.values.get(id);
      r.computed = { ...r.computed };
      for (const p of computedRetyped) {
        if (mine && Object.hasOwn(mine, p)) r.computed[p] = mine[p];
        else delete r.computed[p];
      }
    }
  }
  const titles = new Map(((at.titles >= 0 ? res[at.titles]?.results : []) as { id: string; title: string }[]).map((t) => [t.id, t.title]));
  const users = (at.users >= 0 ? res[at.users]?.results ?? [] : []) as UserRead[];
  const takenPrefixes = new Set(((at.prefixes >= 0 ? res[at.prefixes]?.results : []) as { uid_prefix: string }[]).map((p) => p.uid_prefix));

  const plan: Plan = { twoWayTargets: new Set<string>(), numberRows: false, fills: new Set<string>(), clears: [] };
  const now = Date.now();
  const opTouched = new Set<string>(); // A's properties the ops wrote: validated strictly, never repaired
  try {
    for (const o of list) applyOp(o, { A, work, rows, titles, users, by, plan, opTouched, tz });
    for (const w of work.values()) repair(w, work, w === A ? opTouched : new Set());
    const checked = validateSchema(A.schema, targetsOf(A, work));
    if (!checked.ok) return refuse(schemaStatus(checked.code), checked.code, checked.params);
    A.schema = checked.schema;
    // A database that got a two-way partner is checked whole too (the caller has edit on it).
    for (const t of plan.twoWayTargets) {
      const w = work.get(t)!;
      const r = validateSchema(w.schema, targetsOf(w, work));
      if (!r.ok) return refuse(schemaStatus(r.code), r.code, r.params);
      w.schema = r.schema;
    }
  } catch (e) {
    if (e instanceof Refused) return refuse(schemaStatus(e.code), e.code, e.params);
    throw e;
  }
  // Two-way switched on or off (Task 9b): the partner's values, from the stored links of every row.
  const partnerWrites = partnerValues(A, rows, plan);
  const uid = A.schema.properties.find((p) => p.type === 'unique_id');
  const prefix = uid?.type === 'unique_id' ? uid.config.prefix : null;
  if (prefix !== null && prefix !== (self.uid_prefix ?? null) && takenPrefixes.has(prefix)) return refuse(409, 'unique_id_prefix_taken');

  // Setting or changing a people property's `row_access` hands out access (P5b-R3): `full` on the
  // database, in the write's guard too. Deleting a property or retyping it away from people only
  // removes access, so `edit` may. The grants it makes are counted first (P5b-R15/F10): the pairs
  // the new spec lists over the stored rows, and, for a text property turned into people, the people
  // its conversion put in the rows. Above ROW_ACCESS_MAX_GRANTS nothing is written, nor past the
  // person's hour budget of copy rows (P5b-R42, 429 duplicate_limited).
  const granting = rowAccessChanged(parse<Schema>(A.before.schema, { properties: [], sub_items: null }), A.schema);
  if (granting) {
    if (rankOf(access.level) < FULL) return refuse(403, 'forbidden');
    const spec = rowAccessSpec(A.schema);
    if (spec) {
      const [counted] = await d1.batch([rowAccessPairsStatement(d1, dbId, JSON.stringify(spec))]);
      let steps = pairsOf(counted);
      const converted = new Set(list.flatMap((o) => (o.op === 'change_type' && o.type === 'people' ? [o.id] : [])));
      for (const [prop] of spec) {
        if (!converted.has(prop)) continue;
        for (const r of rows.values()) if (!r.template && Array.isArray(r.props[prop])) steps += r.props[prop].length;
      }
      // The cap (P5b-R15/F10), then the same hour budget as copies (P5b-R42): a level change rewrites every pair.
      const refused = grantRefusal(grant?.budget, steps);
      if (refused) return refused;
      if (grant) grant.rows = GRANT_ROWS_PER_PAIR * steps;
    }
  }

  // A formula or rollup the ops wrote must not reach itself through what it reads, as in Notion
  // (P4-R60 M8). The schemas are the batch's own over the ones the DO holds (a cycle through a
  // database neither has read is caught when it is computed, as a `cycle` value).
  const wroteComputed = [...opTouched].map((id) => find(A.schema, id)).filter((p) => p?.type === 'formula' || p?.type === 'rollup');
  if (wroteComputed.length > 0) {
    const schemas = new Map<string, Schema>([...cache.all()].map((d) => [d.id, d.schema]));
    for (const w of work.values()) schemas.set(w.id, w.schema);
    const cyclic = formulaCycles(schemas).find((c) => c.db === A.id && opTouched.has(c.prop));
    if (cyclic) return refuse(400, 'formula_cycle', { property: find(A.schema, cyclic.prop)!.name });
  }

  // Views: conditions, sorts and groups on a deleted or retyped property, or on a formula (its
  // result type may have moved), are kept only while they still validate (shared pruneViews); a
  // pruned set moves views_version too (Plan 5 F7).
  const schemas = new Map([...work.values()].map((w) => [w.id, w.schema]));
  for (const w of work.values()) if (w.touched.size > 0) w.views = pruneViews(w.schema, w.views, { changed: w.touched, formulaTypes: formulaTypes(w.id, schemas) });
  // The row page layout keeps only what the new schema holds (a deleted property, a relation retyped); it moves views_version too.
  for (const w of work.values()) w.layout = normalizeLayout(w.schema, w.layout);
  const layoutMoved = (w: Work) => JSON.stringify(w.layout) !== w.before.layout;
  // An unmoved layout is written back as stored (never re-encoded): views_version moves only when it changed.
  const layoutText = (w: Work) => (layoutMoved(w) ? JSON.stringify(w.layout) : w.before.layoutText);

  // Rows: converted values and unique numbers, written once each.
  // Templates take no number (F10): only rows are counted.
  const numbered = [...rows.entries()].filter(([, r]) => !r.template);
  if (plan.numberRows) {
    const ordered = numbered.sort(([ia, a], [ib, b]) => a.created_at - b.created_at || (ia < ib ? -1 : ia > ib ? 1 : 0));
    ordered.forEach(([, r], i) => (r.num = i + 1));
  }
  const rowWrites: [string, { p?: Record<string, unknown>; n?: number; sp?: string | null }][] = [];
  for (const [id, r] of rows) {
    const out: { p?: Record<string, unknown>; n?: number; sp?: string | null } = {};
    if (JSON.stringify(r.props) !== r.before) out.p = r.props;
    if (r.num !== undefined) out.n = r.num;
    // Search's copy of the text values follows the new values and schema (Plan 6 F11).
    const sp = searchPropsText(A.schema, r.props) || null;
    if (sp !== (r.search_props ?? null)) out.sp = sp;
    if (out.p || out.n !== undefined || out.sp !== undefined) rowWrites.push([id, out]);
  }

  const written = [...work.values()].filter(
    // Trashed databases too: their formulas and rollups are right again when they come back.
    (w) => w === A || JSON.stringify(w.schema) !== w.before.schema || JSON.stringify(w.views) !== w.before.views || layoutMoved(w),
  );
  const aChanged =
    JSON.stringify(A.schema) !== A.before.schema || JSON.stringify(A.views) !== A.before.views || layoutMoved(A) || rowWrites.length > 0 || prefix !== (self.uid_prefix ?? null);
  const unseen = idsOf(res[at.hidden]);
  if (!aChanged && written.length === 1) return ok({ schema: A.schema, views: maskHiddenIds(A.views, unseen), version: A.version, schema_version: self.schema_version ?? 0 });
  // Another database the ops alter (a partner dropped or made one-way, rollups repaired, formulas
  // renamed in it) is a schema change of that database: `edit` on it and unlocked, as spec §7 asks
  // of every schema change (P4-R83 I4). One the caller cannot see answers as one they only view,
  // whatever its lock (no oracle); its id is already in A's own schema.
  const others = written.filter((w) => w !== A);
  // A database of the open import run is never changed by another's ops (Plan 8 F6: a partner, a repair, a rename).
  const othersLocked = guardWritable(cache, others.map((w) => w.id), [], others);
  if (othersLocked) return othersLocked;
  for (const w of others) if (w.r < EDIT) return refuse(403, 'forbidden');
  for (const w of others) if (w.locked) return refuse(409, 'page_locked');

  // One batch. Every statement carries the guard over ?1 (the database), ?2 (the caller) and ?3
  // ({t: the targets that get a two-way partner, live; o: the other databases written}): a grant
  // revoked or a lock set since the read stops all of it.
  const guard = `EXISTS (SELECT 1 FROM pages g WHERE g.id = ?1 AND g.kind = 'database' AND g.trashed_at IS NULL AND g.locked = 0 AND ${rankOnPageSql('g', '?2')} >= ${granting ? FULL : EDIT})
    AND NOT EXISTS (SELECT 1 FROM json_each(?3, '$.t') t WHERE NOT EXISTS (
      SELECT 1 FROM pages h WHERE h.id = t.value AND h.kind = 'database' AND h.trashed_at IS NULL AND h.locked = 0 AND ${rankOnPageSql('h', '?2')} >= ${EDIT}))
    AND NOT EXISTS (SELECT 1 FROM json_each(?3, '$.o') o WHERE NOT EXISTS (
      SELECT 1 FROM pages h WHERE h.id = o.value AND h.kind = 'database' AND h.locked = 0 AND ${rankOnPageSql('h', '?2')} >= ${EDIT}))`;
  const base = [dbId, by.id, JSON.stringify({ t: [...plan.twoWayTargets], o: others.map((w) => w.id) })];
  const stmt = (sql: string, ...own: unknown[]) => d1.prepare(sql).bind(...base, ...own);
  const stmts: D1PreparedStatement[] = [];
  for (const w of [A, ...written.filter((w) => w !== A)]) {
    stmts.push(
      stmt(
        `UPDATE databases SET schema = ?5, views_version = views_version + (views IS NOT ?6 OR layout IS NOT ?7), views = ?6, layout = ?7,
           version = version + 1${w === A ? ', uid_prefix = ?8' : ''} WHERE page_id = ?4 AND ${guard}`,
        w.id, JSON.stringify(w.schema), JSON.stringify(w.views), layoutText(w), ...(w === A ? [prefix] : []),
      ),
    );
  }
  // Rows: one statement per ≤ 1.5 MB of JSON; `dbv` set to the new version in the same statement
  // keeps the row trigger off (P4-R19), so the version moves once for the whole batch. The `+`
  // keeps SQLite on the id lookup per JSON entry: with the parent index it walked every JSON
  // entry per row (500 rows: 251,507 rows read instead of 2,006).
  for (const chunk of chunks(rowWrites)) {
    stmts.push(
      stmt(
        `UPDATE pages SET
           props = CASE WHEN json_type(j.value, '$.p') IS NULL THEN props ELSE json_extract(j.value, '$.p') END,
           unique_num = CASE WHEN json_type(j.value, '$.n') IS NULL THEN unique_num ELSE j.value ->> '$.n' END,
           props_edited_at = CASE WHEN json_type(j.value, '$.p') IS NULL THEN props_edited_at ELSE ?5 END,
           search_props = CASE WHEN json_type(j.value, '$.sp') IS NULL THEN search_props ELSE j.value ->> '$.sp' END,
           dbv = (SELECT version FROM databases WHERE page_id = ?1)
         FROM json_each(?4) j WHERE pages.id = j.key AND +pages.parent_id = ?1 AND +pages.kind = 'row' AND ${guard}`,
        chunk, now,
      ),
    );
  }
  // Partner values in another database (Task 9b): set per row (one JSON merge per ≤ 1.5 MB), or a
  // dropped partner's key removed from every row that has one; `dbv` as above.
  for (const [db, list] of partnerWrites.sets) {
    for (const chunk of chunks([...list])) {
      stmts.push(
        stmt(
          `UPDATE pages SET props = json_patch(COALESCE(props, '{}'), j.value), props_edited_at = ?5, dbv = (SELECT version FROM databases WHERE page_id = ?6)
           FROM json_each(?4) j WHERE pages.id = j.key AND +pages.parent_id = ?6 AND +pages.kind = 'row' AND ${guard}`,
          chunk, now, db,
        ),
      );
    }
  }
  for (const { db, prop } of partnerWrites.clears) {
    const path = `$.${JSON.stringify(prop)}`;
    stmts.push(
      stmt(
        `UPDATE pages SET props = json_remove(props, ?4), props_edited_at = ?5, dbv = (SELECT version FROM databases WHERE page_id = ?6)
         WHERE parent_id = ?6 AND kind = 'row' AND json_type(props, ?4) IS NOT NULL AND ${guard}`,
        path, now, db,
      ),
    );
  }
  if (plan.numberRows) {
    stmts.push(stmt(`UPDATE databases SET next_unique_id = ?4 WHERE page_id = ?1 AND ${guard}`, numbered.length + 1));
  }
  stmts.push(
    stmt(
      insertChangesSql(
        `SELECT p.id AS page_id, 'schema' AS kind, p.acl_id, ?2 AS actor_id, ?5 AS at FROM pages p WHERE p.id IN (SELECT value FROM json_each(?4)) AND ${guard}`,
        by,
      ),
      JSON.stringify(written.map((w) => w.id)), now,
    ),
  );
  // Ids the new set names under the new schema that the caller may not see (the answer masks them; review I2).
  const candidates = hiddenPageIds(A.views);
  const unseenAt = candidates.length ? stmts.push(unseenStatement(d1, candidates, by)) - 1 : -1;
  stmts.push(
    // meta.seq stays: a schema is not in the sidebar (P4-R83 I5; the next tree change carries the row).
    d1.prepare(`SELECT page_id, version, schema_version, views_version FROM databases WHERE page_id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(written.map((w) => w.id))),
  );
  let out: D1Result[];
  try {
    out = await d1.batch(stmts);
  } catch (e) {
    // Another database took the prefix between the read and this write (POST /api/databases does not queue here).
    if (/UNIQUE/i.test(String(e)) && /uid_prefix/.test(String(e))) return refuse(409, 'unique_id_prefix_taken');
    throw e;
  }
  if ((out[0]?.meta.changes ?? 0) === 0) return refuse(409, 'page_conflict');
  const after = (out.at(-1)?.results ?? []) as { page_id: string; version: number; schema_version: number; views_version: number }[];
  const versions = new Map(after.map((r) => [r.page_id, r.version]));
  const schemaVersions = new Map(after.map((r) => [r.page_id, r.schema_version]));
  const viewsVersions = new Map(after.map((r) => [r.page_id, r.views_version]));
  for (const id of unseenAt >= 0 ? idsOf(out[unseenAt]) : []) unseen.add(id);

  // The cache follows: schemas and views always; the version (and A's rows) only when no write
  // bypassed the DO in between, else the next `ensure` reads the rows past the version it holds.
  for (const w of written) {
    // Compiled formulas and the relation edges follow every written schema, cached or not.
    cache.schemaChanged(w.id, w.schema);
    const c = cache.get(w.id);
    if (!c) continue;
    const after = versions.get(w.id);
    const inStep = after === w.version + 1 && c.version === w.version;
    c.views = w.views;
    c.layout = w.layout;
    c.views_version = viewsVersions.get(w.id) ?? c.views_version;
    if (w === A) {
      c.uid_prefix = prefix;
      if (plan.numberRows) c.next_unique_id = numbered.length + 1;
      if (inStep) {
        for (const [id, wr] of rowWrites) {
          const row = c.rows.get(id);
          if (!row) continue;
          if (wr.p) {
            row.values = wr.p;
            row.props_edited_at = now;
          }
          if (wr.n !== undefined) row.unique_num = wr.n;
        }
      }
      for (const row of c.rows.values()) row.parent_item = parentItemOf(c.schema, row.values);
      cache.remeasure(w.id);
    } else if (inStep && partnerWrites.touches(w.id)) {
      // Its rows the partner writes changed, as D1 now holds them.
      const sets = partnerWrites.sets.get(w.id);
      const cleared = partnerWrites.clears.filter((x) => x.db === w.id).map((x) => x.prop);
      for (const row of c.rows.values()) {
        const set = sets?.get(row.id);
        const drop = cleared.filter((p) => Object.hasOwn(row.values, p));
        if (!set && drop.length === 0) continue;
        const values = { ...row.values, ...set };
        for (const p of drop) delete values[p];
        row.values = values;
        row.props_edited_at = now;
      }
      cache.remeasure(w.id);
    }
    if (inStep) c.version = after;
  }
  onWritten?.(written.map((w) => ({
    id: w.id, schema: w.schema, schema_version: schemaVersions.get(w.id),
    ...(JSON.stringify(w.views) !== w.before.views || layoutMoved(w) ? { views_version: viewsVersions.get(w.id) } : {}),
  })));
  return ok({ schema: A.schema, views: maskHiddenIds(A.views, unseen), version: versions.get(dbId) ?? A.version + 1, schema_version: schemaVersions.get(dbId) ?? (self.schema_version ?? 0) });
}

/** JSON objects of `writes` (id → value), each at most CHUNK_JSON characters: one bulk statement's parameter. */
export function* chunks(writes: [string, unknown][]): Generator<string> {
  let part: Record<string, unknown> = {};
  let size = 2;
  let n = 0;
  for (const [id, v] of writes) {
    const text = JSON.stringify(v);
    if (n > 0 && size + text.length + id.length + 4 > CHUNK_JSON) {
      yield JSON.stringify(part);
      part = {};
      size = 2;
      n = 0;
    }
    part[id] = v;
    size += text.length + id.length + 4;
    n++;
  }
  if (n > 0) yield JSON.stringify(part);
}

type Ctx = {
  A: Work;
  work: Map<string, Work>;
  rows: Map<string, RowWork>;
  titles: ReadonlyMap<string, string>;
  users: UserRead[];
  by: Caller;
  plan: Plan;
  opTouched: Set<string>;
  /** The workspace's zone: instants a conversion makes carry it (P5-R75). */
  tz: string;
};

/**
 * What the ops leave for after them: the targets that got a two-way partner, whether the rows are
 * numbered, A's relations switched two-way (`fills`: their partners take the stored links) and the
 * partners dropped by switching two-way off (`clears`: their values go).
 */
type Plan = { twoWayTargets: Set<string>; numberRows: boolean; fills: Set<string>; clears: { db: string; prop: string }[] };

const find = (s: Schema, id: string) => s.properties.find((p) => p.id === id);
const need = (s: Schema, id: string) => find(s, id) ?? stop('property_not_found', { property: id });

/** A target for a new relation: a live database the caller sees (this one included). */
function relationTarget(ctx: Ctx, target: unknown): Work {
  if (typeof target !== 'string') return stop('invalid_schema');
  if (target === ctx.A.id) return ctx.A;
  const w = ctx.work.get(target);
  if (!w || w.trashed || w.r === 0) return stop('page_not_found');
  return w;
}

/** A name for a property of `s`: refused when another property has it. */
function freeName(s: Schema, raw: unknown, except?: string): string {
  const name = cleanName(raw) ?? stop('invalid_schema');
  if (s.properties.some((p) => p.name === name && p.id !== except)) stop('property_name_taken', { property: name });
  return name;
}

/** `wanted`, or with " 2", " 3" … when `s` has it already. */
function uniqueName(s: Schema, wanted: string): string {
  const taken = new Set(s.properties.map((p) => p.name));
  if (!taken.has(wanted)) return wanted;
  for (let i = 2; ; i++) {
    const n = `${wanted.slice(0, 190)} ${i}`;
    if (!taken.has(n)) return n;
  }
}

function insertAt(s: Schema, prop: PropertyDef, after: string | null | undefined): void {
  if (after === undefined) {
    s.properties.push(prop);
    return;
  }
  if (after === null) {
    s.properties.unshift(prop);
    return;
  }
  const i = s.properties.findIndex((p) => p.id === after);
  if (i < 0) stop('property_not_found', { property: after });
  s.properties.splice(i + 1, 0, prop);
}

/** Drops property `id` of `w` (and the sub-item pair when it was one side). */
function dropProperty(w: Work, id: string): void {
  w.schema.properties = w.schema.properties.filter((p) => p.id !== id);
  if (w.schema.sub_items && (w.schema.sub_items.parent === id || w.schema.sub_items.children === id)) w.schema.sub_items = null;
  w.touched.add(id);
}

/** The other side of a two-way relation `p` of `w`, in its target (null: one-way, self, or not loaded). */
function partnerOf(ctx: Ctx, w: Work, p: PropertyDef): { target: Work; prop: PropertyDef } | null {
  if (p.type !== 'relation' || p.config.partner === null || p.config.partner === p.id) return null;
  const target = p.config.target === w.id ? w : ctx.work.get(p.config.target);
  const prop = target && find(target.schema, p.config.partner);
  return target && prop ? { target, prop } : null;
}

/** The schema with `prop` normalised as validateSchema fills it (refusals as they come). */
function normalised(ctx: Ctx, prop: Record<string, unknown>): PropertyDef {
  const def = prop as unknown as PropertyDef;
  // A's schema with the property in place: the relation targets (and a self relation's rollup
  // targets) are looked up in it.
  const candidate: Schema = { properties: ctx.A.schema.properties.map((p) => (p.id === def.id ? def : p)), sub_items: null };
  if (!candidate.properties.some((p) => p.id === def.id)) candidate.properties.push(def);
  // Only this property is checked here (with the title, and a rollup's relation); the whole
  // schema is checked once all ops are applied.
  const lone: PropertyDef[] = [find(ctx.A.schema, 'title') ?? GONE.properties[0]!];
  const cfg = prop.config;
  if (def.type === 'rollup' && isObj(cfg) && typeof cfg.relation === 'string') {
    const rel = find(ctx.A.schema, cfg.relation);
    if (rel && rel.id !== 'title' && rel.id !== def.id) lone.push(rel);
    // The rollup reads another database: one the caller cannot see answers as not found, so its
    // property ids and types never show through a refusal.
    if (rel?.type === 'relation' && rel.config.target !== ctx.A.id) {
      const t = ctx.work.get(rel.config.target);
      if (!t || t.r === 0) stop('page_not_found');
    }
  }
  lone.push(def);
  const r = validateSchema({ properties: lone, sub_items: null }, targetsOf({ ...ctx.A, schema: candidate }, ctx.work));
  if (!r.ok) return stop(r.code, r.params);
  return find(r.schema, def.id)!;
}

function applyOp(o: SchemaOp, ctx: Ctx): void {
  const { A } = ctx;
  switch (o.op) {
    case 'add': {
      const p = o.property;
      const id = randomId();
      const name = freeName(A.schema, p.name);
      const config = { ...(p.config ?? {}) } as Record<string, unknown>;
      let partner: { target: Work; name: string } | null = null;
      // A self relation named a partner: a second property of this database (P7-R78), made once
      // this one is in place so the two names are checked against each other. Its own name names
      // itself (a self-partner, as Notion's synced_property_name reads it back).
      let selfPartner: string | null = null;
      // A partner name only names a partner being made.
      if (p.partner_name !== undefined && !(p.type === 'relation' && p.two_way === true)) stop('invalid_request');
      if (p.type === 'relation') {
        const target = relationTarget(ctx, config.target);
        config.partner = null;
        if (p.two_way) {
          if (target !== A) partner = { target, name: partnerName(ctx, target, p.partner_name) };
          else if (p.partner_name === undefined || cleanName(p.partner_name) === name) config.partner = id;
          else selfPartner = p.partner_name;
        }
      }
      if (p.type === 'unique_id') ctx.plan.numberRows = true;
      const def = normalised(ctx, { id, name, type: p.type, config });
      insertAt(A.schema, def, o.after);
      ctx.opTouched.add(id);
      if (partner) {
        const pid = addPartner(ctx, partner.target, partner.name, id);
        if (def.type === 'relation') def.config.partner = pid;
      }
      if (selfPartner !== null && def.type === 'relation') def.config.partner = addSelfPartner(ctx, selfPartner, id);
      return;
    }
    case 'update': {
      const prop = need(A.schema, o.id);
      if (o.name !== undefined) {
        const name = freeName(A.schema, o.name, prop.id);
        if (name !== prop.name) rename(ctx, prop, name);
      }
      if (o.description !== undefined) {
        if (o.description === null || o.description === '') delete prop.description;
        else prop.description = o.description;
      }
      if (o.config !== undefined) {
        const merged = { ...(prop.config as object), ...o.config } as Record<string, unknown>;
        if (prop.type === 'relation') {
          if (merged.target !== prop.config.target) stop('invalid_schema');
          merged.partner = prop.config.partner;
        }
        keepOptionIds(prop, merged);
        if (prop.type === 'status') fitStatus(prop.config, merged);
        const before = structuredClone(prop);
        const def = normalised(ctx, { ...prop, config: merged });
        prop.config = def.config;
        stripRemovedOptions(ctx, before, prop);
        A.touched.add(prop.id);
        ctx.opTouched.add(prop.id);
      }
      if (o.two_way !== undefined || o.partner_name !== undefined) {
        // Only a relation is two-way; a partner name only names a partner being made.
        if (prop.type !== 'relation' || o.two_way === undefined || (o.partner_name !== undefined && !o.two_way)) stop('invalid_request');
        setTwoWay(ctx, prop, o.two_way, o.partner_name);
      }
      return;
    }
    case 'change_type': {
      if (o.id === 'title') stop('title_property_fixed');
      const from = need(A.schema, o.id);
      if (o.type === 'title') stop('title_property_fixed');
      if ((o.two_way !== undefined || o.partner_name !== undefined) && (o.type !== 'relation' || (o.partner_name !== undefined && o.two_way !== true))) stop('invalid_request');
      // The same type merges its config over the old one, as `update` does: a config that leaves
      // out `options` keeps the options and the cells (N3a).
      const config = (o.type === from.type ? { ...(from.config as object), ...(o.config ?? {}) } : { ...(o.config ?? {}) }) as Record<string, unknown>;
      if (o.type === 'relation') {
        // A relation keeps its database, as `update` rules (its values are pages of that database).
        if (from.type === 'relation' && config.target !== from.config.target) stop('invalid_schema');
        // Switching a relation one-way checks its target as `update` does (setTwoWay): a partner in
        // a database in the trash can go too.
        if (!(from.type === 'relation' && o.two_way === false)) relationTarget(ctx, config.target);
        config.partner = from.type === 'relation' ? from.config.partner : null;
      }
      // Leaving a two-way relation deletes its partner (its values stay in the rows, unread).
      if (from.type === 'relation' && o.type !== 'relation') {
        const other = partnerOf(ctx, A, from);
        if (other) dropProperty(other.target, other.prop.id);
      }
      if (o.type === from.type) {
        keepOptionIds(from, config);
        if (from.type === 'status') fitStatus(from.config, config);
      }
      const before = structuredClone(from);
      const def = normalised(ctx, { id: from.id, name: from.name, type: o.type, config, ...(from.description ? { description: from.description } : {}) });
      if (def.type === 'unique_id' && before.type !== 'unique_id') ctx.plan.numberRows = true;
      if (before.type !== def.type) convertRows(ctx, before, def);
      else stripRemovedOptions(ctx, before, def);
      A.schema.properties = A.schema.properties.map((p) => (p.id === def.id ? def : p));
      if (A.schema.sub_items && (A.schema.sub_items.parent === def.id || A.schema.sub_items.children === def.id) && def.type !== 'relation') A.schema.sub_items = null;
      A.touched.add(def.id);
      ctx.opTouched.add(def.id);
      // Into a two-way relation, or a relation switched two-way or one-way (Task 9b).
      if (o.two_way !== undefined) setTwoWay(ctx, def, o.two_way, o.partner_name);
      return;
    }
    case 'delete': {
      if (o.id === 'title') stop('title_property_fixed');
      const prop = need(A.schema, o.id);
      // The other side of a two-way relation becomes one-way and keeps its values.
      const other = partnerOf(ctx, A, prop);
      if (other && other.prop.type === 'relation') {
        other.prop.config = { ...other.prop.config, partner: null };
        other.target.touched.add(other.prop.id);
      }
      dropProperty(A, prop.id);
      return;
    }
    case 'move': {
      const prop = need(A.schema, o.id);
      if (o.after === o.id) return;
      A.schema.properties = A.schema.properties.filter((p) => p.id !== prop.id);
      insertAt(A.schema, prop, o.after);
      return;
    }
    case 'sub_items': {
      if (!o.on) {
        A.schema.sub_items = null;
        return;
      }
      if (A.schema.sub_items) return;
      const parentId = randomId();
      const childrenId = randomId();
      const parentName = freeName(A.schema, o.parent_name ?? DEFAULT_PARENT_NAME);
      const childrenName = freeName(A.schema, o.children_name ?? DEFAULT_CHILDREN_NAME);
      if (foldCase(parentName) === foldCase(childrenName)) stop('property_name_taken', { property: childrenName });
      A.schema.properties.push(
        { id: parentId, name: parentName, type: 'relation', config: { target: A.id, partner: childrenId, limit: 1 } },
        { id: childrenId, name: childrenName, type: 'relation', config: { target: A.id, partner: parentId, limit: null } },
      );
      A.schema.sub_items = { parent: parentId, children: childrenId };
      ctx.opTouched.add(parentId).add(childrenId);
      return;
    }
  }
}

/** The other database a two-way partner changes in: `edit` on it (else forbidden), unlocked (else page_locked); P4-R83 I4. */
function editableTarget(target: Work): void {
  if (guardWritable(null, [], [], [target])) stop('import_locked');
  if (target.r < EDIT) stop('forbidden');
  if (target.locked) stop('page_locked');
}

/** The name of a partner to make in `target` (another database): `wanted`, free, or this database's title, numbered when taken (P4-R79). */
function partnerName(ctx: Ctx, target: Work, wanted: string | undefined): string {
  editableTarget(target);
  return wanted !== undefined ? freeName(target.schema, wanted) : uniqueName(target.schema, nameOf(ctx.A.title) || UNTITLED);
}

/** Makes the partner of A's relation `source` in `target` (another database), named `name`; its id. */
function addPartner(ctx: Ctx, target: Work, name: string, source: string): string {
  if (target.schema.properties.length >= 500) stop('property_limit', { max: 500 });
  const id = randomId();
  target.schema.properties.push({ id, name, type: 'relation', config: { target: ctx.A.id, partner: source, limit: null } });
  ctx.plan.twoWayTargets.add(target.id);
  return id;
}

/**
 * Makes the separate partner of A's self relation `source`, named `wanted` (P7-R78: Notion's
 * "Bağımlı Olduğu" ↔ "Bunu Bekleyen"): a relation of A to A, no limit, after A's other properties;
 * its id. Its name is checked as any property name of A (taken → property_name_taken).
 */
function addSelfPartner(ctx: Ctx, wanted: string, source: string): string {
  const { A } = ctx;
  if (A.schema.properties.length >= 500) stop('property_limit', { max: 500 });
  const name = freeName(A.schema, wanted);
  const id = randomId();
  A.schema.properties.push({ id, name, type: 'relation', config: { target: A.id, partner: source, limit: null } });
  A.touched.add(id);
  ctx.opTouched.add(id);
  return id;
}

/**
 * Switches relation `prop` of A two-way (`on`) or one-way (Task 9b). The target needs what `add`
 * asks of it, with `add`'s answers: one the caller cannot see (or, switching on, one in the trash)
 * is not found whatever its state, so the answer never tells whether the relation was two-way (its
 * partner is masked in the schema that caller reads) or locked; when the partner changes, `edit`
 * on it (else forbidden) and unlocked (else page_locked), as P4-R83 I4 asks. Already so: nothing,
 * but a partner name for a partner already there is refused (it only names a partner being made).
 * On: the partner is made as `add` makes it (`partnerName`, `addPartner`: named after this
 * database, numbered when taken, or `wanted`; a self relation is its own partner, or with `wanted`
 * a second property of this database, `addSelfPartner`) and takes the
 * stored links after the ops (`partnerValues`). Off: the partner property goes with its values, as in Notion (re-enabling
 * rebuilds it from this side's links, which stay); a self relation that is its own partner keeps
 * its values, now one-way.
 */
function setTwoWay(ctx: Ctx, prop: PropertyDef, on: boolean, wanted: string | undefined): void {
  const { A } = ctx;
  if (prop.type !== 'relation') return stop('invalid_request');
  const target = prop.config.target === A.id ? A : ctx.work.get(prop.config.target);
  if (!target || target.r === 0 || (on && target.trashed)) return stop('page_not_found');
  if (on === (prop.config.partner !== null)) {
    // A partner name only names a partner being made, or the one it has (a read written back, P7-R92 F2).
    if (on && wanted !== undefined && cleanName(wanted) !== partnerOf(ctx, A, prop)?.prop.name && !(prop.config.partner === prop.id && cleanName(wanted) === prop.name)) stop('invalid_request');
    return;
  }
  if (on) {
    // A self relation is its own partner, or with a name a second property of A (P7-R78).
    const partner =
      target !== A
        ? addPartner(ctx, target, partnerName(ctx, target, wanted), prop.id)
        : wanted === undefined || cleanName(wanted) === prop.name
          ? prop.id
          : addSelfPartner(ctx, wanted, prop.id);
    prop.config = { ...prop.config, partner };
    ctx.plan.fills.add(prop.id);
  } else {
    if (target !== A) editableTarget(target);
    const other = partnerOf(ctx, A, prop);
    prop.config = { ...prop.config, partner: null };
    if (other) {
      dropProperty(other.target, other.prop.id);
      ctx.plan.clears.push({ db: other.target.id, prop: other.prop.id });
    }
  }
  A.touched.add(prop.id);
  ctx.opTouched.add(prop.id);
}

const idList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/**
 * The partner values the two-way switches leave (Task 9b), from the rows' stored links after every
 * op: all of A's rows, hidden and in the trash too (a data operation mirrors the stored truth; the
 * answer names no row). A relation switched on whose partner is in A (a self relation, its own
 * partner) changes `rows`: each row's links are replayed in the database's row order as writes on
 * the accumulated state (relations.ts `mirror`, P4-R61), so a limit-1 relation keeps the later
 * link and the earlier row loses it (P4-R60). A partner in another database gets, per row of it
 * that A's rows link, the list of those rows (`sets`; a new partner holds nothing yet). A dropped
 * partner's values leave `rows` when it was in A, else every row of its database (`clears`).
 */
function partnerValues(A: Work, rows: Map<string, RowWork>, plan: Plan) {
  const sets = new Map<string, Map<string, Record<string, string[]>>>();
  const clears: { db: string; prop: string }[] = [];
  // A template's relation presets are no links (F10): it fills no partner and is filled by none.
  const ordered = [...rows.values()]
    .filter((r) => !r.template)
    .sort((x, y) => (x.position < y.position ? -1 : x.position > y.position ? 1 : x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  for (const id of plan.fills) {
    const p = find(A.schema, id);
    if (p?.type !== 'relation' || p.config.partner === null) continue;
    if (p.config.target === A.id) {
      const get: RowLookup = (rid) => {
        const r = rows.get(rid);
        return r ? { db: A.id, schema: A.schema, values: r.props, ...(r.template ? { template: true } : {}) } : null;
      };
      for (const r of ordered) for (const [rid, values] of mirror(r.id, [], idList(r.props[p.id]), p, get)) rows.get(rid)!.props = values;
      continue;
    }
    const partner = p.config.partner;
    let lists = sets.get(p.config.target);
    if (!lists) sets.set(p.config.target, (lists = new Map()));
    for (const r of ordered) {
      for (const t of new Set(idList(r.props[p.id]))) {
        let v = lists.get(t);
        if (!v) lists.set(t, (v = {}));
        (v[partner] ??= []).push(r.id);
      }
    }
  }
  for (const c of plan.clears) {
    if (c.db === A.id) for (const r of rows.values()) delete r.props[c.prop];
    else clears.push(c);
  }
  return { sets, clears, touches: (db: string) => sets.has(db) || clears.some((c) => c.db === db) };
}

/**
 * Renames `prop` of A to `name` and rewrites every formula that reads it, in A and in every
 * database that can reach A (their schemas as they are before the rename; lenient check).
 */
function rename(ctx: Ctx, prop: PropertyDef, name: string): void {
  const schemas = new Map([...ctx.work.values()].map((w) => [w.id, w.schema]));
  for (const w of ctx.work.values()) {
    let env: ReturnType<typeof createTypeEnv> | null = null;
    for (const p of w.schema.properties) {
      // A name written with escapes (quotes, backslashes) is not a plain substring: check those always.
      if (p.type !== 'formula' || (!/["\\\n]/.test(prop.name) && !p.config.expression.includes(prop.name))) continue;
      env ??= createTypeEnv(w.id, schemas);
      const next = renameInFormula(p.config.expression, env, { db: ctx.A.id, from: prop.name, to: name });
      if (next !== p.config.expression) p.config = { expression: next };
    }
  }
  prop.name = name;
}

/** Converts every row's value of `from` into `to` (new options join `to`; a status puts them in to_do). */
/**
 * The value `from` has in a row, wherever it lives: stored values in `props`; the page columns of
 * the automatic types; formula and rollup results in `computed` (displayText's contract).
 */
function sourceValue(from: PropertyDef, r: RowWork): unknown {
  switch (from.type) {
    case 'created_time':
      return r.created_at;
    case 'last_edited_time':
      return r.edited_at;
    case 'created_by':
      return r.created_by;
    case 'last_edited_by':
      return r.edited_by;
    case 'unique_id':
      return r.unique_num;
    case 'formula':
    case 'rollup':
      return Object.hasOwn(r.computed, from.id) ? r.computed[from.id] : undefined;
    default:
      return Object.hasOwn(r.props, from.id) ? r.props[from.id] : undefined;
  }
}

const OPTION_TYPES: ReadonlySet<PropertyType> = new Set(['select', 'multi_select', 'status']);
const optionsOf = (p: PropertyDef): Option[] => (p.type === 'select' || p.type === 'multi_select' || p.type === 'status' ? p.config.options : []);

/**
 * Options sent without an id take the id of the property's option with the same name, so a
 * recolour or reorder sent by name keeps every cell pointing at its option.
 */
function keepOptionIds(prop: PropertyDef, cfg: Record<string, unknown>): void {
  if (!OPTION_TYPES.has(prop.type) || !Array.isArray(cfg.options)) return;
  const byName = new Map(optionsOf(prop).map((o) => [o.name, o.id]));
  cfg.options = cfg.options.map((o: unknown) => {
    if (!isObj(o) || o.id !== undefined) return o;
    const id = byName.get(cleanName(o.name) ?? '');
    return id ? { ...o, id } : o;
  });
}

/** A status edit that sends options but not groups (or the default): removed options leave them. */
function fitStatus(old: StatusConfig, cfg: Record<string, unknown>): void {
  if (!Array.isArray(cfg.options)) return;
  const kept = new Set(cfg.options.flatMap((o: unknown) => (isObj(o) && typeof o.id === 'string' ? [o.id] : [])));
  if (cfg.groups === old.groups) cfg.groups = old.groups.map((g) => ({ ...g, option_ids: g.option_ids.filter((id) => kept.has(id)) }));
  if (cfg.default === old.default && !kept.has(old.default)) delete cfg.default;
}

/** Options `before` had and `after` has not leave every row's cell in this batch, as in Notion. */
function stripRemovedOptions(ctx: Ctx, before: PropertyDef, after: PropertyDef): void {
  if (!OPTION_TYPES.has(before.type) || before.type !== after.type) return;
  const kept = new Set(optionsOf(after).map((o) => o.id));
  const removed = new Set(optionsOf(before).map((o) => o.id).filter((id) => !kept.has(id)));
  if (removed.size === 0) return;
  for (const r of ctx.rows.values()) {
    const v = r.props[after.id];
    if (typeof v === 'string' && removed.has(v)) delete r.props[after.id];
    else if (Array.isArray(v) && v.some((id) => removed.has(id))) {
      const left = v.filter((id) => !removed.has(id));
      if (left.length > 0) r.props[after.id] = left;
      else delete r.props[after.id];
    }
  }
}

function convertRows(ctx: Ctx, from: PropertyDef, to: PropertyDef): void {
  const optionsByName = new Map<string, Option>();
  const hasOptions = to.type === 'select' || to.type === 'multi_select' || to.type === 'status';
  if (hasOptions) for (const o of to.config.options) optionsByName.set(o.name, o);
  // Matching names and emails to people (text → people) picks only among the people the actor may
  // list (P4-R64; list-users' set: active members for a member, the people of the pages shared with
  // a guest), so a hidden or pending account matches exactly as an unknown one: not at all. Every
  // other conversion reads names and ids of every account, so a disabled member's name or a
  // disabled creator survives.
  const picksByName = to.type === 'people' && from.type !== 'created_by' && from.type !== 'last_edited_by';
  const users = picksByName ? ctx.users.filter((u) => u.listable === 1) : ctx.users;
  const cctx: ConvertCtx = { newId: randomId, users, optionsByName, titles: ctx.titles, tz: ctx.tz };
  const created: Option[] = [];
  for (const r of ctx.rows.values()) {
    // A template's tokens ("Ben", "Bugün", "Şimdi") mean nothing in another type: they are dropped,
    // never turned into text or a new option (Plan 6 Task 8, review M1).
    let source = sourceValue(from, r);
    if (r.template) {
      if (from.type === 'people' && Array.isArray(source)) source = source.filter((x) => x !== TEMPLATE_ME);
      else if (from.type === 'date' && isObj(source) && (source.start === TEMPLATE_TODAY || source.start === TEMPLATE_NOW)) source = undefined;
    }
    const c = convertValue(from, to, source, cctx);
    if (!c.ok) stop(c.code);
    if (c.newOptions) created.push(...c.newOptions);
    if (c.value === null || c.value === undefined) delete r.props[from.id];
    else r.props[from.id] = c.value;
  }
  if (hasOptions && created.length > 0) {
    to.config = { ...to.config, options: [...to.config.options, ...created] } as never;
    if (to.type === 'status') {
      const cfg = to.config as StatusConfig;
      cfg.groups = cfg.groups.map((g) => (g.id === 'to_do' ? { ...g, option_ids: [...g.option_ids, ...created.map((o) => o.id)] } : g));
    }
  }
}

/**
 * Keeps a database's rollups, sub-items and two-way partners consistent after other properties
 * changed (here or in a related database), without refusing: a rollup whose relation is gone is
 * deleted; one whose target property is gone or is now a rollup shows the related titles
 * (show_original of title); a function the target's new type does not take becomes show_original.
 * `keep`: properties the ops wrote themselves, which validateSchema checks strictly instead.
 */
function repair(w: Work, work: Map<string, Work>, keep: Set<string>): void {
  const s = w.schema;
  for (const p of [...s.properties]) {
    if (keep.has(p.id)) continue;
    if (p.type === 'rollup') {
      const rel = find(s, p.config.relation);
      if (rel?.type !== 'relation') {
        dropProperty(w, p.id);
        continue;
      }
      const target = rel.config.target === w.id ? w : work.get(rel.config.target);
      if (!target) continue;
      const tp = find(target.schema, p.config.target);
      if (!tp || tp.type === 'rollup') {
        p.config = { ...p.config, target: 'title', function: 'show_original' };
        w.touched.add(p.id);
      } else if (tp.type !== 'formula' && !ROLLUP_FUNCTIONS_BY_TYPE[tp.type].includes(p.config.function)) {
        p.config = { ...p.config, function: 'show_original' };
        w.touched.add(p.id);
      }
    } else if (p.type === 'relation' && p.config.partner !== null && p.config.partner !== p.id) {
      const target = p.config.target === w.id ? w : work.get(p.config.target);
      if (!target) continue;
      const other = find(target.schema, p.config.partner);
      if (other?.type !== 'relation' || other.config.target !== w.id || other.config.partner !== p.id) {
        p.config = { ...p.config, partner: null };
        w.touched.add(p.id);
      }
    }
  }
  if (s.sub_items) {
    const a = find(s, s.sub_items.parent);
    const b = find(s, s.sub_items.children);
    if (a?.type !== 'relation' || b?.type !== 'relation' || a.config.target !== b.config.target) s.sub_items = null;
  }
}

/** Relation targets for validating `w`: its own id maps to its own new schema (self relations). */
function targetsOf(w: Work, work: Map<string, Work>): Map<string, Schema> {
  const targets = new Map<string, Schema>([[w.id, w.schema]]);
  for (const p of w.schema.properties) {
    if (p.type !== 'relation' || typeof (p.config as { target?: unknown })?.target !== 'string') continue;
    const t = p.config.target;
    if (!targets.has(t)) targets.set(t, work.get(t)?.schema ?? GONE);
  }
  return targets;
}

/** Each formula property's result type in database `db` (for view conditions on formulas). */
export function formulaTypes(db: string, schemas: ReadonlyMap<string, Schema>): Map<string, FType> {
  const out = new Map<string, FType>();
  const schema = schemas.get(db);
  if (!schema) return out;
  const env = createTypeEnv(db, schemas);
  for (const p of schema.properties) if (p.type === 'formula') out.set(p.id, env.propType(db, p));
  return out;
}
