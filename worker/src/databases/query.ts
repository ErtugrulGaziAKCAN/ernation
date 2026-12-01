import {
  createTypeEnv,
  foldCase,
  MAX_FILTER_DEPTH,
  MAX_NAME_CHARS,
  pageIdOf,
  runQuery,
  toAgentValue,
  validateQuery,
  type AgentCtx,
  type Computed,
  type Level,
  type PropertyDef,
  type FType,
  type Group,
  type Query,
  type QueryEntry,
  type QueryRow,
  type TypeEnv,
  type Schema,
  type WeekStart,
} from '@ernation/shared';
import { rankOf, UUID } from '../acl/acl';
import { aclsOf, emailReadOf, emailsReadOf, parentItemOf, rowOf, ROW_COLUMNS, type CachedRow, type DbCache, type DbCacheStore, type Ensured, type PageRowOut } from './cache';
import { addressesStmt, addressOf, type AddressRow } from './address';
import { listableUserSql } from '../users/routes';
import { ok, refuse, type DbResult } from './result';
import { aclRanksStatement, catchUp, complete, levelOf, ranksOf, rowOut, setUsers, USERS_TTL_MS, type KnownPeople, type RowOut, type RowsCtx } from './rows';
import type { ActorView, View } from './schema-ops';
import type { Caller } from './stub';

// Reads of database rows inside the Workspace DO (Plan 4 Task 7): queries (filter, sort, group,
// sub-item scope, paging) and row reads, each answered as JSON text the Worker passes through.
//
// What a reader sees (spec §7, Review Focus 1), decided per reader at read time:
// - rows of the database's own ACL are visible to whoever the Worker let in (the rank it found);
//   rows with another ACL are looked up once per read (`myAclsSql` for just those ACLs);
// - a row the reader cannot see is not returned, not counted and never named;
// - a relation value keeps the rows the reader can see and ends with `{ hidden: n }` for the live
//   rows they cannot (rows in the trash are dropped);
// - a formula or rollup whose evaluation read a row the reader cannot see (its touched set, Task
//   6), or the email of a person the reader may not list (P4-R67), is
//   `{ t: 'error', code: 'restricted' }` for that reader.
// Filters, sorts and groups run on the masked rows, so none of them can probe a hidden row.
// Volatile formulas (now(), today()) are evaluated again at read, in the reader's zone.

/** Whom the change rows of a read's catch-up name: the reader wrote nothing (P4-R62 M2). */
const SYSTEM = { id: 'system' };

/** Rows a query answers at most per page. */
export const MAX_PAGE_SIZE = 100;
/** Row ids a query may restrict itself to, and rows one read may ask for. */
const MAX_IDS = 1000;
const MAX_READ_IDS = 100;

const RESTRICTED: Computed = { t: 'error', code: 'restricted' };
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** A refusal thrown from inside the input checks. */
class Refused extends Error {
  constructor(readonly result: ReturnType<typeof refuse>) {
    super(result.code);
  }
}
const stop = (result: ReturnType<typeof refuse>): never => {
  throw new Refused(result);
};

