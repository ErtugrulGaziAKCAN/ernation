import {
  calcAllowed,
  createTypeEnv,
  cursorJson,
  encodeCursor,
  foldCase,
  groupSlice,
  displayText,
  isObj,
  MAX_FILTER_DEPTH,
  DEFAULT_MAX_GROUPS,
  MAX_GROUPS,
  MAX_NAME_CHARS,
  MAX_PER_GROUP,
  MAX_PAGE_SIZE,
  MAX_RANGE_PAGE_SIZE,
  MAX_SEARCH_CHARS,
  MAX_SUB_GROUPS,
  normalizeStoredViews,
  pagePerGroup,
  pageIdOf,
  runQuery,
  toCsv,
  toAgentValue,
  validateQuery,
  type AgentCtx,
  type CalcFunction,
  type Computed,
  type FullView,
  type Level,
  type PropertyDef,
  type FType,
  type Group,
  type Query,
  type QueryEntry,
  type QueryOptions,
  type QueryResult,
  type QueryRow,
  type TypeEnv,
  type Schema,
  type WeekStart,
  collatorFor,
  compareSortKeys,
  fromNotionFilter,
  fromNotionSorts,
  notionUser,
  maskAgentInline,
  refsOfHref,
  rowValue,
  sortKeysOf,
  toNotionPage,
  toNotionValue,
  toRichText,
  unseenHref,
  type InlineContent,
  type NotionCtx,
  type NotionRowInput,
  type PageMeta,
  type Sort,
  type SortKey,
} from '@ernation/shared';
import { rankOf, UUID } from '../acl/acl';
import { exportable, INACCESSIBLE, pageMentions, richText, rowFlagsSql, shownProperties } from '../export/csv-rows';
import { VISIBLE_NO_TEMPLATES_SQL, VISIBLE_SQL, visibleSql } from '../export/export';
import { emailReadOf, refReadOf, emailsReadOf, isRow, parentItemOf, rowOf, ROW_COLUMNS, scopeOf, type CachedRow, type DbCache, type DbCacheStore, type Ensured, type PageRowOut, type Scope } from './cache';
import { addressesStmt, addressOf, type AddressRow } from './address';
import { listableUserSql } from '../users/routes';
import { ok, refuse, type DbResult } from './result';
import { hideTargets } from './schema-mask';
import { isZone } from './compute';
import { aclRanksStatement, catchUp, complete, levelOf, ranksOf, rowOut, setUsers, USERS_SQL, USERS_TTL_MS, type Known, type KnownPeople, type RowOut, type RowsCtx, type Vouch } from './rows';
import type { ActorView } from './schema-ops';
import { noTemplatesFor, type Caller } from './stub';
import { unavailableSigner } from '../files/signed';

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
/** The shared cap (the web store asks no more, P5-R83 round 4). */
export { MAX_PAGE_SIZE };
/** Row ids a query may restrict itself to, all answered in one call (F4); rows one read may ask for. */
const MAX_IDS = 500;
/** A cursor's text: a board column's carries its group key, which may be a long text value. */
const MAX_CURSOR_CHARS = 100_000;
const MAX_READ_IDS = 100;

const RESTRICTED: Computed = { t: 'error', code: 'restricted' };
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

// --- visibility ------------------------------------------------------------------------------------

/**
 * The reader's rank on each ACL a read depends on (0: cannot see), their row grants and vouched page
 * ranks by page, and whether they may list each person whose email a shown value read (P4-R67;
 * list-users' set). A row's rank is `rankOfPage`: the higher of its ACL's rank, the reader's grant on
 * that row and the rank an access check gave that page; a grant raises its own row only, never the
 * ACL's other rows (Plan 5b Task 4).
 */
export class Visibility {
  private readonly ranks = new Map<string, number>();
  /** The reader's row grants, by row id: only for the databases in `dbsKnown` (any other counts as "no grant": fail-closed). */
  private readonly grants = new Map<string, number>();
  /** The rank an access check gave a page (a subject row's, with its own grant), by page id. */
  private readonly pages = new Map<string, number>();
  /** The databases whose grants of the reader were looked up. */
  private readonly dbsKnown = new Set<string>();
  /** Person id → may the reader list them; a person never asked about counts as not listable. */
  private readonly people = new Map<string, boolean>();
  /** Every person the reader may list, when the read has the whole set (an agent's): nothing is then asked. */
  private everyone: ReadonlySet<string> | null = null;
  /**
   * The active accounts as the DO last read them (a member's or admin's listable set): enough to
   * name a person in the answer's `people` (F29, names only), never to show an email (`masks` reads
   * only this read's own answers, P4-R67).
   */
  private named: ReadonlySet<string> | null = null;

  /** No email may be shown to this reader (an access token without `read_user_email`, P7-R51). */
  private readonly noEmails: boolean;

  /**
   * Template content does not exist for this reader (an agent: its calls carry a connection;
   * P7-R68): the rows of a database under a template are neither seen nor counted as hidden, and
   * such a database is no relation target it may name (`templateHidden`).
   */
  readonly noTemplates: boolean;

  /**
   * `by`: the reader, who may always list themselves (list-users' set): their own email needs no
   * lookup (P4-R69 I1). A reader without `read_user_email` (`by.emails === false`) may read no
   * email at all: every value that read one (a formula's `email()`) is `restricted`, as for a
   * person they may not list.
   */
  constructor(
    private readonly store: DbCacheStore,
    by: Caller,
  ) {
    this.people.set(by.id, true);
    this.noEmails = by.emails === false;
    this.noTemplates = noTemplatesFor(by);
  }

  /** A database this reader may not know of: under a template, for an agent (P7-R68). */
  templateHidden(db: DbCache | undefined): boolean {
    return this.noTemplates && !!db?.page.under_template;
  }

  /**
   * The rank an access check already gave: an ACL's (a database page's access, or a referenced
   * page's `ar`), or a page's (a subject row's, which includes its own grant and counts for it alone).
   */
  vouch(v: Vouch): void {
    if (v.kind === 'acl') this.ranks.set(v.acl, v.rank);
    else this.pages.set(v.id, Math.max(this.pages.get(v.id) ?? 0, v.rank));
  }

  private rank(acl: string): number {
    return this.ranks.get(acl) ?? 0;
  }

  /**
   * The reader's rank on a page: the higher of its ACL's, their grant on it and the rank vouched
   * for it. (Named so it does not clash with acl.ts's `rankOf`, a level's index.)
   */
  rankOfPage(page: { id: string; acl_id: string }): number {
    return Math.max(this.ranks.get(page.acl_id) ?? 0, this.grants.get(page.id) ?? 0, this.pages.get(page.id) ?? 0);
  }

  /** The ACLs and databases' grants not looked up yet. */
  missing(scope: Scope): Scope {
    return { acls: [...new Set(scope.acls)].filter((a) => !this.ranks.has(a)), dbs: [...new Set(scope.dbs)].filter((d) => !this.dbsKnown.has(d)) };
  }

  /** The reader's rank on `scope`'s ACLs and their grants in its databases (one row per ACL they can see, and per grant), from `myAclsSql`. */
  statement(d1: D1Database, by: Caller, scope: Scope): D1PreparedStatement {
    return aclRanksStatement(d1, by, scope.acls, scope.dbs);
  }

  take(asked: Scope, result: D1Result | undefined): void {
    const r = ranksOf(asked, result);
    for (const [a, rank] of r.acls) if (!this.ranks.has(a)) this.ranks.set(a, rank);
    for (const [id, rank] of r.grants) this.grants.set(id, rank);
    for (const d of r.dbs) this.dbsKnown.add(d);
  }

