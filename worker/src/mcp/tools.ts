import { maintenanceOn, restoreModeOn } from '../maintenance';
import {
  foldCase,
  type Capability,
  inlineToMarkdown,
  type InlineContent,
  markdownToInline,
  maskAgentInline,
  MAX_MARKDOWN_CHARS,
  MAX_MARKDOWN_UPDATES,
  hasPlaceholder,
  markdownToBlocks,
  pageIdOf,
  parseRef,
  peopleNotify,
  PROPERTY_TYPES,
  randomId,
  ROLLUP_FUNCTIONS,
  STATUS_GROUPS,
  type ErrorCode,
  type Level,
  type PropertyDef,
  type Schema,
  type StatusGroupId,
  MAX_COMMENT_CHARS,
  normalizeForSearch,
  SEARCH_SORTS,
  uuidOf,
} from '@ernation/shared';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { levelOfRankSql, myAclsSql, pageAccess, pageRankInSql, pageSeenSql, rankOnPageSql, templateFreeSql, UUID } from '../acl/acl';
import { deleteShare, putShare, shareState } from '../acl/share';
import { listTeamspaces, teamspaceView } from '../acl/teamspaces';
import { errorBody, fail, normalizeEmail } from '../auth/http';
import { hasCapability, requireCapability, type AuthUser } from '../auth/session';
import {
  appendSubpages, contentWindowStmt, ContentConflict, editContentWithPage, maskedBodyPart, PropertiesConflict, refTagIds, relinkRestored, relinkSubpage, writeRoomContent,
} from '../content/content';
import { FETCH_LOOKAHEAD, FETCH_PART_CHARS } from '../content/paging';
import type { Env } from '../env';
import { createDatabase } from '../databases/routes';
import { unwrap, type DbResult } from '../databases/result';
import { LINKED_TYPES, MAX_SCHEMA_OPS, type View } from '../databases/schema-ops';
import { addressesStmt, addressOf, dataSourceStmt, type AddressRow } from '../databases/address';
import { descriptionVisibility, maskedDescription, parseDescription } from '../databases/description';
import { callerOf, workspace } from '../databases/stub';
import { levelOf } from '../databases/rows';
import { SQL_MAX_QUERY_CHARS, SQL_MAX_SOURCES } from '../databases/sql';
import { SQL_MAX_PARAMS } from '../sql/shared';
import { createPages, MAX_CREATE, movePage, patchPage, requireLive, restorePage, trashPage, type PageMetaOut } from '../pages/write';
import { appendCopyBlock, DUPLICATE_MAX_PAGES, DUPLICATE_ROWS_PER_HOUR, DUPLICATES_PER_HOUR, type DuplicateAnswer } from '../pages/duplicate';
import { sendPageMeta } from '../rooms/page-room';
import { searchPages } from '../search/search';
import { maskSnippets } from '../search/snippets';
import { listableUserSql, usersJson } from '../users/routes';
import { backlinksStmt } from '../pages/backlinks';
import {
  bodyOf, bodyToStore, commentList, commentPlace, commentRowsStmt, inputRefs, markdownOf, maskBody, runOp, threadPlace, visibilityOf, writeAccess,
  type CommentRow,
} from '../comments/agent';
import { viewsFilesTools } from './views-files-tools';
import { resolveFileUploads } from '../v1/file-uploads';

// The MCP connector's tools (Plan 1 Task 17, spec §8). Each one runs with the
// connecting person's permissions through the functions the REST routes use
// (pages/write.ts, acl/share.ts, acl/teamspaces.ts, users/routes.ts), so the
// rules, the change log and the error codes are the same; nothing here
// re-implements permission SQL beyond the read-only shapes the REST API has no
// route for (search, a page with its breadcrumb and children), which reuse
// myAclsSql / rankOnPageSql. A page the caller cannot see is `page_not_found`.
//
// Results are compact JSON text an AI reads; a refusal is a tool error result
// {"error": {"code", "message", "params"?}} with the stable codes of
// shared/src/errors.ts, never an exception. Lists come sorted by position (the
// tree API leaves that to its client). Links are <origin>/p/<id>. Page bodies
// are ErNation markdown (shared/src/blocks/markdown.ts), read from the D1 copy
// and written through the page's room (content/content.ts, Plan 3 Task 4).
//
// Databases (Plan 4 Task 8): row values and queries go to the Workspace DO in the agent format
// (property names, option names, emails, page links), which it reads and builds itself; the
// Worker passes its JSON through. Schemas are read here only to describe a database (fetch,
// create-database, update-database) and to turn update-database's names into schema operations.

/** `env` reaches the page rooms (content writes); `waitUntil` runs work after the response (subpage blocks). */
export type ToolCtx = {
  db: D1Database;
  me: AuthUser;
  origin: string;
  env: Env;
  waitUntil: (p: Promise<unknown>) => void;
  /** Subrequests a multi-step tool may plan for (default SUBREQUEST_BUDGET; tests lower it). */
  budget?: number;
  /** Large arguments server.ts lifted out of the JSON-RPC body before the SDK read it (create-attachment's data_base64), by key. */
  lifted?: ReadonlyMap<string, string>;
};
export type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

