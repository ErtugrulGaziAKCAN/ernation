import { MAX_MARKDOWN_CHARS, normalizeForSearch, type ErrorCode } from '@ernation/shared';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { myAclsSql, pageAccess, rankOnPageSql, UUID } from '../acl/acl';
import { deleteShare, putShare, shareState } from '../acl/share';
import { listTeamspaces, teamspaceView } from '../acl/teamspaces';
import { errorBody, fail, normalizeEmail } from '../auth/http';
import type { AuthUser } from '../auth/session';
import { appendSubpages, contentWindowStmt, ContentConflict, relinkRestored, relinkSubpage, writeContentWithPage, writeRoomContent } from '../content/content';
import { codePoints, cutPart, FETCH_LOOKAHEAD, FETCH_PART_CHARS, firstCutAfter } from '../content/paging';
import type { Env } from '../env';
import { workspace } from '../databases/stub';
import { createPages, MAX_CREATE, movePage, patchPage, restorePage, trashPage, type PageMetaOut } from '../pages/write';
import { sendPageMeta } from '../rooms/page-room';
import { usersJson } from '../users/routes';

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

/** `env` reaches the page rooms (content writes); `waitUntil` runs work after the response (subpage blocks). */
export type ToolCtx = { db: D1Database; me: AuthUser; origin: string; env: Env; waitUntil: (p: Promise<unknown>) => void };
export type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