/** `tz` when it is an IANA zone Intl knows. */
function zoneOk(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// --- visibility ------------------------------------------------------------------------------------

/**
 * The reader's rank on each ACL a read depends on (0: cannot see), and whether they may list each
 * person whose email a shown value read (P4-R67; list-users' set).
 */
export class Visibility {
  private readonly ranks = new Map<string, number>();
  /** Person id → may the reader list them; a person never asked about counts as not listable. */
  private readonly people = new Map<string, boolean>();
  /** Every person the reader may list, when the read has the whole set (an agent's): nothing is then asked. */
  private everyone: ReadonlySet<string> | null = null;

  /** `self`: the reader, who may always list themselves (list-users' set): their own email needs no lookup (P4-R69 I1). */
  constructor(
    private readonly store: DbCacheStore,
    self?: string,
  ) {
    if (self !== undefined) this.people.set(self, true);
  }

  /** The rank an access check already gave (the Worker's, or the DO's own on the subject row). */
  vouch(acl: string, rank: number): void {
    this.ranks.set(acl, rank);
  }

  rank(acl: string): number {
    return this.ranks.get(acl) ?? 0;
  }

  /** The ACLs not looked up yet. */
  missing(acls: Iterable<string>): string[] {
    return [...new Set(acls)].filter((a) => !this.ranks.has(a));
  }

  /** The reader's rank on `acls` (one row per ACL they can see), from `myAclsSql`. */
  statement(d1: D1Database, by: Caller, acls: string[]): D1PreparedStatement {
    return aclRanksStatement(d1, by, acls);
  }

  take(asked: string[], result: D1Result | undefined): void {
    this.know(ranksOf(asked, result));
  }

  /** Ranks read elsewhere (a write's read batch); ranks already known stay. */
  know(ranks: ReadonlyMap<string, number>): void {
    for (const [acl, r] of ranks) if (!this.ranks.has(acl)) this.ranks.set(acl, r);
  }

  /** The reader's whole listable set (an agent's read has it anyway). */
  listAll(listable: ReadonlySet<string>): void {
    this.everyone = listable;
  }

  /** What a lookup that asked about each of `asked` found: `listable` holds those the reader may list. */
  knowPeople(people: KnownPeople): void {
    for (const id of people.asked) if (!this.people.has(id)) this.people.set(id, people.listable.has(id));
  }

  /** The people not asked about yet (none when the whole listable set is known). */
  missingPeople(ids: Iterable<string>): string[] {
    if (this.everyone) return [];
    return [...new Set(ids)].filter((id) => !this.people.has(id));
  }

  /** Which of `ids` the reader may list (one row each). */
  peopleStatement(d1: D1Database, by: Caller, ids: string[]): D1PreparedStatement {
    return d1.prepare(`SELECT u.id FROM users u WHERE u.id IN (SELECT value FROM json_each(?1)) AND ${listableUserSql('u', '?2', by.role)}`).bind(JSON.stringify(ids), by.id);
  }

  takePeople(asked: string[], result: D1Result | undefined): void {
    this.knowPeople({ asked, listable: new Set(((result?.results ?? []) as { id: string }[]).map((u) => u.id)) });
  }

  /**
   * Looks up the ACLs and the people not known yet: one D1 call for both, none when every one is
   * known (a warm read's batch already asked about them).
   */
  async load(d1: D1Database, by: Caller, acls: Iterable<string>, people: Iterable<string> = []): Promise<void> {
    const need = this.missing(acls);
    const who = this.missingPeople(people);
    if (need.length === 0 && who.length === 0) return;
    const res = await d1.batch([...(need.length ? [this.statement(d1, by, need)] : []), ...(who.length ? [this.peopleStatement(d1, by, who)] : [])]);
    if (need.length) this.take(need, res[0]);
    if (who.length) this.takePeople(who, res[need.length ? 1 : 0]);
  }

  /** A touched-set entry the reader may not see: a hidden row, or the email of a person they may not list. */
  masks(entry: string): boolean {
    const person = emailReadOf(entry);
    if (person === null) return this.hidden(entry);
    return !(this.everyone ? this.everyone.has(person) : this.people.get(person) === true);
  }

  /** A live row of a cached database the reader can see. */
  visible(id: string): boolean {
    const f = this.store.findRow(id);
    return f !== null && this.rank(f.row.acl_id) > 0;
  }

  /** A live row the reader cannot see: counted as hidden, never named. */
  hidden(id: string): boolean {
    const f = this.store.findRow(id);
    return f !== null && this.rank(f.row.acl_id) <= 0;
  }
}

/** Read-time computed values of a row (volatile formulas, or every value of a row outside the cache) and what each read. */
type Override = { computed: Record<string, Computed>; touched: Map<string, Set<string>> };

/** A row as one reader sees it, and per relation property the rows hidden from them. */
type Shown = { row: CachedRow; hidden: Map<string, number> | null };

/** Masks one row for the reader `vis` stands for (see the header). */
export function mask(vis: Visibility, store: DbCacheStore, schema: Schema, row: CachedRow, override?: Override): Shown {
  let values = row.values;
  let hidden: Map<string, number> | null = null;
  for (const p of schema.properties) {
    if (p.type !== 'relation' || !Object.hasOwn(row.values, p.id)) continue;
    const list = row.values[p.id];
    const ids = strings(list);
    const keep = ids.filter((id) => vis.visible(id));
    const n = ids.filter((id) => vis.hidden(id)).length;
    if (n > 0) (hidden ??= new Map()).set(p.id, n);
    if (!Array.isArray(list) || keep.length !== list.length) {
      if (values === row.values) values = { ...row.values };
      values[p.id] = keep;
    }
  }
  const computed: Record<string, Computed> = override ? { ...row.computed, ...override.computed } : { ...row.computed };
  for (const p of schema.properties) {
    if ((p.type !== 'formula' && p.type !== 'rollup') || !Object.hasOwn(computed, p.id)) continue;
    // A value evaluated at read brings its own touched set; a stored one has the cache's.
    const read = override && Object.hasOwn(override.computed, p.id) ? override.touched.get(p.id) : store.touched.get(row.id)?.get(p.id);
    if (read) for (const id of read) if (vis.masks(id)) {
      computed[p.id] = RESTRICTED;
      break;
    }
  }
  const parent = values === row.values ? row.parent_item : parentItemOf(schema, values);
  return { row: { ...row, values, computed, parent_item: parent !== null && vis.visible(parent) ? parent : null }, hidden };
}

/** A shown row in the API's shape (`format: 'ids'`): hidden counts end their relation lists; `project` keeps only these properties. */
function idsRow(db: DbCache, shown: Shown, level: Level, schema: Schema, project: Set<string> | null): RowOut {
  const out = rowOut(db, shown.row, level, schema);
  for (const [p, n] of shown.hidden ?? []) out.values[p] = [...strings(out.values[p]), { hidden: n }];
  if (project) for (const k of Object.keys(out.values)) if (!project.has(k)) delete out.values[k];
  return out;
}

/**
 * The titles of the related pages `rows` name, for the API's shape (Plan 4 P4-R76): relation values
 * are already masked (a page the reader cannot see is only counted), and `titles` holds only pages
 * the reader can see, so a reader who sees a related row but not its database still gets its title.
 */
function relatedTitles(schema: Schema, rows: { values: Record<string, unknown> }[], titles: ReadonlyMap<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of schema.properties) {
    if (p.type !== 'relation') continue;
    for (const r of rows) for (const id of strings(r.values[p.id])) {
      const t = titles.get(id);
      if (t !== undefined) out[id] = t;
    }
  }
  return out;
}

/** The value toAgentValue reads for a property (page columns for titles, ids, times and authors). */
function rawValue(p: PropertyDef, r: CachedRow): unknown {
  switch (p.type) {
    case 'title': return r.title;
    case 'unique_id': return r.unique_num;
    case 'created_time': return r.created_at;
    case 'last_edited_time': return r.edited_at;
    case 'created_by': return r.created_by;
    case 'last_edited_by': return r.edited_by;
    case 'formula':
    case 'rollup': return r.computed[p.id];
    default: return r.values[p.id];
  }
}

/**
 * A shown row as an agent reads it (`format: 'agent'`, MCP): properties by name, values by name,
 * pages as links. A relation's links are the rows the reader can see; how many it cannot see is
 * `hidden_pages: { [property name]: n }` beside them, so a list written back holds only links
 * (the hidden targets stay, rows.ts) (Task 8). `unique_id`: the row's address ("GOREV-12"), which
 * every MCP tool takes as an id; `icon` as page lists show it.
 */
function agentRow(db: DbCache, shown: Shown, level: Level, schema: Schema, project: Set<string> | null, actx: AgentCtx): Record<string, unknown> {
  const r = shown.row;
  const properties: Record<string, unknown> = {};
  let hidden: Record<string, number> | null = null;
  for (const p of schema.properties) {
    if (project && !project.has(p.id)) continue;
    properties[p.name] = toAgentValue(p, rawValue(p, r), actx);
    const n = shown.hidden?.get(p.id);
    if (n) (hidden ??= {})[p.name] = n;
  }
  return {
    id: r.id, url: `${actx.origin}/p/${r.id}`, title: r.title, icon: r.icon, level,
    unique_id: r.unique_num === null ? null : db.uid_prefix ? `${db.uid_prefix}-${r.unique_num}` : String(r.unique_num),
    properties,
    ...(hidden ? { hidden_pages: hidden } : {}),
    properties_edited_at: r.props_edited_at === null ? null : new Date(r.props_edited_at).toISOString(),
  };
}

/** What a grouped property's keys are: people, pages, or plain values (P4-R66: from its type, never from a key's shape). */
type KeyKind = 'person' | 'page' | 'plain';

