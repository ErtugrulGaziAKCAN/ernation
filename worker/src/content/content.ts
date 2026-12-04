import {
  cutPoints, fillMarkdownTitles, fillRefTitles, markdownToBlocks, maskBlocks, maskedMarkdown, MAX_MARKDOWN_CHARS, MAX_MARKDOWN_UPDATES, parseTag, refIdsOf, refsOfHref, uuidOf, type Block, type ContentEdit, type ErrorCode,
} from '@ernation/shared';
import { HTTPException } from 'hono/http-exception';
import { checkLevel, hidesTemplates, pageAccess, visibleIdsStmt, type PageInfo } from '../acl/acl';
import { errorBody, fail } from '../auth/http';
import { isAgent, type AuthUser } from '../auth/session';
import type { Env } from '../env';
import { requireLive, requireTemplateWrite } from '../pages/write';
import { roomStub, type EditContentResult, type WriteContentResult } from '../rooms/page-room';
import { codePoints, cutPart, FETCH_LOOKAHEAD, FETCH_PART_CHARS, firstCutAfter } from './paging';

// Page content outside an open editor (spec §4, §8): REST (content/routes.ts) and the MCP
// tools read the D1 copy and write through the page's room. The Worker checks the caller and
// the input's shape in one D1 batch and passes the text on; the room converts markdown, applies
// one Yjs transaction (connected editors get it live) and copies D1 at once. A content save is
// not a tree change: it writes no `changes` row and no meta.seq (spec §17).

/** PUT /api/pages/:id/content takes at most this many bytes of JSON. */
export const MAX_CONTENT_BODY = 1_048_576;

/** `via`: the agent connection the write came through: its body mentions use that connection's budget (P7-C1). */
export type ContentInput = { mode: 'replace' | 'append'; markdown?: string; blocks?: Block[]; ifUnchangedSince?: number; foreignRefs?: string[]; agent?: boolean; via?: string };

/**
 * The databases named by inline database tags (`<database id="…"/>`, no `link`) in ErNation
 * markdown: each one's block is that database itself (F13), so a write may hold it only in the
 * database's parent page (`writeContentWithPage` checks which; the rest are dropped, never created).
 * Tags are read as the markdown parser reads them (`parseTag`: any case, either quote; final review M4).
 */
export function refTagIds(markdown: string): string[] {
  if (!/<database/i.test(markdown)) return [];
  const ids = new Set<string>();
  for (const m of markdown.matchAll(/<database\b/gi)) {
    const tag = parseTag(markdown, m.index);
    if (!tag || tag.name !== 'database' || tag.attrs.link) continue;
    if (tag.attrs.id) ids.add(tag.attrs.id);
  }
  return [...ids].slice(0, 500);
}

/**
 * A refused replace or append: the content changed after `ifUnchangedSince` (409 `page_conflict`).
 * The body carries what MCP's refusal carries (spec §8): `current_markdown` and `edited_at` (ISO
 * 8601); `params.edited_at` is the same time in ms, the value REST's `if_unchanged_since` takes.
 */
export class ContentConflict extends HTTPException {
  constructor(
    readonly editedAt: number,
    readonly markdown: string,
    /** `content_reference_changed` (Plan 7 Task 4, P7-R67) carries the same body to merge into. */
    readonly code: 'page_conflict' | 'content_reference_changed' = 'page_conflict',
  ) {
    super(409, {
      res: new Response(JSON.stringify({
        ...errorBody(code, { edited_at: editedAt }),
        current_markdown: markdown,
        edited_at: new Date(editedAt).toISOString(),
      }), {
        status: 409,
        headers: { 'content-type': 'application/json; charset=UTF-8' },
      }),
    });
  }
}

/**
 * A refused property write (PATCH /api/pages/:id/properties, MCP update-page properties): the row's
 * properties changed after `if_unchanged_since` (409 `page_conflict`, P4-R22). It mirrors
 * ContentConflict: `params.edited_at` in ms, `current_properties` (the row's values, the merge
 * source) and `properties_edited_at` (ISO 8601); the body is not involved, so no `current_markdown`.
 */
export class PropertiesConflict extends HTTPException {
  constructor(
    readonly editedAt: number,
    readonly properties: Record<string, unknown>,
  ) {
    super(409, {
      res: new Response(JSON.stringify({
        ...errorBody('page_conflict', { edited_at: editedAt }),
        current_properties: properties,
        properties_edited_at: new Date(editedAt).toISOString(),
      }), {
        status: 409,
        headers: { 'content-type': 'application/json; charset=UTF-8' },
      }),
    });
  }
}