type Annotations = { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
export type ToolDef<S extends z.ZodObject> = {
  name: string;
  /**
   * What an access token must hold to call the tool (Plan 7 Task 1): reads `read_content`, tools
   * that create pages, rows or databases (duplicate-page too; P7-R20) `insert_content`, edits,
   * moves, trash, restore and shares `update_content`, list-users `read_user_info`, get-comments
   * `read_comments`, the other comment tools `insert_comments` (Plan 7 Task 6). A call without
   * it is the tool error `capability_missing`; tools/list still shows every tool. `null`: none
   * (get-self, the connection's own person, as /v1/users/me).
   */
  capability: Capability | null;
  title: string;
  description: string;
  inputSchema: S;
  annotations: Annotations;
  run: (ctx: ToolCtx, args: z.infer<S>) => Promise<unknown>;
};

/**
 * Pages per move-pages call. Each move is two D1 round trips (about 1 ms of
 * Worker CPU each) on top of the identity check: 3 moves measured 7 round
 * trips, ~7.5 ms, inside the free plan's 10 ms; 5 would be ~11.5 ms. Row
 * addresses (GOREV-12) among the arguments add one round trip for all of
 * them: 8, ~8.3 ms (worker/bench/mcp-cpu.mjs).
 */
const MAX_MOVE = 3;
const MAX_SEARCH = 20;
const MAX_CHILDREN = 100;
const MAX_TOP_PAGES = 100;
/** Backlinks fetch lists at most (newest first; `backlinks_more` says more exist). */
const MAX_BACKLINKS = 50;

const pageUrl = (origin: string, id: string) => `${origin}/p/${id}`;

const ID_IN = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/;
/**
 * A page id written directly: an id (dashed or Notion's 32 hex digits), a notion.so or notion.site
 * link (its page, not a `?v=` view; Task 2's `parseRef`), an ErNation link, or a dashed id anywhere
 * in the text.
 */
function directId(v: string): string | null {
  const r = parseRef(v);
  if (r?.kind === 'id' && !COLLECTION.test(v.trim())) return r.id;
  const m = ID_IN.exec(v.trim());
  const id = m ? m[0].toLowerCase() : pageIdOf(v);
  return id && UUID.test(id) ? id : null;
}

/** `collection://<id>`: a Notion data source id as the skill writes it (P7-R14/F7). */
const COLLECTION = /^collection:\/\//i;
/** The data source id of a `collection://` argument; null for anything else. */
function collectionId(v: string): string | null {
  if (!COLLECTION.test(v.trim())) return null;
  const r = parseRef(v);
  return r?.kind === 'id' ? r.id : null;
}

/** Page ids from a call's arguments: `get(v)` gives the id of `v`, or fails as page_not_found. */
type Ids = (v: string) => string;

/**
 * Resolves page arguments: ids and links directly, row addresses (`GOREV-12`) and `collection://`
 * data source ids (`databases.data_source_id`, Plan 7 Task 3) all in one D1 call (address.ts, as
 * GET /api/resolve: a row or database the caller cannot see is not found). A `collection://` id that
 * names no data source is its database's own id (the column is NULL for databases made here). A
 * direct id that misses as a page is looked up as a data source by the tools that open it
 * (`accessOrDataSource`). Anything else is not found when it is used.
 */
export async function resolveIds(ctx: { db: D1Database; me: AuthUser }, raws: (string | null | undefined)[]): Promise<Ids> {
  const given = raws.filter((v): v is string => typeof v === 'string');
  const sources = given.flatMap((v) => collectionId(v) ?? []);
  const addresses = given.flatMap((v) => (!collectionId(v) && !directId(v) ? (addressOf(v) ?? []) : []));
  const found = new Map<string, string>();
  if (addresses.length > 0 || sources.length > 0) {
    for (const r of (await addressesStmt(ctx.db, addresses, ctx.me.id, sources).all<AddressRow>()).results) found.set(r.a, r.id);
  }
  return (v) => {
    const ds = collectionId(v);
    if (ds) return found.get(ds) ?? ds;
    const id = directId(v);
    if (id) return id;
    const a = addressOf(v);
    return (a && found.get(a)) || fail(404, 'page_not_found');
  };
}

/**
 * `pageAccess` of a tool's page argument `id` with `extras(id)` in its batch. An id that names no
 * page the caller can see may be a Notion data source id (Plan 8 keeps them; P7-R14/F7): only then
 * one `dataSourceStmt` lookup, and the access read again for the database it names. `id` is the
 * page the answer is about.
 *
 * HAND-OFF TO PLAN 8 (P7-R59): only `fetch` and `query` take a bare data source id through this
 * fallback; every tool takes `collection://<id>` (resolveIds). Until Plan 8's import fills
 * `databases.data_source_id` every data source id equals its database id, so nothing misses. Plan 8
 * must give the fallback (best as one helper next to `pageAccess`) to every tool that takes a
 * database by id: `create-pages` and `move-pages` with a database parent (rows), `update-database`,
 * and the page tools a database is also given to (`duplicate-page`, `trash-page`, `restore-page`,
 * `get-share`, `share-page`, `unshare-page`), and to any later tool that names a database by id.
 */
async function accessOrDataSource(ctx: { db: D1Database; me: AuthUser }, id: string, extras: (id: string) => D1PreparedStatement[]) {
  const first = await pageAccess(ctx.db, ctx.me, id, extras(id));
  if (first.access && first.access.level !== 'none') return { id, ...first };
  const ds = await dataSourceStmt(ctx.db, id, ctx.me.id).first<AddressRow>();
  if (!ds || ds.id === id) return { id, ...first };
  return { id: ds.id, ...(await pageAccess(ctx.db, ctx.me, ds.id, extras(ds.id))) };
}

/** One page argument (see resolveIds). */
export async function pageId(ctx: { db: D1Database; me: AuthUser }, v: string): Promise<string> {
  return (await resolveIds(ctx, [v]))(v);
}

/** The level and shape of one page row of D1's json_object (pageJson / treePageJson). */
type PageJson = { id: string; title: string; icon: string | null; kind: string; level: string; locked?: boolean; parent_id?: string | null; unique_id?: string | null };
const pageOut = (origin: string, p: PageJson) => ({
  id: p.id,
  title: p.title,
  icon: p.icon,
  kind: p.kind,
  level: p.level,
  ...(p.locked !== undefined ? { locked: p.locked } : {}),
  url: pageUrl(origin, p.id),
});

const LEVEL = z.enum(['none', 'view', 'comment', 'edit_content', 'edit', 'full']);
const PAGE_ID = z.string().min(1).max(500).describe('Page id, its link, or a row’s ID such as GOREV-12. / Sayfa kimliği, bağlantısı ya da GOREV-12 gibi satır kimliği.');
const PARENT_ID = z.string().max(500).optional().describe('Teamspace id or page id/link; omit for private. / Teamspace ya da sayfa kimliği; özel bölüm için boş bırakın.');
const PARENT = z
  .object({
    type: z.enum(['teamspace', 'private', 'page']).describe('teamspace: top of a teamspace; private: your own private section; page: under a page. / teamspace, özel bölümünüz ya da bir sayfanın altı.'),
    id: PARENT_ID,
  })
  .describe('Where the pages go. / Sayfaların gideceği yer.');
const ROW_PARENT = z
  .object({
    type: z
      .enum(['teamspace', 'private', 'page', 'database'])
      .describe('teamspace, private (your own section), page (under a page) or database (rows of a database). / teamspace, özel bölümünüz, bir sayfanın altı ya da bir veritabanının satırları.'),
    id: PARENT_ID,
  })
  .describe('Where the pages go. / Sayfaların gideceği yer.');
const AFTER = z
  .string()
  .max(500)
  .nullable()
  .optional()
  .describe('Omit: at the end; null: first; a sibling page id: right after it. / Boş: sona; null: başa; kardeş sayfa: onun hemen ardına.');
const PRINCIPAL = z
  .string()
  .min(1)
  .max(320)
  .describe(
    'Who: an email or user id of a person, "everyone" (the workspace; open teamspaces only), "tm:<teamspace id>" (its members) or "to:<teamspace id>" (its owners). / Kim: kişinin e-postası ya da kimliği, "everyone", "tm:<teamspace>" ya da "to:<teamspace>".',
  );

/** A parent reference for the write functions, from the tool's {type, id}; a database parent is a page parent (createPages makes rows there). */
function parentRef(ctx: ToolCtx, p: { type: string; id?: string }, ids: Ids) {
  if (p.type === 'private') return { kind: 'private', id: ctx.me.id };
  if (!p.id) fail(400, 'invalid_parent');
  if (p.type === 'teamspace') {
    if (!UUID.test(p.id.trim().toLowerCase())) fail(404, 'teamspace_not_found');
    return { kind: 'teamspace', id: p.id.trim().toLowerCase() };
  }
  return { kind: 'page', id: ids(p.id) };
}
const afterRef = (v: string | null | undefined, ids: Ids) => (v === undefined || v === null ? v : ids(v));

/** A share principal from the friendly forms share-page accepts (an email is resolved by putShare). */
function principalOf(raw: string): string {
  const v = raw.trim();
  if (v === 'everyone' || v === 'w') return 'w';
  if (UUID.test(v.toLowerCase())) return `u:${v.toLowerCase()}`;
  return v;
}

/**
 * The principal to remove: an email stays an email and is matched only against
 * the page's own grants after the page check (deleteShare), so the tool never
 * tells whether someone has an account. A malformed address is treated like
 * any other missing grant.
 */
function removalOf(raw: string): string | { email: string } {
  const v = raw.trim();
  if (!v.includes('@')) return principalOf(v);
  return { email: normalizeEmail(v) ?? '' };
}

/** Times as an AI writes them (ISO 8601) in ms; 400 `invalid_request` when one is not a time. */
const msOf = (v: string | undefined): number | undefined => {
  if (v === undefined) return undefined;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : fail(400, 'invalid_request');
};

const SEARCH_INPUT = z.object({
  query: z.string().min(1).max(200).describe('Words to find (a person’s name or email with query_type users). / Aranacak kelimeler (users ile kişi adı ya da e-postası).'),
  limit: z.number().int().min(1).max(MAX_SEARCH).optional().describe('At most this many results (default 20). / En çok sonuç (varsayılan 20).'),
  title_only: z.boolean().optional().describe('Titles only (default false: titles, bodies and row values). / Yalnız başlıklar (varsayılan: başlık, gövde ve satır değerleri).'),
  filters: z
    .object({
      created_by: z.array(z.string().regex(UUID)).max(10).optional().describe('Creator user ids. / Oluşturan kişi kimlikleri.'),
      teamspaces: z.array(z.string().regex(UUID)).max(10).optional().describe('Teamspace ids. / Teamspace kimlikleri.'),
      in: z.array(PAGE_ID).max(5).optional().describe('Pages to search in, with everything under them. / İçinde aranacak sayfalar (altlarıyla).'),
      date: z
        .object({ field: z.enum(['edited', 'created']), from: z.string().max(64).optional(), to: z.string().max(64).optional() })
        .optional()
        .describe('A time range (ISO 8601) on the edit or creation time. / Düzenleme ya da oluşturma zamanı aralığı.'),
    })
    .optional(),
  sort: z.enum(SEARCH_SORTS).optional().describe('best (default), edited_desc, edited_asc, created_desc, created_asc.'),
  query_type: z.enum(['pages', 'users']).optional().describe('pages (default) or users. / pages (varsayılan) ya da users.'),
});

/** People search hits at most (query_type users). */
const MAX_USER_HITS = 20;
/** Listable people a users search reads at most. */
const MAX_USER_SCAN = 2000;

/**
 * query_type users (Plan 7 Task 6): the people the caller may list (listableUserSql, as list-users)
 * whose folded name has a word starting with the folded query (or starts with it), or, only with
 * `read_user_email`, whose email starts with it; at most MAX_USER_HITS. Needs `read_user_info`; a
 * query with an `@` needs `read_user_email` (nobody is found, or confirmed, by an address without it).
 */
async function searchUsers({ db, me }: ToolCtx, query: string) {
  requireCapability(me, 'read_user_info');
  const email = hasCapability(me, 'read_user_email');
  const q = query.trim();
  if (q.includes('@')) requireCapability(me, 'read_user_email');
  const folded = normalizeForSearch(q);
  const lower = q.toLowerCase();
  const rows = (
    await db
      .prepare(`SELECT u.id, u.name, u.email FROM users u WHERE ${listableUserSql('u', '?1', me.role)} ORDER BY u.name, u.id LIMIT ${MAX_USER_SCAN}`)
      .bind(me.id)
      .all<{ id: string; name: string; email: string }>()
  ).results;
  const hits = rows.filter((u) => {
    const name = normalizeForSearch(u.name);
    if (folded !== '' && (name.startsWith(folded) || name.split(/[^\p{L}\p{N}]+/u).some((w) => w.startsWith(folded)))) return true;
    return email && u.email.toLowerCase().startsWith(lower);
  });
  return { users: hits.slice(0, MAX_USER_HITS).map((u) => ({ id: u.id, name: u.name, ...(email ? { email: u.email } : {}) })) };
}

const search: ToolDef<typeof SEARCH_INPUT> = {
  name: 'search',
  capability: 'read_content',
  title: 'Search pages or people',
  description:
    'Find pages among the pages you can see by their title, body and database row values (Turkish letters fold: "is agaci" finds "İş Ağacı"); each word matches the start of a word, and words in double quotes match that exact phrase. At least 3 letters, or 2 per word with several words (2 for a Chinese, Japanese or Korean word). Each result has id, title, kind, your level, link, `hit` (title, body or props) and, for a body hit, a `snippet` around the word; title matches come first, newest first. `title_only: true` searches titles only. `filters` narrow by creator ids, teamspace ids, pages to search in (with everything under them) and a date range (ISO 8601) of the edit or creation time; `sort` orders by edit or creation time. Up to 20 results. `query_type: "users"` finds people instead, by the start of a name word or, with email access, of an email (up to 20). Search before you create, so you do not make a duplicate. / Türkçe: Görebildiğiniz sayfalarda başlık, gövde ve satır değerlerinde arar (Türkçe harfler katlanır; tırnak içi tam ifade); gövde sonucunda kelimenin çevresi `snippet` olarak gelir; `title_only` yalnız başlık; `filters` ve `sort` daraltır ve sıralar; en çok 20 sonuç. `query_type: "users"` kişileri ad ya da e-posta başından bulur.',
  inputSchema: SEARCH_INPUT,
  annotations: { readOnlyHint: true },
  async run(ctx, { query, limit, title_only, filters, sort, query_type }) {
    if (query_type === 'users') return searchUsers(ctx, query);
    const { db, me, origin } = ctx;
    const ids = filters?.in?.length ? await resolveIds(ctx, filters.in) : null;
    const date = filters?.date ? { field: filters.date.field, from: msOf(filters.date.from), to: msOf(filters.date.to) } : undefined;
    if (date && date.from !== undefined && date.to !== undefined && date.from > date.to) fail(400, 'invalid_request');
    // The shared search (search/search.ts, F16): D1 builds this tool's shape ({id, title, icon, kind,
    // level, url}, with hit and snippet unless title_only), stopping after `limit` visible pages.
    const text = await searchPages(
        db,
        me,
        {
          q: query,
          title_only: title_only ?? false,
          limit: limit ?? MAX_SEARCH,
          ...(filters?.created_by?.length ? { created_by: filters.created_by.map((x) => x.toLowerCase()) } : {}),
          ...(filters?.teamspaces?.length ? { teamspaces: filters.teamspaces.map((x) => x.toLowerCase()) } : {}),
          ...(ids && filters?.in ? { in: filters.in.map((v) => ids(v)) } : {}),
          ...(date ? { date } : {}),
          ...(sort ? { sort } : {}),
        },
        'mcp',
        origin,
      );
    // Snippets never show the address or id of a page the caller cannot see (P7-R65, review F4).
    return new RawJson(title_only ? text : await maskSnippets(db, me, text));
  },
};

/**
 * Live children (`where`, over the row aliased c; ?1 the parent, ?2 the
 * caller) the caller can see, in sidebar order, at most `limit`. Visibility is
 * the tree's (the page's ACL among the caller's, myAclsSql, built once), and
 * the walk down idx_pages_parent in position order stops after `limit`
 * visible rows: measured 125 rows read for 101 of 400 children, against 1,245
 * for a join that sorts afterwards. Sibling keys are unique (fresh random
 * fractional keys), so position alone orders them.
 */
export const visibleChildrenSql = (where: string, limit: number) =>
  `WITH my_acl AS MATERIALIZED (${myAclsSql('?2')})
   SELECT c.id, c.title, c.icon, c.kind,
          ${levelOfRankSql(`MAX(1, ${pageRankInSql('c', 'my_acl')})`)} AS level
   FROM pages c
   WHERE ${where} AND c.trashed_at IS NULL AND ${pageSeenSql('c', 'my_acl')}
   ORDER BY c.position LIMIT ${limit}`;

type Crumb = { id: string | null; title: string | null; icon: string | null; depth: number; seen: number };

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * A page body for the AI, one part at a time (content.ts `bodyPart`: at most FETCH_PART_CHARS
 * characters from `offset`, cut between two top-level blocks), with the content's own edit time
 * (ISO 8601) and references to pages the caller cannot see masked (`maskPart`, P7-R12/F5). When
 * more follows, `more_content` and `next_offset`; the parts concatenate to the whole markdown.
 */
async function bodyOut(ctx: { db: D1Database; me: AuthUser; origin: string }, pageId: string, offset: number, res: D1Result | undefined) {
  const { markdown: content, edited_at, next } = await maskedBodyPart(ctx.db, ctx.me, pageId, offset, res, ctx.origin, 'tr');
  return next !== null ? { content, edited_at: iso(edited_at), more_content: true, next_offset: next } : { content, edited_at: iso(edited_at), more_content: false };
}

/** `if_unchanged_since` (ISO 8601, as fetch returned it) in ms; 400 `invalid_request` when it is not a time. */
function sinceOf(v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  const ms = Date.parse(v);
  if (!Number.isFinite(ms)) fail(400, 'invalid_request');
  return ms;
}

const MARKDOWN = z.string().max(MAX_MARKDOWN_CHARS).describe('ErNation markdown, as fetch returns it. / ErNation markdown, fetch’in verdiği biçimde.');

/** A failure that is not one of ours, as a refusal (logged by kind only: a message could quote page content). */
function unexpectedRefusal(e: unknown): HTTPException {
  console.error('MCP_UNEXPECTED', e instanceof Error ? e.name : typeof e);
  return new HTTPException(500, { res: new Response(JSON.stringify(errorBody('unexpected')), { status: 500, headers: { 'content-type': 'application/json; charset=UTF-8' } }) });
}

// --- databases -------------------------------------------------------------------------------

/**
 * A database's schema, its views as `{id, name, type}` (built by D1), and one row per relation
 * target database the caller can see (a hidden one is never named, M1), with its property names
 * (`{id: name}`, built by D1) when they are needed: for the targets its rollups read
 * (`names: 'rollups'`, fetch) or for every target (`'all'`, update-database maps a new rollup's
 * property name). ?1 the database, ?2 the caller. One statement, linear in the properties.
 */
const describeSql = (names: 'rollups' | 'all') =>
  `WITH props AS MATERIALIZED (SELECT x.value AS v FROM databases y, json_each(y.schema, '$.properties') x WHERE y.page_id = ?1),
        targets AS MATERIALIZED (SELECT v ->> '$.config.target' AS target, MAX(${
          names === 'all' ? '1' : `v ->> '$.id' IN (SELECT v ->> '$.config.relation' FROM props WHERE v ->> '$.type' = 'rollup')`
        }) AS named FROM props WHERE v ->> '$.type' = 'relation' GROUP BY 1)
   SELECT d.page_id AS id, d.schema AS schema,
          (SELECT json_group_array(json_object('id', v.value ->> '$.id', 'name', v.value ->> '$.name', 'type', v.value ->> '$.type')) FROM json_each(d.views) v) AS extra,
          d.description AS description
   FROM databases d WHERE d.page_id = ?1
   UNION ALL
   SELECT d.page_id, NULL,
          CASE WHEN tg.named THEN (SELECT json_group_object(t.value ->> '$.id', t.value ->> '$.name') FROM json_each(d.schema, '$.properties') t) ELSE '{}' END,
          NULL
   FROM targets tg CROSS JOIN databases d CROSS JOIN pages p
   WHERE d.page_id = tg.target AND p.id = d.page_id AND tg.target <> ?1 AND p.trashed_at IS NULL AND ${templateFreeSql('p')} AND ${rankOnPageSql('p', '?2')} > 0`;

type ViewOut = Pick<View, 'id' | 'name' | 'type'>;
/**
 * A database as describeSql read it: its schema, views, its stored description (P7-R78; null for
 * none) and the related databases the caller can see with their property names by id ({} when not
 * read).
 */
type Described = { id: string; schema: Schema; views: ViewOut[]; names: Map<string, Record<string, string>>; description: InlineContent[] | null };

function describedOf(id: string, res: D1Result | undefined): Described | null {
  const rows = (res?.results ?? []) as { id: string; schema: string | null; extra: string; description: string | null }[];
  const self = rows.find((r) => r.id === id && r.schema !== null);
  if (!self) return null;
  const names = new Map(rows.filter((r) => r.schema === null).map((r) => [r.id, JSON.parse(r.extra) as Record<string, string>]));
  return { id, schema: JSON.parse(self.schema!) as Schema, views: JSON.parse(self.extra) as ViewOut[], names, description: parseDescription(self.description) };
}

/**
 * A database's answer fields from describeSql: properties, views, and its description as markdown
 * when it has one (P7-R78), a page the caller cannot see as the id-less <mention-page> placeholder
 * (maskAgentInline, P7-R72; update-database takes it back). One D1 call when it names pages.
 */
async function describedFields(ctx: ToolCtx, d: Described | null) {
  const out = { properties: d ? agentProperties(d) : [], views: d?.views ?? [] };
  if (!d?.description) return out;
  const visible = await descriptionVisibility(ctx.db, callerOf(ctx.me), ctx.origin, d.description);
  return { ...out, description: inlineToMarkdown(maskedDescription(d.description, visible, ctx.origin, 'tr') ?? []) };
}

/** Type names as Notion's API spells them (P4-R8): ours is `phone`. */
const notionType = (t: string) => (t === 'phone' ? 'phone_number' : t);

/** A database's properties as an agent reads them: names instead of ids wherever a property, option or group is named. */
function agentProperties(d: Described): Record<string, unknown>[] {
  const nameIn = (db: string, prop: string) =>
    db === d.id ? (d.schema.properties.find((p) => p.id === prop)?.name ?? null) : (d.names.get(db)?.[prop] ?? null);
  return d.schema.properties.map((p: PropertyDef) => {
    const out: Record<string, unknown> = { id: p.id, name: p.name, type: notionType(p.type) };
    if (p.description) out.description = p.description;
    switch (p.type) {
      case 'select':
      case 'multi_select':
        out.options = p.config.options.map((o) => o.name);
        break;
      case 'status': {
        const name = new Map(p.config.options.map((o) => [o.id, o.name]));
        out.options = p.config.options.map((o) => o.name);
        out.groups = Object.fromEntries(p.config.groups.map((g) => [g.id, g.option_ids.flatMap((id) => name.get(id) ?? [])]));
        break;
      }
      case 'number':
        out.format = p.config.format;
        break;
      case 'date':
      case 'created_time':
      case 'last_edited_time':
        out.date_format = p.config.date_format;
        break;
      case 'people':
        if (p.config.limit === 1) out.limit = 1;
        // Who an added person is told by (F44): all, users or none; a schema without it reads all.
        out.notify = peopleNotify(p.config);
        // Who gets what on the row through this property (Plan 5b): null grants nothing.
        if (p.config.row_access) out.row_access = p.config.row_access;
        break;
      case 'formula':
        out.expression = p.config.expression;
        break;
      case 'relation':
        // A related database the caller cannot see is not named (as REST masks it for row-only readers).
        out.relation = { database: p.config.target === d.id || d.names.has(p.config.target) ? p.config.target : null, two_way: p.config.partner !== null, limit: p.config.limit };
        // A two-way relation to this database names its other side: itself, or a second property here (P7-R78).
        if (p.config.target === d.id && p.config.partner !== null) (out.relation as Record<string, unknown>).partner = nameIn(d.id, p.config.partner);
        break;
      case 'rollup': {
        const rel = d.schema.properties.find((x) => x.id === p.config.relation);
        out.rollup = {
          relation: rel?.name ?? null,
          property: rel?.type === 'relation' ? nameIn(rel.config.target, p.config.target) : null,
          function: p.config.function,
        };
        break;
      }
      case 'unique_id':
        out.prefix = p.config.prefix;
        break;
    }
    return out;
  });
}

/** A row's values as the Workspace DO answers an agent (query.ts `agentRow`). */
type AgentRow = {
  id: string; url: string; title: string; icon: string | null; level: string; unique_id: string | null;
  properties: Record<string, unknown>; hidden_pages?: Record<string, number>; properties_edited_at: string | null;
};

const fetchTool: ToolDef<z.ZodObject<{ id: typeof PAGE_ID; content_offset: z.ZodOptional<z.ZodNumber> }>> = {
  name: 'fetch',
  capability: 'read_content',
  title: 'Open a page',
  description:
    'Open a page by id, link or row ID (GOREV-12): its title, icon, kind, lock, your level on it, where it is (teamspace or your private section), the breadcrumb of parents you can see, its child pages in sidebar order, the pages you can see that link to it (`backlinks`, newest 50, `backlinks_more`), and its body as ErNation markdown (`content`) with `edited_at`, the time of the last body edit to pass back as `if_unchanged_since` to update-page. A database gives its `properties` (name, type, options…) and `views`; read its rows with query. A database row also gives `properties` by name, `hidden_pages` (relation targets you cannot see) and `properties_edited_at`, to pass back as `properties_if_unchanged_since`. Markdown plus tags for what markdown cannot say: <columns><column width="1">…</column></columns>, <details><summary>…</summary>…</details> (toggles), <callout icon="💡" color="gray">…</callout>, a trailing {color="red"} / {color="red_background"} on a block, <span color="…" bg="…">, <u>, <mention-user id="…">Name</mention-user>, <mention-page id="…">, <mention-date start="…"/>, <image/>, <video/>, <audio/>, <file/>, <pdf/>, <bookmark/>, <page id="…">, <page-link id="…">, <database id="…"/> (an inline database, kept only in its parent page) and <database id="…" link="…"/> (a linked view; keep its link). Children are indented with tabs. Keep tags you do not change as they are; a page you cannot see shows as a placeholder with no id (<hidden-page>Erişilemeyen sayfa</hidden-page>, <page hidden>…): leave it where it is. The copy may trail live typing by up to 30 s. A body over 200,000 characters comes in parts cut between blocks (a part may be shorter when it names many pages you cannot see): then `more_content` is true and you call fetch again with `content_offset` = `next_offset`; the parts concatenate to the whole body. / Türkçe: Sayfayı açar: başlık, simge, seviyeniz, yeri, üst ve alt sayfalar, ona bağlanan sayfalar (`backlinks`) ve gövdesi (ErNation markdown, `edited_at` ile; canlı yazımın 30 sn gerisinde olabilir; uzun gövde parçalar hâlinde gelir: `more_content` ise `content_offset` = `next_offset` ile yeniden çağırın). Veritabanı: alanları ve görünümleri; satır: alan değerleri adlarıyla.',
  inputSchema: z.object({
    id: PAGE_ID,
    content_offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Where the body part starts (characters): 0 or omitted for the start, else the next_offset of the previous fetch. / Gövde parçasının başı: önceki fetch’in next_offset değeri.'),
  }),
  annotations: { readOnlyHint: true },
  async run(ctx, args) {
    const { db, me, origin } = ctx;
    const offset = args.content_offset ?? 0;
    const seen = `(a.trashed_at IS NULL AND ${rankOnPageSql('a', '?2')} > 0)`;
    const statements = (id: string) => [
      db.prepare(
        `WITH RECURSIVE up(id, depth) AS (
           SELECT parent_id, 1 FROM pages WHERE id = ?1 AND parent_kind IN ('page', 'database')
           UNION ALL
           SELECT a.parent_id, up.depth + 1 FROM up JOIN pages a ON a.id = up.id WHERE a.parent_kind IN ('page', 'database') AND up.depth < 64)
         SELECT CASE WHEN s.seen THEN s.id END AS id, CASE WHEN s.seen THEN s.title END AS title, CASE WHEN s.seen THEN s.icon END AS icon, s.depth, s.seen
         FROM (SELECT a.id, a.title, a.icon, up.depth, ${seen} AS seen FROM up JOIN pages a ON a.id = up.id) s ORDER BY s.depth`,
      ).bind(id, me.id),
      // A database's children are its rows: read with query, not listed here (the constant NOT EXISTS skips the walk).
      db.prepare(visibleChildrenSql(`c.parent_id = ?1 AND NOT EXISTS (SELECT 1 FROM databases WHERE page_id = ?1)`, MAX_CHILDREN + 1)).bind(id, me.id),
      contentWindowStmt(db, id, offset, FETCH_PART_CHARS + FETCH_LOOKAHEAD),
      db.prepare(describeSql('rollups')).bind(id, me.id),
      // Pages that link here (Plan 7 Task 6: Plan 6's page_links, masked per reader).
      backlinksStmt(db, id, me.id, MAX_BACKLINKS),
    ];
    // A direct id that names no page may be a data source id: then its database (P7-R14/F7).
    const { id, access, extra } = await accessOrDataSource(ctx, await pageId(ctx, args.id), statements);
    if (!access || access.level === 'none' || access.page.trashed_at !== null) fail(404, 'page_not_found');
    // A template and everything under it (P6-R68) are read only in the template's editor: not found here (P7-R57).
    if (access.page.template || access.page.under_template) fail(404, 'page_not_found');
    const { page, level, principals } = access;
    // Parents the caller can see, nearest first, stopping at the first hidden one (its title never leaves D1).
    const trail: { id: string; title: string; icon: string | null; url: string }[] = [];
    for (const c of (extra[0]?.results ?? []) as Crumb[]) {
      if (!c.seen || !c.id) break;
      trail.push({ id: c.id, title: c.title ?? '', icon: c.icon, url: pageUrl(origin, c.id) });
    }
    trail.reverse();
    const teamspaceListed =
      page.space_kind === 'teamspace' && me.role !== 'guest' && page.ts_exists && (page.ts_access !== 'private' || principals.includes(`tm:${page.space_id}`));
    const space =
      page.space_kind === 'private'
        ? page.space_id === me.id
          ? { kind: 'private' }
          : null
        : teamspaceListed
          ? { kind: 'teamspace', id: page.space_id, name: page.ts_name }
          : null;
    const kids = (extra[1]?.results ?? []) as PageJson[];
    // Pages that link here and the caller can see, newest first (Plan 6's page_links, masked per reader).
    const linking = JSON.parse((extra[4]?.results[0] as { j?: string } | undefined)?.j ?? '[]') as { id: string; title: string }[];
    const out = {
      id: page.id,
      title: page.title,
      icon: page.icon,
      kind: page.kind,
      locked: page.locked === 1,
      level,
      // Made by the open Notion import (Plan 8): read-only until the move ends.
      ...(page.import_run !== null ? { imported: true } : {}),
      url: pageUrl(origin, page.id),
      space,
      breadcrumb: trail,
      children: kids.slice(0, MAX_CHILDREN).map((k) => pageOut(origin, k)),
      more_children: kids.length > MAX_CHILDREN,
      backlinks: linking.slice(0, MAX_BACKLINKS).map((b) => ({ id: b.id, title: b.title, url: pageUrl(origin, b.id) })),
      backlinks_more: linking.length > MAX_BACKLINKS,
    };
    if (page.kind === 'database') {
      const d = describedOf(id, extra[3]);
      return { ...out, content: null, ...(await describedFields(ctx, d)), note: 'rows: use query' };
    }
    if (page.kind !== 'row') return { ...out, ...(await bodyOut(ctx, id, offset, extra[2])) };
    // A row: its values from the Workspace DO (masked for the caller), its body from D1.
    const [values, body] = await Promise.all([
      workspace(ctx.env).rows(callerOf(me), [id], { format: 'agent', origin, one: true }),
      bodyOut(ctx, id, offset, extra[2]),
    ]);
    const r = JSON.parse(unwrap(values)) as { database: { id: string; title: string | null }; row: AgentRow };
    return {
      ...out,
      // A database the caller cannot see is not named (as a hidden breadcrumb parent).
      database: r.database.title === null ? null : { id: r.database.id, title: r.database.title },
      unique_id: r.row.unique_id,
      properties: r.row.properties,
      ...(r.row.hidden_pages ? { hidden_pages: r.row.hidden_pages } : {}),
      properties_edited_at: r.row.properties_edited_at,
      ...body,
    };
  },
};

/** Property values by property name, in the agent format (instructions.md "Databases"). */
const VALUES = z
  .record(z.string().max(200), z.unknown())
  .describe(
    'Values by property name: text, number, true/false, option name(s), people (emails or ids of people list-users shows you; people already in the cell may stay, as read), page links/ids/row IDs, "YYYY-MM-DD" or {start, end}. / Alan adına göre değerler.',
  );

const createTool: ToolDef<z.ZodObject<{
  parent: typeof ROW_PARENT;
  pages: z.ZodArray<z.ZodObject<{ title: z.ZodString; icon: z.ZodOptional<z.ZodNullable<z.ZodString>>; content: z.ZodOptional<z.ZodString>; properties: z.ZodOptional<typeof VALUES> }>>;
  after: typeof AFTER;
}>> = {
  name: 'create-pages',
  capability: 'insert_content',
  title: 'Create pages',
  description:
    'Create up to 20 pages, in the order given, at the top of a teamspace (you must be a member who can edit it), in your own private section, or under a page you can edit. New pages inherit the parent’s permissions. Each page may get a body (`content`, ErNation markdown as fetch returns it); all bodies of one call together hold at most 200,000 characters (`content_too_large`). A page created under a page also appears in the parent’s body as a subpage block. With `parent: {type: "database"}` the pages are rows (needs edit_content): each gets a unique ID and its `properties` (values by property name; fetch the database first). Use for "create/add a page" or "add a row/task/item". / Türkçe: Bir teamspace’e, özel bölümünüze ya da düzenleyebildiğiniz bir sayfanın altına en çok 20 sayfa ekler (isteğe bağlı markdown gövdesiyle); izinler üstten gelir. Veritabanına satır ekler (`properties` alan adlarıyla).',
  inputSchema: z.object({
    parent: ROW_PARENT,
    pages: z
      .array(
        z.object({
          title: z.string().max(2000).describe('Title; Turkish letters and emoji are kept. / Başlık.'),
          icon: z.string().max(100).nullable().optional().describe('An emoji icon. / Emoji simge.'),
          content: MARKDOWN.optional(),
          properties: VALUES.optional(),
        }),
      )
      .min(1)
      .max(MAX_CREATE)
      .describe('The pages, in order. / Sayfalar, sırasıyla.'),
    after: AFTER,
  }),
  annotations: { readOnlyHint: false, destructiveHint: false },
  async run(ctx, { parent, pages, after }) {
    // All bodies of a call together stay within one write's limit (Worker CPU: the request is
    // parsed and relayed whole), checked before any page exists, so a refusal creates nothing.
    if (pages.reduce((n, p) => n + (p.content?.length ?? 0), 0) > MAX_MARKDOWN_CHARS) fail(413, 'content_too_large', { params: { max: MAX_MARKDOWN_CHARS } });
    // A body holding a hidden reference's placeholder is refused before any page exists (P7-R63, P7-R64; the room refuses it too).
    if (pages.some((p) => p.content !== undefined && holdsPlaceholder(p.content))) fail(400, 'hidden_placeholder_in_body');
    const ids = await resolveIds(ctx, [parent.type === 'teamspace' ? undefined : parent.id, after]);
    const ref = parentRef(ctx, parent, ids);
    // Rows: a database parent, or values given (createPages refuses them under anything but a database).
    const asRows = parent.type === 'database' || pages.some((p) => p.properties !== undefined);
    // Values naming staged uploads (`{ name, file_upload }`, Task 7) are written once each row exists
    // and its uploads are attached to it.
    const uploading = pages.map((p) => Object.fromEntries(Object.entries(p.properties ?? {}).filter(([, v]) => holdsUpload(v))));
    const items = pages.map((p) => {
      const rest = p.properties ? Object.fromEntries(Object.entries(p.properties).filter(([, v]) => !holdsUpload(v))) : undefined;
      return { title: p.title, icon: p.icon ?? undefined, ...(rest ? { properties: rest } : {}) };
    });
    const made = await createPages(ctx.db, ctx.me, ref, items, afterRef(after, ids), { env: ctx.env, ...(asRows ? { rows: { origin: ctx.origin } } : {}) });
    const rows = made.map((j) => JSON.parse(j) as PageJson);
    const out = { pages: rows.map((p) => ({ ...pageOut(ctx.origin, p), ...(p.unique_id !== undefined ? { unique_id: p.unique_id } : {}) })) };
    if (ref.kind === 'page') {
      const subpages = rows.filter((p) => p.kind === 'page').map((p) => ({ id: p.id, title: p.title }));
      ctx.waitUntil(appendSubpages(ctx.env, ref.id, subpages, ctx.me.id));
    }
    for (const [i, p] of rows.entries()) {
      const later = uploading[i] ?? {};
      if (Object.keys(later).length === 0) continue;
      const files = await resolveFileUploads(ctx.env, ctx.me, p.id, later).catch((e: unknown) => {
        throw new PartialError(e instanceof HTTPException ? e : unexpectedRefusal(e), out);
      });
      try {
        unwrap(await workspace(ctx.env).writeValues(callerOf(ctx.me), p.id, files.values, { agent: { origin: ctx.origin } }));
      } catch (e) {
        await files.undo();
        throw new PartialError(e instanceof HTTPException ? e : unexpectedRefusal(e), out);
      }
    }
    // The caller just created these pages (edit on the parent, unlocked): their bodies go straight to their rooms.
    const writes = rows.flatMap((p, i) => {
      const markdown = pages[i]?.content;
      // A new page has no child database yet: an inline database tag in its body names none of its own (F13).
      return markdown ? [writeRoomContent(ctx.env, p.id, { mode: 'replace', markdown, foreignRefs: refTagIds(markdown), agent: true, ...(ctx.me.connection ? { via: ctx.me.connection.id } : {}) }, ctx.me.id)] : [];
    });
    // Whatever a body write fails with, the pages it made are reported.
    const failed = (await Promise.allSettled(writes)).find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failed) throw new PartialError(failed.reason instanceof HTTPException ? failed.reason : unexpectedRefusal(failed.reason), out);
    return out;
  },
};

