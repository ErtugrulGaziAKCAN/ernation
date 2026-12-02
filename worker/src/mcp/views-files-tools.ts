import { blocksToMarkdown, cutPart, filePageOfHref, firstCutAfter, ownPathOf, type Block, type FullView, type ViewOp } from '@ernation/shared';
import { z } from 'zod';
import { pageAccess, rankOnPageSql } from '../acl/acl';
import { fail } from '../auth/http';
import { agentNamesStatements, agentViewFields } from '../databases/query';
import { unwrap } from '../databases/result';
import { callerOf, workspace } from '../databases/stub';
import { addPageFile, cleanMime, fileName, MB } from '../files/routes';
import { refusedHost } from '../files/link-preview';
import { agentPage, levelFor, listVersions, restoreVersion } from '../history/routes';
import { checkLevel } from '../acl/acl';
import { codePoints, FETCH_PART_CHARS } from '../content/paging';
import { listFavorites, MAX_FAVORITE_CHANGES, requireLive, requireTemplateWrite, updateFavorites } from '../pages/write';
import { roomStub } from '../rooms/page-room';
import { readView, readViews, viewFieldsIn, viewObject, writeView, type ViewsOf } from '../v1/views';
import { pageId, resolveIds, type ToolCtx, type ToolDef } from './tools';

// MCP tools of Plan 7 Task 7 (parity §2.20 "MCP: veritabanı ve görünüm yönetimi", "sürümler",
// "dosyalar", "favoriler"): views by property name, attachments, file download addresses, page
// versions and favorites, each through the function its REST route uses (v1/views.ts,
// files/routes.ts, history/routes.ts, pages/write.ts). As everywhere: a page, database or view the
// caller cannot see is not found, and content under a template is not shown (P7-R57).
//
// This module is loaded by tools.ts (TOOLS) and imports its helpers back: they are used only when a
// tool runs, never while the modules load.

const ISO = (ms: number) => new Date(ms).toISOString();

/** The UTF-16 index of code point `cp` in `s` (its end when `s` is shorter). */
function utf16Index(s: string, cp: number): number {
  let i = 0;
  for (let n = 0; n < cp && i < s.length; n++) {
    const c = s.charCodeAt(i);
    i += c >= 0xd800 && c <= 0xdbff && i + 1 < s.length ? 2 : 1;
  }
  return i;
}
const pageUrl = (origin: string, id: string) => `${origin}/p/${id}`;

const PAGE = z.string().min(1).max(500).describe('Page id, its link, or a row’s ID such as GOREV-12. / Sayfa kimliği, bağlantısı ya da GOREV-12 gibi satır kimliği.');
const DATABASE = z.string().min(1).max(500).describe('Database id or link. / Veritabanı kimliği ya da bağlantısı.');
const VIEW_ID = z.string().min(1).max(100).describe('The view’s id (fetch of the database lists its views). / Görünüm kimliği (veritabanının fetch’i listeler).');
const VIEW_TYPE = z.enum(['table', 'board', 'list', 'gallery', 'calendar', 'chart', 'form']);
const FILTER = z
  .record(z.string(), z.unknown())
  .nullable()
  .optional()
  .describe(
    'As query takes it: {property, condition, value} or {and|or: [...]}, properties, options and people by name or email; null clears it. A value read as {"$hidden": n} names a page you cannot see: leave it as it is to keep it. / Filtre (query’deki gibi, adlarla); {"$hidden": n} değerlerini olduğu gibi bırakın.',
  );
const SORTS = z
  .array(z.object({ property: z.string().max(200).optional(), timestamp: z.enum(['created_time', 'last_edited_time']).optional(), direction: z.enum(['ascending', 'descending']) }))
  .max(10)
  .optional()
  .describe('First sort first; properties by name. / Sıralama (alan adlarıyla).');