/** The input's shape, checked before any D1 read: one of markdown or blocks, the markdown limit, a mode. */
export function checkContentInput(input: Record<string, unknown>): ContentInput {
  const { mode, markdown, blocks, ifUnchangedSince } = input;
  if (mode !== 'replace' && mode !== 'append') fail(400, 'invalid_content');
  if ((markdown === undefined) === (blocks === undefined)) fail(400, 'invalid_content');
  if (markdown !== undefined && typeof markdown !== 'string') fail(400, 'invalid_content');
  if (blocks !== undefined && !Array.isArray(blocks)) fail(400, 'invalid_content');
  if (typeof markdown === 'string' && markdown.length > MAX_MARKDOWN_CHARS) fail(413, 'content_too_large', { params: { max: MAX_MARKDOWN_CHARS } });
  if (ifUnchangedSince !== undefined && !(Number.isSafeInteger(ifUnchangedSince) && (ifUnchangedSince as number) >= 0)) fail(400, 'invalid_request');
  return { mode, markdown, blocks: blocks as Block[] | undefined, ifUnchangedSince: ifUnchangedSince as number | undefined };
}

/** The room's refusal as the API's error. */
function refusal(r: Exclude<WriteContentResult, { ok: true }>): never {
  switch (r.code) {
    case 'page_conflict':
      throw new ContentConflict(r.editedAt, r.markdown);
    case 'content_too_large':
      fail(413, 'content_too_large', { params: { max: MAX_MARKDOWN_CHARS } });
    case 'page_content_full':
      fail(413, 'page_content_full');
    case 'content_save_retry':
      fail(503, 'content_save_retry');
    case 'page_content_frozen':
      fail(409, 'page_content_frozen');
    case 'invalid_content':
      fail(400, 'invalid_content');
    case 'hidden_placeholder_in_body':
      fail(400, 'hidden_placeholder_in_body');
    case 'room_busy':
      roomBusy(r.retryAfter);
    default:
      fail(404, 'page_not_found');
  }
}

/**
 * The room write for a page whose access was already checked (or that the caller just created):
 * one Durable Object call (a plain stub; the room names itself), no D1 read here.
 */
export async function writeRoomContent(env: Env, pageId: string, input: ContentInput, actor: string): Promise<{ edited_at: number }> {
  const r = await roomStub(env, pageId).writeContent({
    pageId,
    mode: input.mode,
    actor,
    ...(input.markdown !== undefined ? { markdown: input.markdown } : { blocks: input.blocks }),
    ...(input.ifUnchangedSince !== undefined ? { ifUnchangedSince: input.ifUnchangedSince } : {}),
    ...(input.foreignRefs?.length ? { foreignRefs: input.foreignRefs } : {}),
    ...(input.agent ? { agent: true } : {}),
    ...(input.via ? { via: input.via } : {}),
  });
  if (!r.ok) refusal(r);
  return { edited_at: r.editedAt };
}

/** The content write plus the page and level `pageAccess` read (the MCP tool reports the page). */
export async function writeContentWithPage(
  env: Env,
  me: AuthUser,
  pageId: string,
  input: ContentInput,
): Promise<{ edited_at: number; page: PageInfo; level: string }> {
  const checked = checkContentInput(input as unknown as Record<string, unknown>);
  // Inline database tags in markdown (an agent's write): in the same batch, which of their databases
  // are this page's children (F13). Only markdown is filtered: `blocks` come from the app's own
  // editor actions, and a foreign ref block there only shows the "linked view" prompt (review M4).
  const refs = typeof checked.markdown === 'string' ? refTagIds(checked.markdown) : [];
  const { access, extra } = await pageAccess(
    env.DB,
    me,
    pageId,
    refs.length
      ? [env.DB.prepare(`SELECT id FROM pages WHERE id IN (SELECT value FROM json_each(?1)) AND parent_id = ?2 AND parent_kind = 'page' AND kind = 'database'`).bind(JSON.stringify(refs), pageId)]
      : [],
  );
  const live = requireLive(access, 'edit_content');
  // A database template's body: `edit` and the web session (P6-R65 I1).
  requireTemplateWrite(me, live);
  const { page, level } = live;
  if (page.kind === 'database') fail(400, 'database_has_no_content');
  if (page.locked) fail(409, 'page_locked');
  const children = new Set(((extra[0]?.results ?? []) as { id: string }[]).map((r) => r.id));
  const foreignRefs = refs.filter((id) => !children.has(id));
  return { ...(await writeRoomContent(env, page.id, { ...checked, foreignRefs, agent: isAgent(me), ...(me.connection ? { via: me.connection.id } : {}) }, me.id)), page, level };
}

/**
 * Replace or append a page's content (PUT /api/pages/:id/content, MCP update-page): a live page
 * and `edit_content` (404 / 403), not locked (409 `page_locked`; the room itself ignores the
 * lock, so editors keep their session), not a database (400). An inline database tag of a
 * database that is not this page's child is dropped (F13). One D1 batch, one room call.
 */