const ANCHOR = (where: string) =>
  z
    .string()
    .min(1)
    .max(10_000)
    .optional()
    .describe(`Insert ${where} the top-level block whose markdown starts with this text (as fetch shows it, e.g. "## Değişiklik günlüğü"); it must start exactly one block. / Bu metinle başlayan üst düzey bloğun ${where === 'after' ? 'ardına' : 'önüne'} ekler.`);
const CONTENT = z
  .discriminatedUnion('mode', [
    z.object({
      mode: z.literal('insert').describe('New blocks at an anchor (or at the end); nothing else changes. / Bir çapada (ya da sonda) yeni bloklar.'),
      markdown: MARKDOWN,
      after: ANCHOR('after'),
      before: ANCHOR('before'),
    }),
    z.object({
      mode: z.literal('update').describe('Replace text inside blocks; everything else (ids, comments) stays. / Blok içindeki metni değiştirir; gerisi (yorumlar dahil) kalır.'),
      updates: z
        .array(z.object({
          old_str: z.string().min(1).max(MAX_MARKDOWN_CHARS).describe('Text as fetch shows it, inside one block (not its `##` / `-` marker). / fetch’te göründüğü gibi, tek bloğun içindeki metin.'),
          new_str: z.string().max(MAX_MARKDOWN_CHARS).describe('Its replacement (inline markdown). / Yerine gelecek metin.'),
          replace_all: z.boolean().optional().describe('Replace every match (else old_str must match once). / Tüm eşleşmeleri değiştirir.'),
        }))
        .min(1)
        .describe(`At most ${MAX_MARKDOWN_UPDATES} (more: too_many_edits), applied in order. / En çok ${MAX_MARKDOWN_UPDATES}, sırayla uygulanır.`),
    }),
    z.object({ mode: z.literal('replace').describe('The whole body (comments on it are lost: prefer insert or update). / Tüm gövde.'), markdown: MARKDOWN }),
    z.object({ mode: z.literal('append').describe('After the last block. / Sona ekler.'), markdown: MARKDOWN }),
  ])
  .describe('The body change, at most 200,000 characters. / Gövde değişikliği.');

