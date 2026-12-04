import { atLeast, fromNotionBlocks, fromNotionBlockUpdate, uuidOf, type Block, type BlockTimes, type ErrorCode, type Level } from '@ernation/shared';
import { Hono, type Context } from 'hono';
import { resolveBlockUploads } from './file-uploads';
import { requireNotImported } from '../import/lock';
import { hidesTemplates, levelFrom, principalsOfMemberships, rankOnPageSql, templateFreeSql } from '../acl/acl';
import { fail, jsonBody, requireJson } from '../auth/http';
import { isAgent, type AuthUser } from '../auth/session';
import { MAX_CONTENT_BODY } from '../content/content';
import type { AppEnv } from '../env';
import { roomStub, type BlockOp, type BlockResult, type BlockView } from '../rooms/page-room';
import { v1Json, v1User } from './door';

// /v1/blocks (Plan 7 Task 5, spec §8): Notion's block objects, read from and written through the
// page room's live document (no D1 read of a body here, P7-R35/F28). A block id is found through the
// container index (`block_index`, migration 0030): only blocks with children are indexed, so a leaf
// block answers 404 `block_not_found` (documented deviation, P7-R4); its parent's children list
// holds it, and it is edited through the Markdown endpoints. A page id names the page's own block
// (`child_page`, a database's `child_database`).
//
// A block of a page the token's person cannot see, of template content (P7-R68) and a missing one
// answer alike: 404 `object_not_found` (`block_not_found`). Writes need `edit_content` on a live,
// unlocked page; tokens' writes count against the room's agent budget (P7-R70); a write never
// deletes or overwrites a reference its writer cannot see (rooms/block-plan.ts).

export const v1Blocks = new Hono<AppEnv>();

const originOf = (c: Context<AppEnv>) => new URL(c.req.url).origin;
const langOf = (c: Context<AppEnv>): 'tr' | 'en' => (c.get('lang') === 'en' ? 'en' : 'tr');
const iso = (ms: number) => new Date(ms).toISOString();

/** A block id as Notion writes it (dashed or 32 hex digits); anything else names no block. */
const idOf = (raw: string | undefined): string => uuidOf(raw ?? '') ?? fail(404, 'block_not_found');

async function bodyOf(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  requireJson(c);
  return jsonBody(c, MAX_CONTENT_BODY);
}

type PageRow = {
  id: string; is_page: number; kind: string; title: string; parent_kind: string; parent_id: string | null; trashed_at: number | null; locked: number;
  template: number; under_template: number; space_kind: string; space_id: string; acl_id: string; ts_exists: number; ts_archived_at: number | null;
  created_at: number; created_by: string; edited_at: number; edited_by: string; grants: string; members: string; parent_seen: number; has_body: number;
  /** The caller's stored row grant on the page (`row_access`), null without one. */
  row_grant: Level | null;
  /** A row's database ACL (`rowGrantApplies`, P5b-R1); null for any other page. */
  parent_acl_id: string | null;
  /** Plan 8's import lock: set while the page belongs to the open Notion import run. */
  import_run: string | null;
};

/**
 * The page `id` names, or the page holding container block `id` (block_index), with what
 * `pageAccess` reads to rank the caller on it (its space, ACL and teamspace, the ACL's grants, the
 * caller's memberships; `levelFrom` applies the same rule), its own columns for blocks (kind, title,
 * lock, trash, template flags, times and authors, whether it has a body) and, with `parent`, whether
 * the caller sees its parent page or database. One statement: a walk calls once per container, so
 * each call reads a few rows (spec §12).
 */