export async function writeContent(env: Env, me: AuthUser, pageId: string, input: ContentInput): Promise<{ edited_at: number }> {
  const { edited_at } = await writeContentWithPage(env, me, pageId, input);
  return { edited_at };
}

type ContentRow = { content: string | null; edited_at: number; edited_by: string | null };

/** The statement that reads a page's D1 content copy and its own edit time (0012), for `pageAccess`'s batch. */
export function contentStmt(db: D1Database, pageId: string, format: 'markdown' | 'json'): D1PreparedStatement {
  const col = format === 'json' ? 'content_json' : 'content_md';
  return db.prepare(
    `SELECT ${col} AS content, COALESCE(content_edited_at, created_at) AS edited_at, COALESCE(content_edited_by, created_by) AS edited_by
     FROM pages WHERE id = ?1`,
  ).bind(pageId);
}

/**
 * For MCP `fetch`: `count` code points of the markdown copy from code point `offset` (SQLite
 * substr and length count code points), its whole length, and the content's own edit time.
 * Only that window leaves D1.
 */
export function contentWindowStmt(db: D1Database, pageId: string, offset: number, count: number): D1PreparedStatement {
  return db.prepare(
    `SELECT substr(content_md, ?2, ?3) AS content, COALESCE(length(content_md), 0) AS total,
            COALESCE(content_edited_at, created_at) AS edited_at, COALESCE(content_edited_by, created_by) AS edited_by
     FROM pages WHERE id = ?1`,
  ).bind(pageId, offset + 1, count);
}

/** The row `contentStmt` read: an empty page is '' (markdown) or '[]' (json). */
export function contentOf(res: D1Result | undefined, format: 'markdown' | 'json'): { content: string; edited_at: number; edited_by: string | null } {
  const row = res?.results[0] as ContentRow | undefined;
  return { content: row?.content ?? (format === 'json' ? '[]' : ''), edited_at: row?.edited_at ?? 0, edited_by: row?.edited_by ?? null };
}

/**
 * GET /api/pages/:id/content: the D1 copy (`content_md` or `content_json`, as text), which
 * trails live typing by up to 30 s (ROOM_FLUSH_MS), and the content's own edit time, the value
 * to pass back as `if_unchanged_since`. Needs `view`; a trashed page stays readable. One D1 batch,
 * and one more read when the body names pages: a reference to a page the reader cannot see is its
 * placeholder (P5b-R43), as for an agent.
 */
export async function readContent(
  db: D1Database,
  me: AuthUser,
  pageId: string,
  format: 'markdown' | 'json',
  reader?: { origin: string; lang: 'tr' | 'en'; offset?: number },
): Promise<{ content: string; edited_at: number; edited_by: string | null; next_offset?: number | null }> {
  // An agent (an access token) reads references to pages it cannot see masked, as on /v1 and MCP
  // (P7-R66), and its markdown in the same budgeted parts (P7-R71): `next_offset` (null at the end)
  // is where the next part starts (`start_offset`). The app's session reads the whole copy, masked.
  const agent = reader !== undefined && isAgent(me);
  const offset = reader?.offset ?? 0;
  const stmt = agent && format === 'markdown' ? contentWindowStmt(db, pageId, offset, FETCH_PART_CHARS + FETCH_LOOKAHEAD) : contentStmt(db, pageId, format);
  const { access, extra } = await pageAccess(db, me, pageId, [stmt]);
  const { page } = checkLevel(access, 'view');
  if (page.kind === 'database') fail(400, 'database_has_no_content');
  if (agent && format === 'markdown') {
    const row = extra[0]?.results[0] as { edited_at?: number; edited_by?: string | null } | undefined;
    const part = await maskedBodyPart(db, me, pageId, offset, extra[0], reader.origin, reader.lang);
    return { content: part.markdown, edited_at: part.edited_at, edited_by: row?.edited_by ?? null, next_offset: part.next };
  }
  const out = contentOf(extra[0], format);
  if (reader === undefined) return out;
  // The app's session reads the whole copy, with every reference to a page it cannot see masked too
  // (P5b-R43, final review H1): a grant-only reader never sees the row's sub-pages, and an ACL can
  // hide a sub-page or a linked page from a reader of its parent. One D1 read when the body names pages.
  if (format === 'markdown') return { ...out, content: (await maskPart(db, me, out.content, reader.origin, reader.lang, Infinity)).markdown };
  return { ...out, content: await maskJson(db, me, out.content, reader.origin, reader.lang) };
}

