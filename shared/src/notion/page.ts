// Page objects in Notion's shape (Plan 7 Task 2). The Workspace DO maps its cached row to
// NotionRowInput and the page's columns to PageMeta (P7-R15/F8: shared never takes a worker type).
// A row whose database the reader cannot see, or a page under a page they cannot see, has a
// workspace parent and names neither (P7-R12/F5, a documented deviation from Notion).
import type { InlineContent } from '../blocks/types';
import type { PropertyDef, Schema } from '../database/types';
import { toRichText, type NotionCtx } from './rich-text';
import { UUID_PART } from './util';
import { notionFileField, toNotionValue } from './values';

/** A database row as the Workspace DO holds it. `hidden`: per property, how many related items the reader cannot see (never shown). */
export type NotionRowInput = {
  id: string;
  title: InlineContent[];
  icon: string | null;
  cover: string | null;
  created_at: number;
  created_by: string;
  edited_at: number;
  edited_by: string;
  trashed_at: number | null;
  locked: boolean;
  unique_num: number | null;
  values: Record<string, unknown>;
  computed: Record<string, unknown>;
  hidden?: Record<string, number>;
};

/** A page's columns (`pages`): its parent, space, icon, cover, lock, trash, times, authors and title. `db_id`: a row's database. */
export type PageMeta = {
  id: string;
  parent_kind: 'teamspace' | 'private' | 'page' | 'database' | (string & {});
  parent_id: string | null;
  space_kind: 'teamspace' | 'private' | (string & {});
  db_id?: string;
  icon: string | null;
  cover: string | null;
  locked: boolean;
  trashed_at: number | null;
  created_at: number;
  created_by: string;
  edited_at: number;
  edited_by: string;
  title: string;
};

/** An uploaded file as a page icon or cover stores it (`file:<page>/<file>`) or a value holds it (`/api/files/<page>/<file>`). */
const FILE_REF = new RegExp(`^(?:file:|/api/files/)(${UUID_PART}/${UUID_PART})$`);
/** An emoji icon (pictographs, flags, keycaps), not a word. */
const EMOJI = /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|[#*0-9]️?⃣)/u;
const WORKSPACE = { type: 'workspace', workspace: true } as const;

/**
 * An icon or cover in Notion's shape: an emoji (icons only), an uploaded file (absolute, valid for
 * an hour), an http(s) address (`url:https://…` or bare) as external; anything else (a Lucide
 * icon, a colour or gradient cover) has no Notion shape and is null.
 */
function fileOrExternal(v: string | null, ctx: NotionCtx, emoji: boolean): Record<string, unknown> | null {
  if (v === null || v === '') return null;
  const file = FILE_REF.exec(v);
  if (file) return { type: 'file', ...notionFileField(`/api/files/${file[1]}`, ctx) };
  const url = v.startsWith('url:') ? v.slice(4) : v;
  if (/^https?:\/\//i.test(url)) return { type: 'external', external: { url } };
  if (emoji && !v.includes(':') && EMOJI.test(v)) return { type: 'emoji', emoji: v };
  return null;
}

function parentOf(meta: PageMeta, ctx: NotionCtx): Record<string, unknown> {
  if (meta.parent_kind === 'database') {
    const db = meta.db_id ?? meta.parent_id;
    if (db && ctx.visible(db)) return { type: 'data_source_id', data_source_id: ctx.dataSourceOf(db), database_id: db };
    return WORKSPACE;
  }
  if (meta.parent_kind === 'page' && meta.parent_id && ctx.visible(meta.parent_id)) return { type: 'page_id', page_id: meta.parent_id };
  return WORKSPACE;
}

/** The value toNotionValue takes for `prop` of `row`: a page column, a computed result or a stored value. */
export function rowValue(prop: PropertyDef, row: NotionRowInput): unknown {
  switch (prop.type) {
    case 'title': return row.title;
    case 'created_time': return row.created_at;
    case 'last_edited_time': return row.edited_at;
    case 'created_by': return row.created_by;
    case 'last_edited_by': return row.edited_by;
    case 'unique_id': return row.unique_num;
    case 'formula':
    case 'rollup': return row.computed[prop.id];
    default: return row.values[prop.id];
  }
}

/**
 * A page (or database row) as Notion's page object. `ctx.properties` (filter_properties, ids
 * already decoded) keeps only the properties it names by id or name. A plain page, or a row read
 * without its schema, has only its title property.
 */
export function toNotionPage(p: { row?: NotionRowInput; meta: PageMeta }, schema: Schema | null, ctx: NotionCtx & { properties?: string[] }): Record<string, unknown> {
  const { row, meta } = p;
  const wanted = ctx.properties ? new Set(ctx.properties) : null;
  const keep = (prop: { id: string; name: string }) => !wanted || wanted.has(prop.id) || wanted.has(prop.name);
  const properties: Record<string, unknown> = {};
  if (row && schema) {
    // The row's own schema types its rollups' items (with ctx.schemaOf for the related databases).
    const vctx = { ...ctx, schema };
    for (const prop of schema.properties) if (keep(prop)) properties[prop.name] = toNotionValue(prop, rowValue(prop, row), vctx);
  } else if (keep({ id: 'title', name: 'title' })) {
    const title: InlineContent[] = row ? row.title : meta.title ? [{ type: 'text', text: meta.title, styles: {} }] : [];
    properties.title = { id: 'title', type: 'title', title: toRichText(title, ctx) };
  }
  const trashed = meta.trashed_at !== null;
  return {
    object: 'page',
    id: meta.id,
    created_time: new Date(meta.created_at).toISOString(),
    last_edited_time: new Date(meta.edited_at).toISOString(),
    created_by: { object: 'user', id: meta.created_by },
    last_edited_by: { object: 'user', id: meta.edited_by },
    cover: fileOrExternal(meta.cover, ctx, false),
    icon: fileOrExternal(meta.icon, ctx, true),
    parent: parentOf(meta, ctx),
    archived: trashed,
    in_trash: trashed,
    // Notion's archive (separate from trash) is a page or ancestor archived. ErNation archives only
    // teamspaces, whose pages nobody can read (acl.ts), so every page a caller reads is unarchived.
    is_archived: false,
    is_locked: meta.locked,
    properties,
    url: `${ctx.origin.replace(/\/+$/, '')}/p/${meta.id}`,
    public_url: null,
  };
}
