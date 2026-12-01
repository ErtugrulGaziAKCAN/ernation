import { Hono } from 'hono';
import { rankOnPageSql } from '../acl/acl';
import { fail, jsonBody, requireJson, UUID } from '../auth/http';
import { requireUser } from '../auth/session';
import type { AppEnv } from '../env';

// Card previews (Plan 5 Task 6, F12): POST /api/pages/previews { ids } → { previews: [{ id, blocks }] }.
// A board or gallery asks once per window of visible cards for the start of each card's body, not
// one GET /api/pages/:id/content (up to 1.8 MB) per card. One D1 statement after the session
// check: the caller's rank on each page in SQL (`rankOnPageSql`, as every read), so a page they
// cannot see, a trashed one or an unknown id is simply absent (never an error, never its title).
// D1 builds the answer: each body's first top-level blocks (at most PREVIEW_BLOCKS of them, so
// `json_each` reads a bounded number of rows however long the body is) while their JSON stays
// within PREVIEW_BYTES; a first block alone above that is kept up to FIRST_BLOCK_BYTES (a long
// first paragraph still previews), else the preview is empty. The Worker passes the text on.

/** Ids one call may ask for. */
export const MAX_PREVIEW_IDS = 50;
/** The bytes of block JSON a preview keeps (whole blocks only). */
export const PREVIEW_BYTES = 2048;
/** A first block longer than PREVIEW_BYTES is still kept up to this size. */
export const FIRST_BLOCK_BYTES = 4096;
/** Top-level blocks a preview looks at. */
export const PREVIEW_BLOCKS = 12;

const MAX_BODY = 4096;

const PREVIEWS_SQL = `
SELECT json_object('previews', COALESCE(json_group_array(json_object('id', x.id, 'blocks', json(x.blocks))), json('[]'))) AS answer
FROM (
  SELECT p.id, (
    SELECT COALESCE(json_group_array(json(b.value)), '[]') FROM (
      SELECT c.value, c.rn, SUM(length(CAST(c.value AS BLOB))) OVER (ORDER BY c.rn ROWS UNBOUNDED PRECEDING) AS upto
      FROM (SELECT e.value, ROW_NUMBER() OVER () AS rn FROM (SELECT value FROM json_each(COALESCE(p.content_json, '[]')) LIMIT ${PREVIEW_BLOCKS}) e) c
      ORDER BY c.rn
    ) b
    WHERE b.upto <= ${PREVIEW_BYTES} OR (b.rn = 1 AND b.upto <= ${FIRST_BLOCK_BYTES})
  ) AS blocks
  FROM pages p
  WHERE p.id IN (SELECT value FROM json_each(?1)) AND p.trashed_at IS NULL AND ${rankOnPageSql('p', '?2')} > 0
) x`;

export const previews = new Hono<AppEnv>();

previews.post('/', async (c) => {
  const me = await requireUser(c);
  requireJson(c);
  const { ids } = await jsonBody(c, MAX_BODY);
  if (!Array.isArray(ids) || ids.length > MAX_PREVIEW_IDS || ids.some((id) => typeof id !== 'string' || !UUID.test(id))) fail(400, 'invalid_request');
  const unique = [...new Set(ids as string[])];
  if (unique.length === 0) return c.json({ previews: [] });
  const row = await c.env.DB.prepare(PREVIEWS_SQL).bind(JSON.stringify(unique), me.id).first<{ answer: string }>();
  return c.body(row?.answer ?? '{"previews":[]}', 200, { 'content-type': 'application/json; charset=UTF-8' });
});