/** The key kind of a formula or rollup from its typed result: a person or page result (or a list of them), else plain. */
function kindOfResult(t: FType | null | undefined): KeyKind {
  const item = t && typeof t === 'object' && 'list' in t ? t.list : t;
  if (item === 'person') return 'person';
  return item && typeof item === 'object' && 'page' in item ? 'page' : 'plain';
}

/**
 * A group key as an agent reads it (Task 8 I2, P4-R65, P4-R66):
 * - an option's name;
 * - a person the reader may list: their email; anyone else: their id, with their name as the value;
 * - a page: its link, with its title as the value (a page the reader cannot see never makes a
 *   group, the engine skips it; one that would reads as `hidden`);
 * - the engine's own key and value for dates, numbers, text, status groups and the empty group ('').
 * A formula's or rollup's keys are people or pages only when its result type says so (`kind`):
 * text that looks like an id stays text.
 */
function agentGroupKey(prop: PropertyDef | undefined, kind: KeyKind, key: string, value: unknown, actx: AgentCtx): { key: string; value: unknown } {
  if (key === '' || !prop) return { key, value };
  const person = () => {
    const u = actx.users.get(key);
    if (actx.listable && !actx.listable.has(key)) return { key, value: u?.name ?? null };
    return u?.email ? { key: u.email, value: u.email } : { key, value: u?.name ?? null };
  };
  const page = () => (actx.titles.has(key) ? { key: `${actx.origin}/p/${key}`, value: actx.titles.get(key)! } : { key: 'hidden', value: null });
  switch (prop.type) {
    case 'select':
    case 'multi_select':
    case 'status': {
      const name = prop.config.options.find((o) => o.id === key)?.name;
      return name !== undefined ? { key: name, value: name } : { key, value };
    }
    case 'people':
    case 'created_by':
    case 'last_edited_by':
      return person();
    case 'relation':
      return page();
    case 'formula':
    case 'rollup':
      return kind === 'person' ? person() : kind === 'page' ? page() : { key, value };
    default:
      return { key, value };
  }
}

/** Page id → title of every cached row of `dbs` the reader can see (relation sorts, groups and agent values read titles). */
function titlesOf(store: DbCacheStore, vis: Visibility, dbs: Iterable<string>): Map<string, string> {
  const out = new Map<string, string>();
  for (const id of dbs) for (const r of store.get(id)?.rows.values() ?? []) if (vis.rank(r.acl_id) > 0) out.set(r.id, r.title);
  return out;
}

/** The databases a schema's relations point at. */
function targetsOf(schema: Schema): string[] {
  return schema.properties.flatMap((p) => (p.type === 'relation' ? [p.config.target] : []));
}

/**
 * The schema as a reader may see it: a relation to a database they cannot see keeps its name and
 * type but names neither that database nor its partner property (P4-R62 M4: a row shared on its
 * own must not reveal the ids of the databases around it).
 */
function schemaFor(store: DbCacheStore, vis: Visibility, schema: Schema): Schema {
  const hidden = (db: string) => {
    const acl = store.get(db)?.page.acl_id;
    return acl === undefined || vis.rank(acl) <= 0;
  };
  if (!targetsOf(schema).some(hidden)) return schema;
  return {
    ...schema,
    properties: schema.properties.map((p) =>
      p.type === 'relation' && hidden(p.config.target) ? ({ ...p, config: { ...p.config, target: null, partner: null } } as unknown as PropertyDef) : p,
    ),
  };
}

/** The rows a write answers with, as the writer sees them (RowsCtx.present). */
export async function presentRows(
  ctx: RowsCtx,
  by: Caller,
  db: DbCache,
  rows: CachedRow[],
  vouched: { acl: string; rank: number },
  schema: Schema,
  known: ReadonlyMap<string, number>,
  people: KnownPeople,
): Promise<RowOut[]> {
  ctx.computer.touchAll(ctx.store.component([db.id]));
  const vis = new Visibility(ctx.store, by.id);
  vis.vouch(vouched.acl, vouched.rank);
  vis.know(known);
  vis.knowPeople(people);
  // On a warm cache the write's read batch looked every rank, and every person whose email the
  // answer's values read, up (P4-R62 M5, P4-R67); only a row, an ACL or an email read new to the
  // DO can still need this lookup (a cold write, already a third D1 call).
  await vis.load(ctx.d1, by, aclsOf(ctx.store, schema, rows), emailsReadOf(ctx.store, rows));
  return rows.map((r) => idsRow(db, mask(vis, ctx.store, schema, r), levelOf(vis.rank(r.acl_id)), schema, null));
}

/** The rows an agent's write answers with, as the writer sees them (RowsCtx.presentAgent). */
export async function presentAgentRows(
  ctx: RowsCtx,
  by: Caller,
  db: DbCache,
  rows: CachedRow[],
  vouched: { acl: string; rank: number },
  schema: Schema,
  known: ReadonlyMap<string, number>,
  origin: string,
  listable: ReadonlySet<string> | null,
): Promise<Record<string, unknown>[]> {
  const comp = ctx.store.component([db.id]);
  ctx.computer.touchAll(comp);
  const vis = new Visibility(ctx.store, by.id);
  vis.vouch(vouched.acl, vouched.rank);
  vis.know(known);
  // As presentRows: on a warm cache the write's read batch looked every rank up, and the account
  // names (people as emails) came with it. Only a cold write can need this lookup (P4-R62 M5).
  const stale = Date.now() - ctx.usersAt.at > USERS_TTL_MS;
  const need = vis.missing(aclsOf(ctx.store, schema, rows));
  const stmts = [
    ...(stale ? [ctx.d1.prepare('SELECT id, name, email FROM users')] : []),
    ...(need.length ? [vis.statement(ctx.d1, by, need)] : []),
    ...(listable ? [] : [listableStatement(ctx.d1, by)]),
  ];
  let people = listable;
  if (stmts.length) {
    const res = await ctx.d1.batch(stmts);
    let at = 0;
    if (stale) setUsers(ctx, res[at++]);
    if (need.length) vis.take(need, res[at++]);
    if (!people) people = listableOf(ctx, res[at++]);
  }
  // The whole listable set: the emails values read need no lookup (P4-R67).
  vis.listAll(people ?? new Set());
  const titles = titlesOf(ctx.store, vis, comp);
  const actx: AgentCtx = { locale: 'en', tz: ctx.computer.tz, now: Date.now(), users: ctx.computer.users, titles, origin, listable: people ?? new Set() };
  return rows.map((r) => agentRow(db, mask(vis, ctx.store, schema, r), levelOf(vis.rank(r.acl_id)), schema, null, actx));
}