/** The JSON copy (Block[] as text) as a reader may see it: the pages it names that they cannot see masked, the others with their titles. */
async function maskJson(db: D1Database, viewer: Viewer, json: string, origin: string, lang: 'tr' | 'en'): Promise<string> {
  const blocks = JSON.parse(json) as Block[];
  const refs = refIdsOf(blocks, origin);
  if (refs.length === 0) return json;
  const seen = await visibleIds(db, refs, viewer);
  // The body names pages by id only (P5b-R45): the pages the reader sees carry their current titles.
  const masked = refs.every((id) => seen.has(id)) ? blocks : maskBlocks(blocks, { visible: (id) => seen.has(id), origin, lang });
  const shown = fillRefTitles(masked, (id) => seen.get(id));
  return shown === blocks ? json : JSON.stringify(shown);
}

/** A conflict's current markdown as its writer may see it (P7-R66; any caller, P5b-R43): the same conflict, masked. */
export async function maskedConflict(db: D1Database, me: AuthUser, e: unknown, origin: string, lang: 'tr' | 'en'): Promise<never> {
  if (e instanceof ContentConflict) throw new ContentConflict(e.editedAt, (await maskPart(db, me, e.markdown, origin, lang, Infinity)).markdown, e.code);
  throw e;
}

/** A failure is logged by kind only: a message could quote page content. */
const errorKind = (e: unknown) => (e instanceof HTTPException ? `http ${e.status}` : e instanceof Error ? e.name : typeof e);

/**
 * New child pages under a page show in its body: one append of a `subpage` block per child,
 * in one room call (run from `waitUntil`). The child's create already wrote its `changes` row;
 * this content append writes none. A failure is logged and never fails the create.
 */
export async function appendSubpages(env: Env, parentId: string, children: { id: string; title: string; inline?: boolean }[], actor: string): Promise<void> {
  if (children.length === 0) return;
  // An inline database's ref block is a `database` block with no link (Plan 5 Task 10, F13).
  const blocks = children.map((c) => ({
    id: crypto.randomUUID(),
    // By id only (P5b-R45): the editor draws each reader's title.
    ...(c.inline ? { type: 'database', props: { databaseId: c.id, linkId: '' } } : { type: 'subpage', props: { pageId: c.id, label: '' } }),
    children: [],
  })) as unknown as Block[];
  try {
    await writeRoomContent(env, parentId, { mode: 'append', blocks }, actor);
  } catch (e) {
    console.warn('SUBPAGE_APPEND_FAILED', parentId, errorKind(e));
  }
}

/** Where a page was and is now (a move), or where it is (a restore): its parent's kind and id. */
export type PageParent = { kind: string; id: string | null };

/** Pages that show in their parent page's body as a subpage block: pages and full-page databases, never rows (P4-R13). */
const LINKED_KINDS: ReadonlySet<string> = new Set(['page', 'database']);

/**
 * A page or a database moved (sidebar drag, "Taşı", MCP move-pages, REST move; F7): as in Notion, its subpage
 * block moves along (an inline database's `database` block, Plan 5 Task 10: one D1 read says which). The old parent page's room removes every block of it and the new parent
 * page's room appends one unless it already has one ("Taşı" or a paste may have put it there).
 * Through the rooms (connected editors see it live; D1 is copied at once), from `waitUntil`; a
 * change inside the same parent touches nothing. These are server writes, so an editor never
 * takes them for a person deleting the block (which trashes the page, web subpage-sync.ts): no loop.
 * A failure is logged and never fails the move.
 */
export async function relinkSubpage(
  env: Env,
  moved: { id: string; title: string; kind: string; from: PageParent; to: PageParent },
  actor: string,
): Promise<void> {
  if (!LINKED_KINDS.has(moved.kind)) return;
  const { from, to } = moved;
  if (from.kind === to.kind && from.id === to.id) return;
  const work: Promise<void>[] = [];
  if (from.kind === 'page' && from.id) work.push(subpageWrite(env, from.id, 'unlink_subpage', moved, actor));
  if (to.kind === 'page' && to.id) {
    const inline = moved.kind === 'database' && (await isInline(env, moved.id));
    work.push(subpageWrite(env, to.id, 'link_subpage', { ...moved, inline }, actor));
  }
  await Promise.all(work);
}

/** Whether database `id` is inline (its ref block is a `database` block): one D1 read, false when it cannot be read. */
async function isInline(env: Env, id: string): Promise<boolean> {
  try {
    return (await env.DB.prepare('SELECT inline FROM databases WHERE page_id = ?1').bind(id).first<number>('inline')) === 1;
  } catch (e) {
    console.warn('SUBPAGE_INLINE_READ_FAILED', id, errorKind(e));
    return false;
  }
}

