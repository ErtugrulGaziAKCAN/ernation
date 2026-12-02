import { Hono } from 'hono';
import { fail, jsonBody, requireJson } from '../auth/http';
import { requireUser } from '../auth/session';
import type { AppEnv } from '../env';
import { isAgent } from '../auth/session';
import { editContentWithPage, langOf, MAX_CONTENT_BODY, maskedConflict, readContent, writeContent } from './content';

// GET / PUT /api/pages/:id/content (spec §4, §8), mounted at /api/pages: the page body as
// ErNation markdown or BlockNote JSON. Reads come from the D1 copy, writes go through the
// page's room (content/content.ts).

export const content = new Hono<AppEnv>();

content.get('/:id/content', async (c) => {
  const me = await requireUser(c);
  const format = c.req.query('format') ?? 'markdown';
  if (format !== 'markdown' && format !== 'json') fail(400, 'invalid_request');
  // An agent's read is masked like /v1 and MCP, in the same parts (P7-R66, P7-R71; `start_offset`).
  const raw = c.req.query('start_offset');
  const offset = raw === undefined || raw === '' ? 0 : /^\d{1,10}$/.test(raw) ? Number(raw) : fail(400, 'invalid_request');
  return c.json(await readContent(c.env.DB, me, c.req.param('id'), format, { origin: new URL(c.req.url).origin, lang: langOf(c.req.header('accept-language')), offset }));
});

/** Body `{ mode: 'replace' | 'append', markdown? | blocks?, if_unchanged_since? }` (ms, the `edited_at` GET gave). */
content.put('/:id/content', async (c) => {
  const me = await requireUser(c);
  requireJson(c);
  const body = await jsonBody(c, MAX_CONTENT_BODY);
  const { if_unchanged_since: since, ...rest } = body;
  const origin = new URL(c.req.url).origin;
  const lang = langOf(c.req.header('accept-language'));
  // An agent's markdown write goes the way MCP's and /v1's do (P7-R66): hidden references kept or the
  // write refused, a conflict's markdown masked. Blocks (the app's own shapes) keep the room's write.
  if (isAgent(me) && typeof rest.markdown === 'string' && rest.blocks === undefined && (rest.mode === 'replace' || rest.mode === 'append')) {
    if (since !== undefined && !(Number.isSafeInteger(since) && (since as number) >= 0)) fail(400, 'invalid_request');
    const edit = rest.mode === 'replace' ? { mode: 'replace', markdown: rest.markdown } : { mode: 'insert', markdown: rest.markdown };
    const r = await editContentWithPage(c.env, me, c.req.param('id'), edit, { ...(since !== undefined ? { ifUnchangedSince: since as number } : {}), origin, lang });
    return c.json({ edited_at: r.edited_at });
  }
  try {
    return c.json(await writeContent(c.env, me, c.req.param('id'), { ...rest, ifUnchangedSince: since } as never));
  } catch (e) {
    return maskedConflict(c.env.DB, me, e, origin, lang);
  }
});
