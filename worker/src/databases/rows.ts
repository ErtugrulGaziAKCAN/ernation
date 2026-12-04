import {
  agentMergeHiddenRefs,
  betweenRandom,
  markdownToInline,
  pageRefsOf,
  refsOfHref,
  type InlineContent,
  foldCase,
  fromAgentValue,
  isPositionKey,
  LEVELS,
  MAX_POSITION_KEY,
  normalizeForSearch,
  searchPropsText,
  normalizeValue,
  pageIdOf,
  randomId,
  READ_ONLY_TYPES,
  type Computed,
  type Level,
  type Option,
  type PropertyDef,
  type Schema,
  type ValueResult,
  isObj,
  peopleNotify,
  usableTemplateValues,
} from '@ernation/shared';
import { aclRankSql, myAclsSql, rankOf, rankOnPageSql, rowGrantEntriesSql, rowGrantRankSql, UUID } from '../acl/acl';
import { insertChangesSql, type Writer } from '../changes';
import { noticeStatements, snippetOf, type Notice } from '../comments/notify';
import { pageIcon } from '../pages/write';
import { pageJson } from '../pages/tree';
import { listableUserSql } from '../users/routes';
import { addressesStmt, addressOf, type AddressRow } from './address';
import { emailsReadOf, isRow, parentItemOf, scopeOf, type CachedRow, type DbCache, type DbCacheStore, type Ensured, type Scope } from './cache';
import type { Computer, Overlay } from './compute';
import { mirror } from './relations';
import { ok, refuse, type DbResult } from './result';
import { newGrantPairs, ROW_ACCESS_MAX_GRANTS, tooManyGrants } from './row-access';
import { chunks } from './schema-ops';
import { guardWritable, importCapSql, isImportLocked } from '../import/lock';
import { VISIBLE_NO_TEMPLATES_SQL, VISIBLE_SQL } from '../export/export';
import { noTemplatesFor, type Caller } from './stub';

// Database rows (spec §4, Plan 4 Task 6), inside the Workspace DO's lock: create rows, write
// values, keep two-way relations symmetric and store formula and rollup results. Each call reads
// in one D1 batch (the caller's access, the referenced pages, the cache's catch-up; a second one
// only when a database it needs was not cached), computes everything here, and writes in one
// batch whose first statement carries the permission guard; every later statement checks that
// statement's mark (a nonce in `databases.synced`), so the guard's ACL reads run once.
//
// Freshness (P4-R19): rows whose values the DO writes get `dbv` = the new version in the same
// statement, so the 0018 triggers skip them. Computed-only results do not move `dbv` (the DO keeps
// its cache in step and `computed` is not a trigger column): stamping them would rewrite their
// `pages_rows_dbv` index entry, doubling the rows written of a cascade (P4-R20).

export type RowOut = {
  id: string;
  title: string;
  icon: string | null;
  /** The row page's cover (F12: board and gallery card previews). */
  cover: string | null;
  level: Level;
  position: string;
  parent_item: string | null;
  /** "PREFIX-7" or "7". */
  unique_id: string | null;
  created_at: number;
  created_by: string;
  edited_at: number;
  edited_by: string;
  props_edited_at: number | null;
  /** The row page is locked: its values refuse writes below `full`'s unlock (409 page_locked). */
  locked: boolean;
  /** Stored values, and Computed for formulas and rollups. */
  values: Record<string, unknown>;
};

/** Rows in one create call. */
export const MAX_ROWS = 20;
export const EDIT_CONTENT = rankOf('edit_content');
const EDIT = rankOf('edit');

/**
 * A database in a template's tree (an inline database under a template page, P6-R68): its rows are
 * template content, so writing them needs `edit` on it (403 forbidden) and the web session. For an
 * agent (its calls carry a connection) it does not exist: 404 page_not_found (P7-R68). Null elsewhere.
 */
export function templateContentRefusal(db: { page: { under_template?: number } } | undefined, rank: number, by: Caller) {
  if (!db?.page.under_template) return null;
  if (noTemplatesFor(by)) return refuse(404, 'page_not_found');
  if (rank < EDIT) return refuse(403, 'forbidden');
  return null;
}
/** Account names are read again after this long (formulas' name()/email()). */
export const USERS_TTL_MS = 5 * 60_000;

/**
 * A rank an access check already gave (Plan 5b Task 4). `'acl'` is only for a rank computed without
 * row grants: a database page's access, or a referenced page's `ar`. `'page'` is for a subject row's
 * `rankOnPageSql`, which includes the row's own grant: it counts for that page alone, never for the
 * other rows of its ACL.
 */
export type Vouch = { kind: 'acl'; acl: string; rank: number } | { kind: 'page'; id: string; acl: string; rank: number };

/**
 * The ranks a write's read batch already looked up: by ACL (uncapped, never including a row grant)
 * and by page (the reader's row grants in `dbs` and each referenced page's own rank). `dbs`: the
 * databases whose grants of the reader were looked up, so a presenter asks for no grant twice (a
 * database absent from it counts as "no grant", the fail-closed side).
 */
export type Known = { acls: ReadonlyMap<string, number>; pages: ReadonlyMap<string, number>; dbs: ReadonlySet<string> };

/**
 * Rows as one reader may see them (query.ts `presentRows`: relation values without the rows they
 * cannot see, `restricted` for computed values that read such a row). `vouched`: the rank the
 * caller's access check already gave.
 */
export type Presenter = (
  by: Caller,
  db: DbCache,
  rows: CachedRow[],
  vouched: Vouch,
  schema: Schema,
  /** The writer's ranks on ACLs and pages the write's read batch already looked up. */
  known: Known,
  /** Whom of the people the write's read batch asked about the writer may list (emails values read, P4-R67). */
  people: KnownPeople,
) => Promise<RowOut[]>;

/** People a read batch asked about (P4-R67): `listable` holds those of `asked` the caller may list. */
export type KnownPeople = { asked: Iterable<string>; listable: ReadonlySet<string> };

/**
 * The caller's rank on `acls`: one row per ACL they can see (what masking reads, query.ts), and every
 * `r:<row>` entry of the caller's own row grants in the databases `dbs` (a grant is read only for the
 * databases the answer shows or reads; none when `dbs` is empty).
 */
export function aclRanksStatement(d1: D1Database, by: Caller, acls: string[], dbs: string[] = []): D1PreparedStatement {
  const aclPart = `SELECT acl_id, r FROM (${myAclsSql('?1', 'none')}) WHERE acl_id IN (SELECT value FROM json_each(?2))`;
  // Only the grants when no ACL is asked: a warm read that has every ACL rank reads no other arm of the rule.
  const grantPart = rowGrantEntriesSql('?1', '?3');
  if (dbs.length === 0) return d1.prepare(aclPart).bind(by.id, JSON.stringify(acls));
  if (acls.length === 0) return d1.prepare(grantPart).bind(by.id, '[]', JSON.stringify(dbs));
  return d1.prepare(`${aclPart} UNION ALL ${grantPart}`).bind(by.id, JSON.stringify(acls), JSON.stringify(dbs));
}

/** What `aclRanksStatement` read: ranks by ACL (an asked ACL the caller cannot see: 0) and by row id (the caller's row grants; an asked database with none gives nothing but counts as known). */
export type Ranks = { acls: Map<string, number>; grants: Map<string, number>; dbs: Set<string> };

/** aclRanksStatement's result. */
export function ranksOf(asked: Scope, result: D1Result | undefined): Ranks {
  const acls = new Map<string, number>();
  const grants = new Map<string, number>();
  for (const a of asked.acls) acls.set(a, 0);
  for (const r of (result?.results ?? []) as { acl_id: string; r: number }[]) {
    if (r.acl_id.startsWith('r:')) grants.set(r.acl_id.slice(2), r.r);
    else acls.set(r.acl_id, r.r);
  }
  return { acls, grants, dbs: new Set(asked.dbs) };
}
/** Rows as an agent reads them (query.ts `agentRow`: values by name, pages as links under `origin`), masked the same way. */
export type AgentPresenter = (
  by: Caller,
  db: DbCache,
  rows: CachedRow[],
  vouched: Vouch,
  schema: Schema,
  known: Known,
  origin: string,
  /** The people the writer may list (read with the write); null: the presenter reads them. */
  listable: ReadonlySet<string> | null,
) => Promise<Record<string, unknown>[]>;

/**
 * An agent's write (MCP, Task 8): property names as keys, values in the agent format (option
 * names, emails, page links; shared `fromAgentValue`), answered in the agent format under `origin`.
 */
export type AgentWrite = { origin: string };

/**
 * A /v1 token write (Plan 7 Task 4's POST and PATCH /v1/pages): stored values by property id, which
 * the Worker made with `fromNotionValue` (rich text already merged with the stored hidden references,
 * P7-R52), checked here against the row's stored values by `hiddenPlan` in its `stored` form, so a
 * masked url or file written back never deletes hidden data and a forged placeholder or a reference
 * to a page the writer cannot see is refused (P7-R75). `origin`: the request's.
 */
export type NotionWrite = { origin: string };

/** What the row functions work with: the DO's D1, cache and formula engine. */
export type RowsCtx = {
  d1: D1Database;
  /**
   * The workspace's origin as the request had it (the /api routes pass it): which absolute links
   * name pages here. Answers in the API's shape always mask rich text, url and files values naming
   * pages the caller cannot see (P7-R92 F5, fail-closed P7-R99: without an origin every absolute
   * link counts as this workspace's), and writes merge the placeholders back.
   */
  origin?: string;
  /**
   * Stored values, unmasked: the one opt-in, for a read the Worker merges a write with and never
   * returns (/v1 `readRow`, P7-R99).
   */
  raw?: boolean;
  store: DbCacheStore;
  computer: Computer;
  /**
   * When the account names were last read (0: never), and which accounts were active then: every
   * member's and admin's listable set (listableUserSql), so a query names people from it without
   * asking D1 about each (Plan 5 Task 5); never used to show an email (P4-R67).
   */
  usersAt: { at: number; active?: ReadonlySet<string> };
  /** Filled by every write batch: database id → its version after the batch, for each database the batch moved (live notices). */
  moved?: Map<string, number>;
  /** Databases whose schema a row write changed (new options), with their schema_version after it (P4-R82). */
  schemaMoved?: Map<string, number>;
  /** Filled by every write batch: the databases whose stored values or schema it wrote (the DO snapshots them later, P4-R44). */
  wrote?: Set<string>;
  /** Masks the rows a write answers with (the DO sets it; without it rows go out unmasked). */
  present?: Presenter;
  /** The same for an agent's write (the DO sets it). */
  presentAgent?: AgentPresenter;
  /**
   * Signs file paths for a Notion-shaped answer (P7-R76; the DO sets it): their signed addresses, or
   * null when `origin` may not sign (a production host without FILE_URL_SECRET, P7-R89).
   */
  signFiles?: (origin: string, paths: string[]) => Promise<Map<string, { url: string; expiry_time: string }> | null>;
};

/** The rows an agent's write answers with, as the writer may see them. */
function presentAgent(
  ctx: RowsCtx,
  by: Caller,
  db: DbCache,
  rows: CachedRow[],
  vouched: Vouch,
  known: Known,
  origin: string,
  listable: ReadonlySet<string>,
  schema: Schema = db.schema,
) {
  if (!ctx.presentAgent) throw new Error('presentAgent: not set');
  return ctx.presentAgent(by, db, rows, vouched, schema, known, origin, listable);
}

/** The rows a write answers with, as the writer may see them. */
export function present(
  ctx: RowsCtx,
  by: Caller,
  db: DbCache,
  rows: CachedRow[],
  vouched: Vouch,
  known: Known,
  people: KnownPeople,
  schema: Schema = db.schema,
): Promise<RowOut[]> {
  if (ctx.present) return ctx.present(by, db, rows, vouched, schema, known, people);
  return Promise.resolve(rows.map((r) => rowOut(db, r, levelOf(vouched.rank), schema)));
}

/** A page icon as POST /api/pages takes it (pages/write.ts), refused as a value here. */
function iconOf(v: unknown): string | null {
  try {
    return pageIcon(v);
  } catch {
    return stop(refuse(400, 'invalid_icon'));
  }
}
export const levelOf = (rank: number): Level => LEVELS[Math.max(0, Math.min(LEVELS.length - 1, rank))]!;

/** A refusal thrown from deep inside a write's checks; `catching` answers it. */
class Refused extends Error {
  constructor(readonly result: ReturnType<typeof refuse>) {
    super(result.code);
  }
}
export const stop = (result: ReturnType<typeof refuse>): never => {
  throw new Refused(result);
};

