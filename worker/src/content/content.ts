import { MAX_MARKDOWN_CHARS, parseTag, type Block } from '@ernation/shared';
import { HTTPException } from 'hono/http-exception';
import { checkLevel, pageAccess, type PageInfo } from '../acl/acl';
import { errorBody, fail } from '../auth/http';
import type { AuthUser } from '../auth/session';
import type { Env } from '../env';
import { requireLive, requireTemplateWrite } from '../pages/write';
import { roomStub, type WriteContentResult } from '../rooms/page-room';

// Page content outside an open editor (spec §4, §8): REST (content/routes.ts) and the MCP
// tools read the D1 copy and write through the page's room. The Worker checks the caller and
// the input's shape in one D1 batch and passes the text on; the room converts markdown, applies
// one Yjs transaction (connected editors get it live) and copies D1 at once. A content save is
// not a tree change: it writes no `changes` row and no meta.seq (spec §17).

/** PUT /api/pages/:id/content takes at most this many bytes of JSON. */
export const MAX_CONTENT_BODY = 1_048_576;

export type ContentInput = { mode: 'replace' | 'append'; markdown?: string; blocks?: Block[]; ifUnchangedSince?: number; foreignRefs?: string[] };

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
  ) {
    super(409, {
      res: new Response(JSON.stringify({
        ...errorBody('page_conflict', { edited_at: editedAt }),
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
  return { ...(await writeRoomContent(env, page.id, { ...checked, foreignRefs }, me.id)), page, level };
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
 * to pass back as `if_unchanged_since`. Needs `view`; a trashed page stays readable. One D1 batch.
 */
export async function readContent(
  db: D1Database,
  me: AuthUser,
  pageId: string,
  format: 'markdown' | 'json',
): Promise<{ content: string; edited_at: number; edited_by: string | null }> {
  const { access, extra } = await pageAccess(db, me, pageId, [contentStmt(db, pageId, format)]);
  const { page } = checkLevel(access, 'view');
  if (page.kind === 'database') fail(400, 'database_has_no_content');
  return contentOf(extra[0], format);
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
    ...(c.inline ? { type: 'database', props: { databaseId: c.id, linkId: '' } } : { type: 'subpage', props: { pageId: c.id, label: c.title } }),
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
    const subpage = { pageId: page.id, label: page.title, ...(page.inline ? { as: 'database' as const } : {}) };
    const r = await roomStub(env, parentId).writeContent({ pageId: parentId, mode, subpage, actor });
    if (!r.ok) console.warn('SUBPAGE_RELINK_REFUSED', parentId, mode, r.code);
  } catch (e) {
    console.warn('SUBPAGE_RELINK_FAILED', parentId, mode, errorKind(e));
  }
}