function locateStmt(db: D1Database, me: AuthUser, id: string, parent: boolean): D1PreparedStatement {
  const seen = parent
    ? `COALESCE((SELECT ${rankOnPageSql('pp', '?2')} > 0${hidesTemplates(me) ? ` AND ${templateFreeSql('pp')}` : ''} FROM pages pp WHERE pp.id = p.parent_id AND p.parent_kind IN ('page', 'database')), 0)`
    : '0';
  return db
    .prepare(
      `SELECT p.id, p.id = ?1 AS is_page, p.kind, p.title, p.parent_kind, p.parent_id, p.trashed_at, p.locked, p.template, p.under_template,
              p.space_kind, p.space_id, p.acl_id, (t.id IS NOT NULL) AS ts_exists, t.archived_at AS ts_archived_at,
              p.created_at, p.created_by, p.edited_at, p.edited_by, p.import_run,
              (SELECT json_group_array(json_array(g.principal, g.level)) FROM acl_grants g WHERE g.acl_id = p.acl_id) AS grants,
              (SELECT json_group_array(json_array(m.teamspace_id, m.role)) FROM teamspace_members m WHERE m.user_id = ?2) AS members,
              (SELECT level FROM row_access WHERE page_id = p.id AND user_id = ?2) AS row_grant,
              CASE WHEN p.kind = 'row' AND p.space_kind = 'private' THEN (SELECT acl_id FROM pages WHERE id = p.parent_id) END AS parent_acl_id,
              ${seen} AS parent_seen, COALESCE(length(CAST(p.content_json AS BLOB)), 0) > 2 AS has_body
       FROM pages p LEFT JOIN teamspaces t ON p.space_kind = 'teamspace' AND t.id = p.space_id
       WHERE p.id = (SELECT id FROM pages WHERE id = ?1 UNION ALL SELECT page_id FROM block_index WHERE block_id = ?1 LIMIT 1)`,
    )
    .bind(id, me.id);
}

type Located = { pageId: string; isPage: boolean; row: PageRow };

/**
 * Block `id`'s page with the caller's level: 404 `block_not_found` when they cannot see it (or it is
 * missing, or template content for a token, P7-R68). `write`: also a live page, `edit_content`
 * (403), a template's body only from the web session, not a database (400
 * `database_has_no_content`), not locked (409 `page_locked`), not imported (409 `import_locked`,
 * Plan 8), as every content write.
 */
async function located(c: Context<AppEnv>, me: AuthUser, id: string, opts: { write?: boolean; parent?: boolean } = {}): Promise<Located> {
  const row = await locateStmt(c.env.DB, me, id, opts.parent === true).first<PageRow>();
  if (!row) return fail(404, 'block_not_found');
  const grants = (JSON.parse(row.grants) as [string, Level][]).map(([principal, level]) => ({ principal, level }));
  const members = (JSON.parse(row.members) as [string, string][]).map(([teamspace_id, role]) => ({ teamspace_id, role }));
  const { level } = levelFrom(row, me, grants, principalsOfMemberships(me, members), row.row_grant);
  const template = row.template === 1 || row.under_template === 1;
  if (level === 'none' || (template && hidesTemplates(me))) return fail(404, 'block_not_found');
  if (opts.write) {
    // A page of the open Notion import run is read-only (Plan 8 F6): 409 import_locked, which /v1 answers as 403.
    requireNotImported(row);
    if (row.trashed_at !== null) fail(404, 'block_not_found');
    if (template && !atLeast(level, 'edit')) fail(403, 'forbidden');
    if (!atLeast(level, 'edit_content')) fail(403, 'forbidden');
    if (row.kind === 'database') fail(400, 'database_has_no_content');
    if (row.locked === 1) fail(409, 'page_locked');
  }
  return { pageId: row.id, isPage: row.is_page === 1, row };
}

/** The room's view of a reader: who, what they may see (no template content for a token), the labels' language, and the page's times. */
function viewOf(c: Context<AppEnv>, me: AuthUser, l: Located): BlockView {
  const times: BlockTimes = { created_at: l.row.created_at, edited_at: l.row.edited_at, created_by: l.row.created_by, edited_by: l.row.edited_by };
  return { pageId: l.pageId, uid: me.id, agent: hidesTemplates(me), origin: originOf(c), lang: langOf(c), tz: c.env.WORKSPACE_TZ ?? 'UTC', times };
}