/**
 * The row as the API answers it (values filtered to the schema's stored and computed properties). A
 * row of the open import run's database answers at most `view` (Plan 8 F6): the tables show it read-only.
 */
export function rowOut(db: DbCache, row: CachedRow, given: Level, schema: Schema = db.schema): RowOut {
  const level = isImportLocked(row) && isImportLocked(db.page) && given !== 'none' ? 'view' : given;
  const values: Record<string, unknown> = {};
  for (const p of schema.properties) {
    if (p.type === 'formula' || p.type === 'rollup') {
      if (Object.hasOwn(row.computed, p.id)) values[p.id] = row.computed[p.id];
    } else if (!READ_ONLY_TYPES.has(p.type) && p.type !== 'title' && Object.hasOwn(row.values, p.id)) values[p.id] = row.values[p.id];
  }
  return {
    id: row.id, title: row.title, icon: row.icon, cover: row.cover ?? null, level, position: row.position, parent_item: row.parent_item,
    unique_id: row.unique_num === null ? null : db.uid_prefix ? `${db.uid_prefix}-${row.unique_num}` : String(row.unique_num),
    created_at: row.created_at, created_by: row.created_by, edited_at: row.edited_at, edited_by: row.edited_by,
    props_edited_at: row.props_edited_at, locked: !!row.locked, values,
  };
}

// --- reads -----------------------------------------------------------------------------------------

/** Every UUID-shaped string inside the values (relation and people candidates) and the extra ids. */
function idsIn(values: Iterable<unknown>, extra: Iterable<unknown> = []): string[] {
  const out = new Set<string>();
  for (const v of values) if (Array.isArray(v)) for (const x of v) if (typeof x === 'string' && UUID.test(x)) out.add(x);
  for (const x of extra) if (typeof x === 'string' && UUID.test(x)) out.add(x);
  return [...out];
}

type PageRef = { id: string; parent_id: string | null; kind: string; trashed_at: number | null; acl_id: string; r: number; template?: number; ar?: number };
/** The subject page as the DO checks it: the caller's rank (the per-row form of pageAccess, acl.ts). */
/** `import_run`: the open Notion import run that made the page (Plan 8): read-only (`r` is capped at view). */
type Access = { id: string; kind: string; parent_id: string | null; trashed_at: number | null; locked: number; r: number; template?: number; import_run: string | null; acl_id?: string; g?: number };

/**
 * One read batch: the subject page with the caller's rank on it, `others`, the relation edges
 * when the DO has not read them yet, account names when formulas or an agent's answer may need them, the caller's rank
 * on `scope` (what masking the answer needs, known from the cache beforehand, P4-R62 M5; its ACLs, and the
 * reader's row grants in its databases), and the
 * catch-up of the databases linked to `seed`.
 */
export async function read(ctx: RowsCtx, by: Caller, pageId: string, seed: string[], others: D1PreparedStatement[], scope: Scope = { acls: [], dbs: [] }, opts: { users?: boolean } = {}) {
  const { store, d1 } = ctx;
  const needEdges = !store.hasEdges();
  const comp = needEdges ? new Set(seed) : store.component(seed);
  const ens = store.ensureStatements([...comp]);
  // Account names: for formulas' name()/email(), and for an agent's answer (people as emails).
  const usersStmt =
    !needEdges && (opts.users || store.anyComputed(comp)) && Date.now() - ctx.usersAt.at > USERS_TTL_MS ? [d1.prepare(USERS_SQL)] : [];
  const edgeStmt = needEdges ? [store.edgesStatement(d1)] : [];
  const asked = scope.acls.length > 0 || scope.dbs.length > 0;
  const aclStmt = asked ? [aclRanksStatement(d1, by, scope.acls, scope.dbs)] : [];
  const res = await d1.batch([
    d1.prepare(`SELECT p.id, p.kind, p.parent_id, p.trashed_at, p.locked, p.template, p.import_run, p.acl_id, ${rankOnPageSql('p', '?2')} AS r, ${rowGrantRankSql('p', '?2')} AS g FROM pages p WHERE p.id = ?1`).bind(pageId, by.id),
    ...others, ...edgeStmt, ...usersStmt, ...aclStmt, ...ens.stmts,
  ]);
  const access = (res[0]?.results[0] as Access | undefined) ?? null;
  let at = 1 + others.length;
  if (needEdges) store.setEdges((res[at++]?.results ?? []) as { src: string; type: string; dst: string | null }[]);
  if (usersStmt.length) setUsers(ctx, res[at++]);
  const ranks = asked ? ranksOf(scope, res[at++]) : ranksOf(scope, undefined);
  // The subject's ACL rank without a lookup: its page rank `r` is the higher of its ACL's and the
  // reader's grant `g` on it (then the import cap), so a rank above the grant is the ACL's. Equal to
  // a grant, the ACL's is not known (presentation asks for it, only for a grant holder's write).
  if (access?.acl_id !== undefined && !ranks.acls.has(access.acl_id) && (access.g === 0 || access.r > (access.g ?? 0))) ranks.acls.set(access.acl_id, access.r);
  const ensured = ens.apply(res.slice(at));
  return { access, others: res.slice(1, 1 + others.length), ensured, comp, ranks };
}

/**
 * The scope (ACLs, and the databases whose row grants of the reader count) masking a write's answer will need, as far as the cache knows before the write: those
 * of the rows `rows` relate to or read, and those of each page the write references with what it
 * relates to and reads (a value's touched set is transitive, so what a new target reads is in
 * it). `own`: the ACL the write's access check covers. Nothing on a cold cache: the references'
 * ranks come with them (refStatements) and anything else is one more lookup.
 *
 * The prediction uses the touched sets from before the write. A write whose new evaluation reads
 * rows no set held (a formula branch that flips onto a row two relation hops away, with another
 * ACL) needs ranks nobody predicted: then even a warm write's answer costs a third D1 call
 * (presentRows' `vis.load`). It stays correctly masked; only the cost differs (Task 7 N1).
 */
export function answerScope(store: DbCacheStore, rows: { row: CachedRow; schema: Schema }[], refIds: string[], own: string | undefined, home?: string): Scope {
  const acls = new Set<string>();
  const dbs = new Set<string>();
  const take = (scope: Scope) => {
    for (const a of scope.acls) acls.add(a);
    for (const d of scope.dbs) dbs.add(d);
  };
  for (const { row, schema } of rows) take(scopeOf(store, schema, [row], undefined, home));
  for (const id of refIds) {
    const f = store.findRow(id);
    if (f) take(scopeOf(store, f.db.schema, [f.row]));
  }
  // The subject's own ACL needs no lookup (a database's vouch, or the one `read` derives for a row).
  if (own !== undefined) acls.delete(own);
  return { acls: [...acls], dbs: [...dbs] };
}

/**
 * The people whose emails the answer's values read, as far as the cache knows before the write
 * (answerScope's rows and referenced pages; P4-R67): which of them the writer may list rides in the
 * write's read batch. A value that reads a new email after the write is looked up when presented.
 */
export function answerPeople(store: DbCacheStore, rows: CachedRow[], refIds: string[]): string[] {
  const out = emailsReadOf(store, rows);
  for (const id of refIds) {
    const f = store.findRow(id);
    if (f) for (const p of emailsReadOf(store, [f.row])) out.add(p);
  }
  return [...out];
}

/**
 * The ranks an answer's masking reuses: the read batch's lookup, then each referenced page's own.
 * A page's `ar` (its ACL's rank, without any row grant) goes under its ACL; its `r` (the rank with
 * the reader's grant on that page) under the page's id, so a grant on one row never lands on the
 * ACL its siblings share (Review Focus 1). A page the batch gave no `ar` (an address) adds no ACL rank.
 */
export function knownRanks(ranks: Ranks, refs: Refs): Known {
  const acls = new Map(ranks.acls);
  const pages = new Map(ranks.grants);
  for (const p of refs.pages.values()) {
    if (p.ar !== undefined && !acls.has(p.acl_id)) acls.set(p.acl_id, p.ar);
    pages.set(p.id, Math.max(pages.get(p.id) ?? 0, p.r));
  }
  return { acls, pages, dbs: ranks.dbs };
}

/** The ACLs of a database's rows other than its own (a row shared on its own has one). */
export function rowAclsOf(db: DbCache): string[] {
  const out = new Set<string>();
  for (const r of db.rows.values()) if (r.acl_id !== db.page.acl_id) out.add(r.acl_id);
  return [...out];
}

/** The writer's rank on a row of the database (`acls`: the ACL ranks the lookup found, to share with the answer's masking). */
export type RowRanks = ((row: { id: string; acl_id: string }) => number) & { acls: ReadonlyMap<string, number> };

/**
 * The writer's rank on every row of `db`, for neighbour positions taken only from rows they can see
 * (P5-R49 M1): the higher of the row's ACL rank and the writer's grant on it. The read batch's ranks
 * (`ranks`), the database's own (`own`), then one lookup for the rest (the row ACLs, and the writer's
 * grants in `db` when the batch did not read them), which only a cold write or a row new to the DO needs.
 */
export async function rowRanks(ctx: RowsCtx, by: Caller, db: DbCache, ranks: Ranks, own: { acl: string; rank: number }): Promise<RowRanks> {
  const acls = new Map(ranks.acls);
  const grants = new Map(ranks.grants);
  acls.set(own.acl, own.rank);
  const others = rowAclsOf(db);
  const missing = others.filter((a) => !acls.has(a));
  // Rows under the database's own ACL are seen through `own`; a grant matters only on a row under another.
  const grantsKnown = ranks.dbs.has(db.id) || others.length === 0;
  if (missing.length > 0 || !grantsKnown) {
    const found = ranksOf({ acls: missing, dbs: grantsKnown ? [] : [db.id] }, await aclRanksStatement(ctx.d1, by, missing, grantsKnown ? [] : [db.id]).all());
    for (const [a, r] of found.acls) acls.set(a, r);
    for (const [id, r] of found.grants) grants.set(id, r);
  }
  return Object.assign((row: { id: string; acl_id: string }) => Math.max(acls.get(row.acl_id) ?? 0, grants.get(row.id) ?? 0), { acls });
}

export function setUsers(ctx: RowsCtx, r: D1Result | undefined): void {
  const list = (r?.results ?? []) as { id: string; name: string; email: string; active?: number }[];
  ctx.computer.users = new Map(list.map((u) => [u.id, { name: u.name, email: u.email }]));
  ctx.usersAt.at = Date.now();
  ctx.usersAt.active = new Set(list.filter((u) => u.active === 1).map((u) => u.id));
}

/**
 * The account names, and whether each account is active (enabled, not pending): read every
 * USERS_TTL_MS. A placeholder of the Notion import is named, never active, and its email reads as
 * empty (its own is a made-up `@placeholder.invalid` one; import/users.ts).
 */
export const USERS_SQL = `SELECT id, name, CASE WHEN placeholder = 1 THEN '' ELSE email END AS email, (disabled_at IS NULL AND status = 'active') AS active FROM users`;

/** Ensures every database linked to `dbIds` that the first read did not cover (one more batch only when needed). */
export async function complete(ctx: RowsCtx, ensured: Ensured, done: Set<string>, dbIds: string[]): Promise<Set<string>> {
  const comp = ctx.store.component(dbIds);
  const missing = [...comp].filter((id) => !done.has(id));
  const needUsers = ctx.store.anyComputed(comp) && Date.now() - ctx.usersAt.at > USERS_TTL_MS;
  if (missing.length === 0 && !needUsers) return comp;
  const ens = ctx.store.ensureStatements(missing);
  const stmts = [...(needUsers ? [ctx.d1.prepare(USERS_SQL)] : []), ...ens.stmts];
  const res = await ctx.d1.batch(stmts);
  if (needUsers) setUsers(ctx, res[0]);
  const more = ens.apply(res.slice(needUsers ? 1 : 0));
  for (const [db, ids] of more.changed) ensured.changed.set(db, ids);
  for (const id of more.fresh) ensured.fresh.add(id);
  return comp;
}

/**
 * The rows to evaluate after a catch-up (P4-R4 reconcile). Warm databases: the rows read (written
 * by something other than the DO: a title PATCH, a body copy, trash, restore) changed. A
 * database read for the first time: its rows past `synced.self`; and every row when one of the
 * databases it reads moved past what its computed values reflect, while it or that database was
 * just read (a warm pair is kept in step by the changes themselves).
 */