  /** Ranks read elsewhere (a write's read batch); ACL ranks already known stay. */
  know(k: Known): void {
    for (const [acl, r] of k.acls) if (!this.ranks.has(acl)) this.ranks.set(acl, r);
    for (const [id, r] of k.pages) this.pages.set(id, Math.max(this.pages.get(id) ?? 0, r));
    for (const d of k.dbs) this.dbsKnown.add(d);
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
   * Looks up the ACLs (and the reader's grants in the databases) and the people not known yet: one D1 call for both, none when every one is
   * known (a warm read's batch already asked about them).
   */
  async load(d1: D1Database, by: Caller, scope: Scope, people: Iterable<string> = []): Promise<void> {
    const need = this.missing(scope);
    const asked = need.acls.length > 0 || need.dbs.length > 0;
    const who = this.missingPeople(people);
    if (!asked && who.length === 0) return;
    const res = await d1.batch([...(asked ? [this.statement(d1, by, need)] : []), ...(who.length ? [this.peopleStatement(d1, by, who)] : [])]);
    if (asked) this.take(need, res[0]);
    if (who.length) this.takePeople(who, res[asked ? 1 : 0]);
  }

  /** Names people from the active accounts the DO holds (a member's or admin's listable set; never a guest's). */
  nameFrom(active: ReadonlySet<string>): void {
    this.named = active;
  }

  /** The people a read only names (not their emails) that still need asking: none once named from the active accounts. */
  unnamed(ids: Iterable<string>): string[] {
    return this.named ? [] : [...ids];
  }

  /** Whether the reader may list person `id` (asked about in this read, the whole listable set known, or the active accounts): the answer names them. */
  listable(id: string): boolean {
    if (this.everyone) return this.everyone.has(id);
    return this.people.get(id) ?? (this.named ? this.named.has(id) : false);
  }

  /** A touched-set entry the reader may not see: a hidden row, or the email of a person they may not list. */
  masks(entry: string): boolean {
    // A page a stored value named by reference (P7-R103): shown only when the reader sees it; a
    // page this response did not look up is masked (fail-closed).
    const ref = refReadOf(entry);
    if (ref !== null) return !this.refVisible(ref);
    const person = emailReadOf(entry);
    if (person === null) return this.hidden(entry);
    if (this.noEmails) return true;
    return !(this.everyone ? this.everyone.has(person) : this.people.get(person) === true);
  }

  /** Pages outside the DO's rows this response looked up (VISIBLE_SQL): asked, and of them the ones the reader sees. */
  private readonly refsAsked = new Set<string>();
  private readonly refsSeen = new Set<string>();

  /** Records a page lookup's answer: `asked` the ids looked up, `seen` the ones the reader sees. */
  knowRefs(asked: Iterable<string>, seen: Iterable<string>): void {
    for (const id of asked) this.refsAsked.add(id);
    for (const id of seen) this.refsSeen.add(id);
  }

  /** Whether page `id` was looked up already (a row or database the DO holds needs no lookup). */
  refKnown(id: string): boolean {
    return this.refsAsked.has(id);
  }

  /** Whether the reader sees page `id`: a row the DO holds, or a page this response looked up. */
  refVisible(id: string): boolean {
    return this.visible(id) || this.refsSeen.has(id);
  }

  /** A live row of a cached database the reader can see (a template is no row: neither seen nor counted, F10). */
  visible(id: string): boolean {
    const f = this.store.findRow(id);
    return f !== null && isRow(f.row) && !this.templateHidden(f.db) && this.rankOfPage(f.row) > 0;
  }

  /**
   * Everything this read knows of its reader, as text (MCP SQL mode's table key, P7-R96): the ranks
   * of every ACL asked and their grants and page ranks, which people they may list, the email and template rules. Two reads with
   * the same fingerprint over the same database versions mask alike.
   */
  fingerprint(): string {
    const sorted = <T,>(m: Iterable<T>) => [...m].sort();
    return JSON.stringify([
      sorted([...this.ranks].map(([a, r]) => `${a}=${r}`)),
      sorted([...this.grants].map(([id, r]) => `${id}=${r}`)),
      sorted([...this.pages].map(([id, r]) => `${id}=${r}`)),
      sorted([...this.people].map(([id, ok]) => `${id}=${ok ? 1 : 0}`)),
      this.everyone ? sorted(this.everyone) : null,
      this.named ? sorted(this.named) : null,
      this.noEmails,
      this.noTemplates,
    ]);
  }

  /** A live row the reader cannot see: counted as hidden, never named (template content for an agent is neither). */
  hidden(id: string): boolean {
    const f = this.store.findRow(id);
    return f !== null && isRow(f.row) && !this.templateHidden(f.db) && this.rankOfPage(f.row) <= 0;
  }
}

/** `scope` without ACL `acl` (a rank the caller's own check will vouch). */
const withoutAcl = (scope: Scope, acl: string): Scope => ({ acls: scope.acls.filter((a) => a !== acl), dbs: scope.dbs });

/** The union of scopes. */
const mergeScopes = (list: Scope[]): Scope => ({ acls: [...new Set(list.flatMap((x) => x.acls))], dbs: [...new Set(list.flatMap((x) => x.dbs))] });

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

/**
 * How an API-shaped answer masks values naming pages (P7-R92 F5, P7-R99): the reader's visibility
 * of the pages values name, and the workspace's origin ('' when the call did not say: then every
 * absolute link is read as one of this workspace, so an unknown host fails closed).
 */
type TextMask = { visible: (id: string) => boolean; origin: string; locale: 'tr' | 'en' };

/** The origin a link is read against: the workspace's, or without one the link's own (fail-closed, P7-R99). */
function linkOrigin(href: unknown, origin: string): string {
  if (origin !== '' || typeof href !== 'string') return origin;
  try {
    const u = new URL(href);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : '';
  } catch {
    return '';
  }
}

/**
 * A shown row in the API's shape (`format: 'ids'`): hidden counts end their relation lists; `project` keeps only these properties.
 * `textMask`: rich text naming a page the reader cannot see reads with an id-less placeholder (maskAgentInline), as an agent's does.
 */
function idsRow(db: DbCache, shown: Shown, level: Level, schema: Schema, project: Set<string> | null, textMask?: TextMask): RowOut {
  const out = rowOut(db, shown.row, level, schema);
  for (const [p, n] of shown.hidden ?? []) out.values[p] = [...strings(out.values[p]), { hidden: n }];
  if (project) for (const k of Object.keys(out.values)) if (!project.has(k)) delete out.values[k];
  if (textMask) {
    const { visible, origin, locale } = textMask;
    const unseen = (href: unknown) => typeof href === 'string' && unseenHref(href, linkOrigin(href, origin), visible);
    for (const p of schema.properties) {
      const v = out.values[p.id];
      if (p.type === 'rich_text' && Array.isArray(v)) {
        out.values[p.id] = (v as InlineContent[]).flatMap((i) => maskAgentInline([i], visible, linkOrigin(i.type === 'link' ? i.href : null, origin), locale));
      } else if (p.type === 'url' && unseen(v)) {
        // A url naming a page the reader cannot see reads as none, as a missing page's (P7-R99).
        delete out.values[p.id];
      } else if (p.type === 'files' && Array.isArray(v)) {
        const kept = v.filter((f) => !(isObj(f) && unseen(f.url)));
        if (kept.length !== v.length) {
          if (kept.length) out.values[p.id] = kept;
          else delete out.values[p.id];
        }
      }
    }
  }
  return out;
}

/** The rich_text, url and files properties of `schema` (of `project` when given): the ones an API-shaped answer masks. */
function richTextKeep(schema: Schema, project: Set<string> | null): Set<string> {
  return new Set(schema.properties.filter((p) => (p.type === 'rich_text' || p.type === 'url' || p.type === 'files') && (!project || project.has(p.id))).map((p) => p.id));
}

/** The mask of an API-shaped answer over `rows` (one D1 lookup, only when their rich text names a page the DO does not know). */
async function textMaskOf(ctx: RowsCtx, by: Caller, vis: Visibility, schema: Schema, rows: Iterable<CachedRow>, origin: string, locale: 'tr' | 'en', project: Set<string> | null = null): Promise<TextMask | undefined> {
  const keep = richTextKeep(schema, project);
  if (keep.size === 0) return undefined;
  return { visible: await referenceVisibility(ctx, by, vis, referencedPages(schema, rows, origin, keep, origin === '')), origin, locale };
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

/**
 * The databases of relations the reader's schema leaves unnamed (they cannot see the database) that
 * still hold a related row the reader sees in `rows` (Plan 5 Task 9, F19): property id → database
 * id, so a row page can read those rows (POST /api/databases/:id/rows/read). Nothing new leaks: the
 * reader learns that id by opening the related row (its read names its database). Null when none.
 */
function seenTargets(store: DbCacheStore, full: Schema, masked: Schema, rows: { values: Record<string, unknown> }[]): Record<string, string> | null {
  let out: Record<string, string> | null = null;
  for (const p of full.properties) {
    if (p.type !== 'relation') continue;
    const m = masked.properties.find((x) => x.id === p.id);
    if (m?.type !== 'relation' || m.config.target === p.config.target) continue;
    // Only a row the reader sees that the cache holds as one of that database's (a stale id left by
    // a retarget or an import never names a database, review m1).
    const target = p.config.target;
    if (rows.some((r) => strings(r.values[p.id]).some((id) => store.findRow(id)?.db.id === target))) (out ??= {})[p.id] = target;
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

/** Page id → title of every cached row of `dbs` the reader can see (relation sorts, groups and agent values read titles); templates are none. */
function titlesOf(store: DbCacheStore, vis: Visibility, dbs: Iterable<string>): Map<string, string> {
  const out = new Map<string, string>();
  for (const id of dbs) for (const r of store.get(id)?.rows.values() ?? []) if (isRow(r) && vis.rankOfPage(r) > 0) out.set(r.id, r.title);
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
  return hideTargets(schema, (db) => {
    const d = store.get(db);
    return d === undefined || vis.rankOfPage({ id: d.id, acl_id: d.page.acl_id }) <= 0 || vis.templateHidden(d);
  });
}

/** The rows a write answers with, as the writer sees them (RowsCtx.present). */
export async function presentRows(
  ctx: RowsCtx,
  by: Caller,
  db: DbCache,
  rows: CachedRow[],
  vouched: Vouch,
  schema: Schema,
  known: Known,
  people: KnownPeople,
): Promise<RowOut[]> {
  ctx.computer.touchAll(ctx.store.component([db.id]));
  const vis = new Visibility(ctx.store, by);
  vis.vouch(vouched);
  vis.know(known);
  vis.knowPeople(people);
  // On a warm cache the write's read batch looked every rank, and every person whose email the
  // answer's values read, up (P4-R62 M5, P4-R67); only a row, an ACL or an email read new to the
  // DO can still need this lookup (a cold write, already a third D1 call).
  await vis.load(ctx.d1, by, scopeOf(ctx.store, schema, rows, undefined, db.id), emailsReadOf(ctx.store, rows));
  // One lookup for the pages the answer's values and computed values name (P7-R103).
  const cells = ctx.raw ? [] : referencedPages(schema, rows, ctx.origin ?? '', richTextKeep(schema, null), (ctx.origin ?? '') === '');
  await primeRefs(ctx, by, vis, schema, rows, undefined, cells);
  const shown = rows.map((r) => mask(vis, ctx.store, schema, r));
  const textMask = ctx.raw ? undefined : await textMaskOf(ctx, by, vis, schema, shown.map((s) => s.row), ctx.origin ?? '', 'tr');
  return shown.map((s, i) => idsRow(db, s, levelOf(vis.rankOfPage(rows[i]!)), schema, null, textMask));
}

/** The rows an agent's write answers with, as the writer sees them (RowsCtx.presentAgent). */
export async function presentAgentRows(
  ctx: RowsCtx,
  by: Caller,
  db: DbCache,
  rows: CachedRow[],
  vouched: Vouch,
  schema: Schema,
  known: Known,
  origin: string,
  listable: ReadonlySet<string> | null,
): Promise<Record<string, unknown>[]> {
  const comp = ctx.store.component([db.id]);
  ctx.computer.touchAll(comp);
  const vis = new Visibility(ctx.store, by);
  vis.vouch(vouched);
  vis.know(known);
  // As presentRows: on a warm cache the write's read batch looked every rank up, and the account
  // names (people as emails) came with it. Only a cold write can need this lookup (P4-R62 M5).
  const stale = Date.now() - ctx.usersAt.at > USERS_TTL_MS;
  const need = vis.missing(scopeOf(ctx.store, schema, rows, undefined, db.id));
  const asked = need.acls.length > 0 || need.dbs.length > 0;
  const stmts = [
    ...(stale ? [ctx.d1.prepare(USERS_SQL)] : []),
    ...(asked ? [vis.statement(ctx.d1, by, need)] : []),
    ...(listable ? [] : [listableStatement(ctx.d1, by)]),
  ];
  let people = listable;
  if (stmts.length) {
    const res = await ctx.d1.batch(stmts);
    let at = 0;
    if (stale) setUsers(ctx, res[at++]);
    if (asked) vis.take(need, res[at++]);
    if (!people) people = listableOf(ctx, res[at++]);
  }
  // The whole listable set: the emails values read need no lookup (P4-R67).
  vis.listAll(people ?? new Set());
  const titles = titlesOf(ctx.store, vis, comp);
  await primeRefs(ctx, by, vis, schema, rows, undefined, referencedPages(schema, rows, origin));
  const shown = rows.map((r) => mask(vis, ctx.store, schema, r));
  // Pages its text, url and files values name that the writer cannot see read as missing (P7-R72): one lookup, only when a value names one.
  const visible = await referenceVisibility(ctx, by, vis, referencedPages(schema, shown.map((s) => s.row), origin));
  const actx: AgentCtx = { locale: 'en', tz: ctx.computer.tz, now: Date.now(), users: ctx.computer.users, titles, origin, listable: emailsShown(by, people ?? new Set()), visible };
  return shown.map((s, i) => agentRow(db, s, levelOf(vis.rankOfPage(rows[i]!)), schema, null, actx));
}

/** Whom an agent read shows as an email: the listable people, or no one for a caller without `read_user_email` (P7-R51; everyone reads as `{ id, name }`). */
const NO_ONE: ReadonlySet<string> = new Set();
const emailsShown = (by: Caller, listable: ReadonlySet<string>): ReadonlySet<string> => (by.emails === false ? NO_ONE : listable);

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
 * USERS_TTL_MS, the reader's rank on the ACLs of `scope` and their grants in its databases, which of `people` (whose emails cached values read,
 * P4-R67) the reader may list, and the catch-up of the databases linked to `seed`. `finish` takes
 * their results, then reads whatever else the component of `seed` and `more` needs (rows.ts `complete`).
 */
function readBatch(
  ctx: RowsCtx,
  by: Caller,
  seed: string[],
  vis: Visibility,
  opts: { scope?: Scope; people?: Iterable<string> } = {},
): { stmts: D1PreparedStatement[]; finish(res: D1Result[], more?: string[]): Promise<{ ensured: Ensured; comp: Set<string> }> } {
  const { store, d1 } = ctx;
  const needEdges = !store.hasEdges();
  const comp = needEdges ? new Set(seed) : store.component(seed);
  const ens = store.ensureStatements([...comp]);
  const users = Date.now() - ctx.usersAt.at > USERS_TTL_MS;
  const need = vis.missing(opts.scope ?? { acls: [], dbs: [] });
  const asked = need.acls.length > 0 || need.dbs.length > 0;
  const who = vis.missingPeople(opts.people ?? []);
  return {
    stmts: [
      ...(needEdges ? [store.edgesStatement(d1)] : []),
      ...(users ? [d1.prepare(USERS_SQL)] : []),
      ...(asked ? [vis.statement(d1, by, need)] : []),
      ...(who.length ? [vis.peopleStatement(d1, by, who)] : []),
      ...ens.stmts,
    ],
    async finish(res, more = []) {
      let at = 0;
      if (needEdges) store.setEdges((res[at++]?.results ?? []) as { src: string; type: string; dst: string | null }[]);
      if (users) setUsers(ctx, res[at++]);
      if (asked) vis.take(need, res[at++]);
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
  opts: { pre?: D1PreparedStatement[]; scope?: Scope; people?: Iterable<string>; more?: (pre: D1Result[]) => string[] } = {},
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
  const vis = new Visibility(store, by);
  let batch: ReturnType<typeof readBatch> | null = null;
  /** Every row ACL of the cached databases linked to this one (P4-R70: what a conversion into options may reach). */
  const linkedScope = (): Scope => {
    const ids = [...store.component([dbId])];
    return { acls: ids.flatMap((id) => [...(store.get(id)?.rows.values() ?? [])].map((r) => r.acl_id)), dbs: ids };
  };
  return {
    stmts(retyped, options) {
      const db = store.get(dbId);
      const computed = (id: string) => db?.schema.properties.some((p) => p.id === id && (p.type === 'formula' || p.type === 'rollup'));
      if (!db || !retyped.some(computed)) return [];
      const own = scopeOf(store, db.schema, db.rows.values(), undefined, dbId);
      const linked = options ? linkedScope() : { acls: [], dbs: [] };
      batch = readBatch(ctx, by, [dbId], vis, { scope: { acls: [...own.acls, ...linked.acls], dbs: [...own.dbs, ...linked.dbs] }, people: emailsReadOf(store, db.rows.values()) });
      return batch.stmts;
    },
    async values(res, props, rows, own, options) {
      vis.vouch({ kind: 'acl', acl: own.acl, rank: own.rank });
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
      const reachedDbs = [...reached.values()].flatMap((r) => [...r.dbs]);
      const reachedAcls = reachedDbs.flatMap((d) => [...(store.get(d)?.rows.values() ?? [])].map((x) => x.acl_id));
      const pickedScope = scopeOf(store, db.schema, picked, overrides, dbId);
      await vis.load(ctx.d1, by, { acls: [...pickedScope.acls, ...reachedAcls], dbs: [...pickedScope.dbs, ...reachedDbs] }, emailsReadOf(store, picked, overrides));
      for (const [p, r] of reached) {
        const seesAll = [...r.dbs].every((d) => {
          const target = store.get(d);
          return target !== undefined && [...target.rows.values()].every((x) => vis.rankOfPage(x) > 0);
        });
        reach.set(p, { seesAll, emails: r.emails });
      }
      await primeRefs(ctx, by, vis, db.schema, picked, overrides);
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

/**
 * The cursor's offset (shared `encodeCursor`: base64url JSON `{ d: database, o: offset, v: version,
 * g?: group }`, P4-R33, F23); refused when malformed, of another database, negative, or of
 * another group than `group` (a plain cursor for a group, a column's cursor without it).
 */
function decodeCursor(raw: unknown, dbId: string, group: string | undefined): number {
  if (typeof raw !== 'string' || raw.length > MAX_CURSOR_CHARS || !/^[A-Za-z0-9_-]*$/.test(raw)) return stop(refuse(400, 'invalid_cursor'));
  const c = cursorJson(raw);
  if (!isObj(c) || c.d !== dbId || !Number.isSafeInteger(c.o) || (c.o as number) < 0 || !Number.isSafeInteger(c.v)) return stop(refuse(400, 'invalid_cursor'));
  if (c.g !== group) return stop(refuse(400, 'invalid_cursor'));
  return c.o as number;
}

type Common = { tz: string; locale: 'tr' | 'en'; format: 'ids' | 'agent' | 'notion'; origin: string };

/** `notion`: Notion's shapes (Plan 7 Task 3), a query's only (`queryRows`); a row read refuses it. */
function commonOf(raw: Record<string, unknown>, workspaceTz: string, notion = false): Common {
  const tz = raw.tz ?? workspaceTz;
  if (typeof tz !== 'string' || !isZone(tz)) return stop(refuse(400, 'invalid_request'));
  const locale = raw.locale ?? 'tr';
  if (locale !== 'tr' && locale !== 'en') return stop(refuse(400, 'invalid_request'));
  const format = raw.format ?? 'ids';
  if (format !== 'ids' && format !== 'agent' && !(notion && format === 'notion')) return stop(refuse(400, 'invalid_request'));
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
      // Without read_user_email no email names anyone: refused as a missing capability (no email → identity oracle).
      if (!names.emailsAllowed && value.includes('@')) return stop(refuse(403, 'capability_missing', { capability: 'read_user_email' }));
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

/**
 * What an agent's filter values name, looked up in the query's read batch: emails and row addresses
 * → ids. `emailsAllowed` false: a caller without `read_user_email` names no one by email (rereview-2 m12).
 */
type NamedValues = { emails: Map<string, string>; addresses: Map<string, string>; emailsAllowed: boolean };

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
  const emailsAllowed = by.emails !== false;
  const emails = emailsAllowed ? [...new Set(strings.filter((v) => v.includes('@')).map((v) => v.toLowerCase()))] : [];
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
      const out: NamedValues = { emails: new Map(), addresses: new Map(), emailsAllowed };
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

/**
 * The view a query runs (`view_id`): one of the database's views, or with `link` one of that linked
 * block's (`linkViews`, the stored set read with the query). Stored sets are normalized here against
 * the current schema (a Plan 4 view gains Plan 5's defaults; schema ops never prune a link's set, so
 * a property deleted since is pruned on read). An id of no view of that set → invalid_request.
 */
function viewOf(db: DbCache, raw: Record<string, unknown>, linkViews: unknown, types: ReadonlyMap<string, FType>): FullView | null {
  if (raw.view_id === undefined || raw.view_id === null) return null;
  const set = linkViews !== undefined ? linkViews : db.views;
  const found = Array.isArray(set) ? set.find((v) => isObj(v) && v.id === raw.view_id) : undefined;
  const view = found === undefined ? undefined : normalizeStoredViews(db.schema, [found], types)[0];
  return view ?? stop(refuse(400, 'invalid_request'));
}

/**
 * The query to validate: the view's filter, sorts, groups and sub-item scope, each replaced by the
 * input's when it has that key; a calendar's window (`range`) as the input gives it, and `no_date:
 * true` as the view's calendar date property (Plan 5 Task 13; no view or no date property →
 * invalid_range).
 */
function queryOf(db: DbCache, view: FullView | null, raw: Record<string, unknown>, byName: boolean, users: NamedValues): Record<string, unknown> {
  const q: Record<string, unknown> = {};
  if (view) for (const k of QUERY_PARTS) q[k] = view[k];
  for (const k of QUERY_PARTS) if (Object.hasOwn(raw, k)) q[k] = raw[k];
  if (raw.range !== undefined && raw.range !== null) q.range = raw.range;
  if (raw.no_date !== undefined && raw.no_date !== null) {
    const property = view?.calendar.date_property;
    q.no_date = raw.no_date === true && property ? { property } : stop(refuse(400, 'invalid_range'));
  }
  if (byName) {
    if (Object.hasOwn(raw, 'filter')) q.filter = filterByName(db.schema, raw.filter, users);
    if (Object.hasOwn(raw, 'sorts')) q.sorts = sortsByName(db.schema, raw.sorts);
    if (Object.hasOwn(raw, 'group_by')) q.group_by = groupByName(db.schema, raw.group_by);
    if (Object.hasOwn(raw, 'sub_group_by')) q.sub_group_by = groupByName(db.schema, raw.sub_group_by);
  }
  return q;
}

/** The calculations to run: the input's (property id → function, each fitting its property) or the view's. */
function calculationsOf(schema: Schema, raw: Record<string, unknown>, view: FullView | null, types: ReadonlyMap<string, FType>): Record<string, CalcFunction> {
  if (!Object.hasOwn(raw, 'calculations') || raw.calculations === null) return view?.calculations ?? {};
  const c = raw.calculations;
  if (!isObj(c) || Object.keys(c).length > schema.properties.length) return stop(refuse(400, 'invalid_request'));
  const props = new Map(schema.properties.map((p) => [p.id, p]));
  for (const [id, fn] of Object.entries(c)) if (!calcAllowed(props.get(id), fn, types, { column: true })) return stop(refuse(400, 'invalid_request'));
  return c as Record<string, CalcFunction>;
}

/** The view's group settings, while the query groups by the view's own property (another one's keys do not apply). */
function settingsOf(view: FullView | null, q: Query): Pick<QueryOptions, 'group_settings' | 'sub_group_settings'> {
  if (!view) return {};
  return {
    ...(q.group_by && view.group_by?.property === q.group_by.property ? { group_settings: view.group_settings } : {}),
    ...(q.sub_group_by && view.sub_group_by?.property === q.sub_group_by.property ? { sub_group_settings: view.sub_group_settings } : {}),
  };
}

type Paging = {
  size: number;
  offset: number;
  ids: Set<string> | null;
  byName: boolean;
  /** One board column's rows (F23), and at most this many rows of each group. */
  group: string | undefined;
  perGroup: number | undefined;
  maxGroups: number | undefined;
  maxSubGroups: number | undefined;
  /** Each group split by sub-group (a stacked chart, Plan 5 Task 7). */
  cells: boolean;
  search: string | undefined;
  link: string | undefined;
};

/** An optional whole number in 1..max (invalid_request otherwise). */
function count(v: unknown, max: number): number | undefined {
  if (v === undefined || v === null) return undefined;
  return Number.isSafeInteger(v) && (v as number) >= 1 && (v as number) <= max ? (v as number) : stop(refuse(400, 'invalid_request'));
}

/** Validates a query's own fields before anything is read. A calendar window (`range`) may answer up to 500 rows in one call (F4). */
function pagingOf(raw: Record<string, unknown>, dbId: string): Paging {
  const size = raw.page_size ?? MAX_PAGE_SIZE;
  const max = raw.range !== undefined && raw.range !== null ? MAX_RANGE_PAGE_SIZE : MAX_PAGE_SIZE;
  if (!Number.isSafeInteger(size) || (size as number) < 1 || (size as number) > max) return stop(refuse(400, 'invalid_request'));
  if (raw.group !== undefined && raw.group !== null && typeof raw.group !== 'string') return stop(refuse(400, 'invalid_request'));
  const group = typeof raw.group === 'string' ? raw.group : undefined;
  const offset = raw.cursor === undefined || raw.cursor === null ? 0 : decodeCursor(raw.cursor, dbId, group);
  let ids: Set<string> | null = null;
  if (raw.ids !== undefined && raw.ids !== null) {
    if (!Array.isArray(raw.ids) || raw.ids.length > MAX_IDS || raw.ids.some((x) => typeof x !== 'string')) return stop(refuse(400, 'invalid_request'));
    ids = new Set(raw.ids as string[]);
  }
  const byName = raw.by_name ?? false;
  if (typeof byName !== 'boolean') return stop(refuse(400, 'invalid_request'));
  if (raw.view_id !== undefined && raw.view_id !== null && typeof raw.view_id !== 'string') return stop(refuse(400, 'invalid_request'));
  if (raw.week_start !== undefined && raw.week_start !== 'monday' && raw.week_start !== 'sunday') return stop(refuse(400, 'invalid_request'));
  const perGroup = count(raw.per_group, MAX_PER_GROUP);
  if (perGroup !== undefined && group !== undefined) return stop(refuse(400, 'invalid_request'));
  let search: string | undefined;
  if (raw.search !== undefined && raw.search !== null) {
    if (typeof raw.search !== 'string') return stop(refuse(400, 'invalid_request'));
    const t = raw.search.trim();
    if ([...t].length > MAX_SEARCH_CHARS) return stop(refuse(400, 'invalid_search'));
    if (t !== '') search = t;
  }
  const link = raw.link === undefined || raw.link === null ? undefined : typeof raw.link === 'string' && UUID.test(raw.link) ? raw.link : stop(refuse(404, 'page_not_found'));
  const cells = raw.cells ?? false;
  if (typeof cells !== 'boolean') return stop(refuse(400, 'invalid_request'));
  return {
    size: size as number, offset, ids, byName, group, perGroup, search, link, cells,
    // A per-group read is capped like a chart (P5-R84): MAX_GROUPS groups unless it asks fewer, and
    // MAX_PER_GROUP_ROWS entries in all (pagePerGroup). Any other grouped read answers at most
    // DEFAULT_MAX_GROUPS groups and MAX_SUB_GROUPS sub-groups (swimlanes) unless it asks fewer (P5-R85).
    maxGroups: count(raw.max_groups, MAX_GROUPS) ?? (perGroup !== undefined ? MAX_GROUPS : DEFAULT_MAX_GROUPS),
    maxSubGroups: count(raw.max_sub_groups, MAX_SUB_GROUPS) ?? MAX_SUB_GROUPS,
  };
}

/** Person ids a shown row's values name (people, authors, computed people) of `schema`'s person-valued properties. */
function personIdsOf(schema: Schema, rows: Iterable<{ values: Record<string, unknown>; computed: Record<string, Computed>; created_by: string; edited_by: string }>): Set<string> {
  const out = new Set<string>();
  const props = schema.properties.filter((p) => ['people', 'created_by', 'last_edited_by', 'formula', 'rollup'].includes(p.type));
  if (props.length === 0) return out;
  const fromComputed = (c: unknown): void => {
    if (!isObj(c)) return;
    if (c.t === 'person' && typeof c.v === 'string') out.add(c.v);
    else if (c.t === 'list' && Array.isArray(c.v)) c.v.forEach(fromComputed);
  };
  for (const r of rows) {
    for (const p of props) {
      if (p.type === 'people') for (const id of strings(r.values[p.id])) out.add(id);
      else if (p.type === 'created_by') out.add(r.created_by);
      else if (p.type === 'last_edited_by') out.add(r.edited_by);
      else fromComputed(r.computed[p.id]);
    }
  }
  return out;
}

function catching<T>(fn: () => Promise<DbResult<T>>): Promise<DbResult<T>> {
  return fn().catch((e) => {
    if (e instanceof Refused) return e.result;
    throw e;
  });
}

// --- query ---------------------------------------------------------------------------------------


/** What a query matched, as one reader sees it: queryRows pages it, exportRows writes it as CSV. */
type Matched = {
  paging: Paging;
  common: Common;
  db: DbCache;
  vis: Visibility;
  comp: Set<string>;
  q: Query;
  view: FullView | null;
  project: Set<string> | null;
  result: QueryResult;
  shown: Map<string, Shown>;
  titles: Map<string, string>;
  listable: Set<string> | undefined;
  now: number;
};

/**
 * The rows of `dbId` that `input` matches for the reader (see queryRows): read, caught up, masked,
 * then filtered, searched, sorted and grouped by runQuery. Refusals throw (Refused) or come back.
 */
async function matchQuery(ctx: RowsCtx, by: Caller, dbId: string, input: unknown, access: { level: Level }): Promise<DbResult<Matched>> {
  const rank = rankOf(access.level);
  if (!UUID.test(dbId) || rank <= 0) return refuse(404, 'page_not_found');
  if (!isObj(input)) return refuse(400, 'invalid_request');
  const paging = pagingOf(input, dbId);
  const common = commonOf(input, ctx.computer.tz, true);
  const weekStart = (input.week_start ?? 'monday') as WeekStart;
  const { store, computer } = ctx;
  const vis = new Visibility(store, by);
  // A member's or admin's listable set is every active account, which the DO reads with the account
  // names (USERS_TTL_MS): the people the answer names need no lookup (Task 5 review M1). A guest's
  // set follows the grants of the pages they see, so a guest's are asked.
  if (by.role !== 'guest' && ctx.usersAt.active) vis.nameFrom(ctx.usersAt.active);
  // The ACLs of the rows the DO holds ride in the read batch; a row new to the DO may need one more call.
  const before = store.get(dbId);
  const known: Scope = before ? withoutAcl(scopeOf(store, before.schema, before.rows.values(), undefined, dbId), before.page.acl_id) : { acls: [], dbs: [] };
  // So do the people whose emails those rows' values read (P4-R67), and those the rows name (the
  // answer names, by name, the ones the reader may not list, F29), unless the reader is an agent,
  // which reads its whole listable set.
  const agent = common.format === 'agent';
  // The emails are always asked (a disabled account's email hides at once, P4-R67); the people the
  // answer only names, unless the active accounts name them.
  const knownPeople = before && !agent ? [...emailsReadOf(store, before.rows.values()), ...vis.unnamed(personIdsOf(before.schema, before.rows.values()))] : [];
  // An agent's filter values (emails, row addresses) are looked up in the same batch.
  const named = paging.byName ? namedValueStatements(ctx.d1, by, input.filter) : { stmts: [], read: () => ({ emails: new Map(), addresses: new Map(), emailsAllowed: by.emails !== false }) };
  // A linked block's view set (the Worker checked the link belongs to this database and the reader sees its host).
  const linkStmt = paging.link ? [ctx.d1.prepare('SELECT views FROM linked_views WHERE id = ?1 AND database_id = ?2 AND deleted_at IS NULL').bind(paging.link, dbId)] : [];
  // An agent reads emails only of the people it may list (P4-R65): that set rides in the batch too.
  const pre = [...named.stmts, ...linkStmt, ...(agent ? [listableStatement(ctx.d1, by)] : [])];
  const loaded = await load(ctx, by, [dbId], vis, { scope: known, people: knownPeople, pre });
  const { ensured, comp } = loaded;
  const values = named.read(loaded.pre);
  let linkViews: unknown;
  if (paging.link) {
    const l = loaded.pre[named.stmts.length]?.results[0] as { views: string } | undefined;
    if (!l) return refuse(404, 'page_not_found');
    try {
      linkViews = JSON.parse(l.views);
    } catch {
      linkViews = [];
    }
  }
  const listable = agent ? listableOf(ctx, loaded.pre[named.stmts.length + linkStmt.length]) : undefined;
  if (listable) vis.listAll(listable);
  const db = store.get(dbId);
  if (!db) return refuse(400, 'not_a_database');
  // Template content (P6-R68 `under_template`) is read only in its editor: an agent (MCP) and
  // Notion's API (/v1) find no such database, as a missing one (P7-R57).
  if ((agent || common.format === 'notion' || noTemplatesFor(by)) && db.page.under_template) return refuse(404, 'page_not_found');
  await catchUp(ctx, ensured, comp, SYSTEM);
  computer.touchAll(comp);
  vis.vouch({ kind: 'acl', acl: db.page.acl_id, rank });

  const types = computer.formulaTypes(dbId);
  const view = viewOf(db, input, linkViews, types);
  // Notion's filter and sorts (format: 'notion') name properties and options as Notion does (Task 2's model).
  const asked = common.format === 'notion' ? notionQueryOf(db.schema, input.notion, types) : queryOf(db, view, input, paging.byName, values);
  const check = validateQuery(db.schema, asked, types);
  if (!check.ok) return check.params?.property === undefined ? refuse(400, check.code) : refuse(400, check.code, { property: check.params.property });
  const checked = check.query as Query;
  // Notion's listing (P7-R31/F24): no sort means `created_time` (never `position`), and runQuery
  // sorts once in the keyset's order (`flat`: ties by id, no tree order; review m9).
  const notion = common.format === 'notion';
  const q: Query = notion && !(checked.sorts && checked.sorts.length > 0) ? { ...checked, sorts: NO_SORT } : checked;
  const project = projectionOf(db.schema, input.properties, paging.byName);
  const opts: QueryOptions = {
    ...settingsOf(view, q),
    calculations: calculationsOf(db.schema, input, view, types),
    ...(paging.search !== undefined ? { search: paging.search } : {}),
    ...(paging.maxGroups !== undefined ? { max_groups: paging.maxGroups } : {}),
    ...(paging.maxSubGroups !== undefined ? { max_sub_groups: paging.maxSubGroups } : {}),
    ...(paging.cells ? { cells: true } : {}),
    // A table whose sub-items are off shows the top-level rows only: its counts and pages too (review M9).
    // Only a table view draws sub-items (a board, calendar or chart that was a table keeps its rows; re-review M-r3).
    ...(view?.type === 'table' && view.table.sub_items === 'off' && db.schema.sub_items ? { top_level: true } : {}),
    ...(notion ? { flat: true } : {}),
  };

  const now = Date.now();
  // Templates are no rows of a query (F10): not listed, counted, grouped or calculated, by id neither.
  const candidates = [...db.rows.values()].filter((r) => isRow(r) && (!paging.ids || paging.ids.has(r.id)));
  const volatile = computer.volatileProps(dbId);
  const overrides = new Map<string, Override>();
  if (volatile.size > 0) for (const r of candidates) overrides.set(r.id, computer.evaluate(dbId, r, { now, tz: common.tz, only: volatile }));
  const people = agent ? [] : personIdsOf(db.schema, candidates.map((r) => (overrides.has(r.id) ? { ...r, computed: { ...r.computed, ...overrides.get(r.id)!.computed } } : r)));
  await vis.load(ctx.d1, by, scopeOf(store, db.schema, candidates, overrides, dbId), [...emailsReadOf(store, candidates, overrides), ...vis.unnamed(people)]);

  const shown = new Map<string, Shown>();
  const rows: QueryRow[] = [];
  // The pages the rows' computed values read by reference, looked up once (P7-R103; none: no call).
  await primeRefs(ctx, by, vis, db.schema, candidates.filter((r) => vis.rankOfPage(r) > 0), overrides);
  for (const r of candidates) {
    if (vis.rankOfPage(r) <= 0) continue;
    const s = mask(vis, store, db.schema, r, overrides.get(r.id));
    shown.set(r.id, s);
    rows.push(s.row);
  }
  const pagesRead = db.schema.properties.some((p) => p.type === 'relation' || p.type === 'formula' || p.type === 'rollup');
  const titles = pagesRead || common.format === 'agent' ? titlesOf(store, vis, comp) : new Map<string, string>();
  const result = runQuery(db.schema, rows, q, {
    now, tz: common.tz, week_start: weekStart, locale: common.locale, me: by.id, users: computer.users, titles,
  }, opts);
  return ok({ paging, common, db, vis, comp, q, view, project, result, shown, titles, listable, now });
}

/**
 * POST /api/databases/:id/query (Workspace.query): the rows of `dbId` the reader can see,
 * filtered, searched, sorted and grouped (the view's settings under the input's own; with `link`,
 * the view comes from that linked block's set), a page of them from the cursor's offset, or with
 * `per_group` the first rows of every group, or with `group` one group's next rows (F23).
 * `access.level`: the reader's level on the database, from the Worker's access check (which also
 * checked the link, F24). Answers `{ version, total, rows, titles, calculations, people, groups?,
 * sub_groups?, groups_truncated?, groups_total?, sub_groups_truncated?, sub_groups_total?, next_cursor }`;
 * a `per_group` read answers at most MAX_GROUPS groups and MAX_PER_GROUP_ROWS rows (P5-R84), any
 * other at most DEFAULT_MAX_GROUPS groups; sub-groups at most MAX_SUB_GROUPS (P5-R85); the calculations run over
 * every kept row and per group, all on the reader's masked rows (F5).
 */
export function queryRows(ctx: RowsCtx, by: Caller, dbId: string, input: unknown, access: { level: Level }): Promise<DbResult<string>> {
  return catching(async () => {
    const m = await matchQuery(ctx, by, dbId, input, access);
    if (!m.ok) return m;
    if (m.value.common.format === 'notion') return notionList(ctx, by, m.value, input as Record<string, unknown>);
    const { paging, common, db, vis, comp, q, project, result, shown, titles, listable, now } = m.value;
    const { store, computer } = ctx;
    // `total` counts every match: a cap on groups cuts what is listed (and paged), not the count (re-review server N1).
    const listed = result.entries.length;
    const total = result.entries_total ?? listed;
    // The page: every group's first rows, one group's rows from the cursor, or the rows from the cursor.
    let page: QueryEntry[];
    let groupList = result.groups;
    let next: string | null;
    if (paging.perGroup !== undefined && result.groups) {
      const p = pagePerGroup(result, paging.perGroup, (key, offset) => encodeCursor(dbId, offset, db.version, key));
      page = p.entries;
      groupList = p.groups;
      next = null;
    } else {
      // An ids read answers every entry of the rows it names (up to MAX_IDS rows) in one call (F4):
      // a row in two groups is two entries (P5-R63, Task 5 review I2).
      const size = paging.ids ? Math.max(paging.size, result.entries.length) : paging.size;
      const slice = paging.group !== undefined ? groupSlice(result, paging.group, paging.offset, size) : { entries: result.entries.slice(paging.offset, paging.offset + size), more: paging.offset + size < listed };
      page = slice.entries;
      next = slice.more ? encodeCursor(dbId, paging.offset + size, db.version, paging.group) : null;
    }
    // An agent's page: pages its returned values name that it cannot see read as missing (P7-R72),
    // one lookup for the whole answer, only when a returned value names one.
    const agentVisible =
      common.format === 'agent' ? await referenceVisibility(ctx, by, vis, referencedPages(db.schema, page.map((e: QueryEntry) => shown.get(e.row.id)!.row), common.origin, project)) : undefined;
    // The API's page masks rich text as an agent's does (P7-R92 F5): one lookup, only when a returned text names a page.
    const textMask =
      common.format === 'ids' && !ctx.raw ? await textMaskOf(ctx, by, vis, db.schema, page.map((e: QueryEntry) => shown.get(e.row.id)!.row), ctx.origin ?? common.origin, common.locale, project) : undefined;
    const actx: AgentCtx = {
      locale: common.locale, tz: common.tz, now, users: computer.users, titles, origin: common.origin,
      ...(listable ? { listable: emailsShown(by, listable) } : {}), ...(agentVisible ? { visible: agentVisible } : {}),
    };
    // Group keys as an agent reads values (option names, emails, page links), else the engine's.
    let typeEnv: TypeEnv | null = null;
    const kindOf = (prop: PropertyDef | undefined): KeyKind => {
      if (!prop) return 'plain';
      if (prop.type === 'people' || prop.type === 'created_by' || prop.type === 'last_edited_by') return 'person';
      if (prop.type === 'relation') return 'page';
      if (prop.type !== 'formula' && prop.type !== 'rollup') return 'plain';
      // The result type, from the schemas the DO holds (built only when a computed property is grouped).
      typeEnv ??= createTypeEnv(dbId, new Map([...comp].flatMap((id) => (store.get(id) ? [[id, store.get(id)!.schema] as const] : []))));
      return kindOfResult(typeEnv.propType(dbId, prop));
    };
    const keyOf = (g: Query['group_by']) => {
      const prop = g ? db.schema.properties.find((p) => p.id === g.property) : undefined;
      if (common.format !== 'agent') return (key: string) => ({ key, value: undefined as unknown });
      const kind = kindOf(prop);
      return (key: string, value?: unknown) => agentGroupKey(prop, kind, key, value, actx);
    };
    const groupKey = keyOf(q.group_by);
    const subKey = keyOf(q.sub_group_by);
    // A cell's key is a sub-group's (its value with it: an agent reads the sub-group's form).
    const subValues = new Map((result.sub_groups ?? []).map((g) => [g.key, g.value]));
    const groupsOut = (list: Group[] | undefined, k: typeof groupKey) =>
      list &&
      (common.format === 'agent'
        ? list.map(({ key, value, cells, ...rest }) => ({
            ...k(key, value),
            ...rest,
            ...(cells ? { cells: cells.map(({ key: c, ...more }) => ({ key: subKey(c, subValues.get(c)).key, ...more })) } : {}),
          }))
        : list);
    const out = page.map((e: QueryEntry) => {
      const s = shown.get(e.row.id)!;
      const level = levelOf(vis.rankOfPage(s.row));
      const row: Record<string, unknown> = common.format === 'agent' ? agentRow(db, s, level, db.schema, project, actx) : idsRow(db, s, level, db.schema, project, textMask);
      if (e.group !== undefined) row.group = groupKey(e.group).key;
      if (e.sub_group !== undefined) row.sub_group = subKey(e.sub_group).key;
      if (e.context) row.context = true;
      return row;
    });
    const groups = groupsOut(groupList, groupKey);
    const subGroups = groupsOut(result.sub_groups, subKey);
    // An agent is told in words that groups were cut (P5-R85), beside the flags.
    const cut = [
      ...(result.groups_truncated ? [`Only the first ${result.groups!.length} of ${result.groups_total} groups are listed.`] : []),
      ...(result.sub_groups_truncated ? [`Only the first ${result.sub_groups!.length} of ${result.sub_groups_total} sub-groups are listed.`] : []),
    ];
    const note = common.format === 'agent' && cut.length ? { note: `${cut.join(' ')} Their rows are left out; filter the query to reach the others.` } : {};
    return ok(
      JSON.stringify({
        version: db.version, total, rows: out,
        // A cap cut the listing: the entries listed, which the pages page over (round 4 M1).
        ...(result.entries_total !== undefined ? { entries_listed: listed } : {}),
        // The related pages' titles (API shape): rows of databases the reader cannot open included.
        ...(common.format === 'ids'
          ? {
              titles: { ...relatedTitles(db.schema, out as { values: Record<string, unknown> }[], titles), ...groupTitles(db.schema, result, q, kindOf, titles) },
              calculations: result.calculations ?? {},
              people: unlistedNames(db.schema, page, result, q, kindOf, vis, computer.users),
            }
          : {}),
        ...(groups ? { groups } : {}),
        ...(subGroups ? { sub_groups: subGroups } : {}),
        ...(result.groups_truncated ? { groups_truncated: true, groups_total: result.groups_total } : {}),
        ...(result.sub_groups_truncated ? { sub_groups_truncated: true, sub_groups_total: result.sub_groups_total } : {}),
        ...note,
        next_cursor: next,
      }),
    );
  });
}

// --- export --------------------------------------------------------------------------------------

/** Rows one CSV export call answers (POST /api/databases/:id/export, Plan 6 Task 9). */
export const EXPORT_ROWS = 1000;

/** What an export call answers (as JSON text): the header on the first call only. */
export type ExportCsvAnswer = {
  header: string[] | null;
  csv: string;
  /** The rows written; `has_body`: their body holds something, `has_pages`: a live page the reader can see is under them. */
  rows: { id: string; title: string; has_body: boolean; has_pages: boolean }[];
  next_cursor: string | null;
  /** Rows changed since the cursor was made: this answer starts the database again (header included). */
  restarted?: true;
};

/**
 * POST /api/databases/:id/export (Workspace.exportCsv): the rows of `dbId` as CSV lines, 1,000 per
 * call from `cursor`, on the same masked rows a query reads (F9): a row the reader cannot see is not
 * there; a related row they cannot see is left out of the titles (its hidden count too), a
 * `restricted` value is empty, and a view filter's id they may not know matches nothing (the rows
 * are masked first, P5-R12). With `view`: its filter, sorts and shown properties in its order (no
 * groups: each row once; with `link`, a view of that linked block's set, which the Worker checked);
 * without: every row in schema order. Templates are left out (F10). Values
 * are `displayText` in `locale` and `tz`, except people (names, never emails: P4-R65) and files
 * (`name (url)`, `origin` before a file address of this workspace). `rows` names the rows written,
 * with whether each has a body (for "Satır içeriklerini dahil et").
 */
export function exportRows(ctx: RowsCtx, by: Caller, dbId: string, input: unknown, access: { level: Level }): Promise<DbResult<string>> {
  return catching(async () => {
    if (!isObj(input)) return refuse(400, 'invalid_request');
    const view = input.view ?? null;
    const cursor = input.cursor ?? null;
    const origin = input.origin ?? '';
    const staleOk = input.stale_ok ?? false;
    if ((view !== null && typeof view !== 'string') || typeof origin !== 'string' || origin.length > 200 || typeof staleOk !== 'boolean') return refuse(400, 'invalid_request');
    let offset = cursor === null ? 0 : decodeCursor(cursor, dbId, undefined);
    const m = await matchQuery(ctx, by, dbId, { view_id: view, link: input.link ?? null, group_by: null, sub_group_by: null, calculations: {}, tz: input.tz, locale: input.locale }, access);
    if (!m.ok) return m;
    const { db, result, shown, titles, common, now } = m.value;
    // Rows written since the cursor was made may repeat or be skipped: the export starts this
    // database again (`restarted`), unless the caller accepts that (`stale_ok`, after a few restarts; review M7).
    const restarted = cursor !== null && !staleOk && (cursorJson(cursor as string) as { v?: unknown }).v !== db.version;
    if (restarted) offset = 0;
    // Rows a sub-item view shows only for context did not match its filter; templates are none (F10).
    const matched = exportable(result.entries.filter((e) => !e.context).map((e) => shown.get(e.row.id)!.row));
    const page = matched.slice(offset, offset + EXPORT_ROWS);
    const props = shownProperties(db.schema.properties, m.value.view);
    // Page mentions in text cells say only "Erişilemeyen sayfa" for a page the reader cannot see (F1; review M9).
    const mentioned = [...new Set(page.flatMap((r) => props.flatMap((p) => (p.type === 'rich_text' ? pageMentions(r.values[p.id]) : []))))];
    const ids = page.map((r) => r.id);
    const [flags, seen] = ids.length
      ? await ctx.d1.batch<Record<string, unknown>>([
          ctx.d1.prepare(rowFlagsSql(by.role)).bind(JSON.stringify(ids), by.id),
          // As the Markdown export's /visible (P6-R78): a guest's export names only pages they have full access to.
          ...(mentioned.length ? [ctx.d1.prepare(visibleSql(by.role)).bind(JSON.stringify(mentioned), by.id, null)] : []),
        ])
      : [];
    const flagOf = new Map(((flags?.results ?? []) as { id: string; has_body: number; has_pages: number }[]).map((r) => [r.id, r]));
    const visibleMentions = new Set<string>(seen ? (JSON.parse((seen.results[0] as { j: string }).j) as { visible: string[] }).visible : []);
    const inaccessible = INACCESSIBLE[common.locale];
    // People by name only: the users map without emails (displayText falls back to an email).
    const users = new Map([...ctx.computer.users].map(([id, u]) => [id, { name: u.name, email: '' }] as const));
    const dctx = { locale: common.locale, tz: common.tz, now, users, titles };
    const cell = (p: PropertyDef, r: CachedRow): string => {
      if (p.type === 'rich_text') return richText(r.values[p.id], (id) => visibleMentions.has(id), inaccessible);
      if (p.type !== 'files') return displayText(p, rawValue(p, r), dctx);
      const files = Array.isArray(r.values[p.id]) ? (r.values[p.id] as unknown[]) : [];
      return files
        .flatMap((f) => {
          if (!isObj(f) || typeof f.url !== 'string') return [];
          const url = f.url.startsWith('/api/files/') ? origin + f.url : f.url;
          return [`${typeof f.name === 'string' && f.name ? f.name : url} (${url})`];
        })
        .join(', ');
    };
    const csv = toCsv(page.map((r) => props.map((p) => cell(p, r as CachedRow))));
    const answer: ExportCsvAnswer = {
      header: offset === 0 ? props.map((p) => p.name) : null,
      csv,
      rows: page.map((r) => ({ id: r.id, title: r.title, has_body: flagOf.get(r.id)?.has_body === 1, has_pages: flagOf.get(r.id)?.has_pages === 1 })),
      next_cursor: offset + EXPORT_ROWS < matched.length ? encodeCursor(dbId, offset + EXPORT_ROWS, db.version) : null,
      ...(restarted ? { restarted: true as const } : {}),
    };
    return ok(JSON.stringify(answer));
  });
}

/**
 * The titles of the pages a query's group and sub-group keys name (a relation, or a formula or
 * rollup with a page result): a chart's or a board's labels, whatever rows the page holds. A page
 * the reader cannot see never makes a group (group.ts), so every key here is one they may read.
 */
function groupTitles(
  schema: Schema,
  result: QueryResult,
  q: Query,
  kindOf: (p: PropertyDef | undefined) => 'person' | 'page' | 'plain',
  titles: ReadonlyMap<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [g, list] of [[q.group_by, result.groups], [q.sub_group_by, result.sub_groups]] as const) {
    if (!g || !list || kindOf(schema.properties.find((p) => p.id === g.property)) !== 'page') continue;
    for (const x of list) {
      const t = titles.get(x.key);
      if (t !== undefined) out[x.key] = t;
    }
  }
  return out;
}

/** Names of the people `rows` name that the reader may not list (a row read's `people`, F29, P4-R65). */
function namesOf(schema: Schema, rows: CachedRow[], vis: Visibility, users: ReadonlyMap<string, { name: string }>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const id of personIdsOf(schema, rows)) {
    const u = users.get(id);
    if (u && !vis.listable(id)) out[id] = u.name;
  }
  return out;
}

/**
 * Names of the people a query's answer names that the reader may not list (F29, P4-R65): person
 * group keys (people, author and person-valued computed groupings) and the person values of the
 * rows on the page. Names only, never emails; an account the DO does not know is left out.
 */
function unlistedNames(
  schema: Schema,
  page: QueryEntry[],
  result: QueryResult,
  q: Query,
  kindOf: (p: PropertyDef | undefined) => 'person' | 'page' | 'plain',
  vis: Visibility,
  users: ReadonlyMap<string, { name: string }>,
): Record<string, string> {
  const ids = personIdsOf(schema, page.map((e) => e.row));
  for (const [g, list] of [[q.group_by, result.groups], [q.sub_group_by, result.sub_groups]] as const) {
    if (!g || !list || kindOf(schema.properties.find((p) => p.id === g.property)) !== 'person') continue;
    for (const x of list) if (x.key !== '') ids.add(x.key);
  }
  const out: Record<string, string> = {};
  for (const id of ids) {
    const u = users.get(id);
    if (u && !vis.listable(id)) out[id] = u.name;
  }
  return out;
}

// --- row reads -----------------------------------------------------------------------------------

/** A row a read picked: its database, the cached or D1 row, and its values evaluated now (volatile, or outside the cache). */
type Picked = { db: DbCache; row: CachedRow; override?: Override };
/** A page that is no row, as pickRows reads it (`plain`). */
type PlainPage = PageRowOut & { parent_id: string | null; kind: string; under_template: number };

/**
 * The rows of `wanted` (ids already checked as UUIDs) the reader can see, read as readRows reads them
 * (see there): the cache's live rows, else D1's (in the trash, or read since) with their computed
 * values evaluated now; templates only for `one` outside an agent's read (F10); with `db`, only that
 * database's rows. None visible → 404 page_not_found, or 400 not_a_row for a page the reader sees
 * that is no row (with `one`). The reader's `Visibility` comes back knowing every rank and person
 * the rows' values depend on.
 */
async function pickRows(
  ctx: RowsCtx,
  by: Caller,
  wanted: string[],
  opts: { tz: string; agent: boolean; one: boolean; db?: string; plain?: boolean },
): Promise<DbResult<{ vis: Visibility; comp: Set<string>; visible: Picked[]; listable: Set<string> | undefined; now: number; plain?: PlainPage }>> {
  const { store, computer, d1 } = ctx;
  const vis = new Visibility(store, by);
  // `db` (rows/read, F19): rows of other databases are never loaded, read or computed (review I1).
  const ours = (dbId: string | null | undefined) => opts.db === undefined || dbId === opts.db;
  const cached = wanted.flatMap((id) => store.findRow(id) ?? []).filter((c) => ours(c.db.id));
  // Every wanted page by id (one row each): a row the cache holds may be trashed by now, and the
  // catch-up then drops it from the cache.
  const agent = opts.agent;
  const pre = [
    d1.prepare(`SELECT ${ROW_COLUMNS}, parent_id, kind, under_template FROM pages WHERE id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(wanted)),
    // An agent reads emails only of the people it may list (P4-R65).
    ...(agent ? [listableStatement(d1, by)] : []),
  ];
  let listable: Set<string> | undefined;
  const knownScope = mergeScopes(cached.map(({ db, row }) => scopeOf(store, db.schema, [row], undefined, db.id)));
  const knownPeople = agent ? [] : emailsReadOf(store, cached.map((c) => c.row));
  let found: (PageRowOut & { parent_id: string | null; kind: string; under_template: number })[] = [];
  const { ensured, comp } = await load(ctx, by, [...new Set(cached.map((c) => c.db.id))], vis, {
    pre, scope: knownScope, people: knownPeople,
    more: (res) => {
      found = (res[0]?.results ?? []) as typeof found;
      if (agent) listable = listableOf(ctx, res[1]);
      return found.filter((r) => r.kind === 'row' && r.parent_id && ours(r.parent_id)).map((r) => r.parent_id!);
    },
  });
  if (listable) vis.listAll(listable);
  await catchUp(ctx, ensured, comp, SYSTEM);
  computer.touchAll(comp);

  // Each wanted row: the cache's (live), else D1's (in the trash, or read since).
  const now = Date.now();
  const picked: Picked[] = [];
  let notRow = false;
  // A template (F10) is read only as its own page (`one`, its editor) and never by an agent: a list
  // of rows (rows/read, a peek's neighbours) or an agent's fetch finds none, as an unknown id. Nor
  // does an agent find the rows of a database under a template (P6-R68, P7-R57).
  // A token caller (P7-R88) or an agent's read: template content is a missing page.
  const noTemplates = agent || noTemplatesFor(by);
  const templateShown = opts.one && !noTemplates;
  for (const id of wanted) {
    const f = store.findRow(id);
    if (f && !ours(f.db.id)) continue;
    if (f && f.row.template && !templateShown) continue;
    if (f && noTemplates && f.db.page.under_template) continue;
    if (f) {
      const vol = computer.volatileProps(f.db.id);
      picked.push({ db: f.db, row: f.row, ...(vol.size ? { override: computer.evaluate(f.db.id, f.row, { now, tz: opts.tz, only: vol }) } : {}) });
      continue;
    }
    const r = found.find((x) => x.id === id);
    const db = r?.parent_id ? store.get(r.parent_id) : undefined;
    if (r && r.kind !== 'row') notRow = true;
    if (!r || r.kind !== 'row' || !db || !ours(db.id) || (r.template && !templateShown) || (noTemplates && (r.under_template || db.page.under_template))) continue;
    const row = rowOf(r, db.schema);
    picked.push({ db, row, override: computer.evaluate(db.id, row, { now, tz: opts.tz }) });
  }
  const acls = new Set<string>();
  const dbs = new Set<string>();
  const people = new Set<string>();
  // A member's or admin's listable set is the active accounts the DO holds; a guest's people are
  // asked, so the answer can name the ones they may not list (F29, as a query does; Plan 8).
  if (by.role !== 'guest' && ctx.usersAt.active) vis.nameFrom(ctx.usersAt.active);
  for (const p of picked) {
    for (const id of emailsReadOf(store, [p.row], p.override ? new Map([[p.row.id, p.override]]) : undefined)) people.add(id);
    if (!agent) for (const id of vis.unnamed(personIdsOf(p.db.schema, [p.row]))) people.add(id);
    acls.add(p.db.page.acl_id);
    for (const t of targetsOf(p.db.schema)) {
      const acl = store.get(t)?.page.acl_id;
      if (acl) acls.add(acl);
    }
    const own = scopeOf(store, p.db.schema, [p.row], p.override ? new Map([[p.row.id, p.override]]) : undefined, p.db.id);
    for (const a of own.acls) acls.add(a);
    for (const d of own.dbs) dbs.add(d);
  }
  await vis.load(d1, by, { acls: [...acls], dbs: [...dbs] }, people);
  const visible = picked.filter((p) => vis.rankOfPage(p.row) > 0);
  if (visible.length === 0) {
    // A page the reader can see that is not a row: say so (an invisible one stays not found).
    if (notRow && opts.one) {
      const page = found.find((x) => x.kind !== 'row');
      // Template content is no page at all for an agent (P7-R68): not found, as a missing one.
      if (page && !(noTemplates && (page.template || page.under_template))) {
        await vis.load(d1, by, { acls: [page.acl_id], dbs: [] });
        if (vis.rankOfPage(page) > 0) {
          // `plain` (property items, review m7): a plain page is answered by its title.
          if (opts.plain && page.kind === 'page') return ok({ vis, comp, visible: [], listable, now, plain: page });
          return refuse(400, 'not_a_row');
        }
      }
    }
    return refuse(404, 'page_not_found');
  }
  return ok({ vis, comp, visible, listable, now });
}

/**
 * Workspace.rows: rows by id with their values as the reader sees them; the DO checks the reader's
 * access itself (`myAclsSql` on each row's ACL). Rows outside the cache (in the trash) are read
 * from D1 and their computed values evaluated now. Every row must belong to one database (the
 * first one found, or `db` when given); others are left out. With `one`: `{ database: { id, title,
 * schema, layout }, row }` and 404 when the row is not visible, else `{ database: { id, title,
 * schema, layout }, rows }`; `title` is null for a reader who sees the row but not the database.
 * `layout`: the row page layout (Plan 5 Task 9, F18), the same for every reader of a row;
 * `relation_targets` (`seenTargets`): the hidden databases of relations holding rows they see.
 */
export function readRows(
  ctx: RowsCtx,
  by: Caller,
  ids: unknown,
  opts: { tz?: unknown; locale?: unknown; format?: unknown; origin?: unknown; one?: boolean; db?: string },
): Promise<DbResult<string>> {
  return catching(async () => {
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_READ_IDS || ids.some((x) => typeof x !== 'string')) return refuse(400, 'invalid_request');
    const common = commonOf({ tz: opts.tz ?? undefined, locale: opts.locale ?? undefined, format: opts.format ?? undefined, origin: opts.origin ?? undefined }, ctx.computer.tz);
    const { store, computer } = ctx;
    const wanted = [...new Set(ids as string[])].filter((id) => UUID.test(id));
    if (wanted.length === 0) return refuse(404, 'page_not_found');
    const loaded = await pickRows(ctx, by, wanted, { tz: common.tz, agent: common.format === 'agent', one: opts.one === true, ...(opts.db !== undefined ? { db: opts.db } : {}) });
    if (!loaded.ok) return loaded;
    const { vis, comp, visible, listable, now } = loaded.value;
    const first = visible[0]!;
    const db = first.db;
    const titles = titlesOf(store, vis, comp);
    const own = visible.filter((p) => p.db.id === db.id);
    // One lookup for the pages the rows' values and computed values name (P7-R103).
    const cellRefs =
      common.format === 'agent'
        ? referencedPages(db.schema, own.map((p) => p.row), common.origin)
        : ctx.raw
          ? []
          : referencedPages(db.schema, own.map((p) => p.row), ctx.origin ?? common.origin, richTextKeep(db.schema, null), (ctx.origin ?? common.origin) === '');
    await primeRefs(ctx, by, vis, db.schema, own.map((p) => p.row), new Map(own.flatMap((p) => (p.override ? [[p.row.id, p.override] as const] : []))), cellRefs);
    const picked = own.map((p) => ({ p, s: mask(vis, store, db.schema, p.row, p.override) }));
    // An agent's rows: pages their values name that it cannot see read as missing (P7-R72), one lookup only when one is named.
    const agentVisible = common.format === 'agent' ? await referenceVisibility(ctx, by, vis, referencedPages(db.schema, picked.map((x) => x.s.row), common.origin)) : undefined;
    const textMask = common.format === 'ids' && !ctx.raw ? await textMaskOf(ctx, by, vis, db.schema, picked.map((x) => x.s.row), ctx.origin ?? common.origin, common.locale) : undefined;
    const actx: AgentCtx = {
      locale: common.locale, tz: common.tz, now, users: computer.users, titles, origin: common.origin,
      ...(listable ? { listable: emailsShown(by, listable) } : {}), ...(agentVisible ? { visible: agentVisible } : {}),
    };
    const out = picked.map(({ p, s }) => {
      const level = levelOf(vis.rankOfPage(p.row));
      return common.format === 'agent' ? agentRow(db, s, level, db.schema, null, actx) : idsRow(db, s, level, db.schema, null, textMask);
    });
    // A row shared on its own: its properties need the schema, but the database's name stays with the database.
    const schema = schemaFor(store, vis, db.schema);
    const database = { id: db.id, title: vis.rankOfPage({ id: db.id, acl_id: db.page.acl_id }) > 0 ? db.page.title : null, schema, layout: db.layout };
    const shown = out as { values: Record<string, unknown> }[];
    const targets = common.format === 'ids' ? seenTargets(store, db.schema, schema, shown) : null;
    // `people`: names of the people the rows name whom the reader may not list (placeholders of the
    // Notion import, people who left), as a query's answer has them.
    const related =
      common.format === 'ids'
        ? { titles: relatedTitles(db.schema, shown, titles), people: namesOf(db.schema, picked.map((x) => x.s.row), vis, computer.users), ...(targets ? { relation_targets: targets } : {}) }
        : {};
    return ok(JSON.stringify(opts.one ? { database, row: out[0], ...related } : { database, rows: out, ...related }));
  });
}

// --- Notion's shapes (Plan 7 Task 3) -----------------------------------------------------------------

/** A keyset cursor's text: the sort keys of a page's last row (text keys may be long). */
const MAX_KEYSET_CHARS = 100_000;
/** Items GET /v1/pages/:id/properties/:propId answers per call (Notion's 25 by default, at most 100). */
export const PROPERTY_ITEMS_PAGE = 25;
const MAX_PROPERTY_ITEMS_PAGE = 100;
const NO_SORT: Sort[] = [{ timestamp: 'created_time', direction: 'ascending' }];

/** base64url JSON (UTF-8), as shared `encodeCursor` writes a web cursor. */
function base64urlJson(v: unknown): string {
  let bin = '';
  for (const b of new TextEncoder().encode(JSON.stringify(v))) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** A sort key as `sortKeysOf` makes it (a cursor's `k` items come from outside). */
function isSortKey(k: unknown): k is SortKey {
  if (k === null) return true;
  if (!isObj(k) || !Number.isFinite(k.r)) return false;
  if (k.n !== undefined && !Number.isFinite(k.n)) return false;
  if (k.s !== undefined && typeof k.s !== 'string') return false;
  return k.a === undefined || (Array.isArray(k.a) && k.a.every((x) => Number.isFinite(x)));
}

/**
 * A keyset cursor (P7-R31/F24, `format: 'notion'` only): base64url JSON `{ d: database, k: the sort
 * keys of the page's last row, id }`. The next page starts strictly after (k, id) in the query's
 * order, so rows created, edited or trashed between pages never push a live row past the walk (a
 * row whose keys moved may come twice). Malformed, of another database, of another number of sorts,
 * or a web offset cursor (P4-R33) → 400 invalid_cursor.
 */
function decodeKeyset(raw: unknown, dbId: string, sorts: number): { k: SortKey[]; id: string } {
  if (typeof raw !== 'string' || raw.length > MAX_KEYSET_CHARS || !/^[A-Za-z0-9_-]+$/.test(raw)) return stop(refuse(400, 'invalid_cursor'));
  const c = cursorJson(raw);
  if (!isObj(c) || c.d !== dbId || !Array.isArray(c.k) || c.k.length !== sorts || !c.k.every(isSortKey) || typeof c.id !== 'string' || !UUID.test(c.id)) {
    return stop(refuse(400, 'invalid_cursor'));
  }
  return { k: c.k as SortKey[], id: c.id };
}

/** Notion's filter and sorts (`input.notion`) as the query model's, against the schema (Task 2). */
function notionQueryOf(schema: Schema, raw: unknown, types: ReadonlyMap<string, FType>): Record<string, unknown> {
  const n = isObj(raw) ? raw : {};
  const out: Record<string, unknown> = {};
  if (n.filter !== undefined && n.filter !== null) {
    const f = fromNotionFilter(schema, n.filter, { formulaTypes: types });
    if (!f.ok) return stop(f.params?.property !== undefined ? refuse(400, f.code, { property: f.params.property }) : refuse(400, f.code));
    out.filter = f.filter;
  }
  if (n.sorts !== undefined && n.sorts !== null) {
    const r = fromNotionSorts(schema, n.sorts);
    if (!r.ok) return stop(refuse(400, r.code));
    out.sorts = r.sorts;
  }
  return out;
}

/** A shown row as Task 2's model takes it (P7-R15/F8): the cached row, masked for its reader. */
export function notionRowOf(shown: { row: CachedRow; hidden: Map<string, number> | null }, trashedAt: number | null = null): NotionRowInput {
  const r = shown.row;
  return {
    id: r.id, title: r.title ? [{ type: 'text', text: r.title, styles: {} }] : [], icon: r.icon, cover: r.cover ?? null,
    created_at: r.created_at, created_by: r.created_by, edited_at: r.edited_at, edited_by: r.edited_by, trashed_at: trashedAt,
    locked: r.locked === 1, unique_num: r.unique_num, values: r.values, computed: r.computed,
    ...(shown.hidden ? { hidden: Object.fromEntries(shown.hidden) } : {}),
  };
}

/** A row page's columns for its page object: its database is its parent. */
function rowMetaOf(db: DbCache, r: CachedRow, trashedAt: number | null = null): PageMeta {
  return {
    id: r.id, parent_kind: 'database', parent_id: db.id, space_kind: db.page.space_kind, db_id: db.id, icon: r.icon, cover: r.cover ?? null,
    locked: r.locked === 1, trashed_at: trashedAt, created_at: r.created_at, created_by: r.created_by, edited_at: r.edited_at, edited_by: r.edited_by, title: r.title,
  };
}

/**
 * The pages and rows the shown values of `schema` name by reference: page mentions and own-origin
 * links in text, url and files values. `keep`: only these properties' (the ones the answer shows;
 * P7-R58: a title-only query looks up nothing, the row title being plain text).
 */
function referencedPages(schema: Schema, rows: Iterable<CachedRow>, origin: string, keep: ReadonlySet<string> | null = null, anyHost = false): Set<string> {
  const out = new Set<string>();
  const add = (href: unknown) => {
    if (typeof href === 'string' && href !== '') for (const id of refsOfHref(href, anyHost ? linkOrigin(href, '') : origin)) out.add(id);
  };
  const props = keep === null ? schema.properties : schema.properties.filter((p) => keep.has(p.id));
  if (props.every((p) => p.type !== 'rich_text' && p.type !== 'url' && p.type !== 'files')) return out;
  for (const r of rows) {
    for (const p of props) {
      const v = r.values[p.id];
      if (p.type === 'rich_text' && Array.isArray(v)) {
        for (const i of v as InlineContent[]) {
          if (!isObj(i)) continue;
          if (i.type === 'mention' && isObj(i.props) && i.props.kind === 'page' && typeof i.props.id === 'string') out.add(i.props.id);
          else if (i.type === 'link') add((i as { href?: unknown }).href);
        }
      } else if (p.type === 'url') add(v);
      else if (p.type === 'files' && Array.isArray(v)) for (const f of v) if (isObj(f)) add(f.url);
    }
  }
  return out;
}

/** A stored file path of this workspace (`/api/files/<page>/<file>`): what a Notion file object signs. */
const FILE_PATH = /^\/api\/files\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/;

/**
 * The file paths a Notion-shaped answer of `rows` shows (P7-R76): files values of the properties
 * `keep` names (all when null) and, with `images`, the rows' `file:` icons and covers.
 */
function filePathsOf(schema: Schema, rows: Iterable<CachedRow>, keep: ReadonlySet<string> | null, images: boolean): string[] {
  const out = new Set<string>();
  const files = schema.properties.filter((p) => p.type === 'files' && (keep === null || keep.has(p.id)));
  for (const r of rows) {
    for (const p of files) {
      const v = r.values[p.id];
      if (Array.isArray(v)) for (const f of v) if (isObj(f) && typeof f.url === 'string' && FILE_PATH.test(f.url)) out.add(f.url);
    }
    if (images) for (const v of [r.icon, r.cover]) if (typeof v === 'string' && v.startsWith('file:')) out.add(`/api/files/${v.slice(5)}`);
  }
  return [...out];
}

/**
 * The NotionCtx `signedFile` of an answer naming file `paths` (Task 3/4 + Task 7, P7-R76): signed in
 * one pass by the DO's signer; none when no file is named. A production host without
 * FILE_URL_SECRET gives no file address (P7-R89): each file object is null with its error, the
 * answer still comes (P7-R113).
 */
async function fileSignerOf(ctx: RowsCtx, origin: string, paths: string[]): Promise<DbResult<Pick<NotionCtx, 'signedFile'>>> {
  if (paths.length === 0 || !ctx.signFiles) return ok({});
  const signed = await ctx.signFiles(origin, paths);
  if (!signed) return ok({ signedFile: unavailableSigner() });
  return ok({ signedFile: (path: string) => signed.get(path) });
}

/**
 * What a Notion-shaped answer knows of its reader (Task 2's NotionCtx): the DO's visibility for rows
 * and databases, and for any other page a value names by reference (`refs`) one D1 lookup of the
 * ones it does not know (VISIBLE_SQL; none when no value names one). People are named only when the
 * reader may list them (P4-R65); formulas whose result is `restricted` read as null of their type.
 */
/**
 * Whether the reader sees a page a returned value names by reference (`refs`): the DO's visibility
 * for rows and databases, and for any other page one D1 lookup (VISIBLE_SQL; for an agent without
 * template content, P7-R68) of the ones it does not know: none when `refs` holds none. Hidden,
 * template and missing pages all answer false (P7-R72).
 */
async function referenceVisibility(ctx: RowsCtx, by: Caller, vis: Visibility, refs: ReadonlySet<string>): Promise<(id: string) => boolean> {
  const { store } = ctx;
  const dbSeen = (id: string) => {
    const d = store.get(id);
    return d !== undefined && vis.rankOfPage({ id: d.id, acl_id: d.page.acl_id }) > 0 && !vis.templateHidden(d);
  };
  const ask = [...refs].filter((id) => UUID.test(id) && !vis.visible(id) && !vis.hidden(id) && !store.get(id) && !vis.refKnown(id));
  if (ask.length > 0) {
    // Template content is no page an agent's answer may name (P7-R68): as a missing one.
    const r = await ctx.d1.prepare(vis.noTemplates ? VISIBLE_NO_TEMPLATES_SQL : VISIBLE_SQL).bind(JSON.stringify(ask), by.id).first<{ j: string }>();
    vis.knowRefs(ask, (JSON.parse(r?.j ?? '{"visible":[]}') as { visible: string[] }).visible);
  }
  return (id) => vis.visible(id) || dbSeen(id) || vis.refVisible(id);
}

/**
 * The pages the computed values of `rows` read by reference (touched `#` entries, P7-R103): the
 * stored touched sets, or a read-time override's.
 */
function computedRefs(store: DbCacheStore, schema: Schema, rows: Iterable<CachedRow>, overrides?: ReadonlyMap<string, Override>): Set<string> {
  const out = new Set<string>();
  const props = schema.properties.filter((p) => p.type === 'formula' || p.type === 'rollup');
  if (props.length === 0) return out;
  for (const r of rows) {
    const o = overrides?.get(r.id);
    for (const p of props) {
      const read = o && Object.hasOwn(o.computed, p.id) ? o.touched.get(p.id) : store.touched.get(r.id)?.get(p.id);
      if (read) for (const e of read) {
        const id = refReadOf(e);
        if (id !== null) out.add(id);
      }
    }
  }
  return out;
}

/**
 * Looks up, once for the response, the pages `rows`' computed values read by reference and the
 * pages `extra` names (the answer's own text, url and files values), so `mask` restricts a computed
 * value that read a page the reader cannot see (P7-R103) and later lookups ask nothing again. No
 * call when none is named.
 */
async function primeRefs(ctx: RowsCtx, by: Caller, vis: Visibility, schema: Schema, rows: Iterable<CachedRow>, overrides?: ReadonlyMap<string, Override>, extra: Iterable<string> = []): Promise<void> {
  const list = [...rows];
  const refs = computedRefs(ctx.store, schema, list, overrides);
  for (const id of extra) refs.add(id);
  if (refs.size > 0) await referenceVisibility(ctx, by, vis, refs);
}

async function notionCtxOf(
  ctx: RowsCtx,
  by: Caller,
  vis: Visibility,
  db: DbCache,
  common: { tz: string; locale: 'tr' | 'en'; origin: string },
  refs: Set<string>,
  now: number,
): Promise<NotionCtx> {
  const { store, computer } = ctx;
  const visible = await referenceVisibility(ctx, by, vis, refs);
  return {
    origin: common.origin, now, tz: common.tz, lang: common.locale,
    dataSourceOf: (id) => store.get(id)?.data_source_id ?? id,
    visible,
    userName: (id) => (vis.listable(id) ? computer.users.get(id)?.name ?? null : null),
    formulaTypes: computer.formulaTypes(db.id),
    schemaOf: (id) => {
      const d = store.get(id);
      return d && vis.rankOfPage({ id: d.id, acl_id: d.page.acl_id }) > 0 && !vis.templateHidden(d) ? schemaFor(store, vis, d.schema) : null;
    },
  };
}

/**
 * POST /v1/data_sources/:id/query (Workspace.query with `format: 'notion'`, P7-R30/F23, P7-R31/F24):
 * the rows of the query as Notion's list of page objects. Every passing row, parent or child, is
 * listed flat (sub-items' context ancestors are left out); the order is the sorts, then the id (no
 * sort: `created_at`, then the id, never `position`), and `next_cursor` is a keyset cursor
 * (`decodeKeyset`). `filter_properties` (ids or names, decoded once by the Worker) keeps
 * only those properties; one the schema does not have → 400 invalid_filter.
 */
async function notionList(ctx: RowsCtx, by: Caller, m: Matched, input: Record<string, unknown>): Promise<DbResult<string>> {
  const { common, db, vis, q, result, shown, titles, now } = m;
  const { store, computer } = ctx;
  const schema = schemaFor(store, vis, db.schema);
  let wanted: string[] | undefined;
  let keep: Set<string> | null = null;
  if (input.filter_properties !== undefined && input.filter_properties !== null) {
    const list = input.filter_properties;
    if (!Array.isArray(list) || list.length > MAX_PAGE_SIZE || list.some((x) => typeof x !== 'string')) return refuse(400, 'invalid_request');
    for (const k of list as string[]) if (!schema.properties.some((p) => p.id === k || p.name === k)) return refuse(400, 'invalid_filter', named(k));
    wanted = list as string[];
    keep = new Set(schema.properties.filter((p) => wanted!.includes(p.id) || wanted!.includes(p.name)).map((p) => p.id));
  }
  // matchQuery gave the sorts (no sort: NO_SORT) and runQuery's `flat` order: (sort keys, id).
  const sorts = q.sorts ?? NO_SORT;
  const list = result.entries.map((e) => shown.get(e.row.id)!);
  const props = new Map(db.schema.properties.map((p) => [p.id, p] as const));
  const kctx = { now, tz: common.tz, week_start: 'monday' as const, locale: common.locale, me: by.id, users: computer.users, titles };
  // Keys of the rows the cursor needs only (a binary search and the page's last row): keys are per row.
  const keyOf = (x: Shown) => sortKeysOf(props, sorts, [x.row], kctx).get(x.row.id)!;
  const collator = collatorFor(common.locale);
  const order = (ka: readonly SortKey[], a: string, kb: readonly SortKey[], b: string) => compareSortKeys(ka, kb, sorts, collator) || (a < b ? -1 : a > b ? 1 : 0);
  let start = 0;
  if (input.start_cursor !== undefined && input.start_cursor !== null) {
    const c = decodeKeyset(input.start_cursor, db.id, sorts.length);
    // The first row strictly after (k, id).
    let hi = list.length;
    while (start < hi) {
      const mid = (start + hi) >> 1;
      const x = list[mid]!;
      if (order(keyOf(x), x.row.id, c.k, c.id) > 0) hi = mid;
      else start = mid + 1;
    }
  }
  const page = list.slice(start, start + m.paging.size);
  const more = start + page.length < list.length;
  const last = page[page.length - 1];
  const next = more && last ? base64urlJson({ d: db.id, k: keyOf(last), id: last.row.id }) : null;
  const signer = await fileSignerOf(ctx, common.origin, filePathsOf(db.schema, page.map((x) => x.row), keep, true));
  if (!signer.ok) return signer;
  const nctx = { ...(await notionCtxOf(ctx, by, vis, db, common, referencedPages(db.schema, page.map((x) => x.row), common.origin, keep), now)), ...signer.value };
  const pctx = wanted ? { ...nctx, properties: wanted } : nctx;
  const results = page.map((x) => toNotionPage({ row: notionRowOf(x), meta: rowMetaOf(db, x.row) }, schema, pctx));
  return ok(JSON.stringify({ object: 'list', results, next_cursor: next, has_more: more, type: 'page_or_data_source', page_or_data_source: {} }));
}

/** A property-items cursor: base64url JSON `{ r: row, p: property, o: offset }`. */
function decodeItemsCursor(raw: unknown, rowId: string, propId: string): number {
  if (typeof raw !== 'string' || raw.length > 1000 || !/^[A-Za-z0-9_-]+$/.test(raw)) return stop(refuse(400, 'invalid_cursor'));
  const c = cursorJson(raw);
  if (!isObj(c) || c.r !== rowId || c.p !== propId || !Number.isSafeInteger(c.o) || (c.o as number) < 0) return stop(refuse(400, 'invalid_cursor'));
  return c.o as number;
}

/** One page of `items` as Notion's paginated property-item list; `extra`: `property_item`'s own value (a rollup's result). */
function itemsPage(prop: PropertyDef, rowId: string, items: Record<string, unknown>[], offset: number, size: number, extra: Record<string, unknown> = { [prop.type]: {} }): string {
  const pageItems = items.slice(offset, offset + size);
  const more = offset + size < items.length;
  return JSON.stringify({
    object: 'list', results: pageItems, next_cursor: more ? base64urlJson({ r: rowId, p: prop.id, o: offset + size }) : null, has_more: more,
    type: 'property_item', property_item: { id: prop.id, type: prop.type, next_url: null, ...extra },
  });
}

/**
 * GET /v1/pages/:id/properties/:propId (Workspace.propertyItems, P7-R47/F40): a row's property as
 * the reader sees it. title, rich_text, people, relation and rollup are Notion's paginated list of
 * `property_item`s (`property_item` names the type, `[type]: {}`; relations only the rows the reader
 * sees; a rollup lists its array's items and carries its result in `property_item.rollup`, review
 * m4; `opts.page_size` items a call, 25 by default; `next_cursor` an offset in this row's
 * property); any other type one `property_item`. A plain page answers its title (review m7).
 * `propId` is the property's id (the Worker decoded it once). A row or page the reader cannot see,
 * a template and template content (P7-R57) → 404 page_not_found; a database → 400 not_a_row; an
 * unknown property → 404 property_not_found.
 */
export function propertyItems(
  ctx: RowsCtx,
  by: Caller,
  rowId: string,
  propId: string,
  opts: { cursor?: string; page_size?: number; origin?: string; lang?: 'tr' | 'en' },
): Promise<DbResult<string>> {
  return catching(async () => {
    if (!UUID.test(rowId)) return refuse(404, 'page_not_found');
    const size = opts.page_size ?? PROPERTY_ITEMS_PAGE;
    if (!Number.isSafeInteger(size) || size < 1 || size > MAX_PROPERTY_ITEMS_PAGE) return refuse(400, 'invalid_request');
    const origin = opts.origin ?? '';
    if (typeof origin !== 'string' || origin.length > 200) return refuse(400, 'invalid_request');
    const locale = opts.lang === 'en' ? 'en' : 'tr';
    const tz = ctx.computer.tz;
    const loaded = await pickRows(ctx, by, [rowId], { tz, agent: false, one: true, plain: true });
    if (!loaded.ok) return loaded;
    const { vis, visible, now, plain } = loaded.value;
    if (plain) {
      // A plain page has one property, its title (Notion's `title`), as plain text.
      if (plain.under_template) return refuse(404, 'page_not_found');
      if (propId !== 'title') return refuse(404, 'property_not_found');
      const title: PropertyDef = { id: 'title', name: 'title', type: 'title', config: {} };
      const text = plain.title ? [{ type: 'text', text: plain.title, styles: {} } as InlineContent] : [];
      const pctx: NotionCtx = { origin, now, tz, lang: locale, dataSourceOf: (id) => id, visible: () => false };
      const offset = opts.cursor === undefined ? 0 : decodeItemsCursor(opts.cursor, rowId, propId);
      return ok(itemsPage(title, rowId, toRichText(text, pctx).map((t) => ({ object: 'property_item', id: 'title', type: 'title', title: t })), offset, size));
    }
    const { db, row, override } = visible[0]!;
    // A template is read only in its editor (F10), and so is a database under one (P6-R68, P7-R57): as an unknown page here.
    if (row.template || db.page.under_template) return refuse(404, 'page_not_found');
    const schema = schemaFor(ctx.store, vis, db.schema);
    const prop = schema.properties.find((p) => p.id === propId);
    if (!prop) return refuse(404, 'property_not_found');
    const offset = opts.cursor === undefined ? 0 : decodeItemsCursor(opts.cursor, rowId, propId);
    await primeRefs(ctx, by, vis, db.schema, [row], override ? new Map([[row.id, override]]) : undefined, referencedPages(db.schema, [row], origin, new Set([prop.id])));
    const s = mask(vis, ctx.store, db.schema, row, override);
    const nrow = notionRowOf(s);
    const signer = await fileSignerOf(ctx, origin, filePathsOf(db.schema, [s.row], new Set([prop.id]), false));
    if (!signer.ok) return signer;
    const nctx = { ...(await notionCtxOf(ctx, by, vis, db, { tz, locale, origin }, referencedPages(db.schema, [s.row], origin, new Set([prop.id])), now)), ...signer.value };
    const item = (type: string, v: unknown) => ({ object: 'property_item', id: prop.id, type, [type]: v });
    let items: Record<string, unknown>[] | null = null;
    const value = rowValue(prop, nrow);
    switch (prop.type) {
      case 'title':
      case 'rich_text':
        items = toRichText(Array.isArray(value) ? (value as InlineContent[]) : [], nctx).map((t) => item(prop.type, t));
        break;
      case 'people': {
        const ids = strings(value);
        // Names only of people the reader may list (P4-R65): a member's or admin's set is the active
        // accounts the DO holds; a guest's is asked.
        if (by.role !== 'guest' && ctx.usersAt.active) vis.nameFrom(ctx.usersAt.active);
        else await vis.load(ctx.d1, by, { acls: [], dbs: [] }, ids);
        items = ids.map((id) => item('people', notionUser(id, nctx)));
        break;
      }
      case 'relation':
        items = strings(value).filter((id) => nctx.visible(id)).map((id) => item('relation', { id }));
        break;
      case 'rollup': {
        // Notion pages a rollup: the array's items (each typed as its source property), the result in property_item.
        const out = toNotionValue(prop, value, { ...nctx, schema }) as { rollup: { type: string; array?: Record<string, unknown>[] } };
        const list = out.rollup.type === 'array' ? out.rollup.array ?? [] : [];
        const rollupItems = list.map((x) => ({ object: 'property_item', id: prop.id, ...x }));
        // The array's items are the results: property_item.rollup names its type and function only (as Notion).
        return ok(itemsPage(prop, rowId, rollupItems, offset, size, { rollup: out.rollup.type === 'array' ? { ...out.rollup, array: [] } : out.rollup }));
      }
    }
    if (items === null) return ok(JSON.stringify({ object: 'property_item', ...toNotionValue(prop, value, { ...nctx, schema }) }));
    return ok(itemsPage(prop, rowId, items, offset, size));
  });
}

/**
 * GET /v1/pages/:id of a row (Workspace.notionPage; the Task 3 + Task 4 merge): the row as Notion's
 * page object, built by the code a /v1 query's results use (notionRowOf, rowMetaOf, notionCtxOf), so
 * both answers agree: the parent's data source id (`COALESCE(data_source_id, page_id)`), formula
 * result types, typed rollup items, hidden relation counts, people named only when the reader may
 * list them, and pages the values name that the reader cannot see masked (one D1 lookup, only when
 * a value names one). `trashedAt`: the page's own, from the Worker's access read (a trashed row is
 * read from D1 here). A row the reader cannot see → 404 page_not_found; a template or a row of a
 * database under one (P7-R57) → 404 alike; a page that is no row → 400 not_a_row.
 */
export function notionPage(
  ctx: RowsCtx,
  by: Caller,
  rowId: string,
  opts: { origin?: string; lang?: 'tr' | 'en'; trashedAt?: number | null },
): Promise<DbResult<string>> {
  return catching(async () => {
    if (!UUID.test(rowId)) return refuse(404, 'page_not_found');
    const origin = opts.origin ?? '';
    if (typeof origin !== 'string' || origin.length > 200) return refuse(400, 'invalid_request');
    const locale = opts.lang === 'en' ? 'en' : 'tr';
    const tz = ctx.computer.tz;
    const loaded = await pickRows(ctx, by, [rowId], { tz, agent: false, one: true });
    if (!loaded.ok) return loaded;
    const { vis, visible, now } = loaded.value;
    const { db, row, override } = visible[0]!;
    if (row.template || db.page.under_template) return refuse(404, 'page_not_found');
    await primeRefs(ctx, by, vis, db.schema, [row], override ? new Map([[row.id, override]]) : undefined, referencedPages(db.schema, [row], origin));
    const s = mask(vis, ctx.store, db.schema, row, override);
    // People the page names: a member's or admin's from the active accounts the DO holds, a guest's asked.
    if (by.role !== 'guest' && ctx.usersAt.active) vis.nameFrom(ctx.usersAt.active);
    else {
      const people = db.schema.properties.filter((p) => p.type === 'people').flatMap((p) => strings(s.row.values[p.id]));
      await vis.load(ctx.d1, by, { acls: [], dbs: [] }, [...people, s.row.created_by, s.row.edited_by]);
    }
    const trashedAt = opts.trashedAt ?? null;
    const signer = await fileSignerOf(ctx, origin, filePathsOf(db.schema, [s.row], null, true));
    if (!signer.ok) return signer;
    const nctx = { ...(await notionCtxOf(ctx, by, vis, db, { tz, locale, origin }, referencedPages(db.schema, [s.row], origin), now)), ...signer.value };
    return ok(JSON.stringify(toNotionPage({ row: notionRowOf(s, trashedAt), meta: rowMetaOf(db, s.row, trashedAt) }, schemaFor(ctx.store, vis, db.schema), nctx)));
  });
}

/** Page and row ids a computed value names (formula and rollup page results). */
function computedPages(c: unknown, out: Set<string>): void {
  if (!isObj(c)) return;
  if (c.t === 'page' && typeof c.v === 'string') out.add(c.v);
  else if (c.t === 'list' && Array.isArray(c.v)) for (const x of c.v) computedPages(x, out);
}

/** One data source of MCP `query` mode `sql`, as the Workspace DO's lock leaves it (see sqlSnapshot). */
export type SqlSnapshot = {
  /** The table's name: `collection://` + the data source id (`data_source_id`, else the database id). */
  dsId: string;
  /** What the built table depends on, as text: its key (hashed by sql.ts). */
  material: string;
  /** The rows the reader sees, masked, and the context to read their values with: frozen, so a build after the lock reads no live cache. */
  schema: Schema;
  rows: NotionRowInput[];
  nctx: NotionCtx;
  /** The workspace file paths (`/api/files/<page>/<file>`) the table's files cells show: signed per answer, never stored signed (N8). */
  files: string[];
};

/**
 * One data source of MCP `query` mode `sql` (Plan 7 Task 8, sql.ts; review round 1, P7-R96): exactly
 * the rows a query of `dbId` with no filter gives the reader (matchQuery in Notion's shapes: their
 * visible rows, masked; a database under a template is not found, P7-R57), with the reader's
 * masked schema and a NotionCtx whose answers are decided now, inside the lock: the visible ids among
 * the relation targets, computed pages and references the rows name, the data source ids and masked
 * schemas of the linked databases, the formula types and the account names. Building the table from
 * it (sqlRows, JSON) happens after the lock. `material` keys the built table: the reader (id, email
 * and template rules, origin), the versions and schema revisions of the database and every database
 * linked to it, the reader's ranks and people (Visibility.fingerprint), the referenced pages they
 * see, the account names' age, and the time when a formula depends on it (never reused then).
 * `access.level`: the reader's level on the database, from the Worker's access read.
 */
export function sqlSnapshot(ctx: RowsCtx, by: Caller, dbId: string, access: { level: Level }, origin: string): Promise<DbResult<SqlSnapshot>> {
  return catching(async () => {
    const m = await matchQuery(ctx, by, dbId, { format: 'notion', origin }, access);
    if (!m.ok) return m;
    const { db, vis, result, shown, common, now, comp } = m.value;
    const { store, computer } = ctx;
    const list = result.entries.map((e) => shown.get(e.row.id)!);
    const refs = referencedPages(db.schema, list.map((x) => x.row), common.origin);
    const visible = await referenceVisibility(ctx, by, vis, refs);
    // Every id a value may ask about: relation targets (masked already), computed pages, references.
    const asked = new Set(refs);
    for (const x of list) {
      for (const p of db.schema.properties) {
        if (p.type === 'relation') for (const id of strings(x.row.values[p.id])) asked.add(id);
        else if (p.type === 'formula' || p.type === 'rollup') computedPages(x.row.computed[p.id], asked);
      }
    }
    const seen = new Set([...asked].filter((id) => visible(id)));
    const linked = [...comp].map((id) => store.get(id)).filter((d): d is DbCache => d !== undefined);
    const dataSources = new Map(linked.map((d) => [d.id, d.data_source_id ?? d.id] as const));
    const schemas = new Map(linked.map((d) => [d.id, vis.rankOfPage({ id: d.id, acl_id: d.page.acl_id }) > 0 && !vis.templateHidden(d) ? schemaFor(store, vis, d.schema) : null] as const));
    const users = computer.users;
    const nctx: NotionCtx = {
      origin: common.origin, now, tz: common.tz, lang: common.locale,
      dataSourceOf: (id) => dataSources.get(id) ?? id,
      visible: (id) => seen.has(id),
      userName: (id) => (vis.listable(id) ? users.get(id)?.name ?? null : null),
      formulaTypes: computer.formulaTypes(db.id),
      schemaOf: (id) => schemas.get(id) ?? null,
    };
    const dsId = db.data_source_id ?? db.id;
    const material = JSON.stringify([
      'sql-table-1', by.id, by.emails === false, vis.noTemplates, common.origin, db.id, dsId,
      linked.map((d) => [d.id, d.version, d.schemaRev, d.data_source_id]).sort(),
      vis.fingerprint(), [...seen].sort(), ctx.usersAt.at,
      computer.volatileProps(db.id).size > 0 ? now : 0,
    ]);
    // Files the table shows unsigned (the build has no signer); the answer signs those it names.
    const files = filePathsOf(db.schema, list.map((x) => x.row), null, false).filter((path) => !unseenHref(path, common.origin, nctx.visible));
    return ok({ dsId, material, schema: schemaFor(store, vis, db.schema), rows: list.map((x) => notionRowOf(x)), nctx, files });
  });
}

/**
 * An agent's view settings by name (MCP create-view and update-view, Plan 7 Task 7): `filter`,
 * `sorts`, `group_by` and `sub_group_by` as `query` takes them by name (P4-R41: properties, options,
 * people by email, rows by address) → the view model's ids, values kept otherwise (a `{"$hidden": n}`
 * placeholder passes unchanged). `named` is what `agentNamesStatements` read. A name that fits
 * nothing is the refusal `query` gives for it.
 */
export function agentViewFields(schema: Schema, raw: Record<string, unknown>, named: NamedValues): DbResult<Record<string, unknown>> {
  try {
    const out: Record<string, unknown> = { ...raw };
    if (Object.hasOwn(raw, 'filter') && raw.filter !== null) out.filter = filterByName(schema, raw.filter, named);
    if (Object.hasOwn(raw, 'sorts')) out.sorts = sortsByName(schema, raw.sorts);
    if (Object.hasOwn(raw, 'group_by') && raw.group_by !== null) out.group_by = groupByName(schema, raw.group_by);
    if (Object.hasOwn(raw, 'sub_group_by') && raw.sub_group_by !== null) out.sub_group_by = groupByName(schema, raw.sub_group_by);
    return ok(out);
  } catch (e) {
    if (e instanceof Refused) return e.result;
    throw e;
  }
}

/** The statements that look up the emails and row addresses an agent's filter names (`agentViewFields`), and their reader. */
export const agentNamesStatements = namedValueStatements;
export type { NamedValues };