const GROUP = z.object({ property: z.string().max(200) }).passthrough().nullable().optional();
const NAMES = z.array(z.string().max(200)).max(200).optional();
const SETTINGS = z
  .record(z.string(), z.unknown())
  .optional()
  .describe(
    'Other view settings as the view API names them: open_in, icon, load_limit, calculations, widths, sub_items, group_settings, sub_group_settings, and the type’s block (table, board, gallery, calendar, chart, form). / Diğer görünüm ayarları.',
  );

type ViewArgs = {
  name?: string; type?: z.infer<typeof VIEW_TYPE>; filter?: Record<string, unknown> | null; sorts?: z.infer<typeof SORTS>;
  group_by?: z.infer<typeof GROUP>; sub_group_by?: z.infer<typeof GROUP>; hidden_properties?: string[]; property_order?: string[]; settings?: Record<string, unknown>;
};

/** An agent's view arguments → the view fields they set (names → ids as query maps them; the rest as the view API reads its `configuration`). */
async function viewFields(ctx: ToolCtx, db: ViewsOf, args: ViewArgs): Promise<Partial<FullView>> {
  const named: Record<string, unknown> = {};
  for (const k of ['filter', 'sorts', 'group_by', 'sub_group_by'] as const) if (args[k] !== undefined) named[k] = args[k];
  let fields: Record<string, unknown> = {};
  if (Object.keys(named).length) {
    const names = agentNamesStatements(ctx.db, callerOf(ctx.me), named.filter);
    const res = names.stmts.length ? await ctx.db.batch(names.stmts) : [];
    fields = unwrap(agentViewFields(db.schema, named, names.read(res)));
  }
  const configuration: Record<string, unknown> = { ...(args.settings ?? {}) };
  if (args.hidden_properties !== undefined) configuration.hidden_properties = args.hidden_properties;
  if (args.property_order !== undefined) configuration.property_order = args.property_order;
  for (const k of ['group_by', 'sub_group_by'] as const) if (k in fields) configuration[k] = fields[k];
  const rest = viewFieldsIn(db, { ...(args.name !== undefined ? { name: args.name } : {}), ...(args.type !== undefined ? { type: args.type } : {}), ...(Object.keys(configuration).length ? { configuration } : {}) }, new Set(['name', 'type', 'configuration']));
  return { ...rest, ...('filter' in fields ? { filter: fields.filter as FullView['filter'] } : {}), ...('sorts' in fields ? { sorts: fields.sorts as FullView['sorts'] } : {}) };
}

const createViewTool: ToolDef<z.ZodObject<{
  database: typeof DATABASE; type: typeof VIEW_TYPE; name: z.ZodString; filter: typeof FILTER; sorts: typeof SORTS; group_by: typeof GROUP; sub_group_by: typeof GROUP;
  hidden_properties: typeof NAMES; property_order: typeof NAMES; settings: typeof SETTINGS;
}>> = {
  name: 'create-view',
  capability: 'update_content',
  title: 'Add a view to a database',
  description:
    'Add a saved view (table, board, list, gallery, calendar, chart or form) at the end of a database’s views, with its filter, sorts and grouping by property name as query takes them (a board groups by group_by). Needs edit access on the database. Answers the view as the view API gives it (property ids). / Türkçe: Veritabanına kayıtlı görünüm ekler (filtre, sıralama ve gruplama alan adlarıyla); düzenleme erişimi gerekir.',
  inputSchema: z.object({
    database: DATABASE,
    type: VIEW_TYPE,
    name: z.string().max(200).describe('The view’s name. / Görünümün adı.'),
    filter: FILTER,
    sorts: SORTS,
    group_by: GROUP.describe('Group (a board’s columns) by this property. / Gruplama alanı.'),
    sub_group_by: GROUP,
    hidden_properties: NAMES.describe('Properties hidden in the view, by name. / Gizli alanlar.'),
    property_order: NAMES.describe('Property order, by name. / Alan sırası.'),
    settings: SETTINGS,
  }),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  async run(ctx, { database, ...args }) {
    const db = await readViews(ctx.env, ctx.me, await pageId(ctx, database));
    const fields = await viewFields(ctx, db, args);
    const before = new Set(db.views.map((v) => v.id));
    const views = await writeView(ctx.env, ctx.me, db.id, { op: 'add', view: { ...fields, name: args.name, type: args.type } as Extract<ViewOp, { op: 'add' }>['view'] });
    const made = views.find((v) => !before.has(v.id)) ?? fail(409, 'page_conflict');
    return { view: viewObject(made, { ...db, views }) };
  },
};