export function reconcileSets(store: DbCacheStore, computer: Computer, ensured: Ensured, comp: Set<string>) {
  const changed = new Map<string, Set<string>>();
  const stale = new Map<string, Set<string>>();
  for (const id of comp) {
    const db = store.get(id);
    if (!db) continue;
    // The open import run's databases are computed by its settle (P8-R80): no catch-up before it.
    if (isImportLocked(db.page)) continue;
    const read = ensured.changed.get(id);
    if (!ensured.fresh.has(id)) {
      if (read && read.size > 0) changed.set(id, read);
    } else if (computer.hasComputed([id])) {
      const past = [...db.rows.values()].filter((r) => isRow(r) && r.dbv > db.synced.self).map((r) => r.id);
      if (past.length > 0) changed.set(id, new Set(past));
    }
    if (!computer.hasComputed([id])) continue;
    const forward = store.forward(id);
    const justRead = ensured.fresh.has(id) || [...forward].some((t) => ensured.fresh.has(t));
    const behind = [...forward].some((t) => (store.get(t)?.version ?? 0) > (db.synced.targets[t] ?? -1));
    // Templates are never recomputed (review M2).
    if (justRead && behind) stale.set(id, new Set([...db.rows.values()].filter(isRow).map((r) => r.id)));
  }
  return { changed, stale };
}

// --- values ----------------------------------------------------------------------------------------

/** What a write is about to store: rows (new or changed), schemas with new options, unique-id counters. */
/**
 * `trashed`: a row in the trash whose relation list a mirror changed (written, never cached or
 * computed). A new row (`insert`) may name `from`, a page whose body it starts with (a duplicate,
 * copied D1-side), and `custom`: its own permissions (`acl_id` is then `c:<its id>`).
 */
export type Staged = { db: string; row: CachedRow; insert: boolean; values: boolean; title: boolean; trashed?: boolean; from?: string; custom?: boolean };
export type Txn = {
  by: Caller | Writer;
  now: number;
  /** SQL over ?1 (the subject page) and ?2 (the caller): the write's permission rule (`1` for reconciles). */
  guard: string;
  subject: string;
  staged: Map<string, Staged>;
  schemas: Map<string, Schema>;
  /** Database → its next_unique_id after this write (the cached one is expected in D1). */
  uid: Map<string, number>;
  /** Rows whose page JSON (POST /api/pages's shape) the batch reads back. */
  pages?: string[];
  /**
   * More statements for the write batch (a duplicate's bodies, sub-pages, files and grants), after
   * the rows: `mark` is SQL true only when the batch's guard held (they must check it).
   */
  extra?: (mark: string) => D1PreparedStatement[];
  /**
   * People added to a people property (with `notify` other than 'none') are told: kind `assigned`
   * (Plan 6 Task 6, F20). Set by the writers that notify (createRows but for imports, writeValues,
   * moveRows; forms and templates through createRows); duplicates, restores, type changes and
   * template values never set it.
   */
  assign?: boolean;
};

/** A working copy of a database's schema for one write: options a value creates join it once. */
export class SchemaDraft {
  schema: Schema;
  changed = false;
  constructor(readonly db: DbCache) {
    this.schema = db.schema;
  }
  prop(id: string): PropertyDef | undefined {
    return this.schema.properties.find((p) => p.id === id);
  }
  addOptions(propId: string, options: Option[]): void {
    if (!this.changed) {
      this.schema = structuredClone(this.schema);
      this.changed = true;
    }
    const p = this.prop(propId);
    if (p && (p.type === 'select' || p.type === 'multi_select')) p.config = { ...p.config, options: [...p.config.options, ...options] };
  }
}

export type Refs = { pages: Map<string, PageRef>; users: Set<string>; accounts: { id: string; name: string; email: string }[]; addresses: Map<string, string> };

/** A property by its name: the exact name, else the one name equal ignoring case (as query.ts reads names). */
function propByName(schema: Schema, name: string): PropertyDef | undefined {
  const exact = schema.properties.find((p) => p.name === name);
  if (exact) return exact;
  const f = foldCase(name);
  const like = schema.properties.filter((p) => foldCase(p.name) === f);
  return like.length === 1 ? like[0] : undefined;
}

/** An agent's values keyed by property name → keyed by id (404 property_not_found for an unknown name). */
function idKeyed(schema: Schema, values: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, v] of Object.entries(values)) {
    const p = propByName(schema, name);
    if (!p) stop(refuse(404, 'property_not_found', { property: name.slice(0, 200) }));
    out[p!.id] = v;
  }
  return out;
}

/**
 * The page ids (ids or links, also in comma lists) and row addresses an agent's values may name,
 * read with the write's references before the schema says which property is which.
 */
function agentRefs(values: Iterable<unknown>): { ids: string[]; addresses: string[] } {
  const ids = new Set<string>();
  const addresses = new Set<string>();
  const see = (x: unknown) => {
    const s = isObj(x) ? x.id : x;
    if (typeof s !== 'string' || s.length > 2000) return;
    for (const part of s.split(',')) {
      const t = part.trim();
      const id = pageIdOf(t);
      const a = id ? null : addressOf(t);
      if (id) ids.add(id);
      else if (a) addresses.add(a);
    }
  };
  for (const v of values) {
    if (Array.isArray(v)) v.slice(0, 5000).forEach(see);
    else see(v);
  }
  return { ids: [...ids], addresses: [...addresses] };
}

/** A relation value with its row addresses (`GOREV-12`) replaced by the ids the write's read found; others stay (and are refused as unknown). */
function withAddresses(v: unknown, addresses: Map<string, string>): unknown {
  if (addresses.size === 0) return v;
  const one = (x: unknown) => {
    if (typeof x !== 'string') return x;
    const a = addressOf(x);
    return (a && addresses.get(a)) ?? x;
  };
  if (Array.isArray(v)) return v.map(one);
  if (typeof v === 'string') return v.split(',').map((x) => one(x.trim()));
  return v;
}

/** How a write's values are checked: the API's stored shapes, an agent's (names, emails, links), or an import's text cells. */
export type Convert = (prop: PropertyDef, raw: unknown, refs: Refs, current: unknown) => ValueResult;
/**
 * The API's stored shapes. A person is accepted when the writer may list them (refs.users, read
 * with the write) or when they are already in that cell before the write (P4-R65/P4-R66: every
 * client, REST, MCP and the web, follows the same rule); anyone else answers as an unknown id.
 */
export const storedValue: Convert = (prop, raw, refs, current) =>
  normalizeValue(prop, raw, { newId: randomId, isUser: (id) => refs.users.has(id) || (Array.isArray(current) && current.includes(id)) });

/**
 * The people an agent may name in a people cell (P4-R65): those it may list (`refs.accounts`, by
 * email or id), and those already in that cell before the write (by id, as `{ id, name }` reads
 * them), so a write-back keeps them, disabled ones included. Anyone else is refused exactly as an
 * unknown person. A kept person matches only by id (their "email" here is the id).
 */
function peopleFor(refs: Refs, current: unknown): { id: string; name: string; email: string }[] {
  const have = new Set(refs.accounts.map((a) => a.id));
  const kept = (Array.isArray(current) ? current : []).filter((id): id is string => typeof id === 'string' && !have.has(id));
  return kept.length ? [...refs.accounts, ...kept.map((id) => ({ id, name: '', email: id }))] : refs.accounts;
}

/** A person named by email in an agent's people value (anything but an id, a `{ id }` or empty). */
const namesByEmail = (raw: unknown): boolean =>
  (Array.isArray(raw) ? raw : [raw]).some((x) => typeof x === 'string' && x.includes('@') && !UUID.test(x.trim().toLowerCase()));

/**
 * An agent's values (MCP); a date with Z or an offset is kept in the workspace's zone `tz` (P5-R75).
 * A caller without `read_user_email` (`by.emails === false`) may not name a person by email: 403
 * `capability_missing {read_user_email}`, as any missing capability (rereview-2 m12).
 */
const agentValue =
  (origin: string, tz: string, by: Caller): Convert =>
  (prop, raw, refs, current) => {
    if (by.emails === false && prop.type === 'people' && namesByEmail(raw)) stop(refuse(403, 'capability_missing', { capability: 'read_user_email' }));
    return fromAgentValue(prop, prop.type === 'relation' ? withAddresses(raw, refs.addresses) : raw, {
      newId: randomId, users: prop.type === 'people' ? peopleFor(refs, current) : refs.accounts, optionsByName: new Map(), titles: new Map(), origin, tz,
    });
  };

/**
 * Writes `input` (property id → value; 'title' writes the page title) over `values` of a row of
 * `draft`'s database: per key, other keys untouched. Relations: every target written must be a live
 * row of the relation's database the writer can see, also one the cell already holds: a hidden one
 * is refused exactly as an unknown id (`relation_target_not_found`), so a write cannot test whether
 * a hidden page is related (P5-R49 I1); targets the writer cannot see and did not write stay (they
 * never saw them); `limit: 1` keeps the last id.
 */
export function applyValues(
  draft: SchemaDraft,
  row: { values: Record<string, unknown>; title: string },
  input: Record<string, unknown>,
  refs: Refs,
  relationsOut: { prop: PropertyDef; before: string[]; after: string[] }[],
  convert: Convert = storedValue,
): { values: Record<string, unknown>; title: string } {
  const values = { ...row.values };
  let title = row.title;
  for (const [key, raw] of Object.entries(input)) {
    const prop = draft.prop(key);
    if (!prop) stop(refuse(404, 'property_not_found', { property: key }));
    let v = raw;
    if (prop!.type === 'relation' && prop!.config.limit === 1 && Array.isArray(v) && v.length > 1) v = [v[v.length - 1]];
    const r = convert(prop!, v, refs, values[prop!.id]);
    if (!r.ok) stop(refuse(400, r.code, r.params));
    if (r.ok && r.newOptions) draft.addOptions(prop!.id, r.newOptions);
    const value = r.ok ? r.value : null;
    if (prop!.type === 'title') {
      title = (value as string | null) ?? '';
      continue;
    }
    if (prop!.type === 'relation') {
      const before = Array.isArray(values[prop!.id]) ? (values[prop!.id] as string[]) : [];
      const written = (value as string[] | null) ?? [];
      const target = prop!.config.target;
      for (const id of written) {
        const ref = refs.pages.get(id);
        // A template is no row (F10): never a relation target, refused as an unknown id.
        if (!ref || ref.r <= 0 || ref.trashed_at !== null || ref.kind !== 'row' || ref.parent_id !== target || ref.template) stop(refuse(404, 'relation_target_not_found'));
      }
      // Targets the writer cannot see (or in the trash) stay: they were never shown to them. Gone
      // ones go. A `limit: 1` relation written with a target holds that one, replacing the old one
      // even hidden or trashed (P4-R60 I2); written empty it keeps such a target, as a multi-value
      // relation does (P4-R61 N3).
      const kept = before.filter((id) => {
        const ref = refs.pages.get(id);
        return !written.includes(id) && ref !== undefined && (ref.r <= 0 || ref.trashed_at !== null);
      });
      const after = prop!.config.limit === 1 ? (written.length > 0 ? written.slice(-1) : kept.slice(-1)) : [...written, ...kept];
      if (after.length > 0) values[prop!.id] = after;
      else delete values[prop!.id];
      relationsOut.push({ prop: prop!, before, after });
      continue;
    }
    if (value === null || value === undefined) delete values[prop!.id];
    else values[prop!.id] = value;
  }
  return { values, title };
}

/** Partner rows a call's mirrors need that are not cached, read once for all of them (P4-R73 I1): in the trash, or gone. */
export type KnownMirrors = { trashed: Map<string, { db: string; row: CachedRow }>; absent: Set<string> };

/**
 * Reads, in one D1 call, every partner row among `ids` that is neither staged nor cached (rows in the
 * trash, or rows purged since), so that `stageMirrors` makes no read of its own per row (a restore
 * or a duplicate stages hundreds). None to read: no call.
 */
export async function prefetchMirrors(ctx: RowsCtx, txn: Txn, ids: Iterable<string>): Promise<KnownMirrors> {
  const out: KnownMirrors = { trashed: new Map(), absent: new Set() };
  const need = [...new Set(ids)].filter((id) => !txn.staged.has(id) && !ctx.store.findRow(id));
  if (need.length === 0) return out;
  for (const r of await trashedRows(ctx, need)) out.trashed.set(r.id, { db: r.db, row: r.row });
  for (const id of need) if (!out.trashed.has(id)) out.absent.add(id);
  return out;
}

