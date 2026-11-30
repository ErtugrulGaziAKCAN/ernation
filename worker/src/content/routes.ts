import { Hono } from 'hono';
import { fail, jsonBody, requireJson } from '../auth/http';
import { requireUser } from '../auth/session';
import type { AppEnv } from '../env';
import { MAX_CONTENT_BODY, readContent, writeContent } from './content';

// GET / PUT /api/pages/:id/content (spec §4, §8), mounted at /api/pages: the page body as
// ErNation markdown or BlockNote JSON. Reads come from the D1 copy, writes go through the
// page's room (content/content.ts).

export const content = new Hono<AppEnv>();

content.get('/:id/content', async (c) => {
  const me = await requireUser(c);
  const format = c.req.query('format') ?? 'markdown';
  if (format !== 'markdown' && format !== 'json') fail(400, 'invalid_request');
  return c.json(await readContent(c.env.DB, me, c.req.param('id'), format));
});

/** Body `{ mode: 'replace' | 'append', markdown? | blocks?, if_unchanged_since? }` (ms, the `edited_at` GET gave). */
content.put('/:id/content', async (c) => {
  const me = await requireUser(c);
  requireJson(c);
  const body = await jsonBody(c, MAX_CONTENT_BODY);
  const { if_unchanged_since: since, ...rest } = body;
  return c.json(await writeContent(c.env, me, c.req.param('id'), { ...rest, ifUnchangedSince: since } as never));
});
