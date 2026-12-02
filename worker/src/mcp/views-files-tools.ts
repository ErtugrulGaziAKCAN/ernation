import { blocksToMarkdown, cutPart, filePageOfHref, firstCutAfter, isObj, ownPathOf, type Block, type FullView, type PropertyDef, type ViewOp } from '@ernation/shared';
import { z } from 'zod';
import { pageAccess, rankOnPageSql } from '../acl/acl';
import { fail } from '../auth/http';
import { agentNamesStatements, agentViewFields } from '../databases/query';
import { unwrap } from '../databases/result';
import { callerOf, workspace } from '../databases/stub';
import { addPageFile, cleanMime, fileName, MB, typeOfName } from '../files/routes';
import { requireFileSigning, signFileUrl, signFileUrls } from '../files/signed';
import { refusedHost } from '../files/link-preview';
import { agentPage, levelFor, listVersions, restoreVersion } from '../history/routes';
import { checkLevel } from '../acl/acl';
import { codePoints, FETCH_PART_CHARS } from '../content/paging';
import { listFavorites, MAX_FAVORITE_CHANGES, requireLive, requireTemplateWrite, updateFavorites } from '../pages/write';
import { roomStub } from '../rooms/page-room';
import { readView, readViews, viewFieldsIn, viewObject, writeView, type ViewsOf } from '../v1/views';
import type { ToolCtx, ToolDef } from './tools';

// MCP tools of Plan 7 Task 7 (parity §2.20 "MCP: veritabanı ve görünüm yönetimi", "sürümler",
// "dosyalar", "favoriler"): views by property name, attachments, file download addresses, page
// versions and favorites, each through the function its REST route uses (v1/views.ts,
// files/routes.ts, history/routes.ts, pages/write.ts). As everywhere: a page, database or view the
// caller cannot see is not found, and content under a template is not shown (P7-R57).
//
// tools.ts lists these tools with `viewsFilesTools(kit)`, handing over its page id resolvers: this
// module imports nothing but types from tools.ts, so either may load first (review F8).

/** tools.ts's page id resolvers (`pageId`, `resolveIds`). */
export type ToolKit = {
  pageId(ctx: { db: D1Database; me: ToolCtx['me'] }, v: string): Promise<string>;
  resolveIds(ctx: { db: D1Database; me: ToolCtx['me'] }, raws: (string | null | undefined)[]): Promise<(v: string) => string>;
};
let kit: ToolKit | null = null;
const tk = (): ToolKit => kit ?? (() => {
  throw new Error('viewsFilesTools(kit) was not called');
})();
const pageId: ToolKit['pageId'] = (ctx, v) => tk().pageId(ctx, v);
const resolveIds: ToolKit['resolveIds'] = (ctx, raws) => tk().resolveIds(ctx, raws);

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
const VIEW_ID = z.string().min(1).max(100).describe('The view’s id (fetch of the database lists its views; get-view reads one). / Görünüm kimliği (veritabanının fetch’i listeler).');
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

/** A Plan 4 filter as `query` takes it from an agent: properties and options by name, other values as stored, `{"$hidden": n}` kept. */
function agentFilter(props: Map<string, PropertyDef>, f: unknown): unknown {
  if (!isObj(f)) return f;
  for (const k of ['and', 'or'] as const) if (Array.isArray(f[k])) return { [k]: (f[k] as unknown[]).map((x) => agentFilter(props, x)) };
  const prop = typeof f.property === 'string' ? props.get(f.property) : undefined;
  if (!prop) return f;
  const out: Record<string, unknown> = { ...f, property: prop.name };
  const v = f.value;
  if (typeof v === 'string' && (prop.type === 'select' || prop.type === 'multi_select' || prop.type === 'status') && !v.startsWith('group:')) {
    out.value = (prop.config as { options: { id: string; name: string }[] }).options.find((o) => o.id === v)?.name ?? v;
  }
  return out;
}

/**
 * A view as the MCP view tools read and take it (`get-view`, and the answers of `create-view` and
 * `update-view`): filter, sorts, grouping, hidden properties and order by property name, as `query`
 * and the tools' input take them, so a read can be written back; a value naming a page the caller
 * cannot see is `{"$hidden": n}` (P7-R83). `settings`: the rest as the view API gives it (property
 * ids). The view's default template is left out (P7-R68).
 */