/** The ids of the people the reader may list (list-users' set): whom an agent read shows as emails (P4-R65). */
function listableStatement(d1: D1Database, by: Caller): D1PreparedStatement {
  return d1.prepare(`SELECT u.id, u.name, u.email FROM users u WHERE ${listableUserSql('u', '?1', by.role)}`).bind(by.id);
}

/** listableStatement's ids; accounts the DO's names do not hold yet join them (a new account reads as its email at once). */
function listableOf(ctx: RowsCtx, r: D1Result | undefined): Set<string> {
  const rows = (r?.results ?? []) as { id: string; name: string; email: string }[];
  const missing = rows.filter((u) => !ctx.computer.users.has(u.id));
  if (missing.length > 0) ctx.computer.users = new Map([...ctx.computer.users, ...missing.map((u) => [u.id, { name: u.name, email: u.email }] as const)]);
  return new Set(rows.map((u) => u.id));
}

// --- loading -------------------------------------------------------------------------------------

/**
 * The statements of one read batch (`load` sends them, or a caller adds them to its own batch): the
 * relation edges when the DO has not read them yet, the account names when they are older than
 * USERS_TTL_MS, the reader's rank on `acls`, which of `people` (whose emails cached values read,
 * P4-R67) the reader may list, and the catch-up of the databases linked to `seed`. `finish` takes
 * their results, then reads whatever else the component of `seed` and `more` needs (rows.ts `complete`).
 */
function readBatch(
  ctx: RowsCtx,
  by: Caller,
  seed: string[],
  vis: Visibility,
  opts: { acls?: Iterable<string>; people?: Iterable<string> } = {},
): { stmts: D1PreparedStatement[]; finish(res: D1Result[], more?: string[]): Promise<{ ensured: Ensured; comp: Set<string> }> } {
  const { store, d1 } = ctx;
  const needEdges = !store.hasEdges();
  const comp = needEdges ? new Set(seed) : store.component(seed);
  const ens = store.ensureStatements([...comp]);
  const users = Date.now() - ctx.usersAt.at > USERS_TTL_MS;
  const asked = vis.missing(opts.acls ?? []);
  const who = vis.missingPeople(opts.people ?? []);
  return {
    stmts: [
      ...(needEdges ? [store.edgesStatement(d1)] : []),
      ...(users ? [d1.prepare('SELECT id, name, email FROM users')] : []),
      ...(asked.length ? [vis.statement(d1, by, asked)] : []),
      ...(who.length ? [vis.peopleStatement(d1, by, who)] : []),
      ...ens.stmts,
    ],
    async finish(res, more = []) {
      let at = 0;
      if (needEdges) store.setEdges((res[at++]?.results ?? []) as { src: string; type: string; dst: string | null }[]);
      if (users) setUsers(ctx, res[at++]);
      if (asked.length) vis.take(asked, res[at++]);
      if (who.length) vis.takePeople(who, res[at++]);
      const ensured = ens.apply(res.slice(at));
      const full = await complete(ctx, ensured, comp, [...seed, ...more]);
      return { ensured, comp: full };
    },
  };
}

/**
 * One read batch: `pre`, then readBatch's statements; then whatever else the component needs.
 * `more` names databases the `pre` results revealed (their components are read too).
 */
async function load(
  ctx: RowsCtx,
  by: Caller,
  seed: string[],
  vis: Visibility,
  opts: { pre?: D1PreparedStatement[]; acls?: Iterable<string>; people?: Iterable<string>; more?: (pre: D1Result[]) => string[] } = {},
): Promise<{ pre: D1Result[]; ensured: Ensured; comp: Set<string> }> {
  const pre = opts.pre ?? [];
  const batch = readBatch(ctx, by, seed, vis, opts);
  const stmts = [...pre, ...batch.stmts];
  const res = stmts.length ? await ctx.d1.batch(stmts) : [];
  const extra = opts.more?.(res.slice(0, pre.length)) ?? [];
  const { ensured, comp } = await batch.finish(res.slice(pre.length), extra);
  return { pre: res.slice(0, pre.length), ensured, comp };
}

/**
 * The actor's view of database `dbId`'s computed values for a `change_type` (P4-R68, schema-ops
 * `ActorView`): the masking a row read applies for them. On a warm DO the catch-up of its component
 * and the actor's ranks and people the cached touched sets name ride in the op's read batch; a cold
 * DO reads them when asked (the same work a read would do). Rows outside the cache (in the trash)
 * are evaluated now, as readRows does.
 */
export function actorView(ctx: RowsCtx, by: Caller, dbId: string): ActorView {
  const { store, computer } = ctx;
  const vis = new Visibility(store, by.id);
  let batch: ReturnType<typeof readBatch> | null = null;
  /** Every row ACL of the cached databases linked to this one (P4-R70: what a conversion into options may reach). */
  const linkedAcls = () => [...store.component([dbId])].flatMap((id) => [...(store.get(id)?.rows.values() ?? [])].map((r) => r.acl_id));
  return {
    stmts(retyped, options) {
      const db = store.get(dbId);
      const computed = (id: string) => db?.schema.properties.some((p) => p.id === id && (p.type === 'formula' || p.type === 'rollup'));
      if (!db || !retyped.some(computed)) return [];
      const acls = [...aclsOf(store, db.schema, db.rows.values()), ...(options ? linkedAcls() : [])];
      batch = readBatch(ctx, by, [dbId], vis, { acls, people: emailsReadOf(store, db.rows.values()) });
      return batch.stmts;
    },
    async values(res, props, rows, own, options) {
      vis.vouch(own.acl, own.rank);
      const { ensured, comp } = batch ? await batch.finish(res) : await load(ctx, by, [dbId], vis);
      await catchUp(ctx, ensured, comp, SYSTEM);
      computer.touchAll(comp);
      const out = new Map<string, Record<string, unknown>>();
      const reach = new Map<string, { seesAll: boolean; emails: boolean }>();
      const db = store.get(dbId);
      // Nothing to mask with: every value converts as empty, and no conversion into options is allowed.
      if (!db) {
        for (const p of options) reach.set(p, { seesAll: false, emails: true });
        return { values: out, reach };
      }
      const now = Date.now();
      const overrides = new Map<string, Override>();
      const picked = rows.map((r) => {
        const cached = db.rows.get(r.id);
        if (cached) return cached;
        const row = rowOf(r, db.schema);
        overrides.set(row.id, computer.evaluate(dbId, row, { now, tz: computer.tz }));
        return row;
      });
      // Into options: the databases each property's dependency paths reach, from the schemas (never a value).
      const reached = new Map([...options].map((p) => [p, computer.reach(dbId, p)] as const));
      const reachedAcls = [...reached.values()].flatMap((r) => [...r.dbs].flatMap((d) => [...(store.get(d)?.rows.values() ?? [])].map((x) => x.acl_id)));
      await vis.load(ctx.d1, by, [...aclsOf(store, db.schema, picked, overrides), ...reachedAcls], emailsReadOf(store, picked, overrides));
      for (const [p, r] of reached) {
        const seesAll = [...r.dbs].every((d) => {
          const target = store.get(d);
          return target !== undefined && [...target.rows.values()].every((x) => vis.rank(x.acl_id) > 0);
        });
        reach.set(p, { seesAll, emails: r.emails });
      }
      for (const row of picked) {
        const { computed } = mask(vis, store, db.schema, row, overrides.get(row.id)).row;
        const mine: Record<string, unknown> = {};
        for (const p of props) {
          const v = computed[p];
          if (v !== undefined && !(v.t === 'error' && v.code === 'restricted')) mine[p] = v;
        }
        out.set(row.id, mine);
      }
      return { values: out, reach };
    },
  };
}

