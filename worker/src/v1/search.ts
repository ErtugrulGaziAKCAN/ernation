import {
  MAX_SEARCH_CHARS, parseSearchQuery, toNotionPage, toNotionProperty,
  type NotionCtx, type PageMeta, type PropertyDef, type Schema, type SearchKind,
} from '@ernation/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import { fail, jsonBody } from '../auth/http';
import type { AppEnv } from '../env';
import { listRecent, SEARCH_MAX_LIMIT, searchPages } from '../search/search';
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
// Data source objects are built here (merge item: Plan 7 Task 3's builder, v1/data-sources.ts, and
// its data_source_id column replace `dataSourceObject` and `ds = database id` when both land).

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
  title_name: string | null; schema: Schema | null; related: Record<string, Schema> | null;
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
  const ctx = (item: Item): NotionCtx => ({
    origin, now: Date.now(), tz: 'UTC', lang: c.get('lang') ?? 'tr',
    // Each database is its own data source until Task 3's data_source_id lands (merge item).
    dataSourceOf: (id) => id,
    // The item names its parent only when the reader sees it (v1ItemSql); titles are plain text.
    visible: (id) => id === item.parent_id,
  });
  const results = answer.results.map((item) => (item.kind === 'database' ? dataSourceObject(item, ctx(item)) : pageObject(item, ctx(item))));
  const out = { ...EMPTY, results, next_cursor: answer.next_cursor, has_more: answer.next_cursor !== null };
  return v1Json(c, JSON.stringify(out));
});

const metaOf = (item: Item): PageMeta => ({
  id: item.id,
  parent_kind: item.parent_kind,
  parent_id: item.parent_id,
  space_kind: 'teamspace',
  icon: item.icon,
  cover: item.cover,
  locked: item.locked === 1,
  trashed_at: null,
  created_at: item.created_at,
  created_by: item.created_by,
  edited_at: item.edited_at,
  edited_by: item.edited_by,
  title: item.title,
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
 * A relation to a database the reader cannot see (absent from `related`) names neither it nor its
 * partner, and a rollup over it no property of it (Plan 4's hideTargets, P7-R12/F5).
 */
function properties(schema: Schema, self: string, related: Record<string, Schema>): Record<string, unknown> {
  const seen = (db: string) => db === self || Object.hasOwn(related, db);
  const masked = new Set(schema.properties.flatMap((p) => (p.type === 'relation' && !seen(p.config.target) ? [p.id] : [])));
  const props = schema.properties.map((p): PropertyDef => {
    if (p.type === 'relation' && masked.has(p.id)) return { ...p, config: { ...p.config, target: null, partner: null } } as unknown as PropertyDef;
    if (p.type === 'rollup' && masked.has(p.config.relation)) return { ...p, config: { ...p.config, target: null } } as unknown as PropertyDef;
    return p;
  });
  const own: Schema = { ...schema, properties: props };
  const ctx = { dataSourceOf: (db: string) => db, schema: own, schemaOf: (db: string) => (db === self ? own : related[db] ?? null) };
  return Object.fromEntries(props.map((p) => [p.name, toNotionProperty(p, ctx)]));
}

/** A database as Notion's data source object (the shape Task 3's GET /v1/data_sources/:id answers). */
function dataSourceObject(item: Item, ctx: NotionCtx): Record<string, unknown> {
  const page = toNotionPage({ meta: metaOf(item) }, null, ctx) as Record<string, unknown> & { properties: { title: { title: unknown } } };
  const schema: Schema = item.schema ?? ({ properties: [] } as unknown as Schema);
  return {
    object: 'data_source',
    id: item.id,
    title: page.properties.title.title,
    description: [],
    properties: properties(schema, item.id, item.related ?? {}),
    parent: { type: 'database_id', database_id: item.id },
    database_parent: page.parent,
    icon: page.icon,
    cover: page.cover,
    created_time: page.created_time,
    created_by: page.created_by,
    last_edited_time: page.last_edited_time,
    last_edited_by: page.last_edited_by,
    in_trash: false,
    archived: false,
    url: page.url,
    public_url: null,
  };
}