function agentView(v: FullView, db: ViewsOf): Record<string, unknown> {
  const props = new Map(db.schema.properties.map((p) => [p.id, p]));
  const name = (id: string) => props.get(id)?.name ?? id;
  const group = (g: FullView['group_by']) => (g ? { ...g, property: name(g.property) } : null);
  const { group_by: _g, sub_group_by: _s, hidden_properties: _h, property_order: _o, ...settings } = viewObject(v, db).configuration as Record<string, unknown>;
  return {
    id: v.id,
    name: v.name,
    type: v.type,
    database: db.id,
    filter: v.filter ? agentFilter(props, v.filter) : null,
    sorts: (v.sorts ?? []).map((s) => ('property' in s ? { property: name(s.property), direction: s.direction } : s)),
    group_by: group(v.group_by),
    sub_group_by: group(v.sub_group_by),
    hidden_properties: (v.hidden ?? []).map(name),
    property_order: (v.order ?? []).map(name),
    settings,
  };
}

const getViewTool: ToolDef<z.ZodObject<{ view: typeof VIEW_ID }>> = {
  name: 'get-view',
  capability: 'read_content',
  title: 'Read a saved view',
  description:
    'A saved view of a database you can see, in the form create-view and update-view take: filter, sorts and grouping by property name. A filter value {"$hidden": n} names a page you cannot see: to change the view without losing it, send the filter back with that value unchanged. / Türkçe: Kayıtlı bir görünümü create-view/update-view’in aldığı biçimde (alan adlarıyla) verir; {"$hidden": n} değerlerini geri gönderirken değiştirmeyin.',
  inputSchema: z.object({ view: VIEW_ID }),
  annotations: { readOnlyHint: true },
  async run(ctx, { view: id }) {
    const { db, view } = await readView(ctx.env, ctx.me, id);
    return { view: agentView(view, db) };
  },
};

const createViewTool: ToolDef<z.ZodObject<{
  database: typeof DATABASE; type: typeof VIEW_TYPE; name: z.ZodString; filter: typeof FILTER; sorts: typeof SORTS; group_by: typeof GROUP; sub_group_by: typeof GROUP;
  hidden_properties: typeof NAMES; property_order: typeof NAMES; settings: typeof SETTINGS;
}>> = {
  name: 'create-view',
  capability: 'update_content',
  title: 'Add a view to a database',
  description:
    'Add a saved view (table, board, list, gallery, calendar, chart or form) at the end of a database’s views, with its filter, sorts and grouping by property name as query takes them (a board groups by group_by). Needs edit access on the database. Answers the view as get-view reads it. / Türkçe: Veritabanına kayıtlı görünüm ekler (filtre, sıralama ve gruplama alan adlarıyla); düzenleme erişimi gerekir.',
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
    return { view: agentView(made, { ...db, views }) };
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
    'Change a saved view of a database: only the fields you give change (filter, sorts and grouping by property name, as query takes them), or `delete: true` removes it (a database keeps at least one view). Filter values read (get-view) as {"$hidden": n} name pages you cannot see: send them back unchanged to keep them; one you make up is invalid_view. Answers the view as get-view reads it. Needs edit access on the database; confirm a delete with the user. / Türkçe: Görünümü değiştirir ya da `delete: true` ile siler (son görünüm silinemez); {"$hidden": n} değerlerini olduğu gibi bırakın.',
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
    return { view: agentView(views.find((v) => v.id === view.id) ?? fail(404, 'view_not_found'), { ...db, views }) };
  },
};

// --- files -------------------------------------------------------------------------------------------

/** create-attachment's limit for `url` downloads. */
const MAX_ATTACHMENT_MB = 5;
const MAX_ATTACHMENT_BYTES = MAX_ATTACHMENT_MB * MB;
/**
 * create-attachment's limit for `data_base64` (decoded; P7-R81, P7-R89): 1 MB keeps the request, its
 * garbage collection included, well inside a Worker's 10 ms CPU (2 MB measured a median of 3.3–4.4 ms
 * but GC-bound p90s of ~20 ms). Larger files go through /v1/file_uploads.
 */