// --- query input ---------------------------------------------------------------------------------

/** The cursor: base64url JSON `{ d: database, o: offset, v: version }` (P4-R33). */
export function encodeCursor(d: string, o: number, v: number): string {
  return btoa(JSON.stringify({ d, o, v })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The cursor's offset; refused when malformed, of another database, or negative. */
function decodeCursor(raw: unknown, dbId: string): number {
  if (typeof raw !== 'string' || raw.length > 400 || !/^[A-Za-z0-9_-]*$/.test(raw)) return stop(refuse(400, 'invalid_cursor'));
  let c: unknown;
  try {
    c = JSON.parse(atob(raw.replace(/-/g, '+').replace(/_/g, '/')));
  } catch {
    return stop(refuse(400, 'invalid_cursor'));
  }
  if (!isObj(c) || c.d !== dbId || !Number.isSafeInteger(c.o) || (c.o as number) < 0 || !Number.isSafeInteger(c.v)) return stop(refuse(400, 'invalid_cursor'));
  return c.o as number;
}

type Common = { tz: string; locale: 'tr' | 'en'; format: 'ids' | 'agent'; origin: string };

function commonOf(raw: Record<string, unknown>, workspaceTz: string): Common {
  const tz = raw.tz ?? workspaceTz;
  if (typeof tz !== 'string' || !zoneOk(tz)) return stop(refuse(400, 'invalid_request'));
  const locale = raw.locale ?? 'tr';
  if (locale !== 'tr' && locale !== 'en') return stop(refuse(400, 'invalid_request'));
  const format = raw.format ?? 'ids';
  if (format !== 'ids' && format !== 'agent') return stop(refuse(400, 'invalid_request'));
  const origin = raw.origin ?? '';
  if (typeof origin !== 'string' || origin.length > 200) return stop(refuse(400, 'invalid_request'));
  return { tz, locale, format, origin };
}

/** A property id by its name: the exact name, else the one name equal ignoring case. */
function idOfName(schema: Schema, name: string): string | null {
  const exact = schema.properties.find((p) => p.name === name);
  if (exact) return exact.id;
  const f = foldCase(name);
  const like = schema.properties.filter((p) => foldCase(p.name) === f);
  return like.length === 1 ? like[0]!.id : null;
}
const named = (name: string) => ({ property: name.slice(0, MAX_NAME_CHARS) });

/** An option's id by its name (exact, else the one equal ignoring case), or the id itself; null when none. */
function optionOf(options: readonly { id: string; name: string }[], v: string): string | null {
  const exact = options.find((o) => o.name === v || o.id === v);
  if (exact) return exact.id;
  const f = foldCase(v);
  const like = options.filter((o) => foldCase(o.name) === f);
  return like.length === 1 ? like[0]!.id : null;
}

/**
 * A condition value as an agent writes it (an option's name, a person's email, a page link) → the
 * id the engine compares (Task 8). An option name or email the database does not know →
 * invalid_filter naming the property: it would match nothing, silently.
 */
function valueByName(prop: PropertyDef, value: unknown, names: NamedValues): unknown {
  if (typeof value !== 'string') return value;
  switch (prop.type) {
    case 'select':
    case 'multi_select':
    case 'status': {
      if (prop.type === 'status' && value.startsWith('group:')) return value;
      return optionOf(prop.config.options, value) ?? stop(refuse(400, 'invalid_filter', named(prop.name)));
    }
    case 'people':
    case 'created_by':
    case 'last_edited_by': {
      // Any well-formed id, in any case, as writes take it (P4-R66 N7): an unknown one matches nothing.
      if (value === 'me') return value;
      const id = value.trim().toLowerCase();
      if (UUID.test(id)) return id;
      // Only people the reader may list (list-users' set): any other email answers as an unknown one.
      return names.emails.get(value.trim().toLowerCase()) ?? stop(refuse(400, 'invalid_filter', named(prop.name)));
    }
    case 'relation': {
      // A link, an id or a row's address; one the reader cannot see stays as written and matches nothing, as an unknown one.
      const a = addressOf(value);
      return pageIdOf(value) ?? (a ? names.addresses.get(a) : undefined) ?? value;
    }
    default:
      return value;
  }
}

/** What an agent's filter values name, looked up in the query's read batch: emails and row addresses → ids. */
type NamedValues = { emails: Map<string, string>; addresses: Map<string, string> };

/** The strings of a filter's condition values (bounded by the filter's own limits). */
function filterStrings(f: unknown, out: string[] = [], depth = 0): string[] {
  if (!isObj(f) || depth > MAX_FILTER_DEPTH + 1 || out.length > 200) return out;
  for (const key of ['and', 'or'] as const) if (Array.isArray(f[key])) for (const x of (f[key] as unknown[]).slice(0, 100)) filterStrings(x, out, depth + 1);
  if (typeof f.value === 'string' && f.value.length <= 320) out.push(f.value.trim());
  return out;
}

/**
 * The statements that look up an agent's filter values (by_name): emails among the people the
 * reader may list, row addresses the reader can see. They ride in the query's read batch.
 */
function namedValueStatements(d1: D1Database, by: Caller, filter: unknown): { stmts: D1PreparedStatement[]; read: (res: D1Result[]) => NamedValues } {
  const strings = filterStrings(filter);
  const emails = [...new Set(strings.filter((v) => v.includes('@')).map((v) => v.toLowerCase()))];
  const addresses = [...new Set(strings.flatMap((v) => addressOf(v) ?? []))];
  const stmts: D1PreparedStatement[] = [];
  if (emails.length) {
    stmts.push(d1.prepare(`SELECT u.id, u.email FROM users u WHERE u.email IN (SELECT value FROM json_each(?1)) AND ${listableUserSql('u', '?2', by.role)}`).bind(JSON.stringify(emails), by.id));
  }
  if (addresses.length) stmts.push(addressesStmt(d1, addresses, by.id));
  return {
    stmts,
    read: (res) => {
      let at = 0;
      const out: NamedValues = { emails: new Map(), addresses: new Map() };
      if (emails.length) for (const u of (res[at++]?.results ?? []) as { id: string; email: string }[]) out.emails.set(u.email.toLowerCase(), u.id);
      if (addresses.length) for (const r of (res[at++]?.results ?? []) as AddressRow[]) out.addresses.set(r.a, r.id);
      return out;
    },
  };
}

/** A filter whose conditions name properties by name, with ids instead (P4-R41), and its values by name (Task 8). */
function filterByName(schema: Schema, f: unknown, users: NamedValues, depth = 0): unknown {
  if (!isObj(f)) return f;
  if (depth > MAX_FILTER_DEPTH + 1) return stop(refuse(400, 'invalid_filter'));
  for (const key of ['and', 'or'] as const) {
    if (Array.isArray(f[key])) return { ...f, [key]: (f[key] as unknown[]).map((x) => filterByName(schema, x, users, depth + 1)) };
  }
  if (typeof f.property !== 'string') return f;
  const id = idOfName(schema, f.property);
  if (id === null) return stop(refuse(400, 'invalid_filter', named(f.property)));
  const prop = schema.properties.find((p) => p.id === id)!;
  return Object.hasOwn(f, 'value') ? { ...f, property: id, value: valueByName(prop, f.value, users) } : { ...f, property: id };
}

function sortsByName(schema: Schema, sorts: unknown): unknown {
  if (!Array.isArray(sorts)) return sorts;
  return sorts.map((s) => {
    if (!isObj(s) || typeof s.property !== 'string') return s;
    const id = idOfName(schema, s.property);
    return id === null ? stop(refuse(400, 'invalid_sort', named(s.property))) : { ...s, property: id };
  });
}

function groupByName(schema: Schema, g: unknown): unknown {
  if (!isObj(g) || typeof g.property !== 'string') return g;
  const id = idOfName(schema, g.property);
  return id === null ? stop(refuse(400, 'invalid_group', named(g.property))) : { ...g, property: id };
}

/** `properties` (the projection) as ids; names with `byName`. An unknown one → property_not_found. */
function projectionOf(schema: Schema, raw: unknown, byName: boolean): Set<string> | null {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw) || raw.length > schema.properties.length + 1 || raw.some((x) => typeof x !== 'string')) return stop(refuse(400, 'invalid_request'));
  const ids = new Set(schema.properties.map((p) => p.id));
  const out = new Set<string>();
  for (const k of raw as string[]) {
    const id = byName ? idOfName(schema, k) : ids.has(k) ? k : null;
    if (id === null) return stop(refuse(404, 'property_not_found', named(k)));
    out.add(id);
  }
  return out;
}