type Annotations = { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
type ToolDef<S extends z.ZodObject> = {
  name: string;
  title: string;
  description: string;
  inputSchema: S;
  annotations: Annotations;
  run: (ctx: ToolCtx, args: z.infer<S>) => Promise<unknown>;
};

/**
 * Pages per move-pages call. Each move is two D1 round trips (about 1 ms of
 * Worker CPU each) on top of the identity check: 3 moves measured 7 round
 * trips, ~7.5 ms, inside the free plan's 10 ms; 5 would be ~11.5 ms.
 */
const MAX_MOVE = 3;
const MAX_SEARCH = 20;
const MAX_CHILDREN = 100;
const MAX_TOP_PAGES = 100;

const pageUrl = (origin: string, id: string) => `${origin}/p/${id}`;

const ID_IN = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/;
/** A page id from an id or an ErNation link (…/p/<id>); anything else is not found. */
function pageId(v: string): string {
  const m = ID_IN.exec(v.trim());
  const id = m ? m[0].toLowerCase() : '';
  if (!UUID.test(id)) fail(404, 'page_not_found');
  return id;
}

/** The level and shape of one page row of D1's json_object (pageJson / treePageJson). */
type PageJson = { id: string; title: string; icon: string | null; kind: string; level: string; locked?: boolean; parent_id?: string | null };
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
const PAGE_ID = z.string().min(1).max(500).describe('Page id (UUID) or its ErNation link (…/p/<id>). / Sayfa kimliği ya da bağlantısı.');
const PARENT = z
  .object({
    type: z.enum(['teamspace', 'private', 'page']).describe('teamspace: top of a teamspace; private: your own private section; page: under a page. / teamspace, özel bölümünüz ya da bir sayfanın altı.'),
    id: z.string().max(500).optional().describe('Teamspace id or page id/link; omit for private. / Teamspace ya da sayfa kimliği; özel bölüm için boş bırakın.'),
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

/** A parent reference for the write functions, from the tool's {type, id}. */
function parentRef(ctx: ToolCtx, p: z.infer<typeof PARENT>) {
  if (p.type === 'private') return { kind: 'private', id: ctx.me.id };
  if (!p.id) fail(400, 'invalid_parent');
  if (p.type === 'teamspace') {
    if (!UUID.test(p.id.trim().toLowerCase())) fail(404, 'teamspace_not_found');
    return { kind: 'teamspace', id: p.id.trim().toLowerCase() };
  }
  return { kind: 'page', id: pageId(p.id) };
}
const afterRef = (v: string | null | undefined) => (v === undefined || v === null ? v : pageId(v));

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

/**
 * Search terms for FTS5: folded like the stored copies, each a quoted prefix
 * on the title column. Words under 2 letters are dropped and a lone word needs
 * 3, so no query expands to a prefix that matches most of the workspace
 * (`search_too_short` otherwise).
 */
function ftsQuery(q: string): string {
  const terms = normalizeForSearch(q).split(/[^\p{L}\p{N}]+/u).filter((t) => Array.from(t).length >= 2).slice(0, 8);
  if (!terms.length || (terms.length === 1 && Array.from(terms[0]!).length < 3)) fail(400, 'search_too_short');
  return terms.map((t) => `search_title : "${t.replace(/"/g, '""')}"*`).join(' AND ');
}

const search: ToolDef<z.ZodObject<{ query: z.ZodString; limit: z.ZodOptional<z.ZodNumber> }>> = {
  name: 'search',
  title: 'Search pages',
  description:
    'Find pages by title among the pages you can see (Turkish letters fold: "is agaci" finds "İş Ağacı"); each word matches the start of a title word. At least 3 letters, or 2 per word with several words. Returns up to 20 matches, newest first, with id, title, level and link. Search before you create, so you do not make a duplicate. / Türkçe: Görebildiğiniz sayfalarda başlığa göre arar (Türkçe harfler katlanır); en az 3 harf; en çok 20 sonuç, en yeniler önce.',
  inputSchema: z.object({
    query: z.string().min(1).max(200).describe('Words of the title. / Başlıktan kelimeler.'),
    limit: z.number().int().min(1).max(MAX_SEARCH).optional().describe('At most this many results (default 20). / En çok sonuç (varsayılan 20).'),
  }),
  annotations: { readOnlyHint: true },
  async run({ db, me, origin }, { query, limit }) {
    const match = ftsQuery(query);
    // Visibility is checked inside the FTS scan (newest first), so the scan stops
    // after `limit` pages the caller can see: hidden matches never crowd a
    // visible one out, and rows read grow with the hits returned plus the
    // hidden matches skipped on the way, never with the whole workspace.
    // CROSS JOIN keeps the FTS scan the outer loop: with a plain JOIN SQLite may
    // walk every live page and run MATCH per row (measured: 234 ms vs 0.1 ms
    // for 3,000 matches, worker/bench/mcp-cpu.mjs).
    const r = await db.prepare(
      `WITH my_acl AS MATERIALIZED (${myAclsSql('?1')})
       SELECT p.id, p.title, p.icon, p.kind,
              (CASE (SELECT m.r FROM my_acl m WHERE m.acl_id = p.acl_id)
                 WHEN 5 THEN 'full' WHEN 4 THEN 'edit' WHEN 3 THEN 'edit_content' WHEN 2 THEN 'comment' ELSE 'view' END) AS level
       FROM pages_fts f CROSS JOIN pages p ON p.rid = f.rowid
       WHERE pages_fts MATCH ?2 AND p.trashed_at IS NULL AND p.acl_id IN (SELECT acl_id FROM my_acl)
       ORDER BY f.rowid DESC LIMIT ?3`,
    ).bind(me.id, match, limit ?? MAX_SEARCH).all<PageJson>();
    return { results: r.results.map((p) => pageOut(origin, p)) };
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
const visibleChildrenSql = (where: string, limit: number) =>
  `WITH my_acl AS MATERIALIZED (${myAclsSql('?2')})
   SELECT c.id, c.title, c.icon, c.kind,
          (CASE (SELECT m.r FROM my_acl m WHERE m.acl_id = c.acl_id)
             WHEN 5 THEN 'full' WHEN 4 THEN 'edit' WHEN 3 THEN 'edit_content' WHEN 2 THEN 'comment' ELSE 'view' END) AS level
   FROM pages c
   WHERE ${where} AND c.trashed_at IS NULL AND c.acl_id IN (SELECT acl_id FROM my_acl WHERE r > 0)
   ORDER BY c.position LIMIT ${limit}`;

type Crumb = { id: string | null; title: string | null; icon: string | null; depth: number; seen: number };

const iso = (ms: number) => new Date(ms).toISOString();

type WindowRow = { content: string | null; total: number; edited_at: number };

/**
 * A page body for the AI, one part at a time (Ruling R9: a whole 1.7 MB body measured a p90
 * over the 10 ms CPU limit): at most FETCH_PART_CHARS characters from `offset`, cut between two
 * top-level blocks (content/paging.ts), with the content's own edit time (ISO 8601). When more
 * follows, `more_content` and `next_offset`; the parts concatenate to the whole markdown.
 * A single block longer than the part (rare) is read whole with one more D1 call.
 */
async function bodyOut(db: D1Database, pageId: string, offset: number, res: D1Result | undefined) {
  const row = res?.results[0] as WindowRow | undefined;
  const window = row?.content ?? '';
  const total = row?.total ?? 0;
  const edited_at = iso(row?.edited_at ?? 0);
  if (offset >= total) return { content: '', edited_at, more_content: false };
  let part = cutPart(window, FETCH_PART_CHARS, offset + FETCH_PART_CHARS + FETCH_LOOKAHEAD >= total);
  if (part === null) {
    const rest = await db.prepare('SELECT substr(content_md, ?2) AS content FROM pages WHERE id = ?1').bind(pageId, offset + 1).first<{ content: string | null }>();
    part = firstCutAfter(rest?.content ?? '', FETCH_PART_CHARS);
  }
  const next = offset + codePoints(part);
  return next < total ? { content: part, edited_at, more_content: true, next_offset: next } : { content: part, edited_at, more_content: false };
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

const fetchTool: ToolDef<z.ZodObject<{ id: typeof PAGE_ID; content_offset: z.ZodOptional<z.ZodNumber> }>> = {
  name: 'fetch',
  title: 'Open a page',
  description:
    'Open a page by id or link: its title, icon, kind, lock, your level on it, where it is (teamspace or your private section), the breadcrumb of parents you can see, its child pages in sidebar order, and its body as ErNation markdown (`content`) with `edited_at`, the time of the last body edit to pass back as `if_unchanged_since` to update-page. Markdown plus tags for what markdown cannot say: <columns><column width="1">…</column></columns>, <details><summary>…</summary>…</details> (toggles), <callout icon="💡" color="gray">…</callout>, a trailing {color="red"} / {color="red_background"} on a block, <span color="…" bg="…">, <u>, <mention-user id="…">Name</mention-user>, <mention-page id="…">, <mention-date start="…"/>, <image/>, <video/>, <audio/>, <file/>, <pdf/>, <bookmark/>, <page id="…">, <page-link id="…">. Children are indented with tabs. Keep tags you do not change as they are. The copy may trail live typing by up to 30 s. A body over 400,000 characters comes in parts cut between blocks: then `more_content` is true and you call fetch again with `content_offset` = `next_offset`; the parts concatenate to the whole body. / Türkçe: Sayfayı açar: başlık, simge, seviyeniz, yeri, üst ve alt sayfalar ve gövdesi (ErNation markdown, `edited_at` ile; canlı yazımın 30 sn gerisinde olabilir; uzun gövde parçalar hâlinde gelir: `more_content` ise `content_offset` = `next_offset` ile yeniden çağırın).',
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
  async run({ db, me, origin }, args) {
    const id = pageId(args.id);
    const offset = args.content_offset ?? 0;
    const seen = `(a.trashed_at IS NULL AND ${rankOnPageSql('a', '?2')} > 0)`;
    const crumbs = db.prepare(
      `WITH RECURSIVE up(id, depth) AS (
         SELECT parent_id, 1 FROM pages WHERE id = ?1 AND parent_kind IN ('page', 'database')
         UNION ALL
         SELECT a.parent_id, up.depth + 1 FROM up JOIN pages a ON a.id = up.id WHERE a.parent_kind IN ('page', 'database') AND up.depth < 64)
       SELECT CASE WHEN s.seen THEN s.id END AS id, CASE WHEN s.seen THEN s.title END AS title, CASE WHEN s.seen THEN s.icon END AS icon, s.depth, s.seen
       FROM (SELECT a.id, a.title, a.icon, up.depth, ${seen} AS seen FROM up JOIN pages a ON a.id = up.id) s ORDER BY s.depth`,
    ).bind(id, me.id);
    const children = db.prepare(visibleChildrenSql('c.parent_id = ?1', MAX_CHILDREN + 1)).bind(id, me.id);
    const { access, extra } = await pageAccess(db, me, id, [crumbs, children, contentWindowStmt(db, id, offset, FETCH_PART_CHARS + FETCH_LOOKAHEAD)]);
    if (!access || access.level === 'none' || access.page.trashed_at !== null) fail(404, 'page_not_found');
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
    return {
      id: page.id,
      title: page.title,
      icon: page.icon,
      kind: page.kind,
      locked: page.locked === 1,
      level,
      url: pageUrl(origin, page.id),
      space,
      breadcrumb: trail,
      children: kids.slice(0, MAX_CHILDREN).map((k) => pageOut(origin, k)),
      more_children: kids.length > MAX_CHILDREN,
      ...(page.kind === 'database' ? { content: null } : await bodyOut(db, id, offset, extra[2])),
    };
  },
};

const createTool: ToolDef<z.ZodObject<{ parent: typeof PARENT; pages: z.ZodArray<z.ZodObject<{ title: z.ZodString; icon: z.ZodOptional<z.ZodNullable<z.ZodString>>; content: z.ZodOptional<z.ZodString> }>>; after: typeof AFTER }>> = {
  name: 'create-pages',
  title: 'Create pages',
  description:
    'Create up to 20 pages, in the order given, at the top of a teamspace (you must be a member who can edit it), in your own private section, or under a page you can edit. New pages inherit the parent’s permissions. Each page may get a body (`content`, ErNation markdown as fetch returns it); all bodies of one call together hold at most 200,000 characters (`content_too_large`). A page created under a page also appears in the parent’s body as a subpage block. Use for "create/add a page". / Türkçe: Bir teamspace’e, özel bölümünüze ya da düzenleyebildiğiniz bir sayfanın altına en çok 20 sayfa ekler (isteğe bağlı markdown gövdesiyle); izinler üstten gelir.',
  inputSchema: z.object({
    parent: PARENT,
    pages: z
      .array(
        z.object({
          title: z.string().max(2000).describe('Title; Turkish letters and emoji are kept. / Başlık.'),
          icon: z.string().max(100).nullable().optional().describe('An emoji icon. / Emoji simge.'),
          content: MARKDOWN.optional(),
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
    const ref = parentRef(ctx, parent);
    const made = await createPages(ctx.db, ctx.me, ref, pages.map((p) => ({ title: p.title, icon: p.icon ?? undefined })), afterRef(after), { env: ctx.env });
    const rows = made.map((j) => JSON.parse(j) as PageJson);
    const out = { pages: rows.map((p) => pageOut(ctx.origin, p)) };
    if (ref.kind === 'page') {
      const subpages = rows.filter((p) => p.kind === 'page').map((p) => ({ id: p.id, title: p.title }));
      ctx.waitUntil(appendSubpages(ctx.env, ref.id, subpages, ctx.me.id));
    }
    // The caller just created these pages (edit on the parent, unlocked): their bodies go straight to their rooms.
    const writes = rows.flatMap((p, i) => {
      const markdown = pages[i]?.content;
      return markdown ? [writeRoomContent(ctx.env, p.id, { mode: 'replace', markdown }, ctx.me.id)] : [];
    });
    // Whatever a body write fails with, the pages it made are reported.
    const failed = (await Promise.allSettled(writes)).find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failed) throw new PartialError(failed.reason instanceof HTTPException ? failed.reason : unexpectedRefusal(failed.reason), out);
    return out;
  },
};

const CONTENT = z
  .object({
    mode: z.enum(['replace', 'append']).describe('replace: the whole body; append: after the last block. / replace: tüm gövde; append: sona ekle.'),
    markdown: MARKDOWN,
  })
  .describe('The new body or what to add, at most 200,000 characters. / Yeni gövde ya da eklenecek kısım.');

const updateTool: ToolDef<z.ZodObject<{
  id: typeof PAGE_ID; title: z.ZodOptional<z.ZodString>; icon: z.ZodOptional<z.ZodNullable<z.ZodString>>; locked: z.ZodOptional<z.ZodBoolean>;
  content: z.ZodOptional<typeof CONTENT>; if_unchanged_since: z.ZodOptional<z.ZodString>;
}>> = {
  name: 'update-page',
  title: 'Change a page',
  description:
    'Rename a page, change or remove its emoji icon, lock or unlock it (needs edit access), or replace or append to its body (`content`, ErNation markdown as fetch returns it; needs edit_content). A locked page takes only unlocking (you may unlock and rename or write in one call). For a replace, always pass `if_unchanged_since` = the `edited_at` fetch gave: if someone edited the body since, nothing is written and the error `page_conflict` returns `current_markdown` and its `edited_at`; merge your change into it and try again. People editing the page see the change at once. Use for "rename/change/write/add to a page". / Türkçe: Sayfanın adını, simgesini, kilidini ya da gövdesini (markdown; değiştir ya da sona ekle) değiştirir; değiştirirken fetch’in edited_at değerini if_unchanged_since olarak verin.',
  inputSchema: z.object({
    id: PAGE_ID,
    title: z.string().max(2000).optional().describe('New title. / Yeni başlık.'),
    icon: z.string().max(100).nullable().optional().describe('New emoji icon; null removes it. / Yeni simge; null kaldırır.'),
    locked: z.boolean().optional().describe('Lock (true) or unlock (false). / Kilitle ya da kilidi aç.'),
    content: CONTENT.optional(),
    if_unchanged_since: z
      .string()
      .max(64)
      .optional()
      .describe('ISO 8601 time, the edited_at fetch returned: the body is written only if nobody edited it after that. / fetch’in verdiği edited_at; o andan sonra gövde değiştiyse yazılmaz.'),
  }),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  async run(ctx, { id: raw, title, icon, locked, content, if_unchanged_since }) {
    const id = pageId(raw);
    const since = sinceOf(if_unchanged_since);
    const body: Record<string, unknown> = {};
    if (title !== undefined) body.title = title;
    if (icon !== undefined) body.icon = icon;
    if (locked !== undefined) body.locked = locked;
    if (content === undefined) {
      const { page } = JSON.parse(await patchPage(ctx.db, ctx.me, id, body, notifyRoom(ctx, id), rowTouched(ctx))) as { page: PageJson };
      return { page: pageOut(ctx.origin, page) };
    }
    const fields = Object.keys(body).length > 0;
    const write = async (done: Record<string, unknown>) => {
      try {
        return await writeContentWithPage({ ...ctx.env, DB: ctx.db }, ctx.me, id, { mode: content.mode, markdown: content.markdown, ifUnchangedSince: since });
      } catch (e) {
        const extra = e instanceof ContentConflict ? { ...done, current_markdown: e.markdown, edited_at: iso(e.editedAt) } : done;
        if (e instanceof HTTPException && (e instanceof ContentConflict || Object.keys(done).length > 0)) throw new PartialError(e, extra);
        throw e;
      }
    };
    // Locking comes after the body is written, unlocking (and the other fields) before it.
    if (fields && locked !== true) {
      const { page } = JSON.parse(await patchPage(ctx.db, ctx.me, id, body, notifyRoom(ctx, id), rowTouched(ctx))) as { page: PageJson };
      const done = { page: pageOut(ctx.origin, page) };
      const r = await write(done);
      return { ...done, edited_at: iso(r.edited_at) };
    }
    const r = await write({});
    const level = r.level as PageJson['level'];
    let page = pageOut(ctx.origin, { id: r.page.id, title: r.page.title, icon: r.page.icon, kind: r.page.kind, level, locked: r.page.locked === 1 });
    if (fields) {
      try {
        page = pageOut(ctx.origin, (JSON.parse(await patchPage(ctx.db, ctx.me, id, body, notifyRoom(ctx, id), rowTouched(ctx))) as { page: PageJson }).page);
      } catch (e) {
        if (e instanceof HTTPException) throw new PartialError(e, { edited_at: iso(r.edited_at) });
        throw e;
      }
    }
    return { page, edited_at: iso(r.edited_at) };
  },
};

/** A lock change through MCP reaches the page's open editors like one from the web app. */
const notifyRoom = (ctx: ToolCtx, id: string) => (meta: PageMetaOut) => ctx.waitUntil(sendPageMeta(ctx.env, id, meta));
/** A row's title, trash or restore bypasses the Workspace DO: it catches up after the call, as for REST (P4-R60 M5). */
const rowTouched = (ctx: ToolCtx) => (dbId: string) =>
  ctx.waitUntil(workspace(ctx.env).touched(dbId, ctx.me.connection ? { id: ctx.me.id, connection: { id: ctx.me.connection.id } } : { id: ctx.me.id }));

const moveTool: ToolDef<z.ZodObject<{ ids: z.ZodArray<typeof PAGE_ID>; parent: typeof PARENT; after: typeof AFTER }>> = {
  name: 'move-pages',
  title: 'Move pages',
  description:
    'Move up to 3 pages (with everything under them) to a teamspace, your private section or under another page, in the order given. Needs full access on each page and edit on the target; a page never goes under its own child. Moving into your private section removes other people’s access to it: ask first. / Türkçe: En çok 3 sayfayı alt sayfalarıyla taşır; özel bölüme taşımak başkalarının erişimini kaldırır.',
  inputSchema: z.object({
    ids: z.array(PAGE_ID).min(1).max(MAX_MOVE).describe('Pages to move, in order. / Taşınacak sayfalar.'),
    parent: PARENT,
    after: AFTER,
  }),
  annotations: { readOnlyHint: false, destructiveHint: false },
  async run(ctx, { ids, parent, after }) {
    const to = parentRef(ctx, parent);
    let prev = afterRef(after);
    const moved: ReturnType<typeof pageOut>[] = [];
    for (const raw of ids) {
      const id = pageId(raw);
      try {
        const { page } = JSON.parse(
          await movePage(ctx.db, ctx.me, id, { parent: to, ...(prev !== undefined ? { after: prev } : {}) }, (m) => ctx.waitUntil(relinkSubpage(ctx.env, m, ctx.me.id))),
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
  title: 'Move a page to the trash',
  description:
    'Move a page and everything under it to the trash (restorable for 30 days). Needs full access. Always confirm with the user before calling, naming the page. / Türkçe: Sayfayı alt sayfalarıyla çöp kutusuna taşır (30 gün geri alınabilir); önce kullanıcıya sorun.',
  inputSchema: z.object({ id: PAGE_ID }),
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  run: (ctx, { id }) => trashPage(ctx.db, ctx.me, pageId(id), rowTouched(ctx)),
};

const restoreTool: ToolDef<z.ZodObject<{ id: typeof PAGE_ID }>> = {
  name: 'restore-page',
  title: 'Restore a page from the trash',
  description:
    'Bring a trashed page back where it was, with everything trashed with it and its permissions. Needs full access; its parent must not be in the trash. / Türkçe: Çöpteki sayfayı alt sayfaları ve izinleriyle eski yerine geri getirir.',
  inputSchema: z.object({ id: PAGE_ID }),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  run: (ctx, { id }) => restorePage(ctx.db, ctx.me, pageId(id), (p) => ctx.waitUntil(relinkRestored(ctx.env, p, ctx.me.id)), rowTouched(ctx)),
};

const listTeamspacesTool: ToolDef<z.ZodObject<Record<string, never>>> = {
  name: 'list-teamspaces',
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
  title: 'Who has access to a page',
  description:
    'Who can open a page and at which level: inherited or its own permissions, the grants (people, teamspace members/owners, everyone) and pending guest invites. Below full access you see only the grants that let you in. / Türkçe: Sayfaya kimlerin hangi seviyede eriştiğini gösterir.',
  inputSchema: z.object({ id: PAGE_ID }),
  annotations: { readOnlyHint: true },
  run: (ctx, { id }) => shareState(ctx.db, ctx.me, pageId(id)),
};

const shareTool: ToolDef<z.ZodObject<{ id: typeof PAGE_ID; principal: typeof PRINCIPAL; level: typeof LEVEL }>> = {
  name: 'share-page',
  title: 'Share a page',
  description:
    'Give a person, a teamspace’s members or owners, or everyone in the workspace a level on a page (none, view, comment, edit_content, edit, full). Needs full access. A private page is shared with people only. Inviting a new guest by an email with no account is done in the app, not here. Confirm with the user before sharing with someone new. / Türkçe: Sayfayı bir kişiyle, teamspace üyeleri/sahipleriyle ya da herkesle paylaşır; yeni kişiyle paylaşmadan önce kullanıcıya sorun.',
  inputSchema: z.object({ id: PAGE_ID, principal: PRINCIPAL, level: LEVEL.describe('The level to give. / Verilecek seviye.') }),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async run(ctx, { id, principal, level }) {
    const r = await putShare(ctx.db, ctx.me, pageId(id), { principal: principalOf(principal), level }, ctx.origin);
    return 'url' in r ? { ok: true } : r;
  },
};

const unshareTool: ToolDef<z.ZodObject<{ id: typeof PAGE_ID; principal: typeof PRINCIPAL }>> = {
  name: 'unshare-page',
  title: 'Remove access to a page',
  description:
    'Remove one grant from a page (a person, "everyone", "tm:<teamspace>" or "to:<teamspace>"), as get-share lists them. Needs full access; you cannot remove your own full access. / Türkçe: Sayfadan bir erişimi kaldırır; tam erişim gerekir.',
  inputSchema: z.object({ id: PAGE_ID, principal: PRINCIPAL }),
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  async run(ctx, { id, principal }) {
    return deleteShare(ctx.db, ctx.me, pageId(id), removalOf(principal));
  },
};

const listUsersTool: ToolDef<z.ZodObject<Record<string, never>>> = {
  name: 'list-users',
  title: 'List people',
  description:
    'The people of the workspace you may see (name, email, role), to share with or mention them. A guest sees only the people on pages shared with them. / Türkçe: Görebildiğiniz kişiler (ad, e-posta, rol).',
  inputSchema: z.object({}),
  annotations: { readOnlyHint: true },
  run: async ({ db, me }) => JSON.parse(await usersJson(db, me)),
};

const getSelfTool: ToolDef<z.ZodObject<Record<string, never>>> = {
  name: 'get-self',
  title: 'Who am I',
  description:
    'The person this connection acts for (id, name, email, workspace role) and the connection’s name. Every tool runs with this person’s permissions. / Türkçe: Bağlantının kimin adına çalıştığını ve bağlantının adını verir.',
  inputSchema: z.object({}),
  annotations: { readOnlyHint: true },
  run: async ({ me }) => ({ id: me.id, name: me.name, email: me.email, role: me.role, connection: me.connection?.label ?? null }),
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

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const TOOLS: ToolDef<any>[] = [
  search, fetchTool, createTool, updateTool, moveTool, trashTool, restoreTool,
  listTeamspacesTool, getTeamspaceTool, getShareTool, shareTool, unshareTool, listUsersTool, getSelfTool,
];
export const TOOL_NAMES = TOOLS.map((t) => t.name);

const text = (v: unknown): ToolResult => ({ content: [{ type: 'text', text: JSON.stringify(v) }], isError: false });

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
    return text(await tool.run(ctx, args as never));
  } catch (e) {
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
