import { MAX_SEARCH_CHARS, SEARCH_SORTS, type SearchInput } from '@ernation/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import { UUID } from '../acl/acl';
import { fail, jsonBody, requireJson } from '../auth/http';
import { requireUser } from '../auth/session';
import type { AppEnv } from '../env';
import { SEARCH_MAX_LIMIT, searchPages } from './search';
import { maskSnippets } from './snippets';

/** Bytes of a search request body. */
const MAX_BODY = 4096;

const id = z.string().regex(UUID);
const time = z.number().int().min(0).max(8_640_000_000_000_000);
/** The request's shape beyond `q` (checked first, for its own code): a refusal is `invalid_request` (F32). */
const INPUT = z
  .object({
    q: z.string(),
    title_only: z.boolean().optional(),
    created_by: z.array(id).max(10).optional(),
    teamspaces: z.array(id).max(10).optional(),
    in: z.array(id).max(5).optional(),
    date: z
      .object({ field: z.enum(['edited', 'created']), from: time.optional(), to: time.optional() })
      .strict()
      .refine((d) => d.from === undefined || d.to === undefined || d.from <= d.to)
      .optional(),
    sort: z.enum(SEARCH_SORTS).optional(),
    limit: z.number().int().min(1).max(SEARCH_MAX_LIMIT).optional(),
    cursor: z.string().max(1000).optional(),
  })
  .strict();

/**
 * POST /api/search (Plan 6 Task 1): the pages, databases and rows the caller can see whose title,
 * body or row values match `q` (search/search.ts). Open to access tokens (a read; MCP search
 * exists, F26). `q` over 200 characters is 400 `invalid_search`; any other malformed field 400
 * `invalid_request`; a lone word under 3 letters 400 `search_too_short`; a bad cursor 400
 * `invalid_cursor`.
 */
export const search = new Hono<AppEnv>();

search.post('/', async (c) => {
  const me = await requireUser(c);
  requireJson(c);
  const body = await jsonBody(c, MAX_BODY);
  if (typeof body.q === 'string' && Array.from(body.q).length > MAX_SEARCH_CHARS) fail(400, 'invalid_search');
  const parsed = INPUT.safeParse(body);
  if (!parsed.success) fail(400, 'invalid_request');
  const input: SearchInput = parsed.data;
  const found = await searchPages(c.env.DB, me, input, 'rest', new URL(c.req.url).origin);
  // An access token reads snippets as MCP does: no address or id of a page it cannot see (P7-R65).
  const text = me.via === 'session' ? found : await maskSnippets(c.env.DB, me, found);
  return c.body(text, 200, { 'content-type': 'application/json; charset=UTF-8' });
});
