import {
  atLeast, filePageOfHref, fromNotionValue, hasPlaceholder, isObj, listFormatRefused, markdownToBlocks, notionBlockType, ownPathOf, refIdsOf, structureProblem, toNotionPage, uuidOf,
  type Block, type ContentEdit, type ErrorCode, type ErrorParams, type NotionCtx, type PageMeta, type PropertyDef, type Schema,
} from '@ernation/shared';
import { Hono, type Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { checkLevel, hidesTemplates, pageAccess, rankOnPageSql, visibleIdsStmt, type PageAccess } from '../acl/acl';
import { fail, jsonBody, requireJson } from '../auth/http';
import { isAgent, type AuthUser } from '../auth/session';
import {
  appendSubpages, candidateIds, checkEdit, contentWindowStmt, editContentWithPage, maskedBodyPart, MAX_CONTENT_BODY, relinkRestored, relinkSubpage, writeRoomContent,
} from '../content/content';
import { FETCH_LOOKAHEAD, FETCH_PART_CHARS } from '../content/paging';
import { unwrap } from '../databases/result';
import { callerOf, workspace } from '../databases/stub';
import type { AppEnv, Env } from '../env';
import { createPages, movePage, pageCover, pageIcon, pageTitle, patchPage, requireTemplateWrite, restorePage, trashPage, type PageMetaOut } from '../pages/write';
import { fileSigner, imageFilePath, type FileSigner } from '../files/signed';
import { resolveBlockUploads, resolveFileUploads, resolveImageUpload } from './file-uploads';
import { copyFits } from '../rooms/flush';
import { newBlocksRefused } from '../rooms/block-plan';
import { sendPageMeta } from '../rooms/page-room';
import { requireNotImported } from '../import/lock';
import { blocksIn } from './blocks';
import { resolveDatabase } from './databases';
import { v1Json, v1User } from './door';
import { notionErrorResponse } from './errors';

// /v1/pages (Plan 7 Task 4, spec §8): Notion's page object (shared/src/notion toNotionPage) over
// the functions /api and MCP use: page writes (pages/write.ts), row values (the Workspace DO's
// writeValues with the stored-value rules every client follows: relation targets the writer cannot
// see stay, people must be listable or already in the cell, P7-R23/F16), and the body through the
// page room (content.ts: masked reads, anchor / match / whole-body edits, P7-R24/F17).
//
// A page the token's person cannot see and a missing one are both 404 `object_not_found`; a row
// whose database they cannot see has a `workspace` parent (P7-R12/F5). A database parent is named by
// its database id or its data source id (`COALESCE(data_source_id, page_id)`, Task 3's
// `resolveDatabase`); a row reads as the Workspace DO's Notion page object (`notionPage`, the code a
// /v1 query's results use), and its property writes go through the DO's `hiddenPlan` (P7-R75).
// Template content is missing for a token (P7-R68: `pageAccess`, and the reference lookups here).

export const v1Pages = new Hono<AppEnv>();

const iso = (ms: number) => new Date(ms).toISOString();
const originOf = (c: Context<AppEnv>) => new URL(c.req.url).origin;
const langOf = (c: Context<AppEnv>): 'tr' | 'en' => (c.get('lang') === 'en' ? 'en' : 'tr');
const waiter = (c: Context<AppEnv>) => (p: Promise<unknown>) => {
  try {
    c.executionCtx.waitUntil(p);
  } catch {
    void p;
  }
};

/** A page id as Notion writes it (dashed or 32 hex digits, any case); anything else names no page. */
const idOf = (raw: string | undefined): string => uuidOf(raw ?? '') ?? fail(404, 'page_not_found');

/** A JSON body (Notion's requests are JSON), at most the content write's limit. */
async function bodyOf(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  requireJson(c);
  return jsonBody(c, MAX_CONTENT_BODY);
}

// --- reading a page --------------------------------------------------------------------------------

type MetaRow = {
  id: string; kind: string; parent_kind: string; parent_id: string | null; space_kind: string; icon: string | null; cover: string | null; locked: number;
  trashed_at: number | null; created_at: number; created_by: string; edited_at: number; edited_by: string; title: string; parent_seen: number;
};

/** A page's columns and whether the caller sees its parent page (?1 the page, ?2 the caller). */
const metaStmt = (db: D1Database, id: string, uid: string) =>
  db.prepare(
    `SELECT p.id, p.kind, p.parent_kind, p.parent_id, p.space_kind, p.icon, p.cover, p.locked, p.trashed_at, p.created_at, p.created_by, p.edited_at, p.edited_by, p.title,
            COALESCE((SELECT ${rankOnPageSql('pp', '?2')} > 0 FROM pages pp WHERE pp.id = p.parent_id AND p.parent_kind IN ('page', 'database')), 0) AS parent_seen
     FROM pages p WHERE p.id = ?1`,
  ).bind(id, uid);

/** The page with the caller's access on it, or 404 (invisible or missing) / 400 not_a_page (a database). */
async function readAccess(db: D1Database, me: AuthUser, id: string): Promise<{ m: MetaRow; access: PageAccess }> {
  const { access, extra } = await pageAccess(db, me, id, [metaStmt(db, id, me.id)]);
  const checked = checkLevel(access, 'view');
  const m = extra[0]?.results[0] as MetaRow | undefined;
  if (!m) fail(404, 'page_not_found');
  if (m.kind === 'database') fail(400, 'not_a_page');
  return { m, access: checked };
}
const readMeta = async (db: D1Database, me: AuthUser, id: string): Promise<MetaRow> => (await readAccess(db, me, id)).m;

/** A row as the DO's `ids` format answers it (rows.ts RowOut): the stored values a property write merges with. */
type RowOut = { id: string; props_edited_at: number | null; values: Record<string, unknown> };
type RowRead = { database: { id: string; title: string | null; schema: Schema }; row: RowOut };

/** A row's stored values as the caller may write them (the DO checks the access): what `valuesIn` merges with. */
async function readRow(env: Env, me: AuthUser, id: string): Promise<RowRead> {
  // The one raw read (P7-R99): its values are merged with the write and never returned.
  return JSON.parse(unwrap(await workspace(env).rows(callerOf(me), [id], { format: 'ids', one: true, raw: true }))) as RowRead;
}

/** What the caller sees of the pages `ids` name (one D1 call, none when no id); template content reads as missing for a token (P7-R68). */
async function viewOf(db: D1Database, me: AuthUser, ids: string[]): Promise<{ seen: Set<string> }> {
  if (ids.length === 0) return { seen: new Set() };
  const vis = await visibleIdsStmt(db, ids, me.id, hidesTemplates(me)).all<{ id: string }>();
  return { seen: new Set(vis.results.map((r) => r.id)) };
}

/** A plain page's Notion context: it names no data source, and its parent page only when the caller sees it. */
const plainCtx = (env: Env, origin: string, lang: 'tr' | 'en', visible: (id: string) => boolean, signedFile?: FileSigner): NotionCtx => ({
  origin, now: Date.now(), tz: env.WORKSPACE_TZ ?? 'UTC', lang, dataSourceOf: (id) => id, visible, ...(signedFile ? { signedFile } : {}),
});

/**
 * The page object (JSON text) of a page whose meta `m` the caller may read: a plain page from its
 * columns; a row from the Workspace DO (`notionPage`: the same object a /v1 query lists for it).
 */
async function pageObject(env: Env, me: AuthUser, m: MetaRow, origin: string, lang: 'tr' | 'en'): Promise<string> {
  if (m.kind === 'row') return unwrap(await workspace(env).notionPage(callerOf(me), m.id, { origin, lang, trashedAt: m.trashed_at }));
  const meta: PageMeta = {
    id: m.id, parent_kind: m.parent_kind, parent_id: m.parent_id, space_kind: m.space_kind, icon: m.icon, cover: m.cover, locked: m.locked === 1,
    trashed_at: m.trashed_at, created_at: m.created_at, created_by: m.created_by, edited_at: m.edited_at, edited_by: m.edited_by, title: m.title,
  };
  // A file icon or cover is a signed address (P7-R76).
  const signedFile = await fileSigner(env, origin, [imageFilePath(m.icon), imageFilePath(m.cover)]);
  return JSON.stringify(toNotionPage({ meta }, null, plainCtx(env, origin, lang, (id) => id === m.parent_id && m.parent_seen === 1, signedFile)));
}

async function readPage(c: Context<AppEnv>, me: AuthUser, id: string): Promise<Response> {
  const m = await readMeta(c.env.DB, me, id);
  return v1Json(c, await pageObject(c.env, me, m, originOf(c), langOf(c)));
}

v1Pages.get('/:id', async (c) => {
  const me = v1User(c, 'read_content');
  return readPage(c, me, idOf(c.req.param('id')));
});

// --- Notion inputs ------------------------------------------------------------------------------------

/** A Notion icon or cover object → the page column's value (`url:`, `file:`, an emoji for icons); null removes it. */
/** An icon or cover input: the page column's value, or a staged upload to attach first (Task 7). */
type ImageInput = { value: string | null } | { upload: string };

function imageIn(v: unknown, emoji: boolean, code: 'invalid_icon' | 'invalid_cover', origin: string): ImageInput {
  if (v === null) return { value: null };
  if (!isObj(v)) return fail(400, code);
  const type = v.type ?? (['emoji', 'external', 'file', 'file_upload'] as const).find((k) => v[k] !== undefined);
  if (type === 'emoji' && emoji && typeof v.emoji === 'string') return { value: v.emoji };
  // A staged upload (POST /v1/file_uploads): attached to the page by `resolveImageUpload` before the write.
  if (type === 'file_upload') {
    const id = isObj(v.file_upload) ? uuidOf(v.file_upload.id) : null;
    return id ? { upload: id } : fail(400, code);
  }
  const inner = type === 'external' || type === 'file' ? v[type] : null;
  const url = isObj(inner) && typeof inner.url === 'string' ? inner.url : fail(400, code);
  if (type === 'external') return { value: `url:${url}` };
  // A file read back from a page object: an uploaded file of this workspace, by its path (its signed
  // address's expiry and signature dropped, P7-R76).
  const bare = url.replace(/\?exp=\d+&sig=[A-Za-z0-9_-]+$/, '');
  const path = filePageOfHref(bare, origin) !== null ? ownPathOf(bare, origin) : null;
  return path ? { value: `file:${path.slice('/api/files/'.length)}` } : fail(400, code);
}

/** An icon or cover input's page column value (checked), or undefined for none or an upload. */
const imageValue = (i: ImageInput | undefined, check: (v: unknown) => string | null): string | null | undefined => (i && 'value' in i ? check(i.value) : undefined);
const imageUpload = (i: ImageInput | undefined): string | undefined => (i && 'upload' in i ? i.upload : undefined);

/** Whether a stored-value input holds a staged upload (`{ name, file_upload }`, fromNotionValue's files item). */
const holdsUpload = (v: unknown): boolean => Array.isArray(v) && v.some((f) => isObj(f) && typeof f.file_upload === 'string');

/** Runs `undos` (attaches whose write did not land), newest first, never throwing. */
async function undoAll(undos: (() => Promise<void>)[]): Promise<void> {
  for (const u of undos.reverse()) await u().catch(() => undefined);
}

const TITLE: PropertyDef = { id: 'title', name: 'title', type: 'title', config: {} } as PropertyDef;

/** A Notion value's refusal as the API's error (a hidden reference changed is 409, as on /api). */
function valueRefusal(r: { code: string; params?: Record<string, string | number> }): never {
  return fail(r.code === 'hidden_reference_changed' ? 409 : 400, r.code as ErrorCode, r.params ? { params: r.params } : undefined);
}

/** A property of `schema` by id or name (Notion clients use either). */
const propOf = (schema: Schema, key: string): PropertyDef =>
  schema.properties.find((p) => p.id === key) ?? schema.properties.find((p) => p.name === key) ?? fail(400, 'property_not_found', { params: { property: key.slice(0, 200) } });

/** A relation list without the masked `{hidden: n}` / `{"$hidden": n}` items a read gave (they never reach the write, P7-R23/F16). */
function withoutHidden(input: unknown): unknown {
  if (!isObj(input) || !Array.isArray(input.relation)) return input;
  return { ...input, relation: input.relation.filter((x) => !(isObj(x) && (x.hidden !== undefined || x.$hidden !== undefined))) };
}

/**
 * Notion property values over a row's `stored` values → ErNation's stored-value input by property
 * id, and the title when given. Rich text keeps the references the writer cannot see (P7-R52).
 */
async function valuesIn(
  db: D1Database,
  me: AuthUser,
  schema: Schema,
  input: Record<string, unknown>,
  stored: Record<string, unknown>,
  origin: string,
): Promise<{ title?: string; titleId?: string; values: Record<string, unknown> }> {
  const { seen } = await viewOf(db, me, candidateIds(JSON.stringify([input, stored]), origin));
  const out: { title?: string; titleId?: string; values: Record<string, unknown> } = { values: {} };
  for (const [key, raw] of Object.entries(input)) {
    const prop = propOf(schema, key);
    const r = fromNotionValue(prop, prop.type === 'relation' ? withoutHidden(raw) : raw, { stored: stored[prop.id] ?? null, visible: (id) => seen.has(id), origin });
    if (!r.ok) valueRefusal(r);
    if (prop.type === 'title') {
      out.title = r.value as string;
      out.titleId = prop.id;
    } else out.values[prop.id] = r.value;
  }
  return out;
}

/** A plain page's title from Notion's `properties` (`title` as a property value or as bare rich text); anything else is refused. */
function plainTitle(properties: Record<string, unknown>): string | undefined {
  const keys = Object.keys(properties);
  if (keys.length === 0) return undefined;
  if (keys.length > 1 || keys[0] !== 'title') fail(400, 'property_not_found', { params: { property: (keys.find((k) => k !== 'title') ?? keys[0]!).slice(0, 200) } });
  const raw = properties.title;
  const r = fromNotionValue(TITLE, Array.isArray(raw) ? { title: raw } : raw);
  if (!r.ok) valueRefusal(r);
  return r.value as string;
}

const propertiesOf = (v: unknown): Record<string, unknown> => (v === undefined ? {} : isObj(v) ? v : fail(400, 'invalid_request'));

/** A time as `if_unchanged_since` takes it: ms, or an ISO 8601 string. */
function timeIn(v: unknown): number | undefined {
  if (v === undefined || v === null) return undefined;
  const ms = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isSafeInteger(ms) && ms >= 0 ? ms : fail(400, 'invalid_request');
}

// --- creating a page ----------------------------------------------------------------------------------

/**
 * POST /v1/pages (`insert_content`) `{ parent: { page_id } | { database_id } | { data_source_id },
 * properties, icon?, cover?, markdown? }`: under a page, a page (its title only); under a database
 * (or its data source), a row created by the Workspace DO with the values (an option named that
 * does not exist is added). The body goes through the room as a whole-body edit (no reference to a
 * page the writer cannot see), or as Notion's `children` blocks (Task 5; the same hidden-reference rule
 * as a block write, 409 `hidden_reference_changed`).
 */
v1Pages.post('/', async (c) => {
  const me = v1User(c, 'insert_content');
  const body = await bodyOf(c);
  const origin = originOf(c);
  const lang = langOf(c);
  const db = c.env.DB;
  // Everything is checked before the first write (P7-R64): a refused request leaves nothing behind.
  if (body.markdown !== undefined && typeof body.markdown !== 'string') fail(400, 'invalid_request');
  // The body as Notion's blocks (Task 5) or as markdown, not both.
  if (body.children !== undefined && body.markdown !== undefined) fail(400, 'invalid_request');
  const parsedChildren = body.children === undefined ? null : blocksIn(body.children, origin);
  const children = parsedChildren?.blocks ?? null;
  // A new page's blocks start at its top (depth 0): a numbered item's list_format must be the one it draws there.
  if (parsedChildren && listFormatRefused(parsedChildren.blocks, 0, parsedChildren.listFormats)) fail(400, 'list_format_by_depth');
  const parent = isObj(body.parent) ? body.parent : fail(400, 'invalid_parent');
  if (parent.type === 'workspace' || parent.workspace === true) fail(400, 'workspace_parent');
  const pageParent = parent.page_id !== undefined ? parent.page_id : undefined;
  const dbParent = parent.database_id ?? parent.data_source_id;
  if ((pageParent === undefined) === (dbParent === undefined)) fail(400, 'invalid_parent');
  const properties = propertiesOf(body.properties);
  const iconIn = body.icon === undefined ? undefined : imageIn(body.icon, true, 'invalid_icon', origin);
  const coverIn = body.cover === undefined ? undefined : imageIn(body.cover, false, 'invalid_cover', origin);
  const icon = imageValue(iconIn, pageIcon);
  const cover = imageValue(coverIn, pageCover);
  const iconUpload = imageUpload(iconIn);
  const coverUpload = imageUpload(coverIn);
  // Values naming staged uploads are written once the row exists and the uploads are attached to it.
  let later: Record<string, unknown> = {};
  const markdown = typeof body.markdown === 'string' && body.markdown !== '' ? body.markdown : null;
  if (markdown !== null) await checkNewBody(db, me, markdown, origin);
  if (children !== null && children.length > 0) await checkNewBlocks(db, me, children, origin, lang);
  let id: string;
  if (pageParent !== undefined) {
    const parentId = uuidOf(pageParent) ?? fail(404, 'page_not_found');
    const title = plainTitle(properties);
    if (title !== undefined) pageTitle(title);
    const [made] = await createPages(db, me, { kind: 'page', id: parentId }, [{ ...(title !== undefined ? { title } : {}), ...(icon !== undefined ? { icon } : {}) }], undefined, { env: c.env });
    const page = JSON.parse(made!) as { id: string; title: string; kind: string };
    id = page.id;
    // A page made under a page shows in its body as a subpage block (as the app and MCP do).
    if (page.kind === 'page') waiter(c)(appendSubpages(c.env, parentId, [{ id, title: page.title }], me.id));
  } else {
    // A database id or its data source id (Task 3's resolver: `COALESCE(data_source_id, page_id)`).
    const { id: dbId, access, extra } = await resolveDatabase(c, me, typeof dbParent === 'string' ? dbParent : '', (dbId) => [
      db.prepare('SELECT schema FROM databases WHERE page_id = ?1').bind(dbId),
    ]);
    const { page, level } = access;
    if (page.trashed_at !== null) fail(404, 'page_not_found');
    const schemaText = (extra[0]?.results[0] as { schema: string } | undefined)?.schema;
    if (!schemaText) fail(400, 'not_a_database');
    if (!atLeast(level, 'edit_content')) fail(403, 'forbidden');
    // A cover is a page write (`edit`): known before the row exists.
    if ((cover !== undefined || coverUpload !== undefined) && !atLeast(level, 'edit')) fail(403, 'forbidden');
    const { title, values: all } = await valuesIn(db, me, JSON.parse(schemaText) as Schema, properties, {}, origin);
    if (title !== undefined) pageTitle(title);
    const values = Object.fromEntries(Object.entries(all).filter(([, v]) => !holdsUpload(v)));
    later = Object.fromEntries(Object.entries(all).filter(([, v]) => holdsUpload(v)));
    // hiddenPlan (P7-R75) in the DO: a new row keeps nothing hidden, so a placeholder or a reference
    // to a page the writer cannot see is refused (409 hidden_reference_changed) before the row exists.
    const text = unwrap(await workspace(c.env).createRows(callerOf(me), dbId, [{ title: title ?? '', ...(icon !== undefined ? { icon } : {}), values }], { pages: true, notion: { origin } }));
    id = (JSON.parse(text) as { rows: { id: string }[] }).rows[0]!.id;
  }
  // Staged uploads (Task 7) attach to the new page, then their values are written; each attach
  // whose write does not land is undone (`undo`: the upload is staged again).
  const undos: (() => Promise<void>)[] = [];
  try {
    const images: Record<string, unknown> = cover !== undefined ? { cover } : {};
    if (iconUpload !== undefined) {
      const r = await resolveImageUpload(c.env, me, id, iconUpload);
      undos.push(r.undo);
      images.icon = r.value;
    }
    if (coverUpload !== undefined) {
      const r = await resolveImageUpload(c.env, me, id, coverUpload);
      undos.push(r.undo);
      images.cover = r.value;
    }
    if (Object.keys(images).length > 0) await patchPage(db, me, id, images);
    undos.length = 0;
    if (Object.keys(later).length > 0) {
      const r = await resolveFileUploads(c.env, me, id, later);
      undos.push(r.undo);
      unwrap(await workspace(c.env).writeValues(callerOf(me), id, r.values, { notion: { origin } }));
      undos.length = 0;
    }
    if (markdown !== null) await editContentWithPage(c.env, me, id, { mode: 'replace', markdown }, { origin, lang });
    if (children !== null && children.length > 0) {
      // Media blocks naming staged uploads (Task 7) attach to the new page first.
      const files = await resolveBlockUploads(c.env, me, id, children);
      undos.push(files.undo);
      await writeRoomContent(c.env, id, { mode: 'replace', blocks: files.blocks, agent: isAgent(me), ...(me.connection ? { via: me.connection.id } : {}) }, me.id);
      undos.length = 0;
    }
  } catch (e) {
    // The checks above cover the refusals a body or cover can get; what remains (an upload refused,
    // D1 or the room unreachable, a room busy with other agents' edits) takes the new page back to the trash.
    await undoAll(undos);
    await trashPage(db, me, id, c.env).catch(() => undefined);
    throw e;
  }
  return readPage(c, me, id);
});

/**
 * A new page's body, checked before the page exists (P7-R63, P7-R64): within the size limit, no
 * hidden-reference placeholder, a structure BlockNote holds, a D1 copy that fits one row, and no
 * reference to a page the writer cannot see (or that does not exist).
 */
async function checkNewBody(db: D1Database, me: AuthUser, markdown: string, origin: string): Promise<void> {
  checkEdit({ mode: 'replace', markdown });
  const blocks = markdownToBlocks(markdown, () => crypto.randomUUID());
  if (hasPlaceholder(blocks)) fail(400, 'hidden_placeholder_in_body');
  if (structureProblem(blocks) !== null) fail(400, 'invalid_content');
  // A body one D1 row cannot hold is refused before the page exists, not after (nothing left in the trash).
  if (!copyFits(blocks)) fail(413, 'page_content_full');
  const refs = refIdsOf(blocks, origin);
  const { seen } = await viewOf(db, me, refs);
  if (refs.some((id) => !seen.has(id))) fail(409, 'content_reference_changed');
}

/**
 * A new page's body as Notion's blocks (Task 5), checked before the page exists: a structure
 * BlockNote holds, a D1 copy that fits one row, and no placeholder nor reference to a page the
 * writer cannot see (409 `hidden_reference_changed`, the block writes' rule).
 */
async function checkNewBlocks(db: D1Database, me: AuthUser, blocks: Block[], origin: string, lang: 'tr' | 'en'): Promise<void> {
  if (structureProblem(blocks) !== null) fail(400, 'invalid_block');
  if (!copyFits(blocks)) fail(413, 'page_content_full');
  const { seen } = await viewOf(db, me, refIdsOf(blocks, origin));
  const bad = newBlocksRefused(blocks, { visible: (id) => seen.has(id), origin, lang });
  if (bad) fail(409, 'hidden_reference_changed', { params: { property: notionBlockType(bad) } });
}

// --- changing a page ----------------------------------------------------------------------------------

/**
 * PATCH /v1/pages/:id (`update_content`) `{ parent?, properties?, icon?, cover?, is_locked?, in_trash? |
 * archived?, properties_if_unchanged_since? }`: a `parent` moves the page first, as POST
 * /v1/pages/:id/move (into a database: its row; Task 4b), and comes without properties or trash; a trashed page comes back first and goes to the
 * trash last; unlocking comes before the other writes and locking after them. A row's properties
 * (its title included) are one `writeValues` call, checked against `properties_if_unchanged_since`
 * (409 `page_conflict`, P4-R23); a page's title, icon, cover and lock one `patchPage` call.
 */
v1Pages.patch('/:id', async (c) => {
  const me = v1User(c, 'update_content');
  const id = idOf(c.req.param('id'));
  const body = await bodyOf(c);
  const origin = originOf(c);
  const db = c.env.DB;
  // Everything is checked before the first write (P7-R64): a refused request leaves the page as it was.
  const properties = propertiesOf(body.properties);
  const since = timeIn(body.properties_if_unchanged_since);
  if (body.in_trash !== undefined && typeof body.in_trash !== 'boolean') fail(400, 'invalid_request');
  if (body.archived !== undefined && typeof body.archived !== 'boolean') fail(400, 'invalid_request');
  if (body.in_trash !== undefined && body.archived !== undefined && body.in_trash !== body.archived) fail(400, 'invalid_request');
  const trash = (body.in_trash ?? body.archived) as boolean | undefined;
  if (body.is_locked !== undefined && typeof body.is_locked !== 'boolean') fail(400, 'invalid_request');
  // A new parent (Notion's move, Task 4b) is the first write; properties then go by where the page
  // lands (P7-R91). A trashed page does not move, and a properties clock has no row to hold against
  // before the move: neither comes with a parent.
  if (body.parent !== undefined && (trash !== undefined || since !== undefined)) fail(400, 'invalid_request');
  const target = body.parent === undefined ? undefined : await moveTargetOf(c, me, body.parent);
  const fields: Record<string, unknown> = {};
  const iconIn = body.icon === undefined ? undefined : imageIn(body.icon, true, 'invalid_icon', origin);
  const coverIn = body.cover === undefined ? undefined : imageIn(body.cover, false, 'invalid_cover', origin);
  if (iconIn && 'value' in iconIn) fields.icon = pageIcon(iconIn.value);
  if (coverIn && 'value' in coverIn) fields.cover = pageCover(coverIn.value);
  const uploads = { icon: imageUpload(iconIn), cover: imageUpload(coverIn) };
  const imageUploads = uploads.icon !== undefined || uploads.cover !== undefined;

  const { m, access } = await readAccess(db, me, id);
  const level = access.level;
  const isRow = m.kind === 'row';
  // Where the properties go: the target database's new row (its schema, nothing stored yet), a page
  // (its title only), or, without a move or into its own database, where the page is now.
  const landsIn = target === undefined || (isRow && m.parent_id === target.id) ? null : target;
  let rowWrite: { title?: string; titleId?: string; values: Record<string, unknown> } | null = null;
  if (Object.keys(properties).length > 0 && landsIn) {
    if (landsIn.schema) {
      rowWrite = await valuesIn(db, me, landsIn.schema, properties, {}, origin);
      if (rowWrite.title !== undefined) pageTitle(rowWrite.title);
    } else {
      const title = plainTitle(properties);
      if (title !== undefined) fields.title = pageTitle(title);
    }
  } else if (Object.keys(properties).length > 0) {
    if (isRow) {
      const read = await readRow(c.env, me, id);
      rowWrite = await valuesIn(db, me, read.database.schema, properties, read.row.values, origin);
      if (rowWrite.title !== undefined) pageTitle(rowWrite.title);
      // A stale properties clock is refused before anything is written (writeValues checks it again in its write).
      if (since !== undefined && read.row.props_edited_at !== null && since < read.row.props_edited_at) fail(409, 'page_conflict', { params: { edited_at: read.row.props_edited_at } });
    } else {
      const title = plainTitle(properties);
      if (title !== undefined) fields.title = pageTitle(title);
    }
  }
  const pageWrite = Object.keys(fields).length > 0 || body.is_locked !== undefined || imageUploads;
  const restoring = trash === false && m.trashed_at !== null;
  const trashing = trash === true && m.trashed_at === null;
  if (pageWrite || rowWrite || restoring || trashing) {
    // A trashed page takes writes only once it comes back; a template's only from the web session.
    if (m.trashed_at !== null && !restoring) fail(404, 'page_not_found');
    requireTemplateWrite(me, access);
    // A page of the open Notion import run is read-only (Plan 8 F6): 409 import_locked, before the level the lock capped at view.
    requireNotImported(access.page);
    if (pageWrite && !atLeast(level, 'edit')) fail(403, 'forbidden');
    if (rowWrite && !atLeast(level, 'edit_content')) fail(403, 'forbidden');
    // Trash and restore go by the ACL level alone (a row grant never trashes: R10/F5), as trashPage answers: decided before any write.
    if ((restoring || trashing) && !atLeast(access.aclLevel, isRow ? 'edit_content' : 'full')) fail(403, 'forbidden');
    const unlocking = body.is_locked === false;
    if (m.locked === 1 && !unlocking && (Object.keys(fields).length > 0 || imageUploads || rowWrite || ((restoring || trashing) && isRow && access.aclLevel !== 'full'))) fail(409, 'page_locked');
  }

  const notify = (meta: PageMetaOut) => waiter(c)(sendPageMeta(c.env, id, meta));
  const touched = (dbId: string) => waiter(c)(workspace(c.env).touched(dbId, me.connection ? { id: me.id, connection: { id: me.connection.id } } : { id: me.id }));
  if (target !== undefined) await movePage(db, me, id, { parent: { kind: 'page', id: target.id } }, (moved) => waiter(c)(relinkSubpage(c.env, moved, me.id)), { env: c.env });
  // Staged uploads (Task 7) attach to the page just before the write that names them; an attach
  // whose write does not land is undone (the upload is staged again).
  const undos: (() => Promise<void>)[] = [];
  try {
    if (restoring) await restorePage(db, me, id, (p) => waiter(c)(relinkRestored(c.env, p, me.id)), c.env);
    const patch = (b: Record<string, unknown>) => patchPage(db, me, id, b, notify, touched);
    for (const key of ['icon', 'cover'] as const) {
      const upload = uploads[key];
      if (upload === undefined) continue;
      const r = await resolveImageUpload(c.env, me, id, upload);
      undos.push(r.undo);
      fields[key] = r.value;
    }
    if (Object.keys(fields).length > 0 || body.is_locked === false) await patch({ ...fields, ...(body.is_locked === false ? { locked: false } : {}) });
    undos.length = 0;
    if (rowWrite) {
      // The title property writes the row page's title (rows.ts applyValues).
      const named = { ...rowWrite.values, ...(rowWrite.title !== undefined && rowWrite.titleId ? { [rowWrite.titleId]: rowWrite.title } : {}) };
      const files = await resolveFileUploads(c.env, me, id, named);
      undos.push(files.undo);
      // hiddenPlan (P7-R75) in the DO, against the row's stored values: a masked url or file written
      // back keeps the hidden one; a forged placeholder or a new hidden reference is refused, nothing written.
      unwrap(await workspace(c.env).writeValues(callerOf(me), id, files.values, { ...(since !== undefined ? { ifUnchangedSince: since } : {}), notion: { origin } }));
      undos.length = 0;
    }
    if (body.is_locked === true) await patch({ locked: true });
    if (trashing) await trashPage(db, me, id, c.env);
  } catch (e) {
    await undoAll(undos);
    // After a move every knowable refusal was checked already (P7-R64); what is left (a write that
    // raced, the DO's own value checks, an upload refused) leaves the move standing: undoing it would
    // be a second move that can fail too and, out of a database, cannot bring the values back. The
    // error says the page moved (`ernation_partial`), so the client reads it again (P7-R91).
    if (target === undefined || !(e instanceof HTTPException)) throw e;
    return partialMove(e, id);
  }
  return readPage(c, me, id);
});

/** A refusal after a PATCH's move (P7-R91): Notion's error object, plus `ernation_partial: { moved: true, page_id }`. */
async function partialMove(e: HTTPException, id: string): Promise<Response> {
  const res = e.getResponse();
  let body: { code?: unknown; params?: unknown } = {};
  try {
    body = (await res.json()) as typeof body;
  } catch {
    // not one of ours
  }
  const code = typeof body.code === 'string' ? body.code : 'unexpected';
  const params = body.params && typeof body.params === 'object' ? (body.params as ErrorParams) : undefined;
  return notionErrorResponse(res.status, code, params, {}, { ernation_partial: { moved: true, page_id: id } });
}

/**
 * The page a Notion `parent` names as a move's target: `page_id` a page (or a database), `data_source_id`
 * or `database_id` a database (Task 3's resolver) whose row the page becomes (Task 4b), with that
 * database's schema (the values a PATCH writes after the move are checked against it, P7-R91). A
 * hidden or missing target answers 404 before its schema is read. ErNation keeps every page in a
 * teamspace or a private section, so a workspace parent is refused (400 `workspace_parent`).
 */
async function moveTargetOf(c: Context<AppEnv>, me: AuthUser, raw: unknown): Promise<{ id: string; schema: Schema | null }> {
  const parent = isObj(raw) ? raw : fail(400, 'invalid_parent');
  if (parent.type === 'workspace' || parent.workspace === true) fail(400, 'workspace_parent');
  const ref = parent.page_id ?? parent.data_source_id ?? parent.database_id;
  if (ref === undefined) fail(400, 'invalid_parent');
  const db = c.env.DB;
  const schemaStmt = (id: string) => db.prepare('SELECT schema FROM databases WHERE page_id = ?1').bind(id);
  const schemaOf = (r: D1Result | undefined) => {
    const text = (r?.results[0] as { schema: string } | undefined)?.schema;
    return text ? (JSON.parse(text) as Schema) : null;
  };
  if (parent.page_id === undefined) {
    const { id, extra } = await resolveDatabase(c, me, typeof ref === 'string' ? ref : '', (dbId) => [schemaStmt(dbId)]);
    return { id, schema: schemaOf(extra[0]) };
  }
  const id = uuidOf(ref) ?? fail(404, 'page_not_found');
  const { access, extra } = await pageAccess(db, me, id, [schemaStmt(id)]);
  const target = checkLevel(access, 'view');
  if (target.page.trashed_at !== null) fail(404, 'page_not_found');
  return { id, schema: target.page.kind === 'database' ? schemaOf(extra[0]) : null };
}

/**
 * POST /v1/pages/:id/move (`update_content`) `{ parent: { page_id } | { data_source_id } |
 * { database_id } | { type: 'workspace' } }` through `movePage` (its subpage block moves along,
 * F7): under a page; under a database the page becomes its row, and a row moved under a page
 * becomes a page (Task 4b, as Notion).
 */
v1Pages.post('/:id/move', async (c) => {
  const me = v1User(c, 'update_content');
  const id = idOf(c.req.param('id'));
  const body = await bodyOf(c);
  const target = await moveTargetOf(c, me, body.parent);
  await movePage(c.env.DB, me, id, { parent: { kind: 'page', id: target.id } }, (moved) => waiter(c)(relinkSubpage(c.env, moved, me.id)), { env: c.env });
  return readPage(c, me, id);
});

// --- the body as Markdown -------------------------------------------------------------------------------

/**
 * GET /v1/pages/:id/markdown?start_offset= (`read_content`): the body in parts of at most 200,000
 * characters cut between blocks (Plan 3's windows), references to pages the caller cannot see
 * masked (P7-R12/F5). `next_offset` (null at the end) is where the next part starts.
 */
v1Pages.get('/:id/markdown', async (c) => {
  const me = v1User(c, 'read_content');
  const id = idOf(c.req.param('id'));
  const raw = c.req.query('start_offset');
  const offset = raw === undefined || raw === '' ? 0 : /^\d{1,10}$/.test(raw) ? Number(raw) : fail(400, 'invalid_request');
  const db = c.env.DB;
  const { access, extra } = await pageAccess(db, me, id, [contentWindowStmt(db, id, offset, FETCH_PART_CHARS + FETCH_LOOKAHEAD)]);
  const { page } = checkLevel(access, 'view');
  // One code for a database on the markdown read and write (P7-R67).
  if (page.kind === 'database') fail(400, 'database_has_no_content');
  const { markdown, edited_at, next } = await maskedBodyPart(db, me, id, offset, extra[0], originOf(c), langOf(c));
  // `edited_at`: the body's own clock, the one `if_unchanged_since` compares (an ErNation extension, P7-R67).
  return v1Json(c, JSON.stringify({ object: 'page_markdown', id, markdown, truncated: next !== null, next_offset: next, edited_at: iso(edited_at) }));
});

/** The body edit of a PATCH markdown request (Notion's MCP update-page shape). */
function editOf(body: Record<string, unknown>): ContentEdit {
  const part = (key: string) => (isObj(body[key]) ? (body[key] as Record<string, unknown>) : fail(400, 'invalid_request'));
  switch (body.type) {
    case 'replace_content':
      return { mode: 'replace', markdown: part('replace_content').new_str as string };
    case 'insert_content': {
      const p = part('insert_content');
      return { mode: 'insert', markdown: p.content as string, ...(p.after !== undefined ? { after: p.after as string } : {}), ...(p.before !== undefined ? { before: p.before as string } : {}) };
    }
    case 'update_content': {
      const list = part('update_content').content_updates;
      if (!Array.isArray(list)) fail(400, 'invalid_request');
      return {
        mode: 'update',
        updates: list.map((u: unknown) => {
          const x = isObj(u) ? u : fail(400, 'invalid_request');
          return { old_str: x.old_str as string, new_str: x.new_str as string, ...(x.replace_all_matches !== undefined ? { replace_all: x.replace_all_matches as boolean } : {}) };
        }),
      };
    }
    default:
      return fail(400, 'invalid_request');
  }
}

/**
 * PATCH /v1/pages/:id/markdown (`update_content`) `{ type: 'replace_content' | 'insert_content' |
 * 'update_content', …, if_unchanged_since? }` → `{ object: 'page_markdown', id, edited_at, warnings }`
 * (content.ts editContentWithPage; the shape follows Notion's MCP update-page).
 */
v1Pages.patch('/:id/markdown', async (c) => {
  const me = v1User(c, 'update_content');
  const id = idOf(c.req.param('id'));
  const body = await bodyOf(c);
  const since = timeIn(body.if_unchanged_since);
  const r = await editContentWithPage(c.env, me, id, editOf(body), { ...(since !== undefined ? { ifUnchangedSince: since } : {}), origin: originOf(c), lang: langOf(c) });
  return v1Json(c, JSON.stringify({ object: 'page_markdown', id, edited_at: iso(r.edited_at), warnings: r.warnings }));
});