/**
 * A page came back from the trash (F7): its parent page shows its subpage block again, if it no
 * longer has one (deleting the block in the editor is what trashed it). From `waitUntil`.
 */
export async function relinkRestored(env: Env, page: { id: string; title: string; kind: string; parent: PageParent }, actor: string): Promise<void> {
  if (!LINKED_KINDS.has(page.kind) || page.parent.kind !== 'page' || !page.parent.id) return;
  const inline = page.kind === 'database' && (await isInline(env, page.id));
  await subpageWrite(env, page.parent.id, 'link_subpage', { ...page, inline }, actor);
}

async function subpageWrite(env: Env, parentId: string, mode: 'link_subpage' | 'unlink_subpage', page: { id: string; title: string; inline?: boolean }, actor: string): Promise<void> {
  try {
    const subpage = { pageId: page.id, ...(page.inline ? { as: 'database' as const } : {}) };
    const r = await roomStub(env, parentId).writeContent({ pageId: parentId, mode, subpage, actor });
    if (!r.ok) console.warn('SUBPAGE_RELINK_REFUSED', parentId, mode, r.code);
  } catch (e) {
    console.warn('SUBPAGE_RELINK_FAILED', parentId, mode, errorKind(e));
  }
}

// --- anchor and match edits (Plan 7 Task 4) ----------------------------------------------------

/** The longest `after` / `before` anchor an insert takes. */
const MAX_ANCHOR = 10_000;

/**
 * An edit's shape, checked before any D1 read: `replace` / `insert` markdown within the markdown
 * limit (413 `content_too_large`), one anchor at most, 1 to 100 updates with a non-empty
 * `old_str` each, all their text within the markdown limit. Anything else is 400 `invalid_request`.
 */
export function checkEdit(input: unknown): ContentEdit {
  const bad = (): never => fail(400, 'invalid_request');
  const tooLarge = (): never => fail(413, 'content_too_large', { params: { max: MAX_MARKDOWN_CHARS } });
  if (!input || typeof input !== 'object') return bad();
  const e = input as Record<string, unknown>;
  if (e.mode === 'replace' || e.mode === 'insert') {
    if (typeof e.markdown !== 'string') return bad();
    if (e.markdown.length > MAX_MARKDOWN_CHARS) return tooLarge();
    if (e.mode === 'replace') return { mode: 'replace', markdown: e.markdown };
    const anchor = (v: unknown) => (v === undefined || v === null ? undefined : typeof v === 'string' && v.length <= MAX_ANCHOR ? v : bad());
    const after = anchor(e.after);
    const before = anchor(e.before);
    if (after !== undefined && before !== undefined) return bad();
    return { mode: 'insert', markdown: e.markdown, ...(after !== undefined ? { after } : {}), ...(before !== undefined ? { before } : {}) };
  }
  if (e.mode === 'update') {
    const list = e.updates;
    if (!Array.isArray(list) || list.length === 0) return bad();
    if (list.length > MAX_MARKDOWN_UPDATES) fail(400, 'too_many_edits', { params: { max: MAX_MARKDOWN_UPDATES } });
    let chars = 0;
    const updates = list.map((u: unknown) => {
      if (!u || typeof u !== 'object') return bad();
      const { old_str, new_str, replace_all } = u as Record<string, unknown>;
      if (typeof old_str !== 'string' || old_str === '' || typeof new_str !== 'string') return bad();
      if (replace_all !== undefined && typeof replace_all !== 'boolean') return bad();
      chars += old_str.length + new_str.length;
      return { old_str, new_str, ...(replace_all ? { replace_all: true } : {}) };
    });
    if (chars > MAX_MARKDOWN_CHARS) return tooLarge();
    return { mode: 'update', updates };
  }
  return bad();
}

/** 429 `room_busy` with Retry-After: agents' edits used the room's budget (P7-R70). */
function roomBusy(seconds: number): never {
  const s = Math.max(1, Math.ceil(seconds));
  return fail(429, 'room_busy', { params: { seconds: s }, headers: { 'retry-after': String(s) } });
}

/** The room's refusal of an edit as the API's error. */
function editRefusal(r: Extract<EditContentResult, { ok: false }>): never {
  if (r.code === 'room_busy') roomBusy(r.retryAfter ?? 1);
  if (r.code === 'page_conflict' || (r.code === 'content_reference_changed' && r.markdown !== undefined)) {
    throw new ContentConflict(r.editedAt ?? 0, r.markdown ?? '', r.code);
  }
  fail(r.status, r.code as ErrorCode, r.params ? { params: r.params } : undefined);
}