/**
 * Rows ?1 (a JSON list) in the trash. `+` keeps SQLite on the ids, not the trashed_at index, which
 * read every trashed page of the workspace (Plan 8 Task 12; pinned in worker/test/hint-pins.test.ts).
 */
export const TRASHED_ROWS_SQL = `SELECT id, parent_id, title, icon, position, created_at, created_by, edited_at, edited_by, unique_num, props, acl_id, props_edited_at
              FROM pages WHERE id IN (SELECT value FROM json_each(?1)) AND kind = 'row' AND +trashed_at IS NOT NULL`;

/** Rows `ids` in the trash whose database is cached, as stageMirrors writes them. */
async function trashedRows(ctx: RowsCtx, ids: string[]): Promise<{ id: string; db: string; row: CachedRow }[]> {
  const res = await ctx.d1
    .prepare(TRASHED_ROWS_SQL)
    .bind(JSON.stringify(ids))
    .all<{ id: string; parent_id: string; title: string; icon: string | null; position: string; created_at: number; created_by: string; edited_at: number; edited_by: string; unique_num: number | null; props: string | null; acl_id: string; props_edited_at: number | null }>();
  const out: { id: string; db: string; row: CachedRow }[] = [];
  for (const r of res.results) {
    if (!ctx.store.get(r.parent_id)) continue;
    let values: Record<string, unknown> = {};
    try {
      values = JSON.parse(r.props ?? '{}') as Record<string, unknown>;
    } catch {
      values = {};
    }
    out.push({ id: r.id, db: r.parent_id, row: { ...r, values, computed: {}, parent_item: null, dbv: 0 } });
  }
  return out;
}

/**
 * Stages the partner-side writes of the relation changes of row `rowId`. A partner or old holder in
 * the trash is not cached: it is read from D1 (one more read, only when one is involved) and its
 * list is written too, so the pair is still two-sided after a restore (P4-R60 I3).
 */
export async function stageMirrors(
  ctx: RowsCtx,
  txn: Txn,
  rowId: string,
  changes: { prop: PropertyDef; before: string[]; after: string[] }[],
  known?: KnownMirrors,
): Promise<void> {
  const trashed = new Map<string, { db: string; row: CachedRow }>(known?.trashed);
  // Every change of the call sees the partner lists the changes before it produced: two relations
  // reaching the same row (R1↔P1 and R2↔P2, or a pair within one database) both land (P4-R61 N1).
  const run = (missing: Set<string>) => {
    const acc = new Map<string, Record<string, unknown>>();
    for (const c of changes) {
      const out = mirror(rowId, c.before, c.after, c.prop, (id) => {
        const s = txn.staged.get(id);
        const cached = s ? undefined : ctx.store.findRow(id);
        // A template is no partner (F10): its list never changes through a mirror.
        if (cached?.row.template) return null;
        const at = s ? { db: s.db, row: s.row } : cached ? { db: cached.db.id, row: cached.row } : trashed.get(id);
        const schema = at ? txn.schemas.get(at.db) ?? ctx.store.get(at.db)?.schema : undefined;
        if (!at || !schema) {
          missing.add(id);
          return null;
        }
        return { db: at.db, schema, values: acc.get(id) ?? at.row.values };
      });
      for (const [id, values] of out) acc.set(id, values);
    }
    return acc;
  };
  let writes = new Map<string, Record<string, unknown>>();
  for (let pass = 0; pass < 3; pass++) {
    const missing = new Set<string>();
    writes = run(missing);
    for (const id of trashed.keys()) missing.delete(id);
    for (const id of known?.absent ?? []) missing.delete(id);
    if (missing.size === 0) break;
    const found = await trashedRows(ctx, [...missing]);
    if (found.length === 0) break;
    for (const r of found) trashed.set(r.id, { db: r.db, row: r.row });
  }
  for (const [id, values] of writes) {
    const s = txn.staged.get(id);
    if (s) {
      s.row = { ...s.row, values, parent_item: parentItemOf(txn.schemas.get(s.db) ?? ctx.store.get(s.db)!.schema, values) };
      s.values = true;
      continue;
    }
    const at = ctx.store.findRow(id);
    if (at) {
      txn.staged.set(id, { db: at.db.id, row: { ...at.row, values, parent_item: parentItemOf(at.db.schema, values) }, insert: false, values: true, title: false });
      continue;
    }
    const t = trashed.get(id);
    if (t) txn.staged.set(id, { db: t.db, row: { ...t.row, values }, insert: false, values: true, title: false, trashed: true });
  }
}

export function catching<T>(fn: () => DbResult<T> | Promise<DbResult<T>>): Promise<DbResult<T>> {
  return Promise.resolve()
    .then(fn)
    .catch((e) => {
      if (e instanceof Refused) return e.result;
      throw e;
    });
}

// --- createRows ------------------------------------------------------------------------------------

export type RowInput = { title?: string; icon?: string | null; values?: Record<string, unknown>; after?: string | null };

/**
 * A row made from a form's answers (forms.ts `submitForm`): who may submit (`minRank` on the
 * database, below `edit_content`), the most other rows its relations may change (`maxLinked`:
 * two-way partners, P5-R69), and the one row to write once the database and the answers'
 * references are read (`rank`: the submitter's on the database); refusals go through `stop`.
 */
export type FormRow = { minRank: number; maxLinked: number; row(db: DbCache, refs: Refs, rank: number): RowInput };

/**
 * Rows built once the database and the write's references are read (an import's text cells,
 * import-rows.ts): the rows, and how their values are written. `refs.accounts` then holds every
 * person the writer may list (people cells name them by name or email, P4-R64); `locked`: the
 * database page's lock as this write read it (its rows may not add options); refusals go through
 * `stop`.
 */
export type BuildRows = (db: DbCache, refs: Refs, locked: boolean) => { rows: RowInput[]; convert: Convert };

/**
 * A row started from a database template (templates.ts `createFromTemplate`, Plan 6 Task 8): its
 * id, the template's title, icon, cover and values (tokens resolved, file addresses already
 * pointing at the copies), and `from`, the template whose body it starts with (copied D1-side).
 * Relation presets keep only rows the writer can see and are mirrored like written ones; people
 * presets stay as the template holds them (as a duplicate copies them). A use that copies sub-pages
 * or files brings their statements (`extra`, under the batch's mark) and `guard` (the files fit).
 */
export type RowSeed = {
  id: string;
  from: string;
  title: string;
  icon: string | null;
  cover: string | null;
  values: Record<string, unknown>;
  extra?: (mark: string) => D1PreparedStatement[];
  guard?: string;
};

/** A seed's values with each relation preset cut to the rows the writer can see, and the relation changes those leave on a new row. */
function seedValues(schema: Schema, seed: RowSeed, refs: Refs, written: ReadonlySet<string>) {
  // Only values the current schema takes (P6-R65 I2): a template a type change or a restore made
  // stale keeps what it holds, but a row never gets a wrong-typed value or an unknown option.
  const values = usableTemplateValues(schema, seed.values);
  const relations: { prop: PropertyDef; before: string[]; after: string[] }[] = [];
  for (const p of schema.properties) {
    if (p.type !== 'relation' || !Object.hasOwn(values, p.id)) continue;
    const kept = (Array.isArray(values[p.id]) ? (values[p.id] as unknown[]) : []).filter((id): id is string => {
      const ref = typeof id === 'string' ? refs.pages.get(id) : undefined;
      return ref !== undefined && ref.r > 0 && ref.trashed_at === null && ref.kind === 'row' && ref.parent_id === p.config.target && !ref.template;
    });
    if (kept.length) values[p.id] = p.config.limit === 1 ? kept.slice(-1) : kept;
    else delete values[p.id];
    // A preset the input writes over is applyValues' change; any other is the new row's own.
    if (kept.length && !written.has(p.id)) relations.push({ prop: p, before: [], after: values[p.id] as string[] });
  }
  return { values, relations };
}

/**
 * Up to 20 rows (`max`: an import's 200) in database `dbId` (`edit_content` on it), in the order
 * given: each between its slot's neighbours (`after`: undefined at the end, null first, a row id
 * right after it; rows with the same `after` follow each other), a unique id from
 * `next_unique_id`, the status properties' default option, and its values. Answers
 * `{ rows: RowOut[] }` (and, with `pages`, each row's page JSON as POST /api/pages answers it);
 * with `count` (an import, Task 10), `{ created: n }` only. With `form`: one row from a form's
 * answers (`raw` holds them as its values, for the references the read looks up), written by
 * anyone with `form.minRank` (the SQL guard too, `edit_content` and an unlocked database when the
 * answers add options, F11, P5-R69), changing at most `form.maxLinked` other rows (else 400
 * invalid_property_value naming the relation, nothing written), answered with its id alone.
 * `maxLinked` (an import): the most other rows the whole call's relations may change, refused alike.
 * With `build` (an import's text cells, Plan 6 Task 10): the rows `build` makes once the database
 * is read replace `raw` (which then only sizes the call), their values written through its convert.
 */