const QUERY_PARTS = ['filter', 'sorts', 'group_by', 'sub_group_by', 'sub_items'] as const;

/** The query to validate: the view's filter, sorts, groups and sub-item scope, each replaced by the input's when it has that key. */
function queryOf(db: DbCache, raw: Record<string, unknown>, byName: boolean, users: NamedValues): Record<string, unknown> {
  const q: Record<string, unknown> = {};
  if (raw.view_id !== undefined && raw.view_id !== null) {
    const view = db.views.find((v: View) => v.id === raw.view_id);
    if (!view) return stop(refuse(400, 'invalid_request'));
    for (const k of QUERY_PARTS) q[k] = view[k];
  }
  for (const k of QUERY_PARTS) if (Object.hasOwn(raw, k)) q[k] = raw[k];
  if (byName) {
    if (Object.hasOwn(raw, 'filter')) q.filter = filterByName(db.schema, raw.filter, users);
    if (Object.hasOwn(raw, 'sorts')) q.sorts = sortsByName(db.schema, raw.sorts);
    if (Object.hasOwn(raw, 'group_by')) q.group_by = groupByName(db.schema, raw.group_by);
    if (Object.hasOwn(raw, 'sub_group_by')) q.sub_group_by = groupByName(db.schema, raw.sub_group_by);
  }
  return q;
}

/** Validates a query's own fields before anything is read. */
function pagingOf(raw: Record<string, unknown>, dbId: string): { size: number; offset: number; ids: Set<string> | null; byName: boolean } {
  const size = raw.page_size ?? MAX_PAGE_SIZE;
  if (!Number.isSafeInteger(size) || (size as number) < 1 || (size as number) > MAX_PAGE_SIZE) return stop(refuse(400, 'invalid_request'));
  const offset = raw.cursor === undefined || raw.cursor === null ? 0 : decodeCursor(raw.cursor, dbId);
  let ids: Set<string> | null = null;
  if (raw.ids !== undefined && raw.ids !== null) {
    if (!Array.isArray(raw.ids) || raw.ids.length > MAX_IDS || raw.ids.some((x) => typeof x !== 'string')) return stop(refuse(400, 'invalid_request'));
    ids = new Set(raw.ids as string[]);
  }
  const byName = raw.by_name ?? false;
  if (typeof byName !== 'boolean') return stop(refuse(400, 'invalid_request'));
  if (raw.view_id !== undefined && raw.view_id !== null && typeof raw.view_id !== 'string') return stop(refuse(400, 'invalid_request'));
  if (raw.week_start !== undefined && raw.week_start !== 'monday' && raw.week_start !== 'sunday') return stop(refuse(400, 'invalid_request'));
  return { size: size as number, offset, ids, byName };
}