/**
 * Whether markdown holds a hidden reference's placeholder, read as the room reads it (P7-R71: the
 * markdown reader's tags, any spelling it takes). Only text naming `hidden` (any case) can hold one,
 * so other bodies are not parsed here.
 */
/** Whether an agent's value holds a staged upload (`{ name, file_upload }`, Task 7's /v1/file_uploads). */
const holdsUpload = (v: unknown): boolean => Array.isArray(v) && v.some((f) => typeof f === 'object' && f !== null && typeof (f as { file_upload?: unknown }).file_upload === 'string');

const holdsPlaceholder = (markdown: string) => /hidden/i.test(markdown) && hasPlaceholder(markdownToBlocks(markdown, () => crypto.randomUUID()));

const SINCE = (what: string) => z.string().max(64).optional().describe(what);

const updateTool: ToolDef<z.ZodObject<{
  id: typeof PAGE_ID; title: z.ZodOptional<z.ZodString>; icon: z.ZodOptional<z.ZodNullable<z.ZodString>>; locked: z.ZodOptional<z.ZodBoolean>;
  content: z.ZodOptional<typeof CONTENT>; if_unchanged_since: z.ZodOptional<z.ZodString>;
  properties: z.ZodOptional<typeof VALUES>; properties_if_unchanged_since: z.ZodOptional<z.ZodString>;
}>> = {
  name: 'update-page',
  capability: 'update_content',
  title: 'Change a page',
  description:
    'Rename a page, change or remove its emoji icon, lock or unlock it (needs edit access), change its body (`content`, ErNation markdown as fetch returns it; needs edit_content), or write a database row’s `properties` (values by property name; needs edit_content; keys you leave out stay). Body modes: `insert` adds blocks after (`after`) or before (`before`) the one top-level block whose markdown starts with the given text, or at the end; `update` replaces `old_str` with `new_str` inside one block’s text (each must match once unless `replace_all`; an unmatched one comes back in `warnings`); both keep the rest of the body, its comments included, so prefer them; `replace` rewrites the whole body and `append` adds at the end. Pages you cannot see show as <hidden-page>Erişilemeyen sayfa</hidden-page> (or <page hidden>…): such a placeholder stays where it is (edit around it with update); a body holding one is refused (`hidden_placeholder_in_body`) and a replace dropping one too (`content_reference_changed`, with `current_markdown`). At most 50 updates a call (`too_many_edits`). A locked page takes only unlocking (you may unlock and rename or write in one call). For a body change, always pass `if_unchanged_since` = the `edited_at` fetch gave: if someone edited the body since, nothing is written and the error `page_conflict` returns `current_markdown` and its `edited_at`; merge your change into it and try again. Properties have their own clock: pass `properties_if_unchanged_since` = the `properties_edited_at` fetch or query gave; a conflict returns `current_properties` and `properties_edited_at`. Properties are written before the body; if the body is then refused, the error says `properties: "written"`. People editing the page see the change at once. Use for "rename/change/write/add to a page" or "set a row’s status/date/…". / Türkçe: Sayfanın adını, simgesini, kilidini, gövdesini (markdown; insert: bir çapanın ardına/önüne ekle, update: blok içindeki metni değiştir, ikisi de yorumları korur; replace: tümünü değiştir; append: sona ekle) ya da satırın alanlarını (adlarıyla) değiştirir; gövde için fetch’in edited_at değerini if_unchanged_since, alanlar için properties_edited_at değerini properties_if_unchanged_since olarak verin.',
  inputSchema: z.object({
    id: PAGE_ID,
    title: z.string().max(2000).optional().describe('New title. / Yeni başlık.'),
    icon: z.string().max(100).nullable().optional().describe('New emoji icon; null removes it. / Yeni simge; null kaldırır.'),
    locked: z.boolean().optional().describe('Lock (true) or unlock (false). / Kilitle ya da kilidi aç.'),
    content: CONTENT.optional(),
    if_unchanged_since: SINCE('ISO 8601 time, the edited_at fetch returned: the body is written only if nobody edited it after that (the body only). / fetch’in verdiği edited_at; o andan sonra gövde değiştiyse yazılmaz.'),
    properties: VALUES.optional(),
    properties_if_unchanged_since: SINCE('ISO 8601 time, the properties_edited_at fetch or query returned: the properties are written only if none changed after that. / fetch’in verdiği properties_edited_at; o andan sonra alanlar değiştiyse yazılmaz.'),
  }),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  async run(ctx, { id: raw, title, icon, locked, content, if_unchanged_since, properties, properties_if_unchanged_since }) {
    const id = await pageId(ctx, raw);
    const since = sinceOf(if_unchanged_since);
    const propsSince = sinceOf(properties_if_unchanged_since);
    const body: Record<string, unknown> = {};
    if (title !== undefined) body.title = title;
    if (icon !== undefined) body.icon = icon;
    if (locked !== undefined) body.locked = locked;
    const fields = Object.keys(body).length > 0;
    const patch = async () => pageOut(ctx.origin, (JSON.parse(await patchPage(ctx.db, ctx.me, id, body, notifyRoom(ctx, id), rowTouched(ctx))) as { page: PageJson }).page);
    if (properties === undefined && content === undefined) return { page: await patch() };

    // What is written so far, named in a refusal of a later step (PartialError).
    const done: Record<string, unknown> = {};
    const step = async <T>(fn: () => Promise<T>, conflict?: (e: unknown) => Record<string, unknown> | null): Promise<T> => {
      try {
        return await fn();
      } catch (e) {
        const extra = conflict?.(e) ?? null;
        if (e instanceof HTTPException && (extra || Object.keys(done).length > 0)) throw new PartialError(e, { ...done, ...(extra ?? {}) });
        throw e;
      }
    };
    // Unlocking (and the other fields) comes first, locking last: a locked page takes no writes.
    if (fields && locked !== true) done.page = await step(patch);
    let row: AgentRow | null = null;
    if (properties !== undefined) {
      const text = await step(
        async () => {
          // A files value naming a staged upload (`{ name, file_upload }`, Task 7) attaches it to the
          // row first; a refused write stages it again.
          const files = await resolveFileUploads(ctx.env, ctx.me, id, properties);
          try {
            return unwrap(
              await workspace(ctx.env).writeValues(callerOf(ctx.me), id, files.values, {
                ...(propsSince !== undefined ? { ifUnchangedSince: propsSince } : {}),
                agent: { origin: ctx.origin },
              }),
            );
          } catch (e) {
            await files.undo();
            throw e;
          }
        },
        (e) => (e instanceof PropertiesConflict ? { current_properties: e.properties, properties_edited_at: iso(e.editedAt) } : null),
      );
      row = (JSON.parse(text) as { row: AgentRow }).row;
      done.properties = 'written';
      done.properties_edited_at = row.properties_edited_at;
    }
    let edited: string | undefined;
    let warnings: string[] | undefined;
    let page = (done.page as Record<string, unknown> | undefined) ?? null;
    if (content !== undefined) {
      const r = await step(
        () =>
          editContentWithPage({ ...ctx.env, DB: ctx.db }, ctx.me, id, content.mode === 'append' ? { mode: 'insert', markdown: content.markdown } : content, {
            ifUnchangedSince: since,
            origin: ctx.origin,
            lang: 'tr',
          }),
        (e) => (e instanceof ContentConflict ? { current_markdown: e.markdown, edited_at: iso(e.editedAt) } : null),
      );
      edited = iso(r.edited_at);
      warnings = r.warnings;
      done.edited_at = edited;
      page ??= pageOut(ctx.origin, { id: r.page.id, title: r.page.title, icon: r.page.icon, kind: r.page.kind, level: r.level as PageJson['level'], locked: r.page.locked === 1 });
    }
    if (fields && locked === true) page = await step(patch);
    // A properties-only write: the row as pageOut shows pages (a row takes writes only while unlocked).
    page ??= row && { ...pageOut(ctx.origin, { id: row.id, title: row.title, icon: row.icon, kind: 'row', level: row.level, locked: false }), unique_id: row.unique_id };
    return {
      page,
      ...(edited !== undefined ? { edited_at: edited, warnings: warnings ?? [] } : {}),
      ...(row ? { properties: row.properties, ...(row.hidden_pages ? { hidden_pages: row.hidden_pages } : {}), properties_edited_at: row.properties_edited_at } : {}),
    };
  },
};

/** A lock change through MCP reaches the page's open editors like one from the web app. */
const notifyRoom = (ctx: ToolCtx, id: string) => (meta: PageMetaOut) => ctx.waitUntil(sendPageMeta(ctx.env, id, meta));
/** A row's title, trash or restore bypasses the Workspace DO: it catches up after the call, as for REST (P4-R60 M5). */
const rowTouched = (ctx: ToolCtx) => (dbId: string) =>
  ctx.waitUntil(workspace(ctx.env).touched(dbId, ctx.me.connection ? { id: ctx.me.id, connection: { id: ctx.me.connection.id } } : { id: ctx.me.id }));

// --- query, create-database, update-database ---------------------------------------------------

const PROPERTY_NAME = z.string().min(1).max(200);

/** A SQL parameter: text, a number, a checkbox (true/false read as '__YES__'/'__NO__') or NULL. */
const SQL_PARAM = z.union([z.string().max(SQL_MAX_QUERY_CHARS), z.number(), z.boolean(), z.null()]);

const QUERY_IN = z
  .object({
    mode: z
      .enum(['rows', 'sql'])
      .optional()
      .describe('rows (default): `database` with filter/sorts/group_by. sql: read-only SQLite over `data_sources` with `query` and `params`. / rows (varsayılan) ya da sql.'),
    database: PAGE_ID.optional().describe('rows mode: the database (page id, link or collection:// URL). / rows kipi: veritabanı.'),
    filter: z
      .record(z.string(), z.unknown())
      .optional()
      .describe(
        '{property, condition, value}, or {and: [...]} / {or: [...]}. Conditions: equals, does_not_equal, contains, does_not_contain, starts_with, ends_with, greater_than, greater_than_or_equal_to, less_than, less_than_or_equal_to, before, after, on_or_before, on_or_after, between {start, end}, past_week, this_week, next_week, past_month, this_month, next_month, past_year, this_year, next_year, is_empty, is_not_empty. Dates "YYYY-MM-DD" or {relative: "today"}; status also "group:to_do|in_progress|complete"; people "me". / Filtre.',
      ),
    sorts: z
      .array(z.object({ property: z.string().max(200).optional(), timestamp: z.enum(['created_time', 'last_edited_time']).optional(), direction: z.enum(['ascending', 'descending']) }))
      .max(10)
      .optional()
      .describe('First sort first. / Sıralama.'),
    group_by: z.object({ property: z.string().max(200), by: z.unknown().optional() }).optional().describe('Group rows by a property. / Gruplama.'),
    view: z.string().max(200).optional().describe('A view id or name: its filter, sorts and groups (yours replace them). / Görünüm kimliği ya da adı.'),
    properties: z.array(z.string().max(200)).max(100).optional().describe('Return only these properties. / Yalnız bu alanlar.'),
    page_size: z.number().int().min(1).max(100).optional().describe('Rows per call, 1–100 (default 100). / Sayfa boyu.'),
    cursor: z.string().max(400).optional().describe('next_cursor of the previous call. / Önceki çağrının next_cursor değeri.'),
    data_sources: z
      .array(z.string().min(1).max(500))
      .min(1)
      .max(100)
      .optional()
      .describe(`sql mode: up to ${SQL_MAX_SOURCES} data sources (collection://<id> as fetch shows it, or a database id/link); each is a table named "collection://<id>". / sql kipi: veri kaynakları.`),
    query: z
      .string()
      .min(1)
      .max(SQL_MAX_QUERY_CHARS)
      .optional()
      .describe('sql mode: one read-only SQLite statement (SELECT / WITH … SELECT), e.g. SELECT "Durum", count(*) FROM "collection://<id>" GROUP BY 1. Quote names with double quotes. / sql kipi: tek salt okunur SQLite sorgusu.'),
    params: z.array(SQL_PARAM).max(SQL_MAX_PARAMS).optional().describe('sql mode: values for the ? placeholders, in order. / sql kipi: ? yer tutucularının değerleri.'),
  })
  .refine((a) => (a.database === undefined) !== (a.data_sources === undefined), { message: 'Give exactly one of `database` (mode rows) and `data_sources` (mode sql).' })
  .refine((a) => ((a.mode ?? (a.data_sources ? 'sql' : 'rows')) === 'sql') === (a.data_sources !== undefined), { message: 'mode sql takes `data_sources`; mode rows takes `database`.' })
  .refine((a) => a.data_sources === undefined || a.query !== undefined, { message: 'mode sql needs `query`.' });