export function createRows(
  ctx: RowsCtx,
  by: Caller,
  dbId: string,
  raw: unknown,
  opts: { pages?: boolean; agent?: AgentWrite; notion?: NotionWrite; form?: FormRow; build?: BuildRows; max?: number; count?: boolean; maxLinked?: number; seed?: RowSeed; quiet?: boolean } = {},
): Promise<DbResult<string>> {
  return catching(async () => {
    if (!UUID.test(dbId)) return refuse(404, 'page_not_found');
    if (!Array.isArray(raw) || raw.length < 1 || raw.length > (opts.max ?? MAX_ROWS)) return refuse(400, 'invalid_request');
    if (opts.seed && raw.length !== 1) return refuse(400, 'invalid_request');
    const inputs: RowInput[] = [];
    for (const r of raw) {
      if (!isObj(r)) return refuse(400, 'invalid_request');
      if (r.title !== undefined && typeof r.title !== 'string') return refuse(400, 'invalid_title');
      if (r.values !== undefined && !isObj(r.values)) return refuse(400, 'invalid_request');
      if (!(r.after === undefined || r.after === null || (typeof r.after === 'string' && UUID.test(r.after)))) return refuse(400, 'invalid_position');
      inputs.push({ title: r.title as string | undefined, icon: r.icon === undefined ? undefined : iconOf(r.icon), values: r.values as Record<string, unknown> | undefined, after: r.after as string | null | undefined });
    }
    const named = opts.agent ? agentRefs(inputs.flatMap((i) => Object.values(i.values ?? {}))) : { ids: [], addresses: [] };
    const refIds = [...idsIn([...inputs.flatMap((i) => Object.values(i.values ?? {})), ...Object.values(opts.seed?.values ?? {})], inputs.map((i) => i.after)), ...named.ids];
    const people = opts.agent ? [] : answerPeople(ctx.store, [], refIds);
    // An agent's write and built rows read every person the writer may list (names and emails).
    const others = refStatements(ctx.d1, by, refIds, undefined, opts.agent || opts.build ? { addresses: named.addresses } : undefined, people);
    const cachedDb = ctx.store.get(dbId);
    const answers = answerScope(ctx.store, [], refIds, cachedDb?.page.acl_id);
    // The writer's grants in this database matter only for rows under another ACL (rows under the
    // database's own are seen through the rank this write is checked by).
    const rowAcls = cachedDb ? rowAclsOf(cachedDb) : [];
    const scope: Scope = { acls: [...new Set([...answers.acls, ...rowAcls])], dbs: [...new Set([...answers.dbs, ...(rowAcls.length ? [dbId] : [])])] };
    const { access, others: res, ensured, comp, ranks } = await read(ctx, by, dbId, [dbId], others, scope, {
      users: opts.agent !== undefined,
    });
    if (!access || access.r <= 0 || access.trashed_at !== null) return refuse(404, 'page_not_found');
    // A database whose cached rows all sit under its own ACL: the rank this write is checked by covers
    // every one of them, so the writer's grants add nothing there (an uncached one is looked up when presented).
    if (cachedDb && rowAcls.length === 0) ranks.dbs.add(dbId);
    if (access.kind !== 'database') return refuse(400, 'not_a_database');
    const imported = guardWritable(ctx.store, [dbId], [], [access]);
    if (imported) return imported;
    if (access.r < (opts.form?.minRank ?? EDIT_CONTENT)) return refuse(403, 'forbidden');
    const full = await complete(ctx, ensured, comp, [dbId]);
    const db = ctx.store.get(dbId);
    if (!db) return refuse(400, 'not_a_database');
    const inTemplate = templateContentRefusal(db, access.r, by);
    if (inTemplate) return inTemplate;
    const refs = refsOf(res);
    if (opts.agent) learnAccounts(ctx, refs);
    if (opts.form) inputs.splice(0, inputs.length, opts.form.row(db, refs, access.r));
    if (opts.agent || opts.notion) {
      // A new row has nothing hidden to keep: a placeholder or a reference to a page the agent
      // cannot see is refused (P7-R75), one lookup for every row of the call, none without a reference.
      const plans = inputs.map((i) =>
        opts.agent ? hiddenPlan(db.schema, null, idKeyed(db.schema, i.values ?? {}), opts.agent.origin, null) : hiddenPlan(db.schema, null, i.values ?? {}, opts.notion!.origin, null, 'stored'),
      );
      const seen = await seenPages(ctx, by, new Set(plans.flatMap((p) => [...p.ids])));
      for (const p of plans) {
        const r = p.apply(seen);
        if (!r.ok) return r;
      }
    }
    let convert: Convert = opts.agent ? agentValue(opts.agent.origin, ctx.computer.tz, by) : storedValue;
    if (opts.build) {
      const built = opts.build(db, refs, !!access.locked);
      inputs.splice(0, inputs.length, ...built.rows);
      convert = built.convert;
    }
    const now = Date.now();
    const draft = new SchemaDraft(db);
    // People the new rows name are told (F20), unless `quiet` (an import).
    const txn: Txn = { by, now, guard: createGuard(EDIT_CONTENT), subject: dbId, staged: new Map(), schemas: new Map(), uid: new Map(), ...(opts.pages ? { pages: [] } : {}), assign: opts.quiet !== true };
    const uidProp = db.schema.properties.find((p) => p.type === 'unique_id');
    let nextNum = db.next_unique_id;
    // Neighbours only among the rows the writer can see: a new row's key never hints at a hidden one (P5-R49 M1).
    const seen = await rowRanks(ctx, by, db, ranks, { acl: db.page.acl_id, rank: access.r });
    const keys = [...db.rows.values()].filter((r) => isRow(r) && seen(r) > 0).map((r) => r.position).sort();
    let prevAfter: string | null | undefined | symbol = Symbol('none');
    let prevKey: string | null = null;
    const made: string[] = [];
    for (const input of inputs) {
      // The slot: a row with the same `after` as the one before it follows that one.
      const firstAbove = (k: string | null) => keys.find((x) => k === null || x > k) ?? null;
      let prev: string | null;
      let next: string | null;
      if (prevKey !== null && input.after === prevAfter) [prev, next] = [prevKey, input.after === undefined ? null : firstAbove(prevKey)];
      else if (input.after === undefined) [prev, next] = [keys.length ? keys[keys.length - 1]! : null, null];
      else if (input.after === null) [prev, next] = [null, firstAbove(null)];
      else {
        const a = db.rows.get(input.after);
        if (!a || !isRow(a) || (refs.pages.get(a.id)?.r ?? 0) <= 0) return refuse(400, 'invalid_position');
        [prev, next] = [a.position, firstAbove(a.position)];
      }
      if ((prev !== null && prev.length > MAX_POSITION_KEY) || (next !== null && next.length > MAX_POSITION_KEY)) return refuse(400, 'position_full');
      const position = betweenRandom(prev !== null && isPositionKey(prev) ? prev : null, next !== null && isPositionKey(next) ? next : null);
      if (position.length > MAX_POSITION_KEY) return refuse(400, 'position_full');
      // Rows at the end (an import's 200) keep the list sorted by a push alone.
      const last = keys.length ? keys[keys.length - 1]! : null;
      keys.push(position);
      if (last !== null && position < last) keys.sort();
      prevAfter = input.after;
      prevKey = position;

      const id = opts.seed?.id ?? crypto.randomUUID();
      const relations: { prop: PropertyDef; before: string[]; after: string[] }[] = [];
      const titleInput = input.title === undefined ? {} : { title: input.title };
      const values = opts.agent ? idKeyed(draft.schema, input.values ?? {}) : (input.values ?? {});
      // A template's row starts from its values; the input (a group's or a day's value) writes over them.
      const seeded = opts.seed ? seedValues(draft.schema, opts.seed, refs, new Set(Object.keys(values))) : null;
      if (seeded) relations.push(...seeded.relations);
      const base = { values: seeded?.values ?? {}, title: opts.seed?.title ?? '' };
      const applied = applyValues(draft, base, { ...titleInput, ...values }, refs, relations, convert);
      // Status properties start at their default option.
      for (const p of draft.schema.properties) {
        if (p.type === 'status' && !Object.hasOwn(applied.values, p.id) && p.config.options.some((o) => o.id === p.config.default)) applied.values[p.id] = p.config.default;
      }
      const row: CachedRow = {
        id, title: applied.title, icon: input.icon ?? opts.seed?.icon ?? null, position, created_at: now, created_by: by.id, edited_at: now, edited_by: by.id,
        unique_num: uidProp ? nextNum++ : null, values: applied.values, computed: {}, parent_item: parentItemOf(draft.schema, applied.values),
        acl_id: db.page.acl_id, props_edited_at: now, dbv: 0, ...(opts.seed?.cover ? { cover: opts.seed.cover } : {}),
      };
      txn.staged.set(id, { db: dbId, row, insert: true, values: true, title: true, ...(opts.seed ? { from: opts.seed.from } : {}) });
      if (draft.changed) txn.schemas.set(dbId, draft.schema);
      await stageMirrors(ctx, txn, id, relations);
      // Other rows the call's relations change (two-way partners, staged beside the new rows): a
      // form's cap per submission, an import's per call (final review M2).
      const cap = opts.form?.maxLinked ?? opts.maxLinked;
      if (cap !== undefined && txn.staged.size - made.length - 1 > cap) return refuse(400, 'invalid_property_value', { property: linkedOver(relations, opts.form ? cap : 0) });
      made.push(id);
    }
    if (draft.changed) txn.schemas.set(dbId, draft.schema);
    if (uidProp) txn.uid.set(dbId, nextNum);
    if (opts.pages) txn.pages = made;
    // A form's answer writes with the submitter's rank; options it adds change the schema:
    // edit_content on an unlocked database (the lock refuses schema changes, P5-R69).
    if (opts.form && draft.changed && access.locked) return refuse(409, 'page_locked');
    if (opts.form) txn.guard = draft.changed ? createGuard(EDIT_CONTENT, true) : createGuard(opts.form.minRank);
    // A template's sub-pages and files ride in this batch, under its guard (the files still fit).
    if (opts.seed?.extra) txn.extra = opts.seed.extra;
    if (opts.seed?.guard) txn.guard = `(${txn.guard}) AND ${opts.seed.guard}`;
    const locked = schemaLock(txn, dbId, access.locked);
    if (locked) return locked;
    const { changed, stale } = reconcileSets(ctx.store, ctx.computer, ensured, full);
    const out = await commit(ctx, txn, changed, stale, full);
    if (!out.ok) return out;
    // An import (import-rows.ts) answers only how many rows it made.
    if (opts.count) return ok(`{"created":${made.length}}`);
    // A form's submitter learns only the new row's id (F11).
    if (opts.form) return ok(JSON.stringify({ row: { id: made[0] } }));
    const list = made.map((id) => ctx.store.get(dbId)?.rows.get(id) ?? txn.staged.get(id)!.row);
    // The subject is a database: its rank is the ACL's alone (no row grant), vouched as an ACL's.
    const vouched: Vouch = { kind: 'acl', acl: db.page.acl_id, rank: access.r };
    const known = knownRanks(ranks, refs);
    const shown = opts.agent
      ? await presentAgent(ctx, by, ctx.store.get(dbId) ?? db, list, vouched, known, opts.agent.origin, new Set(refs.accounts.map((a) => a.id)), draft.schema)
      : await present(ctx, by, ctx.store.get(dbId) ?? db, list, vouched, known, { asked: [...refIds, ...people], listable: refs.users }, draft.schema);
    const rowsJson = shown.map((r) => JSON.stringify(r));
    const pagesJson = opts.pages ? `,"pages":[${out.value.pages.join(',')}]` : '';
    return ok(`{"rows":[${rowsJson.join(',')}]${pagesJson}}`);
  });
}

/**
 * The referenced pages (relation targets, `after` rows, and with `before` the relation values the
 * write replaces) with the caller's rank on each, and which referenced ids are active accounts.
 * Always two statements (an empty list reads nothing).
 */
export function refStatements(
  d1: D1Database,
  by: Caller,
  ids: string[],
  before?: { row: string; props: string[] | null },
  agent?: { addresses: string[] },
  people: string[] = [],
): D1PreparedStatement[] {
  const list = JSON.stringify(ids);
  const cols = `p.id, p.parent_id, p.kind, p.trashed_at, p.acl_id, p.template, ${rankOnPageSql('p', '?1')} AS r, ${importCapSql('p', aclRankSql('p', '?1'))} AS ar`;
  const pages = before
    ? d1.prepare(
        `SELECT ${cols} FROM pages p WHERE p.id IN (
           SELECT value FROM json_each(?2)
           UNION SELECT j.value FROM pages b, json_each(b.props) k, json_each(k.value) j WHERE b.id = ?3 AND k.type = 'array'
             AND (?4 IS NULL OR k.key IN (SELECT value FROM json_each(?4))))`,
      ).bind(by.id, list, before.row, before.props === null ? null : JSON.stringify(before.props))
    : d1.prepare(`SELECT ${cols} FROM pages p WHERE p.id IN (SELECT value FROM json_each(?2))`).bind(by.id, list);
  // The people a write may name: those the writer may list (list-users' set, P4-R65/P4-R66).
  // An agent's write reads the whole set (it names people by email, and its answer shows the
  // emails of exactly these); the API's write looks up only the ids it was given and `people`,
  // whose emails its answer's values read (P4-R67).
  return [
    pages,
    agent
      ? d1.prepare(`SELECT u.id, u.name, u.email FROM users u WHERE ${listableUserSql('u', '?1', by.role)}`).bind(by.id)
      : d1.prepare(`SELECT u.id, u.name, u.email FROM users u WHERE u.id IN (SELECT value FROM json_each(?1)) AND ${listableUserSql('u', '?2', by.role)}`).bind(people.length ? JSON.stringify([...ids, ...people]) : list, by.id),
    // An agent's row addresses (GOREV-12), only those the writer can see, with their page columns.
    ...(agent?.addresses.length ? [addressesStmt(d1, agent.addresses, by.id)] : []),
  ];
}

export function refsOf(res: D1Result[]): Refs {
  const accounts = (res[1]?.results ?? []) as { id: string; name: string; email: string }[];
  const pages = new Map(((res[0]?.results ?? []) as PageRef[]).map((p) => [p.id, p]));
  const addresses = new Map<string, string>();
  for (const r of (res[2]?.results ?? []) as AddressRow[]) {
    addresses.set(r.a, r.id);
    if (!pages.has(r.id)) pages.set(r.id, r);
  }
  return { pages, users: new Set(accounts.map((u) => u.id)), accounts, addresses };
}

/** Accounts a write just read join the DO's account names (an account newer than USERS_TTL_MS reads as its email in the answer at once). */
function learnAccounts(ctx: RowsCtx, refs: Refs): void {
  const missing = refs.accounts.filter((a) => !ctx.computer.users.has(a.id));
  if (missing.length > 0) ctx.computer.users = new Map([...ctx.computer.users, ...missing.map((a) => [a.id, { name: a.name, email: a.email }] as const)]);
}

/**
 * Options a write adds change its database's schema, which the database's lock refuses (P5-R69;
 * final review M1: import, moves and plain row writes as forms): 409 page_locked when `locked` (the
 * database page's lock, read in this request), and the commit's guard also requires the database
 * (?4, the staged rows' database) unlocked, so a lock that lands meanwhile writes nothing.
 */
export function schemaLock(txn: Txn, dbId: string, locked: unknown): DbResult<never> | null {
  if (!txn.schemas.has(dbId)) return null;
  if (locked) return refuse(409, 'page_locked');
  txn.guard = `(${txn.guard}) AND NOT EXISTS (SELECT 1 FROM pages lk WHERE lk.id = ?4 AND lk.locked = 1)`;
  return null;
}

/** A row create's permission rule: the database live (and with `unlocked`, not locked) and the caller's rank on it at least `min`. */
const createGuard = (min: number, unlocked = false) =>
  `EXISTS (SELECT 1 FROM pages g WHERE g.id = ?1 AND g.kind = 'database' AND g.trashed_at IS NULL${unlocked ? ' AND g.locked = 0' : ''} AND ${rankOnPageSql('g', '?2')} >= ${min})`;