const updateViewTool: ToolDef<z.ZodObject<{
  view: typeof VIEW_ID; name: z.ZodOptional<z.ZodString>; type: z.ZodOptional<typeof VIEW_TYPE>; filter: typeof FILTER; sorts: typeof SORTS; group_by: typeof GROUP; sub_group_by: typeof GROUP;
  hidden_properties: typeof NAMES; property_order: typeof NAMES; settings: typeof SETTINGS; delete: z.ZodOptional<z.ZodLiteral<true>>;
}>> = {
  name: 'update-view',
  capability: 'update_content',
  title: 'Change or delete a view',
  description:
    'Change a saved view of a database: only the fields you give change (filter, sorts and grouping by property name, as query takes them), or `delete: true` removes it (a database keeps at least one view). Filter values read as {"$hidden": n} name pages you cannot see: send them back unchanged to keep them. Needs edit access on the database; confirm a delete with the user. / Türkçe: Görünümü değiştirir ya da `delete: true` ile siler (son görünüm silinemez); {"$hidden": n} değerlerini olduğu gibi bırakın.',
  inputSchema: z.object({
    view: VIEW_ID,
    name: z.string().max(200).optional(),
    type: VIEW_TYPE.optional(),
    filter: FILTER,
    sorts: SORTS,
    group_by: GROUP,
    sub_group_by: GROUP,
    hidden_properties: NAMES,
    property_order: NAMES,
    settings: SETTINGS,
    delete: z.literal(true).optional().describe('Remove the view. / Görünümü siler.'),
  }),
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  async run(ctx, { view: id, delete: remove, ...args }) {
    const { db, view } = await readView(ctx.env, ctx.me, id);
    if (remove) {
      if (Object.keys(args).some((k) => (args as Record<string, unknown>)[k] !== undefined)) fail(400, 'invalid_request');
      await writeView(ctx.env, ctx.me, db.id, { op: 'delete', id: view.id });
      return { deleted: true, view: view.id };
    }
    const patch = await viewFields(ctx, db, args);
    const views = await writeView(ctx.env, ctx.me, db.id, { op: 'update', id: view.id, patch });
    return { view: viewObject(views.find((v) => v.id === view.id) ?? fail(404, 'view_not_found'), { ...db, views }) };
  },
};

// --- files -------------------------------------------------------------------------------------------

/** create-attachment's limit (data_base64 and url alike). */
const MAX_ATTACHMENT_MB = 5;
const MAX_ATTACHMENT_BYTES = MAX_ATTACHMENT_MB * MB;
/** How long a url download may take. */
const DOWNLOAD_MS = 10_000;

const EXTENSION_TYPES: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', avif: 'image/avif',
  pdf: 'application/pdf', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4',
  txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json', html: 'text/html', zip: 'application/zip',
};
const typeOfName = (name: string) => EXTENSION_TYPES[/\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? ''] ?? 'application/octet-stream';