/** The room's answer as the API's: its JSON text, or its refusal (429 with Retry-After). */
function answer(c: Context<AppEnv>, r: BlockResult): Response {
  if (r.ok) return v1Json(c, r.text);
  if (r.code === 'room_busy') {
    const s = Math.max(1, Math.ceil(r.retryAfter ?? 1));
    return fail(429, 'room_busy', { params: { seconds: s }, headers: { 'retry-after': String(s) } });
  }
  return fail(r.status, r.code as ErrorCode, r.params ? { params: r.params } : undefined);
}

/** A page's own block (GET /v1/blocks/<page id>): `child_page`, or a database's `child_database`, from its D1 columns. */
function pageBlock(l: Located): Record<string, unknown> {
  const r = l.row;
  const type = r.kind === 'database' ? 'child_database' : 'child_page';
  const parent =
    r.parent_seen === 1 && r.parent_id
      ? r.parent_kind === 'database'
        ? { type: 'database_id', database_id: r.parent_id }
        : { type: 'page_id', page_id: r.parent_id }
      : { type: 'workspace', workspace: true };
  const trashed = r.trashed_at !== null;
  return {
    object: 'block', id: l.pageId, parent, created_time: iso(r.created_at), last_edited_time: iso(r.edited_at),
    created_by: { object: 'user', id: r.created_by }, last_edited_by: { object: 'user', id: r.edited_by },
    has_children: r.kind !== 'database' && r.has_body === 1, archived: trashed, in_trash: trashed, type, [type]: { title: r.title },
  };
}

/** GET /v1/blocks/:id (`read_content`): a page's own block, or a container block as the room holds it. */
v1Blocks.get('/:id', async (c) => {
  const me = v1User(c, 'read_content');
  const l = await located(c, me, idOf(c.req.param('id')), { parent: true });
  if (l.isPage) return c.json(pageBlock(l));
  return answer(c, await roomStub(c.env, l.pageId).blockRead(idOf(c.req.param('id')), viewOf(c, me, l)));
});

/** A cursor (`next_cursor` of the page before: a block id, dashed or not; P7-R94) and a page size (1–100, default 100). */
function pagingOf(c: Context<AppEnv>): { cursor: string | null; size: number } {
  const raw = c.req.query('start_cursor');
  const cursor = raw === undefined || raw === '' ? null : uuidOf(raw) ?? fail(400, 'invalid_request');
  const s = c.req.query('page_size');
  const size = s === undefined || s === '' ? 100 : /^\d{1,3}$/.test(s) && Number(s) >= 1 && Number(s) <= 100 ? Number(s) : fail(400, 'invalid_request');
  return { cursor, size };
}

/**
 * GET /v1/blocks/:id/children?start_cursor&page_size (`read_content`): the children of a page or of a
 * container block, from the room's document, masked for the caller. A database is 400
 * `database_has_no_content`. Besides the token, one D1 call (`locateStmt`) and one room call.
 */
v1Blocks.get('/:id/children', async (c) => {
  const me = v1User(c, 'read_content');
  const id = idOf(c.req.param('id'));
  const { cursor, size } = pagingOf(c);
  const l = await located(c, me, id);
  if (l.isPage && l.row.kind === 'database') fail(400, 'database_has_no_content');
  return answer(c, await roomStub(c.env, l.pageId).blockChildren(l.isPage ? null : id, cursor, size, viewOf(c, me, l)));
});

/**
 * Notion's `children` of a write → blocks, every refusal before any D1 read (P7-R64). `listFormats`:
 * the list_format each numbered item asked for, checked against its place (`listFormatRefused`).
 */
export function blocksIn(input: unknown, origin: string): { blocks: Block[]; listFormats: Record<string, string> } {
  const parsed = fromNotionBlocks(input, () => crypto.randomUUID(), { origin });
  if (!parsed.ok) return fail(400, parsed.code, parsed.params ? { params: parsed.params } : undefined);
  // Media blocks naming a staged upload (`file_upload:<id>`, P7-R39/F32) are attached by the writer
  // once the page is known (Task 7's resolveBlockUploads), before the room writes them.
  return { blocks: parsed.blocks, listFormats: parsed.listFormats ?? {} };
}