/** The name of the two-way relation whose partners first take a new row's linked rows past `max` (P5-R69). */
function linkedOver(relations: { prop: PropertyDef; before: string[]; after: string[] }[], max: number): string {
  let n = 0;
  const linked = relations.filter((r) => r.prop.type === 'relation' && r.prop.config.partner !== null);
  for (const r of linked) {
    n += new Set([...r.before, ...r.after]).size;
    if (n > max) return r.prop.name;
  }
  return linked.at(-1)?.prop.name ?? relations.at(-1)?.prop.name ?? '';
}
const WRITE_GUARD = `EXISTS (SELECT 1 FROM pages g WHERE g.id = ?1 AND g.kind = 'row' AND g.trashed_at IS NULL AND g.locked = 0 AND ${rankOnPageSql('g', '?2')} >= ${EDIT_CONTENT})`;

// --- writeValues -----------------------------------------------------------------------------------

/**
 * PATCH /api/pages/:id/properties: `values` (property id → value; 'title' writes the title) on
 * row `rowId` (`edit_content` on it, unlocked, live). Keys not sent stay. With `ifUnchangedSince`
 * older than the row's `props_edited_at`: 409 page_conflict with the current row (P4-R22).
 * Answers `{ row: RowOut }`.
 */
/**
 * An agent's written values against the hidden data they would replace (MCP, P7-R72, P7-R75).
 * The agent read every reference to a page it cannot see (hidden, a template, missing) masked: a
 * rich text's mention or link as an id-less `<mention-page>` placeholder, a url naming one as
 * null, a file naming one left out. Written back:
 * - rich text: each placeholder takes the stored reference back, in order (agentMergeHiddenRefs,
 *   P7-R52's rule); a placeholder dropped, moved or forged is refused;
 * - url: null (as read) keeps a stored url naming a hidden page; another value over it is refused;
 * - files: the written list, with the stored files naming hidden pages put back at their places;
 * - anywhere: a new reference to a page the agent cannot see is refused.
 * A refusal is 409 hidden_reference_changed `{ property }` (P7-R52's code: a 400 would say the
 * value is malformed, while it is the hidden data that would change), and nothing is written.
 * `stored`: the row's values, or null for a new row (nothing hidden to keep, so any placeholder is
 * forged). `self`: the row written (its own files need no lookup). `ids` / `apply`: the pages to
 * look up first (none when no value names one), then the merged values or the refusal.
 * `format: 'stored'` (a /v1 write, `NotionWrite`): rich text arrives as stored inline content that
 * `fromNotionValue` already merged in the Worker; its references to pages the writer cannot see
 * must then be exactly the stored ones, in order (none for a new row), and an id-less page mention
 * (a placeholder that reached the store) is forged. url and files follow the same rules as above.
 */
export function hiddenPlan(
  schema: Schema,
  stored: Record<string, unknown> | null,
  input: Record<string, unknown>,
  origin: string,
  self: string | null,
  format: 'agent' | 'stored' | 'ids' = 'agent',
): { ids: Set<string>; apply: (seen: ReadonlySet<string>) => DbResult<Record<string, unknown>> } {
  const ids = new Set<string>();
  const add = (list: string[]) => {
    for (const id of list) if (id !== self && UUID.test(id)) ids.add(id);
  };
  const hrefsOf = (v: unknown, p: PropertyDef): string[] =>
    p.type === 'url' ? (typeof v === 'string' ? [v] : []) : Array.isArray(v) ? v.flatMap((f) => (isObj(f) && typeof f.url === 'string' ? [f.url] : [])) : [];
  /** Per written property: its merged value, null to keep the written one, or the refusal. */
  const steps: { id: string; run: (visible: (id: string) => boolean) => DbResult<unknown> | null }[] = [];
  for (const p of schema.properties) {
    if (!(p.id in input)) continue;
    const v = input[p.id];
    const old = stored?.[p.id] ?? null;
    const refused = refuse(409, 'hidden_reference_changed', { property: p.name });
    if (p.type === 'rich_text' && format === 'stored') {
      const incoming = Array.isArray(v) ? (v as InlineContent[]) : v === null ? [] : null;
      if (incoming === null) continue;
      add([...pageRefsOf(old, origin), ...pageRefsOf(incoming, origin)]);
      steps.push({
        id: p.id,
        run: (visible) => {
          const placeholder = incoming.some((i) => isObj(i) && i.type === 'mention' && isObj(i.props) && i.props.kind === 'page' && !i.props.id);
          // Each inline item naming a page the writer cannot see, as text: the written ones must be the stored ones.
          const unseen = (list: unknown) =>
            Array.isArray(list) ? list.filter((i) => isObj(i) && pageRefsOf([i], origin).some((id) => id !== self && !visible(id))).map((i) => JSON.stringify(i)) : [];
          const was = unseen(old);
          const now = unseen(incoming);
          return placeholder || was.length !== now.length || was.some((x, k) => x !== now[k]) ? refused : null;
        },
      });
      continue;
    }
    if (p.type === 'rich_text') {
      const incoming = typeof v === 'string' && format !== 'ids' ? markdownToInline(v) : Array.isArray(v) ? (v as InlineContent[]) : v === null ? [] : null;
      if (incoming === null) continue;
      add([...pageRefsOf(old, origin), ...pageRefsOf(incoming, origin)]);
      // An API write naming no page, over a value naming none: nothing to merge (a call without
      // an origin, whose merge would fail closed, P7-R99).
      const placeholder = incoming.some((i) => isObj(i) && i.type === 'mention' && isObj(i.props) && i.props.kind === 'page' && !i.props.id);
      if (format === 'ids' && !placeholder && pageRefsOf(old, origin).length === 0 && pageRefsOf(incoming, origin).length === 0 && origin === '') continue;
      steps.push({
        id: p.id,
        run: (visible) => {
          const merged = agentMergeHiddenRefs(old, incoming, { visible, origin });
          return merged.ok ? ok(merged.inline) : refused;
        },
      });
    } else if (p.type === 'url' || p.type === 'files') {
      for (const h of [...hrefsOf(old, p), ...hrefsOf(v, p)]) add(refsOfHref(h, origin));
      steps.push({
        id: p.id,
        run: (visible) => {
          const unseen = (h: string) => refsOfHref(h, origin).some((id) => id !== self && !visible(id));
          if (hrefsOf(v, p).some(unseen)) return refused;
          if (p.type === 'url') {
            if (typeof old !== 'string' || !unseen(old)) return null;
            return v === null || v === old ? ok(old) : refused;
          }
          const kept = Array.isArray(old) ? old.flatMap((f, at) => (isObj(f) && typeof f.url === 'string' && unseen(f.url) ? [{ f, at }] : [])) : [];
          if (kept.length === 0) return null;
          const list = Array.isArray(v) ? [...v] : [];
          for (const { f, at } of kept) list.splice(Math.min(at, list.length), 0, f);
          return ok(list);
        },
      });
    }
  }
  return {
    ids,
    apply: (seen) => {
      const visible = (id: string) => id === self || seen.has(id);
      const out = { ...input };
      for (const { id, run } of steps) {
        const r = run(visible);
        if (r === null) continue;
        if (!r.ok) return r;
        out[id] = r.value;
      }
      return ok(out);
    },
  };
}

/**
 * The pages of `ids` `by` sees: one D1 call, none for no ids. An agent never sees template content
 * (P7-R68); a web session's write (`session`) sees what its reads showed (P7-R92 F5).
 */
export async function seenPages(ctx: RowsCtx, by: Caller, ids: ReadonlySet<string>, session = false): Promise<Set<string>> {
  const seen = new Set<string>();
  if (ids.size === 0) return seen;
  const r = await ctx.d1.prepare(session && !by.noTemplates ? VISIBLE_SQL : VISIBLE_NO_TEMPLATES_SQL).bind(JSON.stringify([...ids]), by.id).first<{ j: string }>();
  for (const id of (JSON.parse(r?.j ?? '{"visible":[]}') as { visible: string[] }).visible) seen.add(id);
  return seen;
}

export function writeValues(
  ctx: RowsCtx,
  by: Caller,
  rowId: string,
  raw: unknown,
  opts: { ifUnchangedSince?: number; agent?: AgentWrite; notion?: NotionWrite; template?: () => Promise<DbResult<string>> } = {},
): Promise<DbResult<string>> {
  return catching(async () => {
    if (!UUID.test(rowId)) return refuse(404, 'page_not_found');
    if (!isObj(raw)) return refuse(400, 'invalid_request');
    if (Object.keys(raw).length === 0) return refuse(400, 'nothing_to_change');
    const cached = ctx.store.findRow(rowId);
    const named = opts.agent ? agentRefs(Object.values(raw)) : { ids: [], addresses: [] };
    const refIds = [...idsIn(Object.values(raw)), ...named.ids];
    // The relation values the write replaces (their targets the writer cannot see are kept): read
    // from D1 only for keys that are relations, or for every key when the row is not cached (an
    // agent's names: every array value of the row).
    const keyIds = opts.agent ? (cached ? Object.keys(raw).map((k) => propByName(cached.db.schema, k)?.id ?? k) : null) : Object.keys(raw);
    const relKeys = keyIds === null ? null : keyIds.filter((k) => !cached || cached.db.schema.properties.some((p) => p.id === k && p.type === 'relation'));
    const people = cached && !opts.agent ? answerPeople(ctx.store, [cached.row], refIds) : [];
    const others = refStatements(ctx.d1, by, refIds, relKeys === null || relKeys.length ? { row: rowId, props: relKeys } : undefined, opts.agent ? { addresses: named.addresses } : undefined, people);
    // The row's own ACL needs no lookup: `read` derives it from the access row (its vouch is the page's, with the grant).
    const scope = cached ? answerScope(ctx.store, [{ row: cached.row, schema: cached.db.schema }], refIds, cached.row.acl_id) : undefined;
    const { access, others: res, ensured, comp, ranks } = await read(ctx, by, rowId, cached ? [cached.db.id] : [], others, scope, { users: opts.agent !== undefined });
    const refusal = rowRefusal(access, ctx.store);
    if (refusal) return refusal;
    const dbId = access!.parent_id!;
    const full = await complete(ctx, ensured, comp, [dbId]);
    const db = ctx.store.get(dbId);
    const row = db?.rows.get(rowId);
    if (!db) return refuse(400, 'not_a_row');
    if (!row) return refuse(404, 'page_not_found');
    const inTemplate = templateContentRefusal(db, access!.r, by);
    if (inTemplate && !row.template) return inTemplate;
    // A template's values (Plan 6 Task 8) are written by `template` (templates.ts writeTemplateValues): no recompute, mirror or notice.
    if (row.template) return opts.template ? opts.template() : refuse(404, 'page_not_found');
    const vouched: Vouch = { kind: 'page', id: row.id, acl: row.acl_id, rank: access!.r };
    const refs = refsOf(res);
    if (opts.agent) learnAccounts(ctx, refs);
    const known = knownRanks(ranks, refs);
    const agent = opts.agent;
    const listable = new Set(refs.accounts.map((a) => a.id));
    const asked: KnownPeople = { asked: [...refIds, ...people], listable: refs.users };
    /** The row as the answer shows it: the API's shape, or an agent's. */
    const shownRow = async (r: CachedRow, d: DbCache, schema?: Schema) =>
      agent ? (await presentAgent(ctx, by, d, [r], vouched, known, agent.origin, listable, schema))[0]! : (await present(ctx, by, d, [r], vouched, known, asked, schema))[0]!;
    if (opts.ifUnchangedSince !== undefined && row.props_edited_at !== null && opts.ifUnchangedSince < row.props_edited_at) {
      const current = await shownRow(row, db);
      return { ok: false, status: 409, code: 'page_conflict', params: { edited_at: row.props_edited_at }, extra: { current_properties: (current as { properties?: unknown; values?: unknown })[agent ? 'properties' : 'values'] } };
    }
    const draft = new SchemaDraft(db);
    const relations: { prop: PropertyDef; before: string[]; after: string[] }[] = [];
    let input = agent ? idKeyed(db.schema, raw) : raw;
    if (agent || opts.notion) {
      const plan = agent ? hiddenPlan(db.schema, row.values, input, agent.origin, rowId) : hiddenPlan(db.schema, row.values, input, opts.notion!.origin, rowId, 'stored');
      const kept = plan.apply(await seenPages(ctx, by, plan.ids));
      if (!kept.ok) return kept;
      input = kept.value;
    } else if (isObj(input)) {
      // The API's values: rich text placeholders, a url read as none and the files left out take
      // back the stored references the writer cannot see, as an agent's do (P7-R92 F5, P7-R99);
      // a new one to such a page is refused.
      const plan = hiddenPlan(db.schema, row.values, input, ctx.origin ?? '', rowId, 'ids');
      const kept = plan.apply(await seenPages(ctx, by, plan.ids, true));
      if (!kept.ok) return kept;
      input = kept.value;
    }
    const applied = applyValues(draft, row, input, refs, relations, agent ? agentValue(agent.origin, ctx.computer.tz, by) : storedValue);
    const now = Date.now();
    const txn: Txn = { by, now, guard: WRITE_GUARD, subject: rowId, staged: new Map(), schemas: new Map(), uid: new Map(), assign: true };
    const valuesChanged = JSON.stringify(applied.values) !== JSON.stringify(row.values);
    const titleChanged = applied.title !== row.title;
    if (!valuesChanged && !titleChanged && !draft.changed) return ok(JSON.stringify({ row: await shownRow(row, db) }));
    txn.staged.set(rowId, {
      db: dbId, insert: false, values: true, title: titleChanged,
      row: { ...row, values: applied.values, title: applied.title, parent_item: parentItemOf(draft.schema, applied.values), edited_at: now, edited_by: by.id, props_edited_at: now },
    });
    if (draft.changed) txn.schemas.set(dbId, draft.schema);
    const locked = schemaLock(txn, dbId, db.page.locked);
    if (locked) return locked;
    await stageMirrors(ctx, txn, rowId, relations);
    const { changed, stale } = reconcileSets(ctx.store, ctx.computer, ensured, full);
    const out = await commit(ctx, txn, changed, stale, full);
    if (!out.ok) return out;
    const after = ctx.store.get(dbId)?.rows.get(rowId) ?? txn.staged.get(rowId)!.row;
    return ok(JSON.stringify({ row: await shownRow(after, ctx.store.get(dbId) ?? db, draft.schema) }));
  });
}