const MAX_DATA_MB = 1;
const MAX_DATA_BYTES = MAX_DATA_MB * MB;
/** How long a url download may take. */
const DOWNLOAD_MS = 10_000;

/** The media block a file goes in, by its type. */
const mediaType = (mime: string): Block['type'] =>
  (mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video' : mime.startsWith('audio/') ? 'audio' : mime === 'application/pdf' ? 'pdf' : 'file') as Block['type'];

/**
 * A `data_base64` server.ts lifted out of a large create-attachment call (review F3): the argument
 * the SDK sees is this prefix and a key into `ctx.lifted`, so the SDK reads and parses a small body
 * instead of 2.8 MB twice.
 */
export const LIFTED_PREFIX = 'ernation-lifted:';

type FromBase64 = (s: string, o: { alphabet: 'base64' | 'base64url'; lastChunkHandling: 'loose' }) => Uint8Array;
const fromBase64 = (Uint8Array as unknown as { fromBase64?: FromBase64 }).fromBase64;

/**
 * Base64 (standard or URL alphabet, padding optional, ASCII whitespace ignored) → bytes, or null when
 * it is not base64. `Uint8Array.fromBase64` checks the alphabet itself in native code (no regex pass
 * over the text: review F3, about 0.6 ms for 5 MiB); `atob` is only a fallback for runtimes without it.
 */
export function base64Bytes(text: string): Uint8Array | null {
  if (fromBase64) {
    // The standard alphabet first (one native pass); the URL alphabet only when that refuses.
    for (const alphabet of ['base64', 'base64url'] as const) {
      try {
        return fromBase64(text, { alphabet, lastChunkHandling: 'loose' });
      } catch {
        // the other alphabet, or not base64 at all
      }
    }
    return null;
  }
  try {
    const bin = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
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
    `Store a file on a page, from a public https \`url\` (no redirects, at most ${MAX_ATTACHMENT_MB} MB) or from \`data_base64\` (at most ${MAX_DATA_MB} MB; larger files go through the REST upload, POST /v1/file_uploads), and get the media tag (<image/>, <video/>, <audio/>, <pdf/> or <file/>) to put into the page with update-page, and a download address valid for an hour. The file belongs to the page: it follows the page’s access and goes with it. Needs edit_content on the page. / Türkçe: Sayfaya dosya ekler (https bağlantısından en çok ${MAX_ATTACHMENT_MB} MB ya da base64 en çok ${MAX_DATA_MB} MB; daha büyüğü REST yüklemesiyle) ve update-page ile gövdeye koyulacak medya etiketini verir.`,
  inputSchema: z.object({
    page: PAGE,
    name: z.string().min(1).max(255).describe('The file name, with its extension. / Uzantısıyla dosya adı.'),
    url: z.string().max(2000).optional().describe('A public https address of the file. / Dosyanın herkese açık https adresi.'),
    // A little over the limit still parses, so the tool answers its own file_too_large.
    data_base64: z.string().max(Math.ceil(MAX_DATA_BYTES / 3) * 4 + 4096).optional().describe(`The file’s bytes in base64, at most ${MAX_DATA_MB} MB decoded. / Dosyanın base64 baytları (en çok ${MAX_DATA_MB} MB).`),
    content_type: z.string().max(127).optional().describe('Its media type; from the name (or the download) when omitted. / Ortam türü.'),
  }),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  async run(ctx, args) {
    if ((args.url === undefined) === (args.data_base64 === undefined)) fail(400, 'invalid_request');
    // Its answer is a signed address: refused before anything is stored when none can be made (P7-R89).
    requireFileSigning(ctx.env, ctx.origin);
    const name = fileName(args.name) ?? fail(400, 'invalid_file');
    const id = await pageId(ctx, args.page);
    const { access } = await pageAccess(ctx.db, ctx.me, id);
    agentPage(access);
    const writable = requireLive(access, 'edit_content');
    requireTemplateWrite(ctx.me, writable);
    let bytes: Uint8Array;
    let fetched: string | null = null;
    if (args.data_base64 !== undefined) {
      const raw = args.data_base64.startsWith(LIFTED_PREFIX) ? ctx.lifted?.get(args.data_base64.slice(LIFTED_PREFIX.length)) : args.data_base64;
      bytes = (raw === undefined ? null : base64Bytes(raw)) ?? fail(400, 'invalid_file');
      if (bytes.byteLength > MAX_DATA_BYTES) fail(400, 'file_too_large', { params: { max: MAX_DATA_MB } });
    } else {
      const got = await download(args.url!, new URL(ctx.origin).hostname);
      bytes = got.bytes;
      fetched = got.mime;
    }
    const mime = cleanMime(args.content_type ?? (fetched && !fetched.startsWith('application/octet-stream') ? fetched : (typeOfName(name) ?? 'application/octet-stream')));
    // The bytes as they are (no copy into a Blob).
    const body = new ReadableStream<Uint8Array>({ start: (c) => (c.enqueue(bytes), c.close()) });
    const file = await addPageFile(ctx.env, ctx.me, id, { name, mime, size: bytes.byteLength, body });
    const block = { id: crypto.randomUUID(), type: mediaType(mime), props: { url: file.url, name, caption: '' }, children: [] } as unknown as Block;
    // A signed address, valid for an hour without a credential (P7-R76).
    const signed = await signFileUrl(ctx.env, ctx.origin, file.url);
    return { url: signed.url, expiry_time: signed.expiry_time, markdown: blocksToMarkdown([block]), file: { id: file.id, name, mime, size: file.size } };
  },
};

/** At most this many addresses per get-file-download-urls call. */
const MAX_DOWNLOAD_URLS = 25;

const downloadUrlsTool: ToolDef<z.ZodObject<{ urls: z.ZodArray<z.ZodString> }>> = {
  name: 'get-file-download-urls',
  capability: 'read_content',
  title: 'Download addresses of files',
  description:
    `Download addresses for files of pages you can see, as fetch shows them in a body (src="/api/files/…") or a files property, up to ${MAX_DOWNLOAD_URLS} a call. Each address works without any credential until its \`expiry_time\` (an hour); call again for fresh ones. Keep the /api/files/… address, not the download one, when you edit a page. A file of a page you cannot see, in the trash, or one that does not exist, is listed under \`unresolved\`. / Türkçe: Görebildiğiniz sayfaların dosyaları için bir saat geçerli, kimlik istemeyen indirme adresleri; göremediğiniz ya da olmayan dosyalar \`unresolved\` altında.`,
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
         JOIN pages p ON p.id = f.page_id WHERE p.trashed_at IS NULL AND p.template = 0 AND p.under_template = 0 AND ${rankOnPageSql('p', '?2')} > 0`,
      ).bind(JSON.stringify(pairs), ctx.me.id).all<{ k: string }>();
      for (const row of r.results) found.add(row.k);
    }
    requireFileSigning(ctx.env, ctx.origin);
    const shown = asked.filter((a) => a.path && found.has(`${a.page}/${a.file}`));
    // Signed addresses (P7-R76): one HMAC each, valid for an hour without a credential.
    const signed = await signFileUrls(ctx.env, ctx.origin, shown.map((a) => a.path!));
    const files: { url: string; download_url: string; expiry_time: string }[] = [];
    const unresolved: { url: string; reason: 'file_not_found' }[] = [];
    for (const a of asked) {
      const sig = a.path && found.has(`${a.page}/${a.file}`) ? signed.get(a.path) : undefined;
      if (sig) files.push({ url: a.url, download_url: sig.url, expiry_time: sig.expiry_time });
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

/** The tools of this module, with tools.ts's page id resolvers (`kit`). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function viewsFilesTools(helpers: ToolKit): ToolDef<any>[] {
  kit = helpers;
  return VIEWS_FILES_TOOLS;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const VIEWS_FILES_TOOLS: ToolDef<any>[] = [
  getViewTool, createViewTool, updateViewTool, createAttachmentTool, downloadUrlsTool, listVersionsTool, getVersionTool, restoreVersionTool, listFavoritesTool, updateFavoritesTool,
];