function catching<T>(fn: () => Promise<DbResult<T>>): Promise<DbResult<T>> {
  return fn().catch((e) => {
    if (e instanceof Refused) return e.result;
    throw e;
  });
}

// --- query ---------------------------------------------------------------------------------------

/**
 * POST /api/databases/:id/query (Workspace.query): the rows of `dbId` the reader can see,
 * filtered, sorted and grouped (the view's settings under the input's own), a page of them from
 * the cursor's offset. `access.level`: the reader's level on the database, from the Worker's
 * access check. Answers `{ version, total, rows, groups?, sub_groups?, next_cursor }`.
 */
export function queryRows(ctx: RowsCtx, by: Caller, dbId: string, input: unknown, access: { level: Level }): Promise<DbResult<string>> {
  return catching(async () => {
    const rank = rankOf(access.level);
    if (!UUID.test(dbId) || rank <= 0) return refuse(404, 'page_not_found');
    if (!isObj(input)) return refuse(400, 'invalid_request');
    const paging = pagingOf(input, dbId);
    const common = commonOf(input, ctx.computer.tz);
    const weekStart = (input.week_start ?? 'monday') as WeekStart;
    const { store, computer } = ctx;
    const vis = new Visibility(store, by.id);
    // The ACLs of the rows the DO holds ride in the read batch; a row new to the DO may need one more call.
    const before = store.get(dbId);
    const known = before ? [...aclsOf(store, before.schema, before.rows.values())].filter((a) => a !== before.page.acl_id) : [];
    // So do the people whose emails those rows' values read (P4-R67), unless the reader is an agent, which reads its whole listable set.
    const agent = common.format === 'agent';
    const knownPeople = before && !agent ? emailsReadOf(store, before.rows.values()) : [];
    // An agent's filter values (emails, row addresses) are looked up in the same batch.
    const named = paging.byName ? namedValueStatements(ctx.d1, by, input.filter) : { stmts: [], read: () => ({ emails: new Map(), addresses: new Map() }) };
    // An agent reads emails only of the people it may list (P4-R65): that set rides in the batch too.
    const { ensured, comp, pre } = await load(ctx, by, [dbId], vis, { acls: known, people: knownPeople, pre: [...named.stmts, ...(agent ? [listableStatement(ctx.d1, by)] : [])] });
    const values = named.read(pre);
    const listable = agent ? listableOf(ctx, pre[named.stmts.length]) : undefined;
    if (listable) vis.listAll(listable);
    const db = store.get(dbId);
    if (!db) return refuse(400, 'not_a_database');
    await catchUp(ctx, ensured, comp, SYSTEM);
    computer.touchAll(comp);
    vis.vouch(db.page.acl_id, rank);

    const check = validateQuery(db.schema, queryOf(db, input, paging.byName, values), computer.formulaTypes(dbId));
    if (!check.ok) return check.params?.property === undefined ? refuse(400, check.code) : refuse(400, check.code, { property: check.params.property });
    const project = projectionOf(db.schema, input.properties, paging.byName);

    const now = Date.now();
    const candidates = [...db.rows.values()].filter((r) => !paging.ids || paging.ids.has(r.id));
    const volatile = computer.volatileProps(dbId);
    const overrides = new Map<string, Override>();
    if (volatile.size > 0) for (const r of candidates) overrides.set(r.id, computer.evaluate(dbId, r, { now, tz: common.tz, only: volatile }));
    await vis.load(ctx.d1, by, aclsOf(store, db.schema, candidates, overrides), emailsReadOf(store, candidates, overrides));

    const shown = new Map<string, Shown>();
    const rows: QueryRow[] = [];
    for (const r of candidates) {
      if (vis.rank(r.acl_id) <= 0) continue;
      const s = mask(vis, store, db.schema, r, overrides.get(r.id));
      shown.set(r.id, s);
      rows.push(s.row);
    }
    const pagesRead = db.schema.properties.some((p) => p.type === 'relation' || p.type === 'formula' || p.type === 'rollup');
    const titles = pagesRead || common.format === 'agent' ? titlesOf(store, vis, comp) : new Map<string, string>();
    const result = runQuery(db.schema, rows, check.query as Query, {
      now, tz: common.tz, week_start: weekStart, locale: common.locale, me: by.id, users: computer.users, titles,
    });
    const total = result.entries.length;
    const page = result.entries.slice(paging.offset, paging.offset + paging.size);
    const actx: AgentCtx = { locale: common.locale, tz: common.tz, now, users: computer.users, titles, origin: common.origin, ...(listable ? { listable } : {}) };
    // Group keys as an agent reads values (option names, emails, page links), else the engine's.
    const q = check.query as Query;
    let types: TypeEnv | null = null;
    const keyOf = (g: Query['group_by']) => {
      const prop = g ? db.schema.properties.find((p) => p.id === g.property) : undefined;
      if (common.format !== 'agent') return (key: string) => ({ key, value: undefined as unknown });
      let kind: KeyKind = 'plain';
      if (prop && (prop.type === 'formula' || prop.type === 'rollup')) {
        // The result type, from the schemas the DO holds (built only when a computed property is grouped).
        types ??= createTypeEnv(dbId, new Map([...comp].flatMap((id) => (store.get(id) ? [[id, store.get(id)!.schema] as const] : []))));
        kind = kindOfResult(types.propType(dbId, prop));
      }
      return (key: string, value?: unknown) => agentGroupKey(prop, kind, key, value, actx);
    };
    const groupKey = keyOf(q.group_by);
    const subKey = keyOf(q.sub_group_by);
    const groupsOut = (list: Group[] | undefined, k: typeof groupKey) =>
      list && (common.format === 'agent' ? list.map((g) => ({ ...k(g.key, g.value), count: g.count })) : list);
    const out = page.map((e: QueryEntry) => {
      const s = shown.get(e.row.id)!;
      const level = levelOf(vis.rank(s.row.acl_id));
      const row: Record<string, unknown> = common.format === 'agent' ? agentRow(db, s, level, db.schema, project, actx) : idsRow(db, s, level, db.schema, project);
      if (e.group !== undefined) row.group = groupKey(e.group).key;
      if (e.sub_group !== undefined) row.sub_group = subKey(e.sub_group).key;
      if (e.context) row.context = true;
      return row;
    });
    const next = paging.offset + paging.size < total ? encodeCursor(dbId, paging.offset + paging.size, db.version) : null;
    const groups = groupsOut(result.groups, groupKey);
    const subGroups = groupsOut(result.sub_groups, subKey);
    return ok(
      JSON.stringify({
        version: db.version, total, rows: out,
        // The related pages' titles (API shape): rows of databases the reader cannot open included.
        ...(common.format === 'ids' ? { titles: relatedTitles(db.schema, out as { values: Record<string, unknown> }[], titles) } : {}),
        ...(groups ? { groups } : {}),
        ...(subGroups ? { sub_groups: subGroups } : {}),
        next_cursor: next,
      }),
    );
  });
}