/** 404 when invisible or trashed, 400 for a page that is not a row, 403 below edit_content, 409 when locked. */
function rowRefusal(access: Access | null, store: DbCacheStore) {
  if (!access || access.r <= 0 || access.trashed_at !== null) return refuse(404, 'page_not_found');
  if (access.kind !== 'row' || !access.parent_id) return refuse(400, 'not_a_row');
  const locked = guardWritable(store, [access.parent_id], [access.id], [access]);
  if (locked) return locked;
  if (access.r < EDIT_CONTENT) return refuse(403, 'forbidden');
  if (access.locked) return refuse(409, 'page_locked');
  return null;
}

// --- reconcile ---------------------------------------------------------------------------------------

/**
 * Catches the DO up with writes that bypassed it (P4-R4): brings the databases linked to `dbIds`
 * up to date and recomputes what those writes changed. `all`: every row of `dbIds` counts as
 * changed (after a schema change). Writes nothing when nothing differs.
 */
export async function reconcile(ctx: RowsCtx, dbIds: string[], by: Writer, opts: { all?: boolean } = {}): Promise<void> {
  const { store, d1 } = ctx;
  if (!store.hasEdges()) store.setEdges((await store.edgesStatement(d1).all()).results as { src: string; type: string; dst: string | null }[]);
  const comp = store.component(dbIds);
  // Nothing to compute: the cache catches up at its next use.
  if (!store.anyComputed(comp)) return;
  const ensured: Ensured = { changed: new Map(), fresh: new Set() };
  const full = await complete(ctx, ensured, new Set(), dbIds);
  await catchUp(ctx, ensured, full, by, opts.all ? dbIds : []);
}

/**
 * After a catch-up (`ensured`), recomputes what writes that bypassed the DO changed in `comp` and
 * writes the results (P4-R4); `all`: every row of these databases counts as changed. Writes
 * nothing when nothing differs.
 */
export async function catchUp(ctx: RowsCtx, ensured: Ensured, comp: Set<string>, by: Writer, all: string[] = []): Promise<void> {
  const { store } = ctx;
  const { changed, stale } = reconcileSets(store, ctx.computer, ensured, comp);
  for (const id of all) if (store.get(id)) changed.set(id, new Set([...store.get(id)!.rows.values()].filter(isRow).map((r) => r.id)));
  if (changed.size === 0 && stale.size === 0) return;
  await commit(ctx, { by, now: Date.now(), guard: '1', subject: '', staged: new Map(), schemas: new Map(), uid: new Map() }, changed, stale, comp);
}

// --- the write batch ---------------------------------------------------------------------------------

type CommitOut = { pages: string[] };

/**
 * Recomputes what the write and the catch-up changed, then writes it all in one D1 batch:
 * - per database written (values, rows, new options or computed results): `version + 1`, its
 *   `synced` (what its computed values now reflect) and, with new options, its schema. The first of
 *   these statements carries the write's guard and sets the batch's mark; every other statement
 *   checks the mark;
 * - databases with formulas whose related databases moved: their `synced` only;
 * - new rows (one INSERT … SELECT FROM json_each per database), value rows (one UPDATE per ≤ 1.5 MB,
 *   `dbv` = the new version; moved rows, moves.ts, in UPDATEs of their own that also write the
 *   position), computed-only rows (one UPDATE per ≤ 1.5 MB, `dbv` untouched);
 * - the change log: `row` per row whose values changed, one `computed` per database with
 *   computed-only rows, one `schema` per database with new options (P4-R20); meta.seq is left
 *   alone (P4-R83 I5: no kind here is in the sidebar);
 * - unique-id counters (guarded by the expected value), and the versions read back.
 */