/** The media block a file goes in, by its type. */
const mediaType = (mime: string): Block['type'] =>
  (mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video' : mime.startsWith('audio/') ? 'audio' : mime === 'application/pdf' ? 'pdf' : 'file') as Block['type'];

/** Base64 (standard or URL alphabet, padding optional) → bytes, or null when it is not base64. */
function base64Bytes(text: string): Uint8Array | null {
  const clean = text.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) return null;
  const from = (Uint8Array as unknown as { fromBase64?: (s: string) => Uint8Array }).fromBase64;
  try {
    if (from) return from(clean.length % 4 === 0 ? clean : clean + '='.repeat(4 - (clean.length % 4)));
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/** The bytes at a public https address (no redirect, no private host, at most 5 MB), and their type. */
async function download(raw: string, ownHost: string): Promise<{ bytes: Uint8Array; mime: string | null }> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return fail(400, 'invalid_file');
  }
  if (url.protocol !== 'https:' || url.username || url.password || refusedHost(url.hostname, ownHost)) fail(400, 'invalid_file');
  let res: Response;
  try {
    res = await fetch(url.toString(), { redirect: 'manual', signal: AbortSignal.timeout(DOWNLOAD_MS) });
  } catch {
    return fail(400, 'invalid_file');
  }
  if (res.status !== 200 || !res.body) {
    await res.body?.cancel().catch(() => {});
    fail(400, 'invalid_file');
  }
  const declared = Number(res.headers.get('content-length') ?? '0');
  if (declared > MAX_ATTACHMENT_BYTES) {
    await res.body.cancel().catch(() => {});
    fail(400, 'file_too_large', { params: { max: MAX_ATTACHMENT_MB } });
  }
  const parts: Uint8Array[] = [];
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_ATTACHMENT_BYTES) {
      await reader.cancel().catch(() => {});
      fail(400, 'file_too_large', { params: { max: MAX_ATTACHMENT_MB } });
    }
    parts.push(value);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    bytes.set(p, at);
    at += p.byteLength;
  }
  return { bytes, mime: res.headers.get('content-type') };
}

const createAttachmentTool: ToolDef<z.ZodObject<{
  page: typeof PAGE; name: z.ZodString; url: z.ZodOptional<z.ZodString>; data_base64: z.ZodOptional<z.ZodString>; content_type: z.ZodOptional<z.ZodString>;
}>> = {
  name: 'create-attachment',
  capability: 'insert_content',
  title: 'Attach a file to a page',
  description:
    `Store a file on a page, from a public https \`url\` (no redirects) or from \`data_base64\`, at most ${MAX_ATTACHMENT_MB} MB, and get its address and the media tag (<image/>, <video/>, <audio/>, <pdf/> or <file/>) to put into the page with update-page. The file belongs to the page: it follows the page’s access and goes with it. Needs edit_content on the page. / Türkçe: Sayfaya dosya ekler (https bağlantısından ya da base64; en çok ${MAX_ATTACHMENT_MB} MB) ve update-page ile gövdeye koyulacak medya etiketini verir.`,
  inputSchema: z.object({
    page: PAGE,
    name: z.string().min(1).max(255).describe('The file name, with its extension. / Uzantısıyla dosya adı.'),
    url: z.string().max(2000).optional().describe('A public https address of the file. / Dosyanın herkese açık https adresi.'),
    data_base64: z.string().max(Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4 + 1024).optional().describe('The file’s bytes in base64. / Dosyanın base64 baytları.'),
    content_type: z.string().max(127).optional().describe('Its media type; from the name (or the download) when omitted. / Ortam türü.'),
  }),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  async run(ctx, args) {
    if ((args.url === undefined) === (args.data_base64 === undefined)) fail(400, 'invalid_request');
    const name = fileName(args.name) ?? fail(400, 'invalid_file');
    const id = await pageId(ctx, args.page);
    const { access } = await pageAccess(ctx.db, ctx.me, id);
    agentPage(access);
    const writable = requireLive(access, 'edit_content');
    requireTemplateWrite(ctx.me, writable);
    let bytes: Uint8Array;
    let fetched: string | null = null;
    if (args.data_base64 !== undefined) {
      bytes = base64Bytes(args.data_base64) ?? fail(400, 'invalid_file');
      if (bytes.byteLength > MAX_ATTACHMENT_BYTES) fail(400, 'file_too_large', { params: { max: MAX_ATTACHMENT_MB } });
    } else {
      const got = await download(args.url!, new URL(ctx.origin).hostname);
      bytes = got.bytes;
      fetched = got.mime;
    }
    const mime = cleanMime(args.content_type ?? (fetched && !fetched.startsWith('application/octet-stream') ? fetched : typeOfName(name)));
    const file = await addPageFile(ctx.env, ctx.me, id, { name, mime, size: bytes.byteLength, body: new Blob([bytes]).stream() });
    const block = { id: crypto.randomUUID(), type: mediaType(mime), props: { url: file.url, name, caption: '' }, children: [] } as unknown as Block;
    return { url: ctx.origin + file.url, markdown: blocksToMarkdown([block]), file: { id: file.id, name, mime, size: file.size } };
  },
};