// --- row reads -----------------------------------------------------------------------------------

/**
 * Workspace.rows: rows by id with their values as the reader sees them; the DO checks the reader's
 * access itself (`myAclsSql` on each row's ACL). Rows outside the cache (in the trash) are read
 * from D1 and their computed values evaluated now. Every row must belong to one database (the
 * first one found); others are left out. With `one`: `{ database: { id, title, schema }, row }`
 * and 404 when the row is not visible, else `{ database: { id, title, schema }, rows }`; `title`
 * is null for a reader who sees the row but not the database.
 */
export function readRows(
  ctx: RowsCtx,
  by: Caller,
  ids: unknown,
  opts: { tz?: unknown; locale?: unknown; format?: unknown; origin?: unknown; one?: boolean },
): Promise<DbResult<string>> {
  return catching(async () => {
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_READ_IDS || ids.some((x) => typeof x !== 'string')) return refuse(400, 'invalid_request');
    const common = commonOf({ tz: opts.tz ?? undefined, locale: opts.locale ?? undefined, format: opts.format ?? undefined, origin: opts.origin ?? undefined }, ctx.computer.tz);
    const { store, computer, d1 } = ctx;
    const wanted = [...new Set(ids as string[])].filter((id) => UUID.test(id));
    if (wanted.length === 0) return refuse(404, 'page_not_found');
    const vis = new Visibility(store, by.id);
    const cached = wanted.flatMap((id) => store.findRow(id) ?? []);
    // Every wanted page by id (one row each): a row the cache holds may be trashed by now, and the
    // catch-up then drops it from the cache.
    const agent = common.format === 'agent';
    const pre = [
      d1.prepare(`SELECT ${ROW_COLUMNS}, parent_id, kind FROM pages WHERE id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(wanted)),
      // An agent reads emails only of the people it may list (P4-R65).
      ...(agent ? [listableStatement(d1, by)] : []),
    ];
    let listable: Set<string> | undefined;
    const knownAcls = cached.flatMap(({ db, row }) => [...aclsOf(store, db.schema, [row])]);
    const knownPeople = agent ? [] : emailsReadOf(store, cached.map((c) => c.row));
    let found: (PageRowOut & { parent_id: string | null; kind: string })[] = [];
    const { ensured, comp } = await load(ctx, by, [...new Set(cached.map((c) => c.db.id))], vis, {
      pre, acls: knownAcls, people: knownPeople,
      more: (res) => {
        found = (res[0]?.results ?? []) as typeof found;
        if (agent) listable = listableOf(ctx, res[1]);
        return found.filter((r) => r.kind === 'row' && r.parent_id).map((r) => r.parent_id!);
      },
    });
    if (listable) vis.listAll(listable);
    await catchUp(ctx, ensured, comp, SYSTEM);
    computer.touchAll(comp);

    // Each wanted row: the cache's (live), else D1's (in the trash, or read since).
    const now = Date.now();
    const picked: { db: DbCache; row: CachedRow; override?: Override }[] = [];
    let notRow = false;
    for (const id of wanted) {
      const f = store.findRow(id);
      if (f) {
        const vol = computer.volatileProps(f.db.id);
        picked.push({ db: f.db, row: f.row, ...(vol.size ? { override: computer.evaluate(f.db.id, f.row, { now, tz: common.tz, only: vol }) } : {}) });
        continue;
      }
      const r = found.find((x) => x.id === id);
      const db = r?.parent_id ? store.get(r.parent_id) : undefined;
      if (r && r.kind !== 'row') notRow = true;
      if (!r || r.kind !== 'row' || !db) continue;
      const row = rowOf(r, db.schema);
      picked.push({ db, row, override: computer.evaluate(db.id, row, { now, tz: common.tz }) });
    }
    const acls = new Set<string>();
    const people = new Set<string>();
    for (const p of picked) {
      for (const id of emailsReadOf(store, [p.row], p.override ? new Map([[p.row.id, p.override]]) : undefined)) people.add(id);
      acls.add(p.db.page.acl_id);
      for (const t of targetsOf(p.db.schema)) {
        const acl = store.get(t)?.page.acl_id;
        if (acl) acls.add(acl);
      }
      for (const a of aclsOf(store, p.db.schema, [p.row], p.override ? new Map([[p.row.id, p.override]]) : undefined)) acls.add(a);
    }
    await vis.load(d1, by, acls, people);
    const visible = picked.filter((p) => vis.rank(p.row.acl_id) > 0);
    const first = visible[0];
    if (!first) {
      // A page the reader can see that is not a row: say so (an invisible one stays not found).
      if (notRow && opts.one) {
        const page = found.find((x) => x.kind !== 'row');
        if (page) {
          await vis.load(d1, by, [page.acl_id]);
          if (vis.rank(page.acl_id) > 0) return refuse(400, 'not_a_row');
        }
      }
      return refuse(404, 'page_not_found');
    }
    const db = first.db;
    const titles = titlesOf(store, vis, comp);
    const actx: AgentCtx = { locale: common.locale, tz: common.tz, now, users: computer.users, titles, origin: common.origin, ...(listable ? { listable } : {}) };
    const out = visible
      .filter((p) => p.db.id === db.id)
      .map((p) => {
        const s = mask(vis, store, db.schema, p.row, p.override);
        const level = levelOf(vis.rank(p.row.acl_id));
        return common.format === 'agent' ? agentRow(db, s, level, db.schema, null, actx) : idsRow(db, s, level, db.schema, null);
      });
    // A row shared on its own: its properties need the schema, but the database's name stays with the database.
    const database = { id: db.id, title: vis.rank(db.page.acl_id) > 0 ? db.page.title : null, schema: schemaFor(store, vis, db.schema) };
    const related = common.format === 'ids' ? { titles: relatedTitles(db.schema, out as { values: Record<string, unknown> }[], titles) } : {};
    return ok(JSON.stringify(opts.one ? { database, row: out[0], ...related } : { database, rows: out, ...related }));
  });
}