/** One `data_sources` argument: a `collection://` URL's id, or a database id or link. */
function sourceId(v: string): string {
  return collectionId(v) ?? directId(v) ?? fail(404, 'page_not_found');
}

/**
 * MCP `query` mode `sql` (Plan 7 Task 8, spec §8): the caller's level on each data source in one D1
 * read (a `collection://` id is the database whose `data_source_id` it is, else the database's own
 * id), checked as the rows mode checks its database (not visible, trashed or template content:
 * page_not_found; a page that is no database: not_a_database), then one Workspace DO call. The DO
 * builds the tables of the caller's visible rows and runs the statement in the caller's SqlRunner.
 */
async function sqlQuery(ctx: ToolCtx, sources: string[], query: string, params: (string | number | boolean | null)[]): Promise<RawJson> {
  if (sources.length > SQL_MAX_SOURCES) fail(400, 'sql_too_many_tables', { params: { max: SQL_MAX_SOURCES } });
  const ids = sources.map(sourceId);
  const found = await ctx.db
    .prepare(
      `SELECT x.key AS i, p.id, p.kind, p.trashed_at, p.template, p.under_template, ${rankOnPageSql('p', '?2')} AS r
       FROM json_each(?1) x
       JOIN pages p ON p.id = COALESCE((SELECT d.page_id FROM databases d WHERE d.data_source_id = x.value), x.value)`,
    )
    .bind(JSON.stringify(ids), ctx.me.id)
    .all<{ i: number; id: string; kind: string; trashed_at: number | null; template: number; under_template: number; r: number }>();
  const byIndex = new Map(found.results.map((f) => [f.i, f] as const));
  const dbIds: string[] = [];
  const levels: Level[] = [];
  for (const i of ids.keys()) {
    const f = byIndex.get(i);
    // Hidden, trashed, missing and template content (P7-R57, P7-R68) all answer as a missing page.
    if (!f || f.r <= 0 || f.trashed_at !== null || f.template || f.under_template) fail(404, 'page_not_found');
    if (f.kind !== 'database') fail(400, 'not_a_database');
    dbIds.push(f.id);
    levels.push(levelOf(f.r));
  }
  return new RawJson(unwrap(await workspace(ctx.env).sql(callerOf(ctx.me), dbIds, query, params, { levels, origin: ctx.origin })));
}

const queryTool: ToolDef<typeof QUERY_IN> = {
  name: 'query',
  capability: 'read_content',
  title: 'Query a database',
  description:
    'mode rows (default): the rows of a database you can see, filtered, sorted and grouped, at most 100 per call (`page_size`; then `next_cursor`, passed back as `cursor`). Name properties, options and people by name or email, as fetch shows them. Each row comes with `id`, `url`, `title`, `properties` by name, `hidden_pages` (relation targets you cannot see) and `properties_edited_at`; `total` counts every match; with `group_by` at most 1000 groups (`groups_truncated`, `groups_total` and a `note` when more were cut). Use for "list/find/count tasks where…". ' +
    `mode sql: one read-only SQLite statement over up to ${SQL_MAX_SOURCES} data sources (\`data_sources\`), each a table named "collection://<id>" holding the rows you can see: columns \`url\`, \`createdTime\`, then one per property by name (a property named id or url is "userDefined:<name>"; a date is "date:<Name>:start", ":end", ":is_datetime"; a checkbox '__YES__'/'__NO__'; select/status the option name; multi_select, people (ids), relation (row URLs) and files JSON arrays). Answers { columns, rows (at most 100), has_more }; bind values with ? and \`params\`. Use for counts, sums and joins across databases. ` +
    '/ Türkçe: rows kipi veritabanının görebildiğiniz satırlarını süzer, sıralar, gruplar (en çok 100 satır, devamı next_cursor ile); sql kipi görebildiğiniz satırlar üzerinde salt okunur SQLite sorgusu çalıştırır.',
  inputSchema: QUERY_IN,
  annotations: { readOnlyHint: true },
  async run(ctx, args) {
    if (args.data_sources !== undefined) return sqlQuery(ctx, args.data_sources, args.query!, args.params ?? []);
    // A view by id or name, looked up by D1 in the access batch (the Worker never reads the views).
    const viewStmt = (id: string) =>
      args.view === undefined
        ? []
        : [ctx.db.prepare(`SELECT v.value ->> '$.id' AS id FROM databases d, json_each(d.views) v WHERE d.page_id = ?1 AND (v.value ->> '$.id' = ?2 OR v.value ->> '$.name' = ?2) LIMIT 1`).bind(id, args.view)];
    // A direct id that names no page may be a data source id: then its database (P7-R14/F7).
    const { id, access, extra } = await accessOrDataSource(ctx, await pageId(ctx, args.database!), viewStmt);
    // A read: the reader's level without the import cap (P8-R74).
    const { page, readLevel: level } = requireLive(access, 'view');
    // A database under a template (P6-R68) is template content: not found, as the DO says too (P7-R57).
    if (page.template || page.under_template) fail(404, 'page_not_found');
    if (page.kind !== 'database') fail(400, 'not_a_database');
    const viewId = args.view === undefined ? undefined : ((extra[0]?.results[0] as { id: string } | undefined)?.id ?? fail(400, 'invalid_request'));
    const { database: _db, view: _view, mode: _mode, data_sources: _ds, query: _q, params: _p, ...rest } = args;
    // Names go to the DO as they are (P4-R41): it maps them against the schema it holds.
    const input = { ...rest, ...(viewId ? { view_id: viewId } : {}), by_name: true, format: 'agent', origin: ctx.origin };
    return new RawJson(unwrap(await workspace(ctx.env).query(callerOf(ctx.me), id, input, { level })));
  },
};

const OPTION_IN = z.union([
  z.string().max(200),
  z.object({
    name: z.string().max(200),
    color: z.string().max(20).optional(),
    group: z.enum(STATUS_GROUPS).optional().describe('status only (default to_do). / yalnız durum.'),
  }),
]);
/** The levels a people property's `row_access` may give (Plan 5b); `none` gives nothing, as null does. */
const GRANT_LEVELS = ['view', 'comment', 'edit_content', 'edit', 'full'] as const;
const PROPERTY_FIELDS = {
  row_access: z
    .enum(GRANT_LEVELS)
    .nullable()
    .optional()
    .describe('people only: the level every person listed in this property gets on that row\'s page (view, comment, edit_content, edit, full), or null for none. Setting or changing it needs full on the database; at most 2,000 (row, person) grants at once. / Yalnız kişi: bu alanda adı geçen herkesin o satırda alacağı düzey (null: yok); ayarlamak veritabanında full ister; tek seferde en çok 2.000 (satır, kişi) izni.'),
  options: z.array(OPTION_IN).max(200).optional().describe('select, multi_select, status: option names (or {name, color, group}). / Seçenekler.'),
  format: z.string().max(40).optional().describe('number: number, number_with_commas, percent, lira, euro, dollar… / Sayı biçimi.'),
  date_format: z.string().max(20).optional().describe('date: full, short, mdy, dmy, ymd, relative. / Tarih biçimi.'),
  expression: z.string().max(20000).optional().describe('formula: Notion formula, e.g. prop("Puan") * 2. / Formül.'),
  relation: z
    .object({
      database: PAGE_ID,
      two_way: z.boolean().optional(),
      partner: PROPERTY_NAME.optional().describe('With two_way: the other side\'s name. In the same database it is a second property (e.g. "Önce" ↔ "Sonra"); left out, a relation to the same database is its own other side. / Karşı alanın adı.'),
      limit: z.literal(1).nullable().optional(),
    })
    .optional()
    .describe('relation: the related database; two_way adds the other side there (in change_type, false removes it and its values). / İlişki.'),
  rollup: z
    .object({ relation: PROPERTY_NAME, property: PROPERTY_NAME, function: z.enum(ROLLUP_FUNCTIONS) })
    .optional()
    .describe('rollup: a relation property here, a property of the related database, a function. / Toplama.'),
  prefix: z.string().max(10).nullable().optional().describe('unique_id: an ID prefix such as GOREV or ABC-DEF (capital letters, digits, hyphens inside). / Kimlik öneki.'),
};
const TYPE_IN = z.enum([...PROPERTY_TYPES, 'phone_number']);
const PROPERTY_IN = z.object({ name: PROPERTY_NAME, type: TYPE_IN, ...PROPERTY_FIELDS });
type PropertyIn = z.infer<typeof PROPERTY_IN>;
type OptionIn = z.infer<typeof OPTION_IN>;
const CHANGE = z.union([
  z.object({ add: PROPERTY_IN }),
  z.object({ rename: z.object({ property: PROPERTY_NAME, name: PROPERTY_NAME }) }),
  z.object({ change_type: z.object({ property: PROPERTY_NAME, type: TYPE_IN, ...PROPERTY_FIELDS }) }),
  z.object({ delete: PROPERTY_NAME }),
  z.object({ add_options: z.object({ property: PROPERTY_NAME, options: z.array(OPTION_IN).min(1).max(200) }) }),
  z.object({ sub_items: z.boolean() }),
]);
type Change = z.infer<typeof CHANGE>;

/** Our type name for Notion's (P4-R8: `phone_number` is our `phone`). */
const ourType = (t: string) => (t === 'phone_number' ? 'phone' : t);

/** A property by name: the exact name, else the one name equal ignoring case (as the Workspace DO reads names). */
function propByName(schema: Schema, name: string): PropertyDef {
  const exact = schema.properties.find((p) => p.name === name);
  if (exact) return exact;
  const like = schema.properties.filter((p) => foldCase(p.name) === foldCase(name));
  return like.length === 1 ? like[0]! : fail(404, 'property_not_found', { params: { property: name } });
}

/** Option inputs as a config: names (and colors); status options get ids so their groups can name them. */
function optionsConfig(type: string, list: OptionIn[], keep: { id: string; name: string; color: string }[] = [], groups?: { id: StatusGroupId; option_ids: string[] }[]) {
  const opts = list.map((o) => (typeof o === 'string' ? { name: o } : o));
  if (type !== 'status') return { options: [...keep, ...opts.map(({ name, color }) => (color ? { name, color } : { name }))] };
  const made = opts.map((o) => ({ id: randomId(), name: o.name, ...(o.color ? { color: o.color } : {}), group: o.group ?? 'to_do' }));
  return {
    options: [...keep, ...made.map(({ group: _g, ...o }) => o)],
    groups: STATUS_GROUPS.map((g) => ({ id: g, option_ids: [...(groups?.find((x) => x.id === g)?.option_ids ?? []), ...made.filter((o) => o.group === g).map((o) => o.id)] })),
  };
}

/** A database being changed by name: its schema and, by database id, other databases' property names (read when a rollup needs them). */
type SchemaState = { id: string; schema: Schema; names: Map<string, Record<string, string>> };

/**
 * Loads, in one D1 call, the property names (`{id: name}`) of the databases `dbIds` the caller can
 * see that `st` does not hold yet; one the caller cannot see stays missing (namesOf: not found).
 */
async function loadNames(ctx: ToolCtx, st: SchemaState, dbIds: string[]): Promise<void> {
  const want = [...new Set(dbIds)].filter((id) => id !== st.id && !st.names.has(id));
  if (want.length === 0) return;
  const r = await ctx.db.prepare(
    `SELECT d.page_id AS id, (SELECT json_group_object(t.value ->> '$.id', t.value ->> '$.name') FROM json_each(d.schema, '$.properties') t) AS names
     FROM json_each(?1) j CROSS JOIN databases d CROSS JOIN pages p
     WHERE d.page_id = j.value AND p.id = d.page_id AND p.trashed_at IS NULL AND ${rankOnPageSql('p', '?2')} > 0`,
  ).bind(JSON.stringify(want), ctx.me.id).all<{ id: string; names: string }>();
  for (const row of r.results) st.names.set(row.id, JSON.parse(row.names) as Record<string, string>);
}

/** The property names of database `dbId` (loaded beforehand by loadNames); one the caller cannot see → page_not_found. */
function namesOf(st: SchemaState, dbId: string): Record<string, string> {
  if (dbId === st.id) return Object.fromEntries(st.schema.properties.map((p) => [p.id, p.name]));
  return st.names.get(dbId) ?? fail(404, 'page_not_found');
}

/** A property input (create-database, add, change_type) as the schema API takes it: our type, its config by ids. */
function propertyInput(st: SchemaState, p: Omit<PropertyIn, 'name'>, ids: Ids): { type: string; config: Record<string, unknown>; two_way?: boolean; partner_name?: string } {
  const type = ourType(p.type);
  const config: Record<string, unknown> = {};
  if (p.options) Object.assign(config, optionsConfig(type, p.options));
  if (p.format !== undefined) config.format = p.format;
  if (p.date_format !== undefined) config.date_format = p.date_format;
  if (p.expression !== undefined) config.expression = p.expression;
  if (p.prefix !== undefined) config.prefix = p.prefix;
  if (p.row_access !== undefined) config.row_access = p.row_access;
  if (p.relation) {
    config.target = ids(p.relation.database);
    if (p.relation.limit !== undefined) config.limit = p.relation.limit;
  }
  if (p.rollup) {
    const rel = propByName(st.schema, p.rollup.relation);
    if (rel.type !== 'relation') fail(400, 'invalid_schema');
    const names = namesOf(st, rel.config.target);
    const want = p.rollup.property;
    const ids = Object.keys(names);
    const target = ids.find((id) => names[id] === want) ?? (ids.filter((id) => foldCase(names[id]!) === foldCase(want)).length === 1 ? ids.find((id) => foldCase(names[id]!) === foldCase(want)) : undefined);
    if (!target) fail(404, 'property_not_found', { params: { property: want } });
    Object.assign(config, { relation: rel.id, target, function: p.rollup.function });
  }
  return {
    type, config,
    ...(p.relation?.two_way !== undefined ? { two_way: p.relation.two_way } : {}),
    ...(p.relation?.partner !== undefined ? { partner_name: p.relation.partner } : {}),
  };
}