/** At most this many addresses per get-file-download-urls call. */
const MAX_DOWNLOAD_URLS = 25;
const HOUR_MS = 3_600_000;

const downloadUrlsTool: ToolDef<z.ZodObject<{ urls: z.ZodArray<z.ZodString> }>> = {
  name: 'get-file-download-urls',
  capability: 'read_content',
  title: 'Download addresses of files',
  description:
    `Absolute download addresses for files of pages you can see, as fetch shows them in a body (src="/api/files/…") or a files property, up to ${MAX_DOWNLOAD_URLS} a call. Download with this connection’s access token as \`Authorization: Bearer ern_…\`. A file of a page you cannot see, or one that does not exist, is listed under \`unresolved\`. / Türkçe: Görebildiğiniz sayfaların dosyaları için tam indirme adresleri (erişim anahtarıyla indirilir); göremediğiniz ya da olmayan dosyalar \`unresolved\` altında.`,
  inputSchema: z.object({ urls: z.array(z.string().min(1).max(2000)).min(1).max(MAX_DOWNLOAD_URLS).describe('File addresses. / Dosya adresleri.') }),
  annotations: { readOnlyHint: true },
  async run(ctx, { urls }) {
    const asked = urls.map((u) => {
      const path = filePageOfHref(u, ctx.origin) !== null ? ownPathOf(u, ctx.origin) : null;
      const m = path ? /^\/api\/files\/([0-9a-f-]{36})\/([0-9a-f-]{36})$/.exec(path) : null;
      return { url: u, path: m ? path : null, page: m?.[1] ?? null, file: m?.[2] ?? null };
    });
    const pairs = asked.filter((a) => a.path !== null).map((a) => ({ p: a.page, f: a.file }));
    const found = new Set<string>();
    if (pairs.length) {
      const r = await ctx.db.prepare(
        `SELECT f.page_id || '/' || f.id AS k FROM json_each(?1) j CROSS JOIN files f ON f.id = j.value ->> '$.f' AND f.page_id = j.value ->> '$.p'
         JOIN pages p ON p.id = f.page_id WHERE p.template = 0 AND p.under_template = 0 AND ${rankOnPageSql('p', '?2')} > 0`,
      ).bind(JSON.stringify(pairs), ctx.me.id).all<{ k: string }>();
      for (const row of r.results) found.add(row.k);
    }
    const expiry = ISO(Date.now() + HOUR_MS);
    const files: { url: string; download_url: string; expiry_time: string }[] = [];
    const unresolved: { url: string; reason: 'file_not_found' }[] = [];
    for (const a of asked) {
      if (a.path && found.has(`${a.page}/${a.file}`)) files.push({ url: a.url, download_url: ctx.origin + a.path, expiry_time: expiry });
      else unresolved.push({ url: a.url, reason: 'file_not_found' });
    }
    return { files, unresolved };
  },
};

// --- versions ----------------------------------------------------------------------------------------