/**
 * An anchor, match or whole-body edit of a page (MCP update-page, PATCH /v1/pages/:id/markdown;
 * PageRoom.editContent): the checks `writeContentWithPage` makes (a live page and `edit_content`,
 * a template's body only from the web session, not a database, not locked; inline database tags of
 * databases that are not this page's children dropped, F13), in one D1 batch, then one room call.
 * `origin` and `lang`: the workspace's address and the placeholder label's language.
 */
export async function editContentWithPage(
  env: Env,
  me: AuthUser,
  pageId: string,
  input: unknown,
  opts: { ifUnchangedSince?: number; origin: string; lang: 'tr' | 'en' },
): Promise<{ edited_at: number; warnings: string[]; page: PageInfo; level: string }> {
  const edit = checkEdit(input);
  if (opts.ifUnchangedSince !== undefined && !(Number.isSafeInteger(opts.ifUnchangedSince) && opts.ifUnchangedSince >= 0)) fail(400, 'invalid_request');
  const refs = edit.mode === 'update' ? [] : refTagIds(edit.markdown);
  const { access, extra } = await pageAccess(
    env.DB,
    me,
    pageId,
    refs.length
      ? [env.DB.prepare(`SELECT id FROM pages WHERE id IN (SELECT value FROM json_each(?1)) AND parent_id = ?2 AND parent_kind = 'page' AND kind = 'database'`).bind(JSON.stringify(refs), pageId)]
      : [],
  );
  const live = requireLive(access, 'edit_content');
  requireTemplateWrite(me, live);
  const { page, level } = live;
  if (page.kind === 'database') fail(400, 'database_has_no_content');
  if (page.locked) fail(409, 'page_locked');
  const children = new Set(((extra[0]?.results ?? []) as { id: string }[]).map((r) => r.id));
  const foreignRefs = refs.filter((id) => !children.has(id));
  const r = await roomStub(env, page.id).editContent(edit, { id: me.id, ...(me.connection ? { connection: me.connection.id } : {}), ...(isAgent(me) ? { agent: true } : {}) }, {
    pageId: page.id,
    origin: opts.origin,
    lang: opts.lang,
    ...(opts.ifUnchangedSince !== undefined ? { ifUnchangedSince: opts.ifUnchangedSince } : {}),
    ...(foreignRefs.length ? { foreignRefs } : {}),
  });
  if (!r.ok) editRefusal(r);
  return { edited_at: r.edited_at, warnings: r.warnings, page, level };
}

// --- body parts as a reader sees them (MCP fetch, GET /v1/pages/:id/markdown) -----------------------

type WindowRow = { content: string | null; total: number; edited_at: number };

/**
 * One part of a page body from the window `contentWindowStmt` read (Ruling R9: a whole 1.7 MB body
 * measured a p90 over the 10 ms CPU limit): at most FETCH_PART_CHARS characters from `offset`, cut
 * between two top-level blocks, `next` the offset of the rest (null at the end). The parts
 * concatenate to the whole markdown. A single block longer than a part is read whole with one more D1 call.
 */
export async function bodyPart(db: D1Database, pageId: string, offset: number, res: D1Result | undefined): Promise<{ part: string; edited_at: number; next: number | null }> {
  const row = res?.results[0] as WindowRow | undefined;
  const window = row?.content ?? '';
  const total = row?.total ?? 0;
  const edited_at = row?.edited_at ?? 0;
  if (offset >= total) return { part: '', edited_at, next: null };
  let part = cutPart(window, FETCH_PART_CHARS, offset + FETCH_PART_CHARS + FETCH_LOOKAHEAD >= total);
  if (part === null) {
    const rest = await db.prepare('SELECT substr(content_md, ?2) AS content FROM pages WHERE id = ?1').bind(pageId, offset + 1).first<{ content: string | null }>();
    part = firstCutAfter(rest?.content ?? '', FETCH_PART_CHARS);
  }
  const next = offset + codePoints(part);
  return { part, edited_at, next: next < total ? next : null };
}

/** The canonical forms the app writes: a page path and an uploaded file's path (their page id first). */
/** Only a bare path: one with a query (`?peek=<row>`, any id) or an anchor goes through refsOfHref (P7-R71). */
const PAGE_PATH = /^\/p\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const FILE_PATH = /^\/api\/files\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/[0-9a-f-]{36}$/;
/** Tags whose `id` names a page or a database (not `mention-user`, `mention-date`). */
const PAGE_ID_TAGS: ReadonlySet<string> = new Set(['mention-page', 'page', 'page-link', 'database']);
/** Address attributes of media and bookmark tags (`link` of a database tag is a linked view, not a page). */
const ADDRESS_ATTRS = new Set(['src', 'url', 'link', 'image', 'icon']);