const by = (me: AuthUser) => ({ id: me.id, ...(me.connection ? { connection: me.connection.id } : {}), ...(isAgent(me) ? { agent: true } : {}) });

/**
 * PATCH /v1/blocks/:id/children (`insert_content`) `{ children (≤ 100), after? }`: new blocks at the
 * end of the page or of a container block, or after its child `after`; the answer lists them.
 */
v1Blocks.patch('/:id/children', async (c) => {
  const me = v1User(c, 'insert_content');
  const id = idOf(c.req.param('id'));
  const body = await bodyOf(c);
  if (Object.keys(body).some((k) => k !== 'children' && k !== 'after')) fail(400, 'invalid_request');
  const { blocks, listFormats } = blocksIn(body.children, originOf(c));
  const after = body.after === undefined || body.after === null ? undefined : uuidOf(body.after) ?? fail(400, 'invalid_request');
  const l = await located(c, me, id, { write: true });
  // Staged uploads (Task 7) attach to the page first; a write the room refuses stages them again.
  const files = await resolveBlockUploads(c.env, me, l.pageId, blocks);
  const op: BlockOp = { op: 'append', parent: l.isPage ? null : id, ...(after ? { after } : {}), blocks: files.blocks, ...(Object.keys(listFormats).length ? { listFormats } : {}) };
  try {
    const r = await roomStub(c.env, l.pageId).blockOps([op], by(me), viewOf(c, me, l));
    if (!r.ok) await files.undo();
    return answer(c, r);
  } catch (e) {
    await files.undo();
    throw e;
  }
});

/** A block write on a page id: pages change through /v1/pages (title, trash). */
const notAPageWrite = (l: Located) => {
  if (l.isPage) fail(400, 'invalid_request');
};

/**
 * PATCH /v1/blocks/:id (`update_content`) `{ [type]: { rich_text?, color?, checked?, … }, in_trash? | archived? }`
 * on a container block: its text and props (its own type only; children stay), or `in_trash: true` deletes it.
 */
v1Blocks.patch('/:id', async (c) => {
  const me = v1User(c, 'update_content');
  const id = idOf(c.req.param('id'));
  const body = await bodyOf(c);
  const trash = body.in_trash ?? body.archived;
  if (trash !== undefined && typeof trash !== 'boolean') fail(400, 'invalid_request');
  if (body.in_trash !== undefined && body.archived !== undefined && body.in_trash !== body.archived) fail(400, 'invalid_request');
  const keys = Object.keys(body).filter((k) => k !== 'in_trash' && k !== 'archived' && k !== 'type' && k !== 'object');
  if (keys.length > 1 || (body.type !== undefined && keys[0] !== body.type)) fail(400, 'invalid_request');
  let op: BlockOp;
  if (trash === true) op = { op: 'delete', id };
  else {
    const type = keys[0] ?? fail(400, 'invalid_request');
    const r = fromNotionBlockUpdate(type, body[type]);
    if (!r.ok) fail(400, r.code, r.params ? { params: r.params } : undefined);
    op = { op: 'update', id, type, block: { props: r.props, ...(r.content ? { content: r.content } : {}) }, ...(r.color !== undefined ? { color: r.color } : {}), ...(r.table ? { table: r.table } : {}), ...(r.listFormat ? { listFormat: r.listFormat } : {}) };
  }
  const l = await located(c, me, id, { write: true });
  notAPageWrite(l);
  return answer(c, await roomStub(c.env, l.pageId).blockOps([op], by(me), viewOf(c, me, l)));
});

/** DELETE /v1/blocks/:id (`update_content`): a container block and everything in it leave the page; the answer is the block, `in_trash`. */
v1Blocks.delete('/:id', async (c) => {
  const me = v1User(c, 'update_content');
  const id = idOf(c.req.param('id'));
  const l = await located(c, me, id, { write: true });
  notAPageWrite(l);
  return answer(c, await roomStub(c.env, l.pageId).blockOps([{ op: 'delete', id }], by(me), viewOf(c, me, l)));
});