const listVersionsTool: ToolDef<z.ZodObject<{ page: typeof PAGE; before: z.ZodOptional<z.ZodString>; limit: z.ZodOptional<z.ZodNumber> }>> = {
  name: 'list-versions',
  capability: 'read_content',
  title: 'List the versions of a page',
  description:
    'The saved versions of a page (or database), newest first, with when and by whom; `next` is the `before` of the next page. Needs edit_content on a page (edit on a database), as in the app. / Türkçe: Sayfanın kayıtlı sürümleri (yeniden eskiye, kim ve ne zaman); içerik düzenleme erişimi gerekir.',
  inputSchema: z.object({
    page: PAGE,
    before: z.string().max(64).optional().describe('Only versions before this time (ISO 8601): the `next` of the previous call. / Bu zamandan önceki sürümler.'),
    limit: z.number().int().min(1).max(50).optional().describe('1–50, default 20. / Sayfa boyu.'),
  }),
  annotations: { readOnlyHint: true },
  async run(ctx, args) {
    const before = args.before === undefined ? undefined : Date.parse(args.before);
    if (before !== undefined && !Number.isFinite(before)) fail(400, 'invalid_request');
    const id = await pageId(ctx, args.page);
    const r = await listVersions(ctx.db, ctx.me, id, { ...(before !== undefined ? { before } : {}), ...(args.limit ? { limit: args.limit } : {}), agent: true });
    return {
      page: id,
      versions: r.versions.map((v) => ({
        id: v.id, at: ISO(v.at), kind: v.kind, editors: v.actors.map((a) => a.name), ...(v.restored_from_at !== null ? { restored_from_at: ISO(v.restored_from_at) } : {}),
      })),
      next: r.next === null ? null : ISO(r.next),
    };
  },
};

const VERSION_ID = z.string().min(1).max(100).describe('A version id from list-versions. / list-versions’ın verdiği sürüm kimliği.');

const getVersionTool: ToolDef<z.ZodObject<{ page: typeof PAGE; version: typeof VERSION_ID; content_offset: z.ZodOptional<z.ZodNumber> }>> = {
  name: 'get-version',
  capability: 'read_content',
  title: 'Read a version of a page',
  description:
    'A saved version of a page as markdown (read-only: sub-pages and links are plain links; a page you cannot see reads "Erişilemeyen sayfa"), or a database version’s schema, views and row titles. A long body comes in parts as fetch does (`more_content`, `next_offset` → `content_offset`). Same access as list-versions. / Türkçe: Sayfanın bir sürümünü markdown olarak verir (göremediğiniz sayfalar “Erişilemeyen sayfa”); uzun gövde parçalar hâlinde gelir.',
  inputSchema: z.object({ page: PAGE, version: VERSION_ID, content_offset: z.number().int().min(0).optional() }),
  annotations: { readOnlyHint: true },
  async run(ctx, args) {
    const id = await pageId(ctx, args.page);
    const { access } = await pageAccess(ctx.db, ctx.me, id);
    agentPage(access);
    const { page } = checkLevel(access, levelFor(access));
    if (page.kind === 'database') {
      return { page: id, version: args.version, database: JSON.parse(unwrap(await workspace(ctx.env).versionPreview(callerOf(ctx.me), id, args.version))) as unknown };
    }
    const r = await roomStub(ctx.env, id).versionMarkdown(id, args.version, ctx.me.id, ctx.origin, 'tr');
    if (!r.ok) fail(404, r.code);
    const offset = args.content_offset ?? 0;
    const total = codePoints(r.markdown);
    const head = { page: id, version: args.version, at: ISO(r.at) };
    if (offset >= total) return { ...head, content: '', more_content: false };
    const rest = r.markdown.slice(utf16Index(r.markdown, offset));
    const part = cutPart(rest, FETCH_PART_CHARS, total - offset <= FETCH_PART_CHARS) ?? firstCutAfter(rest, FETCH_PART_CHARS);
    const next = offset + codePoints(part);
    return next < total ? { ...head, content: part, more_content: true, next_offset: next } : { ...head, content: part, more_content: false };
  },
};