/** The pages an address in the body names: its canonical path read directly, anything else resolved as a browser would. */
function addressIds(raw: string, origin: string, host: string): string[] {
  const value = raw.replace(/&amp;/g, '&').replace(/&quot;/g, '"');
  const page = PAGE_PATH.exec(value);
  if (page) return [page[1]!];
  const file = FILE_PATH.exec(value);
  if (file) return [file[1]!];
  const lower = value.toLowerCase();
  // Another site's address names no page here (a percent-escape or this host's name may still hide one).
  if (/^[a-z][a-z0-9+.-]*:/.test(lower) && !lower.includes('%') && (host === '' || !lower.includes(host))) return [];
  return refsOfHref(value, origin);
}

/**
 * Where a body's markdown (as the room writes it: blocksToMarkdown) may name a page, and which: the
 * `id` of a page mention, sub-page, page link or database tag, an address attribute of a media or
 * bookmark tag, and a link's target. Text that only looks like an id names nothing (it is not a
 * reference), and a person's or a linked view's id, or an uploaded file's own id, is never asked about
 * (P7-R62). A superset of the body's references; the structural read decides.
 */
function idHits(text: string, origin: string): { at: number; ids: string[] }[] {
  const out: { at: number; ids: string[] }[] = [];
  const host = (() => {
    try {
      return new URL(origin).hostname.toLowerCase();
    } catch {
      return '';
    }
  })();
  for (let i = text.indexOf('="'); i >= 0; i = text.indexOf('="', i + 2)) {
    const close = text.indexOf('"', i + 2);
    if (close < 0) break;
    const before = text.slice(Math.max(0, i - 24), i);
    const name = /([a-z][\w-]*)$/i.exec(before)?.[1]?.toLowerCase() ?? '';
    const value = text.slice(i + 2, close);
    let ids: string[] = [];
    if (name === 'id') {
      // The writer puts a tag's `id` first: `<mention-page id="…">`, `<page id=…`, `<page-link id=…`, `<database id=…`.
      const tag = /<([a-z][\w-]*) id$/i.exec(before)?.[1]?.toLowerCase() ?? '';
      if (PAGE_ID_TAGS.has(tag)) ids = [uuidOf(value) ?? value];
    } else if (ADDRESS_ATTRS.has(name)) {
      // A database tag's `link` is a linked view (its `id` comes right before it), never a page.
      const lt = text.lastIndexOf('<', i);
      const linked = name === 'link' && lt >= 0 && /^<database\b/i.test(text.slice(lt, lt + 10));
      if (!linked) ids = addressIds(value, origin, host);
    }
    if (ids.length) out.push({ at: i, ids });
  }
  for (let i = text.indexOf(']('); i >= 0; i = text.indexOf('](', i + 2)) {
    const angled = text[i + 2] === '<';
    // The writer escapes `(`, `)`, `<` and `>` in a target with a backslash: the first unescaped closer ends it.
    let close = angled ? text.indexOf('>', i + 3) : text.indexOf(')', i + 2);
    while (close > 0 && text[close - 1] === '\\') close = text.indexOf(angled ? '>' : ')', close + 1);
    if (close < 0) continue;
    const target = text.slice(i + (angled ? 3 : 2), close).replace(/\\(.)/g, '$1');
    const ids = addressIds(target, origin, host);
    if (ids.length) out.push({ at: i, ids });
  }
  return out;
}

/** Anything that may be a page id: a UUID dashed or as 32 hex digits. */
const ID_LIKE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32}/gi;
/** A run of address characters holding a percent-escape (an address that may spell an id escaped). */
const ESCAPED = /[^\s"'<>()[\]]*%[0-9a-f]{2}[^\s"'<>()[\]]*/gi;

/**
 * The page ids any text (JSON values: a row's properties, a write's input) may name, however
 * spelled: every UUID-like run and every percent-escaped address. A cheap superset.
 */
export function candidateIds(text: string, origin: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(ID_LIKE)) {
    const id = uuidOf(m[0]);
    if (id) out.add(id);
  }
  if (text.includes('%')) for (const m of text.matchAll(ESCAPED)) for (const id of refsOfHref(m[0], origin)) out.add(id);
  return [...out];
}

/**
 * Whoever reads a masked body: the person's id and the credential (`via`): a token or AI caller sees
 * no template content (P7-R68), so a reference to one is masked as a missing page.
 */
export type Viewer = { id: string; via?: string };

/** Which of `ids` `viewer` can see, each with its title (none asked: none read). */
export async function visibleIds(db: D1Database, ids: string[], viewer: Viewer): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = (await visibleIdsStmt(db, ids, viewer.id, hidesTemplates(viewer)).all<{ id: string; title: string | null }>()).results;
  return new Map(rows.map((r) => [r.id, r.title ?? '']));
}

