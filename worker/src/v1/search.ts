import { MAX_SEARCH_CHARS, parseSearchQuery, toNotionPage, type NotionCtx, type PageMeta, type Schema, type SearchKind } from '@ernation/shared';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { fail, jsonBody } from '../auth/http';
import type { AppEnv } from '../env';
import type { RelatedDb } from '../databases/schema-mask';
import { fileSigner, imageFilePath, type FileSigner } from '../files/signed';
import { listRecent, SEARCH_MAX_LIMIT, searchPages } from '../search/search';
import { descriptionVisibility, parseDescription } from '../databases/description';
import { callerOf } from '../databases/stub';
import { dataSourceObject } from './data-sources';
import type { DatabaseRow } from './databases';
import { v1Caller, v1Json } from './door';

// POST /v1/search (Plan 7 Task 6; spec §8): Notion's search over Plan 6's (search/search.ts). A
// query searches titles as Notion's does (`title_only`, folded, P6-R5's short-query rule: a 1–2
// character query that is not a CJK word answers an empty list, P7-R37/F30); an empty query lists
// the visible pages and databases by edit time (listRecent, one keyset page per call, P7-R80; database
// rows are read through their data source's query, a documented deviation from Notion). `filter.value` 'page' keeps pages and rows,
// 'data_source' databases (each database is one data source, as Notion's search answers it).
// At most 50 results per response (Plan 6's limit); a larger page_size is clamped. Every result is
// a page the token's person can see now, never a template or a page under one (P7-R57).
//
// Data source objects are Task 3's (v1/data-sources.ts `dataSourceObject`: the object GET
// /v1/data_sources/:id answers), and every data source id is `COALESCE(data_source_id, page_id)`
// (P7-R14/F7): a database's own, its relations' targets' and a row's parent's.

export const v1Search = new Hono<AppEnv>();

/** Bytes of a search request body. */
const MAX_BODY = 4096;

const INPUT = z.object({
  query: z.string().nullish(),
  filter: z.object({ property: z.literal('object'), value: z.enum(['page', 'data_source']) }).nullish(),
  sort: z.object({ timestamp: z.literal('last_edited_time'), direction: z.enum(['ascending', 'descending']) }).nullish(),
  start_cursor: z.string().max(1000).nullish(),
  page_size: z.number().int().min(1).nullish(),
});

/** One result as v1ItemSql builds it. */
type Item = {
  id: string; kind: SearchKind; title: string; icon: string | null; cover: string | null; locked: number;
  parent_kind: string; parent_id: string | null;
  created_at: number; created_by: string; edited_at: number; edited_by: string;
  space_kind: string; title_name: string | null; parent_ds: string | null;
  db: { schema: string; ds: string; inline: number; description: string | null; parent_block?: string | null } | null; related: Record<string, { ds: string; schema: Schema }> | null;
};

const EMPTY = { object: 'list', results: [], next_cursor: null, has_more: false, type: 'page_or_data_source', page_or_data_source: {} };