/** Property names a change needs to exist (they may be added or renamed earlier in the same call). */
function namesUsed(c: Change): string[] {
  if ('rename' in c) return [c.rename.property];
  if ('change_type' in c) return [c.change_type.property, ...(c.change_type.rollup ? [c.change_type.rollup.relation] : [])];
  if ('delete' in c) return [c.delete];
  if ('add_options' in c) return [c.add_options.property];
  if ('add' in c) return c.add.rollup ? [c.add.rollup.relation] : [];
  return [];
}

/** One change by name → a schema operation (schema-ops.ts) by id. */
function opOf(st: SchemaState, c: Change, ids: Ids): Record<string, unknown> {
  if ('add' in c) {
    const { type, config, two_way, partner_name } = propertyInput(st, c.add, ids);
    return { op: 'add', property: { name: c.add.name, type, config, ...(two_way !== undefined ? { two_way } : {}), ...(partner_name !== undefined ? { partner_name } : {}) } };
  }
  if ('rename' in c) return { op: 'update', id: propByName(st.schema, c.rename.property).id, name: c.rename.name };
  if ('change_type' in c) {
    const { property, ...rest } = c.change_type;
    const { type, config, two_way, partner_name } = propertyInput(st, rest, ids);
    // relation.two_way: true makes the other side there (filled from the links), false removes it and its values (Task 9b).
    return { op: 'change_type', id: propByName(st.schema, property).id, type, config, ...(two_way !== undefined ? { two_way } : {}), ...(partner_name !== undefined ? { partner_name } : {}) };
  }
  if ('delete' in c) return { op: 'delete', id: propByName(st.schema, c.delete).id };
  if ('add_options' in c) {
    const prop = propByName(st.schema, c.add_options.property);
    if (prop.type !== 'select' && prop.type !== 'multi_select' && prop.type !== 'status') fail(400, 'invalid_schema');
    const keep = prop.config.options.map((o) => ({ id: o.id, name: o.name, color: o.color }));
    // A name the property already has is kept as it is (adding it again changes nothing).
    const have = new Set(keep.map((o) => o.name));
    const added = c.add_options.options.filter((o) => !have.has((typeof o === 'string' ? o : o.name).trim()));
    return { op: 'update', id: prop.id, config: optionsConfig(prop.type, added, keep, prop.type === 'status' ? prop.config.groups : undefined) };
  }
  return { op: 'sub_items', on: c.sub_items };
}

/**
 * The schema-operation calls `changes` take, in order: up to 20 per call, all or none per call.
 * A change naming a property an earlier change of the same call adds or renames starts a new call
 * (that property must exist first). Pure: the subrequest budget is checked on it before anything
 * is written.
 */