const restoreVersionTool: ToolDef<z.ZodObject<{ page: typeof PAGE; version: typeof VERSION_ID }>> = {
  name: 'restore-version',
  capability: 'update_content',
  title: 'Restore a version of a page',
  description:
    'Bring a page (or database) back to a saved version. The current state is kept as a version first, so the restore can be undone the same way. Needs edit_content on a live, unlocked page (edit on a database); at most 10 restores an hour per page. Confirm with the user first. / Türkçe: Sayfayı kayıtlı bir sürüme döndürür (önceki hâli de sürüm olarak kalır); önce kullanıcıya sorun.',
  inputSchema: z.object({ page: PAGE, version: VERSION_ID }),
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  async run(ctx, args) {
    const id = await pageId(ctx, args.page);
    const r = (await restoreVersion(ctx.env, ctx.me, id, args.version, { agent: true })) as Record<string, unknown>;
    return 'edited_at' in r ? { restored: true, page: id, edited_at: ISO(r.edited_at as number) } : { restored: true, page: id, ...r };
  },
};

// --- favorites ---------------------------------------------------------------------------------------

const listFavoritesTool: ToolDef<z.ZodObject<Record<string, never>>> = {
  name: 'list-favorites',
  capability: 'read_content',
  title: 'List your favorites',
  description: 'The pages in your sidebar’s Favorites, in order (pages you no longer see are left out). / Türkçe: Kenar çubuğunuzdaki Sık Kullanılanlar, sırasıyla.',
  inputSchema: z.object({}),
  annotations: { readOnlyHint: true },
  async run(ctx) {
    const list = await listFavorites(ctx.db, ctx.me);
    return { favorites: list.map((p) => ({ id: p.id, title: p.title, icon: p.icon, kind: p.kind, url: pageUrl(ctx.origin, p.id) })) };
  },
};

const IDS = z.array(PAGE).max(MAX_FAVORITE_CHANGES).optional();

const updateFavoritesTool: ToolDef<z.ZodObject<{ add: typeof IDS; remove: typeof IDS }>> = {
  name: 'update-favorites',
  capability: 'update_content',
  title: 'Add or remove favorites',
  description:
    `Add pages to the end of your Favorites (one already there stays where it is) and remove others, up to ${MAX_FAVORITE_CHANGES} each. Every page added must be one you can see. Answers your favorites as list-favorites does. / Türkçe: Sık Kullanılanlar’a sayfa ekler (sona) ya da çıkarır; eklenen her sayfayı görebiliyor olmanız gerekir.`,
  inputSchema: z.object({ add: IDS.describe('Pages to add. / Eklenecek sayfalar.'), remove: IDS.describe('Pages to remove. / Çıkarılacak sayfalar.') }),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  async run(ctx, args) {
    const add = args.add ?? [];
    const remove = args.remove ?? [];
    if (add.length + remove.length === 0) fail(400, 'invalid_request');
    const ids = await resolveIds(ctx, [...add, ...remove]);
    // A removal that names nothing removes nothing (as DELETE /api/favorites/:pageId).
    const quiet = (v: string) => {
      try {
        return ids(v);
      } catch {
        return null;
      }
    };
    await updateFavorites(ctx.db, ctx.me, add.map(ids), remove.map(quiet).filter((x): x is string => x !== null));
    const list = await listFavorites(ctx.db, ctx.me);
    return { favorites: list.map((p) => ({ id: p.id, title: p.title, icon: p.icon, kind: p.kind, url: pageUrl(ctx.origin, p.id) })) };
  },
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const VIEWS_FILES_TOOLS: ToolDef<any>[] = [
  createViewTool, updateViewTool, createAttachmentTool, downloadUrlsTool, listVersionsTool, getVersionTool, restoreVersionTool, listFavoritesTool, updateFavoritesTool,
];