v1Search.post('/', async (c) => {
  const me = v1Caller(c);
  // Notion's clients may send an empty body (list everything); a body with content must be JSON.
  const raw = await jsonBody(c, MAX_BODY);
  const parsed = INPUT.safeParse(raw);
  if (!parsed.success) fail(400, 'invalid_request');
  const input = parsed.data;
  const query = (input.query ?? '').trim();
  if (Array.from(query).length > MAX_SEARCH_CHARS) fail(400, 'invalid_search');
  const limit = Math.min(input.page_size ?? SEARCH_MAX_LIMIT, SEARCH_MAX_LIMIT);
  const kinds: SearchKind[] | undefined = input.filter?.value === 'page' ? ['page', 'row'] : input.filter?.value === 'data_source' ? ['database'] : undefined;
  const cursor = input.start_cursor ?? undefined;
  const origin = new URL(c.req.url).origin;
  let text: string;
  if (query === '') {
    text = await listRecent(c.env.DB, me, { kinds, limit, cursor, direction: input.sort?.direction });
  } else {
    // A query too short to search is an empty list, not an error (P7-R37/F30).
    if (!parseSearchQuery(query).ok) return c.json(EMPTY);
    const sort = input.sort ? (input.sort.direction === 'ascending' ? 'edited_asc' : 'edited_desc') : 'best';
    text = await searchPages(c.env.DB, me, { q: query, title_only: true, kinds, limit, cursor, sort }, 'v1', origin);
  }
  const answer = JSON.parse(text) as { results: Item[]; next_cursor: string | null };
  // File icons and covers, signed in one pass (P7-R76).
  const signedFile = await fileSigner(c.env, origin, answer.results.flatMap((i) => [imageFilePath(i.icon), imageFilePath(i.cover)]));
  const ctx = (item: Item): NotionCtx => ({
    ...(signedFile ? { signedFile } : {}),
    origin, now: Date.now(), tz: c.env.WORKSPACE_TZ ?? 'UTC', lang: c.get('lang') ?? 'tr',
    // A row's parent names its data source (v1ItemSql's `parent_ds`, only with a parent the reader sees).
    dataSourceOf: (id) => (id === item.parent_id && item.parent_ds ? item.parent_ds : id),
    // The item names its parent only when the reader sees it (v1ItemSql); titles are plain text.
    visible: (id) => id === item.parent_id,
  });
  // The pages the results' descriptions name, as the reader sees them (P7-R78): one D1 call, none when none names one.
  const seen = await descriptionVisibility(c.env.DB, callerOf(me), origin, ...answer.results.map((i) => parseDescription(i.db?.description)));
  const results = answer.results.map((item) => (item.kind === 'database' ? dataSource(c, item, seen, signedFile) : pageObject(item, ctx(item))));
  const out = { ...EMPTY, results, next_cursor: answer.next_cursor, has_more: answer.next_cursor !== null };
  return v1Json(c, JSON.stringify(out));
});

const metaOf = (item: Item): PageMeta => ({
  id: item.id,
  parent_kind: item.parent_kind,
  parent_id: item.parent_id,
  space_kind: item.space_kind,
  icon: item.icon,
  cover: item.cover,
  locked: item.locked === 1,
  trashed_at: null,
  created_at: item.created_at,
  created_by: item.created_by,
  edited_at: item.edited_at,
  edited_by: item.edited_by,
  title: item.title,
  ...(item.kind === 'row' && item.parent_id ? { db_id: item.parent_id } : {}),
});

/** A page or row as Notion's page object: its title property only (a row's under its database's title property name). */
function pageObject(item: Item, ctx: NotionCtx): Record<string, unknown> {
  const page = toNotionPage({ meta: metaOf(item) }, null, ctx) as Record<string, unknown> & { properties: Record<string, unknown> };
  if (item.kind === 'row' && item.title_name && item.title_name !== 'title') {
    const { title, ...rest } = page.properties;
    page.properties = { [item.title_name]: title, ...rest };
  }
  return page;
}

/**
 * A database as Notion's data source object, built by Task 3's `dataSourceObject` from the columns
 * v1ItemSql read: the schema masked against the related databases the reader sees (a hidden one is
 * absent from `related`, so its relations name neither it nor its data source, P7-R12/F5).
 */
function dataSource(c: Context<AppEnv>, item: Item, seen: (id: string) => boolean, signedFile?: FileSigner): Record<string, unknown> {
  const db = item.db ?? { schema: '{"properties":[],"sub_items":null}', ds: item.id, inline: 0, description: null };
  const row: DatabaseRow = {
    id: item.id, title: item.title, icon: item.icon, cover: item.cover, locked: item.locked, trashed_at: null,
    created_at: item.created_at, created_by: item.created_by, edited_at: item.edited_at, edited_by: item.edited_by,
    parent_kind: item.parent_kind, parent_id: item.parent_id, space_kind: item.space_kind,
    schema: db.schema, data_source_id: db.ds === item.id ? null : db.ds, inline: db.inline, parent_seen: item.parent_id !== null ? 1 : 0,
    description: db.description ?? null, parent_block: db.parent_block ?? null,
  };
  const related = new Map<string, RelatedDb>(Object.entries(item.related ?? {}).map(([id, r]) => [id, { ds: r.ds, schema: r.schema }]));
  return dataSourceObject(c, row, related, seen, signedFile);
}