/**
 * Characters of blocks naming hidden pages one masked read parses and writes again (P7-R62): past
 * it, the part ends after the block that crossed it (the caller continues from there), so a part
 * dense with hidden references costs a bounded parse, as a smaller part.
 */
export const MASK_BUDGET_CHARS = 16_000;

/**
 * A part of a body's markdown as its reader may see it (P7-R12/F5, Plan 6 F1 carry): a reference
 * to a page they cannot see (or that does not exist) becomes its placeholder, with no id, title or
 * address (shared markdown-edit.ts). A part naming no page, or only pages they see, passes through
 * as it is. Otherwise only the top-level blocks around the names they cannot see are read as
 * blocks, masked and written again (a part starts at a top-level block; `cutPoints` says where
 * the next ones start), at most MASK_BUDGET_CHARS of them: `covered` is how much of `md` the
 * answer stands for (all of it, or a prefix ending after a block when the budget ran out).
 */
export async function maskPart(db: D1Database, viewer: Viewer, md: string, origin: string, lang: 'tr' | 'en', budget = MASK_BUDGET_CHARS): Promise<{ markdown: string; covered: string }> {
  const whole = { markdown: md, covered: md };
  if (md === '') return whole;
  const hits = idHits(md, origin);
  if (hits.length === 0) return whole;
  const asked = new Set(hits.flatMap((h) => h.ids));
  const seen = await visibleIds(db, [...asked], viewer);
  // The body names pages by id only (P5b-R45): each page the reader sees reads with its current title.
  const titled = (text: string) => fillMarkdownTitles(text, (id) => seen.get(id));
  const unseen = hits.filter((h) => h.ids.some((id) => !seen.has(id))).sort((x, y) => x.at - y.at);
  if (unseen.length === 0) return { markdown: titled(md), covered: md };
  // The blocks around them: [the cut at or before the name, the next cut), within the budget.
  const cuts = [0, ...cutPoints(md), md.length];
  const spans: [number, number][] = [];
  let used = 0;
  let end = md.length;
  let i = 0;
  for (const h of unseen) {
    if (h.at >= end) break;
    while (i + 1 < cuts.length && cuts[i + 1]! <= h.at) i++;
    const span: [number, number] = [cuts[i]!, cuts[i + 1]!];
    const last = spans.at(-1);
    if (last && span[0] <= last[1]) {
      used += Math.max(0, span[1] - last[1]);
      last[1] = Math.max(last[1], span[1]);
    } else {
      spans.push(span);
      used += span[1] - span[0];
    }
    // Budget spent: the part ends after this block (always at least one, so the reader moves on).
    if (used >= budget) end = spans.at(-1)![1];
  }
  const parsed = spans.map(([a, b]) => {
    const text = md.slice(a, b);
    const lead = /^\n*/.exec(text)![0];
    const trail = /\n*$/.exec(text.slice(lead.length))![0];
    return { a, b, lead, trail, blocks: markdownToBlocks(text.slice(lead.length, text.length - trail.length), () => crypto.randomUUID()) };
  });
  // Ids only the structural read found (an unusual spelling): asked too, so reads and writes agree.
  const more = [...new Set(parsed.flatMap((p) => refIdsOf(p.blocks, origin)))].filter((id) => !asked.has(id));
  for (const [id, title] of await visibleIds(db, more, viewer)) seen.set(id, title);
  const view = { visible: (id: string) => seen.has(id), origin, lang };
  let out = '';
  let at = 0;
  for (const p of parsed) {
    out += md.slice(at, p.a) + p.lead + maskedMarkdown(p.blocks, view) + p.trail;
    at = p.b;
  }
  const covered = md.slice(0, end);
  return { markdown: titled(out + md.slice(at, end)), covered };
}

/**
 * A body part as a reader may see it (MCP fetch, GET /v1/pages/:id/markdown, a token's GET
 * /api/pages/:id/content): `bodyPart` then `maskPart`; `next` moves back when masking ended the part early.
 */
export async function maskedBodyPart(
  db: D1Database,
  viewer: Viewer,
  pageId: string,
  offset: number,
  res: D1Result | undefined,
  origin: string,
  lang: 'tr' | 'en',
): Promise<{ markdown: string; edited_at: number; next: number | null }> {
  const { part, edited_at, next } = await bodyPart(db, pageId, offset, res);
  const masked = await maskPart(db, viewer, part, origin, lang);
  if (masked.covered.length === part.length) return { markdown: masked.markdown, edited_at, next };
  return { markdown: masked.markdown, edited_at, next: offset + codePoints(masked.covered) };
}

/** The caller's language for placeholder labels (Accept-Language, as /v1 reads it). */
export const langOf = (header: string | undefined): 'tr' | 'en' => ((header ?? '').trim().toLowerCase().startsWith('en') ? 'en' : 'tr');