function batchesOf(changes: Change[]): Change[][] {
  const out: Change[][] = [];
  let cur: Change[] = [];
  const pending = new Set<string>();
  for (const c of changes) {
    if (cur.length >= MAX_SCHEMA_OPS || namesUsed(c).some((n) => pending.has(foldCase(n)))) {
      out.push(cur);
      cur = [];
      pending.clear();
    }
    cur.push(c);
    if ('add' in c) pending.add(foldCase(c.add.name));
    if ('rename' in c) pending.add(foldCase(c.rename.name));
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

/** The databases whose property names the changes' rollups need (a relation added in `changes` or already in `schema`). */
function rollupTargets(schema: Schema, changes: Change[], ids: Ids): string[] {
  const out: string[] = [];
  for (const c of changes) {
    const roll = 'add' in c ? c.add.rollup : 'change_type' in c ? c.change_type.rollup : undefined;
    if (!roll) continue;
    const added = changes.find((x): x is { add: PropertyIn } => 'add' in x && x.add.relation !== undefined && foldCase(x.add.name) === foldCase(roll.relation));
    if (added?.add.relation) {
      try {
        out.push(ids(added.add.relation.database));
      } catch {
        // not found: the change itself says so when it is applied
      }
      continue;
    }
    const rel = schema.properties.find((p) => foldCase(p.name) === foldCase(roll.relation));
    if (rel?.type === 'relation') out.push(rel.config.target);
  }
  return out;
}

/**
 * The free plan allows 50 subrequests (D1 and Durable Object calls) per request (spec §12). Tools
 * that take several steps plan theirs and refuse up front beyond this. The 10 kept back cover what
 * the plans do not count: the connection's authentication (the token or grant read and the
 * person, ~2–3), a write tool's read of the owner's maintenance flag (1, `runValidated`, P8-R101),
 * resolveIds' row-address read (1, only when an argument is an address) and update-database's access
 * read (1): ~6 of 10; keep that reserve honest when a plan changes. The D1 calls a
 * Durable Object makes inside one call (about 4–6 per updateSchema) run under that DO
 * invocation's own subrequest limit, not this request's: each DO call counts once here.
 */
export const SUBREQUEST_BUDGET = 40;

/** Refuses a call whose planned subrequests exceed the budget, before anything is written. */
function checkBudget(ctx: ToolCtx, steps: number): void {
  const max = ctx.budget ?? SUBREQUEST_BUDGET;
  if (steps > max) fail(400, 'too_many_steps', { params: { steps, max } });
}

/**
 * Applies the planned batches through the Workspace DO's schema operations (one DO call each).
 * `applied.n` counts the changes written before a refusal.
 */
async function applyChanges(ctx: ToolCtx, st: SchemaState, batches: Change[][], ids: Ids, applied: { n: number }): Promise<void> {
  for (const batch of batches) {
    const ops = batch.map((c) => opOf(st, c, ids));
    const r = unwrap((await workspace(ctx.env).updateSchema(callerOf(ctx.me), st.id, ops)) as DbResult<{ schema: Schema }>);
    st.schema = r.schema;
    applied.n += batch.length;
  }
}

/** A refusal after part of the work was written, naming it (any failure, not only ours). */
function partial(e: unknown, done: Record<string, unknown>): PartialError {
  return new PartialError(e instanceof HTTPException ? e : unexpectedRefusal(e), done);
}

/** A database as create-database and update-database answer it (one D1 call). */
async function described(ctx: ToolCtx, id: string, page: Record<string, unknown>) {
  const d = describedOf(id, await ctx.db.prepare(describeSql('rollups')).bind(id, ctx.me.id).all());
  return { page, ...(await describedFields(ctx, d)) };
}

const LINKED_ORDER: Record<string, number> = { relation: 0, rollup: 1, formula: 2 };

// The markdown of a description may exceed its 20,000 characters (tags, escapes, astral characters
// counted twice): the cap is a body's, the content limit the store's (P7-R92 F9).
const DESCRIPTION = z.string().max(MAX_MARKDOWN_CHARS).describe('The database’s description under its title, ErNation markdown (inline: bold, links, mentions); "" removes it. / Veritabanının açıklaması.');

const createDatabaseTool: ToolDef<z.ZodObject<{
  parent: typeof PARENT; title: z.ZodOptional<z.ZodString>; icon: z.ZodOptional<z.ZodNullable<z.ZodString>>; description: z.ZodOptional<typeof DESCRIPTION>;
  properties: z.ZodOptional<z.ZodArray<typeof PROPERTY_IN>>;
}>> = {
  name: 'create-database',
  capability: 'insert_content',
  title: 'Create a database',
  description:
    'Create a database (a table of pages with properties) at the top of a teamspace, in your private section or under a page you can edit, with up to 50 properties: title (names the title column, "Ad" by default), rich_text, number, select, multi_select, status, date, people, files, checkbox, url, email, phone_number, relation, rollup, formula, unique_id, created_time, created_by, last_edited_time, last_edited_by, place. The other properties come first in the order given, then the relations, the rollups and the formulas, each in the order given. Answers the database as fetch does. Then add rows with create-pages (parent type "database"). / Türkçe: Bir teamspace’e, özel bölümünüze ya da bir sayfanın altına en çok 50 alanlı bir veritabanı ekler; ilişki, toplama ve formül alanları sona eklenir.',
  inputSchema: z.object({
    parent: PARENT,
    title: z.string().max(2000).optional().describe('The database’s title. / Başlık.'),
    icon: z.string().max(100).nullable().optional().describe('An emoji icon. / Emoji simge.'),
    description: DESCRIPTION.optional(),
    properties: z
      .array(PROPERTY_IN)
      .max(50)
      .optional()
      .describe('Its properties: the others in order, then relations, rollups and formulas. / Alanları; ilişki, toplama ve formül sonda.'),
  }),
  annotations: { readOnlyHint: false, destructiveHint: false },
  async run(ctx, { parent, title, icon, description, properties = [] }) {
    const ids = await resolveIds(ctx, [parent.type === 'teamspace' ? undefined : parent.id, ...properties.map((p) => p.relation?.database)]);
    const ref = parentRef(ctx, parent, ids);
    const titleProp = properties.find((p) => p.type === 'title');
    const plain = properties.filter((p) => p.type !== 'title' && !LINKED_TYPES.has(ourType(p.type) as PropertyDef['type']));
    // Relations first, so rollups can name them; then rollups, then formulas (which may read both).
    const linked = properties.filter((p) => LINKED_TYPES.has(ourType(p.type) as PropertyDef['type'])).sort((a, b) => LINKED_ORDER[a.type]! - LINKED_ORDER[b.type]!);
    const changes: Change[] = linked.map((p) => ({ add: p }));
    const batches = batchesOf(changes);
    const st: SchemaState = { id: '', schema: { properties: [], sub_items: null }, names: new Map() };
    const targets = rollupTargets(st.schema, changes, ids);
    // A related database given by an address that does not resolve is refused before anything exists.
    for (const p of linked) if (p.relation) ids(p.relation.database);
    // Subrequests: createPages (2 D1), the subpage block (1 DO), the rollup targets' names (1 D1),
    // one DO call per batch, the answer (1 D1), a description's page lookups (2 D1). Not counted: authentication and the address read
    // (SUBREQUEST_BUDGET).
    checkBudget(ctx, 2 + (ref.kind === 'page' ? 1 : 0) + (targets.length ? 1 : 0) + batches.length + 1 + (description !== undefined ? 2 : 0));
    const input = plain.map((p) => ({ name: p.name, ...propertyInput(st, p, ids) }));
    const made = await createDatabase(ctx.db, ctx.me, {
      parent: ref, title: title ?? '', ...(icon !== undefined ? { icon } : {}), ...(titleProp ? { title_name: titleProp.name } : {}), properties: input,
      // No stored value: a placeholder or a reference to a page the agent cannot see is refused (P7-R72).
      ...(description !== undefined ? { description: markdownToInline(description) } : {}),
    }, { origin: ctx.origin, merge: 'agent' });
    if (!made.page) fail(500, 'unexpected');
    const out = JSON.parse(made.text) as { page: PageJson; database: { schema: Schema } };
    const page = pageOut(ctx.origin, out.page);
    if (ref.kind === 'page') ctx.waitUntil(appendSubpages(ctx.env, ref.id, [{ id: made.page.id, title: made.page.title }], ctx.me.id));
    const applied = { n: 0 };
    try {
      if (batches.length > 0) {
        st.id = out.page.id;
        st.schema = out.database.schema;
        await loadNames(ctx, st, targets);
        await applyChanges(ctx, st, batches, ids, applied);
      }
      return await described(ctx, out.page.id, page);
    } catch (e) {
      // The database exists: say what it holds (its other properties and the first `n` of these).
      throw partial(e, { page, changes_applied: applied.n, changes_planned: changes.length });
    }
  },
};

const updateDatabaseTool: ToolDef<z.ZodObject<{ id: typeof PAGE_ID; title: z.ZodOptional<z.ZodString>; description: z.ZodOptional<typeof DESCRIPTION>; changes: z.ZodArray<typeof CHANGE> }>> = {
  name: 'update-database',
  capability: 'update_content',
  title: 'Change a database’s properties',
  description:
    'Change a database’s properties by name, up to 20 changes in order: {add: {name, type, …}}, {rename: {property, name}}, {change_type: {property, type, …}} (values are converted), {delete: "name"} (its values go), {add_options: {property, options}}, {sub_items: true|false}; `title` renames the database. Needs edit access. Deleting a property or changing its type changes every row: confirm with the user first. Answers the database as fetch does. / Türkçe: Veritabanının alanlarını adlarıyla ekler, yeniden adlandırır, türünü değiştirir, siler ya da seçenek ekler (en çok 20 değişiklik); silmeden ya da tür değiştirmeden önce kullanıcıya sorun.',
  inputSchema: z.object({
    id: PAGE_ID,
    title: z.string().max(2000).optional().describe('New title. / Yeni başlık.'),
    description: DESCRIPTION.optional(),
    changes: z.array(CHANGE).max(MAX_SCHEMA_OPS).describe('The changes, in order. / Değişiklikler, sırasıyla.'),
  }),
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  async run(ctx, { id: raw, title, description, changes }) {
    const relationDbs = changes.flatMap((c) => ('add' in c ? [c.add.relation?.database] : 'change_type' in c ? [c.change_type.relation?.database] : []));
    const ids = await resolveIds(ctx, [raw, ...relationDbs]);
    const id = ids(raw);
    const { access, extra } = await pageAccess(ctx.db, ctx.me, id, [ctx.db.prepare(describeSql('all')).bind(id, ctx.me.id)]);
    const { page: p, level } = requireLive(access, 'edit');
    const d = describedOf(id, extra[0]);
    if (p.kind !== 'database' || !d) fail(400, 'not_a_database');
    const st: SchemaState = { id, schema: d.schema, names: d.names };
    const batches = batchesOf(changes);
    const targets = rollupTargets(st.schema, changes, ids).filter((t) => t !== id && !st.names.has(t));
    // Subrequests: the title (1 D1, and 1 kept for a room notice: an over-count), new rollup
    // targets' names (1 D1), one DO call per batch, the answer (1 D1). Not counted: authentication,
    // the address read and the access read above (SUBREQUEST_BUDGET).
    const patching = title !== undefined || description !== undefined;
    // A description reads which pages it names twice at most (the write's merge, the answer).
    checkBudget(ctx, (patching ? 2 : 0) + (description !== undefined ? 2 : 0) + (targets.length ? 1 : 0) + batches.length + 1);
    let page: Record<string, unknown> = pageOut(ctx.origin, { id, title: p.title, icon: p.icon, kind: p.kind, level, locked: p.locked === 1 });
    if (patching) {
      // The title and the description (P7-R78) in one page write.
      if (title !== undefined) page = pageOut(ctx.origin, (JSON.parse(await patchPage(ctx.db, ctx.me, id, { title }, notifyRoom(ctx, id), rowTouched(ctx))) as { page: PageJson }).page);
      // The description (P7-R78): merged against the stored value in the Workspace DO (P7-R92 F3).
      if (description !== undefined) unwrap(await workspace(ctx.env).describe(callerOf(ctx.me), id, { description: markdownToInline(description), merge: 'agent', origin: ctx.origin }));
    }
    const applied = { n: 0 };
    try {
      await loadNames(ctx, st, targets);
      await applyChanges(ctx, st, batches, ids, applied);
      return await described(ctx, id, page);
    } catch (e) {
      if (applied.n > 0 || patching) throw partial(e, { page, changes_applied: applied.n });
      throw e;
    }
  },
};

const moveTool: ToolDef<z.ZodObject<{ ids: z.ZodArray<typeof PAGE_ID>; parent: typeof ROW_PARENT; after: typeof AFTER }>> = {
  name: 'move-pages',
  capability: 'update_content',
  title: 'Move pages',
  description:
    'Move up to 3 pages (with everything under them) to a teamspace, your private section, under another page or into a database, in the order given. Into a database a page becomes its row (its title kept, other properties empty or at their defaults; a database goes under a new row named after it); a row moved anywhere else becomes a page and loses its property values (relations naming it are removed). Needs full access on each page and edit on the target (and on a row’s own database); a page never goes under its own child; templates stay in their database. Moving into your private section removes other people’s access to it: ask first. / Türkçe: En çok 3 sayfayı alt sayfalarıyla taşır; veritabanına taşınan sayfa satır olur, dışarı taşınan satır sayfa olur ve alan değerlerini kaybeder; özel bölüme taşımak başkalarının erişimini kaldırır.',
  inputSchema: z.object({
    ids: z.array(PAGE_ID).min(1).max(MAX_MOVE).describe('Pages to move, in order. / Taşınacak sayfalar.'),
    parent: ROW_PARENT,
    after: AFTER,
  }),
  annotations: { readOnlyHint: false, destructiveHint: true },
  async run(ctx, { ids: ids_, parent, after }) {
    // Every row address of the call in one D1 call: 3 moves are 8 round trips with one (MAX_MOVE).
    const ids = await resolveIds(ctx, [...ids_, parent.type === 'teamspace' ? undefined : parent.id, after]);
    const to = parentRef(ctx, parent, ids);
    let prev = afterRef(after, ids);
    const moved: ReturnType<typeof pageOut>[] = [];
    for (const raw of ids_) {
      const id = ids(raw);
      try {
        const { page } = JSON.parse(
          await movePage(ctx.db, ctx.me, id, { parent: to, ...(prev !== undefined ? { after: prev } : {}) }, (m) => ctx.waitUntil(relinkSubpage(ctx.env, m, ctx.me.id)), {
            env: ctx.env,
            ...(parent.type === 'database' || parent.type === 'page' ? { expect: parent.type } : {}),
          }),
        ) as { page: PageJson };
        moved.push(pageOut(ctx.origin, page));
        prev = id;
      } catch (e) {
        // Moves already made stay; say which, then the refusal.
        if (e instanceof HTTPException && moved.length) throw new PartialError(e, { moved });
        throw e;
      }
    }
    return { pages: moved };
  },
};

const trashTool: ToolDef<z.ZodObject<{ id: typeof PAGE_ID }>> = {
  name: 'trash-page',
  capability: 'update_content',
  title: 'Move a page to the trash',
  description:
    'Move a page and everything under it to the trash (restorable for 30 days). Needs full access; a database row needs edit_content (a locked row: full) and takes its sub-items along. Always confirm with the user before calling, naming the page. / Türkçe: Sayfayı alt sayfalarıyla çöp kutusuna taşır (30 gün geri alınabilir); tam erişim gerekir, veritabanı satırı için içerik düzenleme yeter (kilitliyse tam erişim) ve alt öğeleri de gider; önce kullanıcıya sorun.',
  inputSchema: z.object({ id: PAGE_ID }),
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  run: async (ctx, { id }) => trashPage(ctx.db, ctx.me, await pageId(ctx, id), ctx.env),
};

const restoreTool: ToolDef<z.ZodObject<{ id: typeof PAGE_ID }>> = {
  name: 'restore-page',
  capability: 'update_content',
  title: 'Restore a page from the trash',
  description:
    'Bring a trashed page back where it was, with everything trashed with it (a row: its sub-items) and its permissions. Needs full access; a database row needs edit_content (a locked row: full). Its parent must not be in the trash. / Türkçe: Çöpteki sayfayı alt sayfaları (satırda alt öğeleri) ve izinleriyle eski yerine geri getirir; tam erişim gerekir, veritabanı satırı için içerik düzenleme yeter.',
  inputSchema: z.object({ id: PAGE_ID }),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  run: async (ctx, { id }) => restorePage(ctx.db, ctx.me, await pageId(ctx, id), (p) => ctx.waitUntil(relinkRestored(ctx.env, p, ctx.me.id)), ctx.env),
};

const duplicateTool: ToolDef<z.ZodObject<{ id: typeof PAGE_ID }>> = {
  name: 'duplicate-page',
  capability: 'insert_content',
  title: 'Duplicate a page',
  description:
    `Copy a page right after itself with the same title: its body, sub-pages, child databases with their rows, and files. A database copies as a database (two-way relations to other databases become one-way), a row as a row with its sub-items. Needs view on the page and the right to add a page next to it (edit on its parent; a row: edit_content on its database). At most ${DUPLICATE_MAX_PAGES} pages or rows and 20 MB of bodies per copy, ${DUPLICATES_PER_HOUR} copies an hour (and ${DUPLICATE_ROWS_PER_HOUR} rows written). rewrite_incomplete: some copied bodies still point at the original's sub-pages and files. / Türkçe: Sayfayı aynı başlıkla hemen yanına kopyalar (gövde, alt sayfalar, alt veritabanları satırlarıyla, dosyalar); veritabanı veritabanı, satır alt öğeleriyle satır olarak kopyalanır; en çok ${DUPLICATE_MAX_PAGES} sayfa ya da satır, saatte ${DUPLICATES_PER_HOUR} kopya (ve ${DUPLICATE_ROWS_PER_HOUR} satır yazma).`,
  inputSchema: z.object({ id: PAGE_ID }),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  async run(ctx, { id }) {
    const out = JSON.parse(unwrap(await workspace(ctx.env).duplicatePages(callerOf(ctx.me), await pageId(ctx, id)))) as DuplicateAnswer & { page: PageJson };
    appendCopyBlock(ctx.env, (p) => ctx.waitUntil(p), out, ctx.me.id);
    return { page: pageOut(ctx.origin, out.page), ...(out.rewrite_incomplete ? { rewrite_incomplete: true } : {}) };
  },
};

const listTeamspacesTool: ToolDef<z.ZodObject<Record<string, never>>> = {
  name: 'list-teamspaces',
  capability: 'read_content',
  title: 'List teamspaces',
  description:
    'The teamspaces you can see: open and closed ones, and private ones you belong to, with your role in each (owner, member or none). Guests have none. / Türkçe: Görebildiğiniz teamspace’ler ve rolünüz.',
  inputSchema: z.object({}),
  annotations: { readOnlyHint: true },
  async run({ db, me }) {
    const list = await listTeamspaces(db, me);
    return {
      teamspaces: list.map((t) => ({
        id: t.id, name: t.name, icon: t.icon, description: t.description, access: t.access,
        default: t.is_default === 1, archived: t.archived_at !== null, role: t.role,
      })),
    };
  },
};

const getTeamspaceTool: ToolDef<z.ZodObject<{ id: z.ZodString }>> = {
  name: 'get-teamspace',
  capability: 'read_content',
  title: 'Open a teamspace',
  description:
    'A teamspace’s settings, members, default levels and its top-level pages you can see, in sidebar order. / Türkçe: Teamspace’in ayarları, üyeleri, varsayılan seviyeleri ve görebildiğiniz üst düzey sayfaları (sıralı).',
  inputSchema: z.object({ id: z.string().min(1).max(100).describe('Teamspace id. / Teamspace kimliği.') }),
  annotations: { readOnlyHint: true },
  async run({ db, me, origin }, args) {
    const id = args.id.trim().toLowerCase();
    // One D1 round trip: the teamspace (404 when not visible) and its top pages together.
    const { view: ts, extra } = await teamspaceView(db, me, id, [
      db.prepare(visibleChildrenSql(`c.parent_id = ?1 AND c.parent_kind = 'teamspace'`, MAX_TOP_PAGES + 1)).bind(id, me.id),
    ]);
    const r = { results: (extra[0]?.results ?? []) as PageJson[] };
    const { teamspace: t } = ts;
    return {
      teamspace: { id: t.id, name: t.name, icon: t.icon, description: t.description, access: t.access, archived: t.archived_at !== null, role: t.role, can_manage: t.can_manage },
      members: ts.members,
      levels: ts.levels,
      pages: r.results.slice(0, MAX_TOP_PAGES).map((p) => pageOut(origin, p)),
      more_pages: r.results.length > MAX_TOP_PAGES,
    };
  },
};

const getShareTool: ToolDef<z.ZodObject<{ id: typeof PAGE_ID }>> = {
  name: 'get-share',
  capability: 'read_content',
  title: 'Who has access to a page',
  description:
    'Who can open a page and at which level: inherited or its own permissions, the grants (people, teamspace members/owners, everyone) and pending guest invites. Below full access you see only the grants that let you in. / Türkçe: Sayfaya kimlerin hangi seviyede eriştiğini gösterir.',
  inputSchema: z.object({ id: PAGE_ID }),
  annotations: { readOnlyHint: true },
  run: async (ctx, { id }) => shareState(ctx.db, ctx.me, await pageId(ctx, id)),
};

const shareTool: ToolDef<z.ZodObject<{ id: typeof PAGE_ID; principal: typeof PRINCIPAL; level: typeof LEVEL }>> = {
  name: 'share-page',
  capability: 'update_content',
  title: 'Share a page',
  description:
    'Give a person, a teamspace’s members or owners, or everyone in the workspace a level on a page (none, view, comment, edit_content, edit, full). Needs full access. A private page is shared with people only. Inviting a new guest by an email with no account is done in the app, not here. Confirm with the user before sharing with someone new. / Türkçe: Sayfayı bir kişiyle, teamspace üyeleri/sahipleriyle ya da herkesle paylaşır; yeni kişiyle paylaşmadan önce kullanıcıya sorun.',
  inputSchema: z.object({ id: PAGE_ID, principal: PRINCIPAL, level: LEVEL.describe('The level to give. / Verilecek seviye.') }),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async run(ctx, { id, principal, level }) {
    const r = await putShare(ctx.db, ctx.me, await pageId(ctx, id), { principal: principalOf(principal), level }, ctx.origin);
    return 'url' in r ? { ok: true } : r;
  },
};

const unshareTool: ToolDef<z.ZodObject<{ id: typeof PAGE_ID; principal: typeof PRINCIPAL }>> = {
  name: 'unshare-page',
  capability: 'update_content',
  title: 'Remove access to a page',
  description:
    'Remove one grant from a page (a person, "everyone", "tm:<teamspace>" or "to:<teamspace>"), as get-share lists them. Needs full access; you cannot remove your own full access. / Türkçe: Sayfadan bir erişimi kaldırır; tam erişim gerekir.',
  inputSchema: z.object({ id: PAGE_ID, principal: PRINCIPAL }),
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  async run(ctx, { id, principal }) {
    return deleteShare(ctx.db, ctx.me, await pageId(ctx, id), removalOf(principal));
  },
};

const listUsersTool: ToolDef<z.ZodObject<Record<string, never>>> = {
  name: 'list-users',
  capability: 'read_user_info',
  title: 'List people',
  description:
    'The people of the workspace you may see (name, email, role), to share with or mention them. A guest sees only the people on pages shared with them. / Türkçe: Görebildiğiniz kişiler (ad, e-posta, rol).',
  inputSchema: z.object({}),
  annotations: { readOnlyHint: true },
  // Emails only with read_user_email (a token's user capability; sessions and OAuth hold it): usersJson leaves them out.
  // Placeholders of the Notion import never appear (disabled, so outside listableUserSql): a person
  // named in imported content is no one to share with or mention until they claim it.
  run: async ({ db, me }) => new RawJson(await usersJson(db, me)),
};

const getSelfTool: ToolDef<z.ZodObject<Record<string, never>>> = {
  name: 'get-self',
  capability: null,
  title: 'Who am I',
  description:
    'The person this connection acts for (id, name, email, workspace role) and the connection’s name. Every tool runs with this person’s permissions. / Türkçe: Bağlantının kimin adına çalıştığını ve bağlantının adını verir.',
  inputSchema: z.object({}),
  annotations: { readOnlyHint: true },
  // The connection's own person needs no capability (as /v1/users/me); the email only with read_user_email.
  run: async ({ me }) => ({ id: me.id, name: me.name, ...(hasCapability(me, 'read_user_email') ? { email: me.email } : {}), role: me.role, connection: me.connection?.label ?? null }),
};

/** A refusal after part of the work was done (or with what the caller needs next, as a conflict's current body): the error plus those fields. */
class PartialError extends Error {
  constructor(
    readonly refusal: HTTPException,
    readonly done: Record<string, unknown>,
  ) {
    super('partial');
  }
}

// --- comments (Plan 7 Task 6) ------------------------------------------------------------------

/** Comments get-comments answers at most (`more_comments` says more exist; narrow with `discussion`). */
const MAX_TOOL_COMMENTS = 200;
const COMMENT_MD = z.string().min(1).max(MAX_COMMENT_CHARS).describe('The comment as markdown: text, **bold**, *italic*, links, lists, <mention-user id="…">Name</mention-user>, <mention-page id="…">. / Yorum (markdown).');
const DISCUSSION_ID = z.string().min(1).max(100).describe('A discussion (comment thread) id, as get-comments gives it. / Yorum dizisi kimliği.');
const COMMENT_ID = z.string().min(1).max(100).describe('A comment id, as get-comments gives it. / Yorum kimliği.');
const idArg = (v: string, missing: 'thread_not_found' | 'comment_not_found') => uuidOf(v.trim()) ?? fail(404, missing);

const createCommentTool: ToolDef<z.ZodObject<{ page: typeof PAGE_ID; discussion: z.ZodOptional<typeof DISCUSSION_ID>; markdown: typeof COMMENT_MD }>> = {
  name: 'create-comment',
  capability: 'insert_comments',
  title: 'Comment on a page',
  description:
    'Add a comment to a page you may comment on: a new discussion on the page, or with `discussion` a reply in that discussion. The comment is markdown (paragraphs, lists, bold, italic, links, user and page mentions); it is shown as yours, through this connection, and the people in the discussion are notified. You cannot mention a page you cannot see. Returns the comment id and its discussion. / Türkçe: Sayfaya yorum ekler: yeni bir tartışma ya da `discussion` ile o tartışmaya cevap (markdown); bu bağlantı adıyla görünür, tartışmadakilere bildirim gider.',
  inputSchema: z.object({ page: PAGE_ID, discussion: DISCUSSION_ID.optional(), markdown: COMMENT_MD }),
  annotations: { destructiveHint: false, idempotentHint: false },
  async run(ctx, { page, discussion, markdown }) {
    const { db, me, env, origin } = ctx;
    const pageIdOf = await pageId(ctx, page);
    const parsed = inputRefs({ kind: 'markdown', value: markdown }, origin);
    const commentId = crypto.randomUUID();
    if (discussion !== undefined) {
      const threadId = idArg(discussion, 'thread_not_found');
      const place = await threadPlace(db, threadId);
      if (!place || place.page_id !== pageIdOf) fail(404, 'thread_not_found');
      const { level, visible } = await writeAccess(db, me, pageIdOf, parsed.refs, 'thread_not_found');
      const t = await runOp(env, me, pageIdOf, level, { op: 'add', thread_id: threadId, comment_id: commentId, body: bodyToStore(parsed, null, visible, origin) });
      return { id: commentId, discussion: t.id, page: pageIdOf };
    }
    const { level, visible } = await writeAccess(db, me, pageIdOf, parsed.refs, 'page_not_found');
    const t = await runOp(env, me, pageIdOf, level, {
      op: 'create', thread_id: crypto.randomUUID(), comment_id: commentId, meta: { anchor: 'page' }, body: bodyToStore(parsed, null, visible, origin),
    });
    return { id: commentId, discussion: t.id, page: pageIdOf };
  },
};

type ToolComment = { id: string; author: { id: string; name: string }; created_at: string; edited_at?: string; markdown: string; reactions?: { emoji: string; count: number }[] };
type ToolDiscussion = { id: string; anchor: string; block?: string; property?: string; quote?: string; resolved: boolean; comments: ToolComment[] };

const getCommentsTool: ToolDef<z.ZodObject<{ page: typeof PAGE_ID; include_resolved: z.ZodOptional<z.ZodBoolean>; discussion: z.ZodOptional<typeof DISCUSSION_ID> }>> = {
  name: 'get-comments',
  capability: 'read_comments',
  title: 'Read a page’s comments',
  description:
    'Read the comment discussions of a page you can see: open discussions first, each with its id, what it is attached to (the page, a block, selected text or a row property), whether it is resolved, and its comments in order (id, author, time, markdown, reactions). Resolved discussions only with `include_resolved: true`; one discussion with `discussion`. At most 200 comments (`more_comments`). A page you cannot see is mentioned as "Erişilemeyen sayfa". / Türkçe: Sayfanın yorum tartışmalarını okur (açıklar önce); çözülmüşler `include_resolved: true` ile; en çok 200 yorum.',
  inputSchema: z.object({
    page: PAGE_ID,
    include_resolved: z.boolean().optional().describe('Also resolved discussions (default false). / Çözülmüş tartışmalar da.'),
    discussion: DISCUSSION_ID.optional(),
  }),
  annotations: { readOnlyHint: true },
  async run(ctx, { page, include_resolved, discussion }) {
    const { db, me, origin } = ctx;
    const id = await pageId(ctx, page);
    const thread = discussion === undefined ? undefined : idArg(discussion, 'thread_not_found');
    const rows = commentRowsStmt(db, me, id, { includeResolved: include_resolved === true, thread, limit: MAX_TOOL_COMMENTS });
    const { access, extra } = await pageAccess(db, me, id, [rows]);
    // Hidden, gone, trashed or template content: one answer (P7-R57).
    if (!access || access.level === 'none' || access.page.trashed_at !== null || access.page.template || access.page.under_template) fail(404, 'page_not_found');
    const list = commentList(extra[0], MAX_TOOL_COMMENTS);
    const bodies = list.rows.map(bodyOf);
    const visible = await visibilityOf(db, me, bodies, origin);
    const quotes = hasCapability(me, 'read_content');
    const discussions: ToolDiscussion[] = [];
    list.rows.forEach((r: CommentRow, i) => {
      let d = discussions[discussions.length - 1];
      if (!d || d.id !== r.thread_id) {
        d = {
          id: r.thread_id,
          anchor: r.anchor,
          ...(r.block_id && (r.anchor === 'block' || r.anchor === 'text') ? { block: r.block_id } : {}),
          ...(r.property_id ? { property: r.property_id } : {}),
          ...(quotes && r.anchor === 'text' && r.quote ? { quote: r.quote } : {}),
          resolved: r.resolved === 1,
          comments: [],
        };
        discussions.push(d);
      }
      let reactions: { emoji: string; users: unknown[] }[] = [];
      try {
        reactions = JSON.parse(r.reactions) as typeof reactions;
      } catch {
        // none
      }
      d.comments.push({
        id: r.id,
        author: { id: r.author_id, name: r.author_name },
        created_at: iso(r.created_at),
        ...(r.edited_at !== null ? { edited_at: iso(r.edited_at) } : {}),
        markdown: markdownOf(maskBody(bodies[i]!, visible, origin, 'tr')),
        ...(reactions.length ? { reactions: reactions.map((x) => ({ emoji: x.emoji, count: Array.isArray(x.users) ? x.users.length : 0 })) } : {}),
      });
    });
    return { page: id, discussions, more_comments: list.more };
  },
};

const updateCommentTool: ToolDef<z.ZodObject<{ comment: typeof COMMENT_ID; markdown: typeof COMMENT_MD }>> = {
  name: 'update-comment',
  capability: 'insert_comments',
  title: 'Edit your comment',
  description:
    'Replace the text of one of your own comments with new markdown. A comment that mentions a page you cannot see cannot be edited here (it would lose that mention). / Türkçe: Kendi yorumunuzun metnini yeni markdown ile değiştirir.',
  inputSchema: z.object({ comment: COMMENT_ID, markdown: COMMENT_MD }),
  annotations: { destructiveHint: false, idempotentHint: true },
  async run({ db, me, env, origin }, { comment, markdown }) {
    const id = idArg(comment, 'comment_not_found');
    const place = (await commentPlace(db, id)) ?? fail(404, 'comment_not_found');
    const stored = bodyOf(place);
    const parsed = inputRefs({ kind: 'markdown', value: markdown }, origin, stored);
    const { level, visible } = await writeAccess(db, me, place.page_id, parsed.refs, 'comment_not_found');
    if (place.author_id !== me.id) fail(403, 'forbidden');
    const t = await runOp(env, me, place.page_id, level, { op: 'edit', thread_id: place.thread_id, comment_id: id, body: bodyToStore(parsed, stored, visible, origin) });
    const c = t.comments.find((x) => x.id === id);
    return { id, discussion: place.thread_id, edited_at: c ? iso(c.updatedAt.getTime()) : null };
  },
};

const deleteCommentTool: ToolDef<z.ZodObject<{ comment: typeof COMMENT_ID }>> = {
  name: 'delete-comment',
  capability: 'insert_comments',
  title: 'Delete a comment',
  description:
    'Delete a comment: your own, or anyone’s on a page you can edit. / Türkçe: Bir yorumu siler: kendinizinkini ya da düzenleyebildiğiniz sayfada herhangi birini.',
  inputSchema: z.object({ comment: COMMENT_ID }),
  annotations: { destructiveHint: true, idempotentHint: true },
  async run({ db, me, env }, { comment }) {
    const id = idArg(comment, 'comment_not_found');
    const place = (await commentPlace(db, id)) ?? fail(404, 'comment_not_found');
    const { level } = await writeAccess(db, me, place.page_id, [], 'comment_not_found');
    await runOp(env, me, place.page_id, level, { op: 'delete_comment', thread_id: place.thread_id, comment_id: id, soft: true });
    return { id, discussion: place.thread_id, deleted: true };
  },
};

const resolveTool: ToolDef<z.ZodObject<{ discussion: typeof DISCUSSION_ID; resolved: z.ZodBoolean }>> = {
  name: 'set-discussion-resolved',
  capability: 'insert_comments',
  title: 'Resolve or reopen a discussion',
  description:
    'Resolve a comment discussion (`resolved: true`) or reopen it (`false`) on a page you may comment on. / Türkçe: Bir yorum tartışmasını çözer ya da yeniden açar.',
  inputSchema: z.object({ discussion: DISCUSSION_ID, resolved: z.boolean() }),
  annotations: { destructiveHint: false, idempotentHint: true },
  async run({ db, me, env }, { discussion, resolved }) {
    const id = idArg(discussion, 'thread_not_found');
    const place = (await threadPlace(db, id)) ?? fail(404, 'thread_not_found');
    const { level } = await writeAccess(db, me, place.page_id, [], 'thread_not_found');
    const t = await runOp(env, me, place.page_id, level, { op: resolved ? 'resolve' : 'unresolve', thread_id: id });
    return { discussion: id, resolved: t.resolved };
  },
};

const reactionTool: ToolDef<z.ZodObject<{ comment: typeof COMMENT_ID; emoji: z.ZodString; on: z.ZodBoolean }>> = {
  name: 'set-comment-reaction',
  capability: 'insert_comments',
  title: 'React to a comment',
  description:
    'Add (`on: true`) or remove (`on: false`) your emoji reaction (one emoji, such as 👍) on a comment. / Türkçe: Bir yoruma emoji tepkinizi ekler ya da kaldırır.',
  inputSchema: z.object({ comment: COMMENT_ID, emoji: z.string().min(1).max(16), on: z.boolean() }),
  annotations: { destructiveHint: false, idempotentHint: true },
  async run({ db, me, env }, { comment, emoji, on }) {
    const id = idArg(comment, 'comment_not_found');
    const place = (await commentPlace(db, id)) ?? fail(404, 'comment_not_found');
    const { level } = await writeAccess(db, me, place.page_id, [], 'comment_not_found');
    await runOp(env, me, place.page_id, level, { op: on ? 'react' : 'unreact', thread_id: place.thread_id, comment_id: id, emoji });
    return { id, emoji, on };
  },
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const TOOLS: ToolDef<any>[] = [
  search, fetchTool, createTool, updateTool, moveTool, trashTool, restoreTool,
  listTeamspacesTool, getTeamspaceTool, getShareTool, shareTool, unshareTool, listUsersTool, getSelfTool,
  queryTool, createDatabaseTool, updateDatabaseTool, duplicateTool,
  createCommentTool, getCommentsTool, updateCommentTool, deleteCommentTool, resolveTool, reactionTool,
  // Plan 7 Task 7: views, files, versions and favorites (views-files-tools.ts).
  ...viewsFilesTools({ pageId, resolveIds }),
];
export const TOOL_NAMES = TOOLS.map((t) => t.name);

/** A result that is JSON text already (the Workspace DO's answer, passed through unparsed). */
class RawJson {
  constructor(readonly text: string) {}
}

const text = (v: unknown): ToolResult => ({ content: [{ type: 'text', text: v instanceof RawJson ? v.text : JSON.stringify(v) }], isError: false });

async function errorResult(e: HTTPException, extra: Record<string, unknown> = {}): Promise<ToolResult> {
  const res = e.getResponse();
  let body: { code?: ErrorCode; error?: string; params?: unknown } = {};
  try {
    body = (await res.json()) as typeof body;
  } catch {
    // not one of ours
  }
  const code = body.code ?? 'unexpected';
  return {
    content: [{ type: 'text', text: JSON.stringify({ error: { code, message: body.error ?? errorBody('unexpected').error, status: res.status, ...(body.params ? { params: body.params } : {}) }, ...extra }) }],
    isError: true,
  };
}

/** Runs one tool for `ctx.me` and turns refusals into error results (the SDK has validated `args`). */
export async function runValidated(tool: ToolDef<z.ZodObject>, ctx: ToolCtx, args: unknown): Promise<ToolResult> {
  try {
    if (tool.capability !== null) requireCapability(ctx.me, tool.capability);
    // The owner's maintenance (P8-R101): a tool that writes waits; reads go on. One D1 read.
    if (tool.annotations.readOnlyHint !== true && (restoreModeOn(ctx.env) || (await maintenanceOn(ctx.db)))) fail(503, 'maintenance');
    return text(await tool.run(ctx, args as never));
  } catch (e) {
    if (e instanceof PropertiesConflict) return errorResult(e, { current_properties: e.properties, properties_edited_at: iso(e.editedAt) });
    if (e instanceof HTTPException) return errorResult(e);
    if (e instanceof PartialError) return errorResult(e.refusal, e.done);
    console.error(e);
    return { content: [{ type: 'text', text: JSON.stringify({ error: { code: 'unexpected', message: errorBody('unexpected').error, status: 500 } }) }], isError: true };
  }
}

/** A tool by name with its input checked (for tests and callers outside the MCP server). */
export async function runTool(ctx: ToolCtx, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  const parsed = tool.inputSchema.safeParse(args);
  if (!parsed.success) return { content: [{ type: 'text', text: JSON.stringify({ error: { code: 'invalid_request', message: parsed.error.message } }) }], isError: true };
  return runValidated(tool, ctx, parsed.data);
}