export async function commit(ctx: RowsCtx, txn: Txn, changed: Map<string, Set<string>>, stale: Map<string, Set<string>>, comp: Set<string>): Promise<DbResult<CommitOut>> {
  const { store, computer, d1 } = ctx;
  // The import lock (Plan 8 F6): no row of the open import run is written, its database gains no
  // row or option, and no relation mirrors into it (a staged partner row), whoever's op staged it.
  const locked = guardWritable(store, [...[...txn.staged.values()].map((s) => s.db), ...txn.schemas.keys()], txn.staged.keys());
  if (locked) return locked;
  // The grant cap (Plan 5b Task 5, P5b-R15/F10): every row writer ends here (createRows with its
  // imports, forms and templates, writeValues, moveRows, duplicateRow, template apply), and a people
  // property with `row_access` makes a grant per person added. Past ROW_ACCESS_MAX_GRANTS in one
  // write, nothing is written.
  let grants = 0;
  for (const s of txn.staged.values()) {
    if (s.trashed || s.row.template || !(s.insert || s.values)) continue;
    const db = store.get(s.db);
    const schema = txn.schemas.get(s.db) ?? db?.schema;
    if (!schema) continue;
    grants += newGrantPairs(schema, s.row.values, s.insert ? undefined : db?.rows.get(s.row.id)?.values);
  }
  if (grants > ROW_ACCESS_MAX_GRANTS) return tooManyGrants(grants);
  // Values the run reads from other rows bring those rows' touched sets along: make them known first.
  computer.touchAll(comp);
  // Rows in the trash are written but are no row of any database: formulas never see them.
  const overlay: Overlay = new Map([...txn.staged].filter(([, s]) => !s.trashed).map(([id, s]) => [id, { db: s.db, row: s.row }]));
  const all = new Map([...changed].map(([db, ids]) => [db, new Set(ids)]));
  for (const [id, s] of txn.staged) {
    let set = all.get(s.db);
    if (!set) all.set(s.db, (set = new Set()));
    set.add(id);
  }
  // A database whose schema gained options: its staged schema is what the formulas read.
  const restore: [DbCache, Schema][] = [];
  for (const [id, schema] of txn.schemas) {
    const db = store.get(id);
    if (db) {
      restore.push([db, db.schema]);
      db.schema = schema;
    }
  }
  let rec;
  try {
    rec = computer.recompute(all, overlay, stale, txn.now);
  } finally {
    for (const [db, schema] of restore) db.schema = schema;
  }
  for (const rows of rec.computed.values()) {
    for (const [id, c] of rows) {
      const s = txn.staged.get(id);
      if (s) s.row = { ...s.row, computed: c };
    }
  }
  const computedOnly = new Map<string, [string, Record<string, Computed>][]>();
  for (const [db, rows] of rec.computed) {
    for (const [id, c] of rows) {
      if (txn.staged.has(id)) continue;
      let list = computedOnly.get(db);
      if (!list) computedOnly.set(db, (list = []));
      list.push([id, c]);
    }
  }
  const bumped = new Set<string>([...[...txn.staged.values()].map((s) => s.db), ...txn.schemas.keys(), ...computedOnly.keys()]);
  // What each database with formulas reflects after this batch (expected versions).
  const expected = (t: string) => (store.get(t)?.version ?? 0) + (bumped.has(t) ? 1 : 0);
  const syncs = new Map<string, Record<string, number>>();
  for (const id of comp) {
    const db = store.get(id);
    if (!db) continue;
    // An open import run's database: its settle records what it reflects (P8-R80), never a catch-up of another.
    if (isImportLocked(db.page)) continue;
    if (!computer.hasComputed([id])) {
      if (bumped.has(id)) syncs.set(id, db.synced.targets);
      continue;
    }
    const targets = Object.fromEntries([...store.forward(id)].map((t) => [t, expected(t)]));
    if (bumped.has(id) || JSON.stringify(targets) !== JSON.stringify(db.synced.targets)) syncs.set(id, targets);
  }
  if (syncs.size === 0) {
    applyTouched(store, rec.touched);
    return ok({ pages: [] });
  }

  // The database carrying the guard comes first: the subject's database when there is one.
  const mainId =
    txn.subject && txn.staged.size > 0 ? [...txn.staged.values()][0]!.db : [...syncs.keys()].find((id) => bumped.has(id)) ?? [...syncs.keys()][0]!;
  const order = [mainId, ...[...syncs.keys()].filter((id) => id !== mainId)];
  const nonce = crypto.randomUUID();
  const MARK = `EXISTS (SELECT 1 FROM databases mk WHERE mk.page_id = ?4 AND mk.synced ->> '$.w' = ?3)`;
  const base = [txn.subject, txn.by.id, nonce, mainId];
  // Each statement binds the parameters its SQL uses (?1..?max).
  const stmt = (sql: string, ...own: unknown[]) => {
    let max = 0;
    for (const m of sql.matchAll(/\?(\d+)/g)) max = Math.max(max, Number(m[1]));
    return d1.prepare(sql).bind(...[...base, ...own].slice(0, max));
  };
  const stmts: D1PreparedStatement[] = [];
  const uidExpect = JSON.stringify(Object.fromEntries([...txn.uid.keys()].map((id) => [id, store.get(id)!.next_unique_id])));
  for (const id of order) {
    const db = store.get(id)!;
    const schema = txn.schemas.get(id);
    const cond = id === mainId
      ? `${txn.guard} AND NOT EXISTS (SELECT 1 FROM json_each(?10) u WHERE (SELECT next_unique_id FROM databases WHERE page_id = u.key) IS NOT u.value)`
      : MARK;
    stmts.push(
      stmt(
        `UPDATE databases SET version = version + ?5,
           synced = json_set(?6, '$.w', ?3, '$.self', CASE WHEN version = ?7 THEN version + ?5 ELSE ?7 END),
           schema = COALESCE(?8, schema)
         WHERE page_id = ?9 AND ${cond}`,
        bumped.has(id) ? 1 : 0, JSON.stringify({ targets: syncs.get(id) }), db.version, schema ? JSON.stringify(schema) : null, id, uidExpect,
      ),
    );
  }
  // New rows, per database.
  const byDb = new Map<string, Staged[]>();
  for (const s of txn.staged.values()) {
    let list = byDb.get(s.db);
    if (!list) byDb.set(s.db, (list = []));
    list.push(s);
  }
  for (const [db, list] of byDb) {
    // Search reads the rows' text values (search_props, Plan 6 F11): written with every value write,
    // from the schema the batch writes (a value write may add options) or the one cached.
    const searchSchema = txn.schemas.get(db) ?? store.get(db)!.schema;
    const inserts = list.filter((s) => s.insert).map((s) => ({
      id: s.row.id, title: s.row.title, search: normalizeForSearch(s.row.title), sp: searchPropsText(searchSchema, s.row.values) || null, icon: s.row.icon, position: s.row.position,
      props: JSON.stringify(s.row.values), computed: Object.keys(s.row.computed).length ? JSON.stringify(s.row.computed) : null, n: s.row.unique_num,
      ...(s.from ? { from: s.from } : {}), ...(s.custom ? { acl: `c:${s.row.id}` } : {}), ...(s.row.template ? { tpl: 1 } : {}), ...(s.row.cover ? { cover: s.row.cover } : {}),
    }));
    if (inserts.length > 0) {
      // A duplicated row starts with its source's body (`from`, copied here, D1-side) and may have its own permissions.
      stmts.push(
        stmt(
          `INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, perm_custom, title, search_title, search_body, search_props, icon, position,
             created_by, created_at, edited_by, edited_at, under_row, props, computed, unique_num, props_edited_at, dbv,
             content_json, content_md, content_text, content_edited_at, content_edited_by, template, cover, under_template)
           SELECT j.value ->> '$.id', d.id, 'database', 'row', d.space_kind, d.space_id, COALESCE(j.value ->> '$.acl', d.acl_id),
                  CASE WHEN j.value ->> '$.acl' IS NULL THEN 0 ELSE 1 END, j.value ->> '$.title', j.value ->> '$.search', COALESCE(src.search_body, ''), j.value ->> '$.sp',
                  j.value ->> '$.icon', j.value ->> '$.position', ?2, ?6, ?2, ?6, d.under_row, j.value ->> '$.props', j.value ->> '$.computed',
                  j.value ->> '$.n', ?6, (SELECT version FROM databases WHERE page_id = d.id),
                  src.content_json, src.content_md, COALESCE(src.content_text, ''), CASE WHEN src.id IS NOT NULL THEN ?6 END, CASE WHEN src.id IS NOT NULL THEN ?2 END,
                  COALESCE(j.value ->> '$.tpl', 0), j.value ->> '$.cover', d.under_template
           FROM json_each(?5) j JOIN pages d ON d.id = ?7 LEFT JOIN pages src ON src.id = j.value ->> '$.from' WHERE ${MARK}`,
          JSON.stringify(inserts), txn.now, db,
        ),
      );
    }
    const update = (s: Staged): [string, unknown] => {
      const before = store.get(db)?.rows.get(s.row.id);
      const out: Record<string, unknown> = { p: s.row.values, sp: searchPropsText(searchSchema, s.row.values) || null };
      // A moved row (moves.ts): its new position; a move that changed no value keeps the row's
      // edit stamps (`k`), so reordering never turns someone's open property edit into a conflict.
      if (moved(s)) {
        out.o = s.row.position;
        if (!s.title && JSON.stringify(before!.values) === JSON.stringify(s.row.values)) out.k = 1;
      }
      if (s.title) {
        out.t = s.row.title;
        out.s = normalizeForSearch(s.row.title);
      }
      if (before && JSON.stringify(store.storedComputed(before)) !== JSON.stringify(s.row.computed)) out.c = s.row.computed;
      return [s.row.id, out];
    };
    const moved = (s: Staged) => {
      const before = store.get(db)?.rows.get(s.row.id);
      return before !== undefined && s.row.position !== before.position;
    };
    // Live rows, and rows in the trash whose relation list a mirror changed (P4-R60 I3). Moved rows
    // get a statement of their own: a column in SET is written even when it keeps its value, and
    // `position` is indexed, so the other writes keep the statement that leaves it alone.
    const live = list.filter((s) => !s.insert && !s.trashed);
    for (const [rows, alive, move] of [
      [live.filter((s) => !moved(s)), true, false],
      [live.filter(moved), true, true],
      [list.filter((s) => s.trashed), false, false],
    ] as const) {
      for (const chunk of chunks(rows.map(update))) {
        const stamps = move
          ? `position = j.value ->> '$.o',
               edited_at = CASE WHEN json_type(j.value, '$.k') IS NULL THEN ?6 ELSE edited_at END,
               edited_by = CASE WHEN json_type(j.value, '$.k') IS NULL THEN ?2 ELSE edited_by END,
               props_edited_at = CASE WHEN json_type(j.value, '$.k') IS NULL THEN ?6 ELSE props_edited_at END,`
          : 'edited_at = ?6, edited_by = ?2, props_edited_at = ?6,';
        stmts.push(
          stmt(
            `UPDATE pages SET
               props = json_extract(j.value, '$.p'), search_props = j.value ->> '$.sp',
               title = CASE WHEN json_type(j.value, '$.t') IS NULL THEN title ELSE j.value ->> '$.t' END,
               search_title = CASE WHEN json_type(j.value, '$.s') IS NULL THEN search_title ELSE j.value ->> '$.s' END,
               computed = CASE WHEN json_type(j.value, '$.c') IS NULL THEN computed ELSE json_extract(j.value, '$.c') END,
               ${stamps}
               dbv = (SELECT version FROM databases WHERE page_id = ?7)
             FROM json_each(?5) j WHERE pages.id = j.key AND +pages.parent_id = ?7 AND +pages.kind = 'row'
               AND ${alive ? '+pages.trashed_at IS NULL' : '+pages.trashed_at IS NOT NULL'} AND ${MARK}`,
            chunk, txn.now, db,
          ),
        );
      }
    }
  }
  for (const [db, list] of computedOnly) {
    for (const chunk of chunks(list)) {
      stmts.push(
        stmt(
          `UPDATE pages SET computed = json(j.value) FROM json_each(?5) j
           WHERE pages.id = j.key AND +pages.parent_id = ?6 AND +pages.kind = 'row' AND ${MARK}`,
          chunk, db,
        ),
      );
    }
  }
  const rowIds = [...txn.staged.values()].map((s) => s.row.id);
  // The change log: only the parts that have rows (each part's id list is bound as ?5, ?7, ?8).
  const parts = [
    rowIds.length ? `SELECT p.id AS page_id, 'row' AS kind, p.acl_id, ?2 AS actor_id, ?6 AS at FROM pages p WHERE p.id IN (SELECT value FROM json_each(?5))` : null,
    computedOnly.size ? `SELECT p.id AS page_id, 'computed' AS kind, p.acl_id, ?2 AS actor_id, ?6 AS at FROM pages p WHERE p.id IN (SELECT value FROM json_each(?7))` : null,
    txn.schemas.size ? `SELECT p.id AS page_id, 'schema' AS kind, p.acl_id, ?2 AS actor_id, ?6 AS at FROM pages p WHERE p.id IN (SELECT value FROM json_each(?8))` : null,
  ].filter((x): x is string => x !== null);
  // meta.seq, which /api/changes polls, stays: none of these kinds is in the sidebar (P4-R83 I5).
  // The rows are numbered past it (SEQ_BASE reads the log's top too) and a poll reads them with the
  // next change that moves it; open tables learn of the write from the DO's live notices.
  if (parts.length > 0) {
    stmts.push(
      stmt(
        insertChangesSql(`SELECT * FROM (${parts.map((q) => `SELECT * FROM (${q})`).join(' UNION ALL ')}) WHERE ${MARK}`, txn.by),
        JSON.stringify(rowIds), txn.now, JSON.stringify([...computedOnly.keys()]), JSON.stringify([...txn.schemas.keys()]),
      ),
    );
  }
  for (const [id, next] of txn.uid) {
    stmts.push(stmt(`UPDATE databases SET next_unique_id = ?5 WHERE page_id = ?6 AND next_unique_id = ?7 AND ${MARK}`, next, id, store.get(id)!.next_unique_id));
  }
  // The mark for statements that bind only their own values. Its ids are the DO's own UUIDs (checked): inlined.
  const inlineMark = () => {
    if (!UUID.test(mainId) || !UUID.test(nonce)) throw new Error('commit: mark ids');
    return `EXISTS (SELECT 1 FROM databases mk WHERE mk.page_id = '${mainId}' AND mk.synced ->> '$.w' = '${nonce}')`;
  };
  if (txn.extra) stmts.push(...txn.extra(inlineMark()));
  // A row that starts with another page's body (a duplicate, a template's use) links where it does (Task 6).
  const copied = [...txn.staged.values()].filter((s) => s.insert && s.from).map((s) => [s.row.id, s.from] as const);
  if (copied.length) {
    stmts.push(
      d1.prepare(`INSERT OR IGNORE INTO page_links (from_id, to_id) SELECT j.key, l.to_id FROM json_each(?1) j JOIN page_links l ON l.from_id = j.value WHERE ${inlineMark()}`)
        .bind(JSON.stringify(Object.fromEntries(copied))),
    );
  }
  // After the grants (`extra`): a person granted and assigned in one write is notified.
  const assigned = txn.assign ? assignedNotices(store, txn) : [];
  if (assigned.length) stmts.push(...noticeStatements(d1, 'assigned', assigned, txn.now, inlineMark()));
  const versionsAt = stmts.length;
  stmts.push(d1.prepare(`SELECT page_id, version, schema_version FROM databases WHERE page_id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(order)));
  const pagesAt = stmts.length;
  for (const id of txn.pages ?? []) {
    stmts.push(d1.prepare(`SELECT ${pageJson('p', rankOnPageSql('p', '?2'), '?2')} AS j FROM pages p WHERE p.id = ?1`).bind(id, txn.by.id));
  }
  const out = await d1.batch(stmts);
  if ((out[0]?.meta.changes ?? 0) === 0) return refuse(409, 'page_conflict');

  // The cache follows. A database's version moves only when nothing else wrote it in between
  // (else the next `ensure` reads the rows past the version it holds, ours included).
  const versionRows = (out[versionsAt]?.results ?? []) as { page_id: string; version: number; schema_version: number }[];
  const versions = new Map(versionRows.map((r) => [r.page_id, r.version]));
  const schemaVersions = new Map(versionRows.map((r) => [r.page_id, r.schema_version]));
  for (const id of order) {
    const db = store.get(id);
    if (!db) continue;
    const after = versions.get(id) ?? db.version;
    const inStep = after === db.version + (bumped.has(id) ? 1 : 0);
    db.synced = { self: inStep ? after : db.version, targets: syncs.get(id) ?? db.synced.targets };
    const schema = txn.schemas.get(id);
    if (schema) {
      store.schemaChanged(id, schema);
      const sv = schemaVersions.get(id);
      if (sv !== undefined) (ctx.schemaMoved ??= new Map()).set(id, sv);
    }
    if (txn.uid.has(id)) db.next_unique_id = txn.uid.get(id)!;
    for (const s of byDb.get(id) ?? []) if (!s.trashed) store.setRow(db, { ...s.row, dbv: after, parent_item: parentItemOf(db.schema, s.row.values) });
    for (const [rid, c] of computedOnly.get(id) ?? []) {
      const row = db.rows.get(rid);
      if (row) store.setRow(db, { ...row, computed: c });
    }
    if (inStep) db.version = after;
    if (bumped.has(id)) ctx.moved?.set(id, after);
    if ((byDb.get(id)?.length ?? 0) > 0 || schema) ctx.wrote?.add(id);
  }
  applyTouched(store, rec.touched);
  return ok({ pages: (txn.pages ?? []).map((_, i) => (out[pagesAt + i]?.results[0] as { j: string } | undefined)?.j ?? 'null') });
}

/**
 * The people each staged row gains in a people property that notifies (`notify` not 'none', F44):
 * one `assigned` notice per row and person (the first such property), by the writer, with the
 * row's title as the snippet. A new row gains everyone it names; a written row those its cached
 * values lacked. Rows in the trash, and the writer themself (recipientsSql), get nothing.
 */
function assignedNotices(store: DbCacheStore, txn: Txn): Notice[] {
  const out: Notice[] = [];
  const ids = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  for (const s of txn.staged.values()) {
    if (s.trashed) continue;
    const schema = txn.schemas.get(s.db) ?? store.get(s.db)?.schema;
    if (!schema) continue;
    const before = s.insert ? undefined : store.get(s.db)?.rows.get(s.row.id);
    const told = new Set<string>();
    for (const p of schema.properties) {
      if (p.type !== 'people' || peopleNotify(p.config) === 'none') continue;
      const had = new Set(ids(before?.values[p.id]));
      for (const user of ids(s.row.values[p.id])) {
        if (had.has(user) || told.has(user)) continue;
        told.add(user);
        out.push({ user, page: s.row.id, actor: txn.by.id, property: p.id, snippet: snippetOf(s.row.title), via: txn.by.connection?.id ?? null });
      }
    }
  }
  return out;
}

function applyTouched(store: DbCacheStore, touched: Map<string, Map<string, Set<string>>>): void {
  for (const [id, m] of touched) store.setTouched(id, m);
}
