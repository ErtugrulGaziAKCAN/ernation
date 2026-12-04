import { Hono } from 'hono';
import { rankOnPageSql } from '../acl/acl';
import { fail, jsonBody, requireJson, UUID } from '../auth/http';
import { requireUser } from '../auth/session';
import type { AppEnv } from '../env';
import { requireSession } from '../export/export';

// Masked batch titles (P5b-R46): POST /api/pages/titles { ids } → { pages: [{ id, title, icon }] }.
// A page body names the pages it refers to by id only (P5b-R45) and the editor draws each title from
// the reader's sidebar tree, which holds neither database rows nor the pages under them. An id the
// tree lacks is asked here, once per batch. One D1 statement after the session check: the caller's
// rank on each id in SQL (`rankOnPageSql`: ACL, row grant, import cap, as every read), so a page they
// cannot see, a trashed one or an unknown id is simply absent: hidden == missing, never an error and
// never a title. The web session only: an access token or an AI connection already gets the titles it
// may see filled into the content it reads (`maskedContent`, MCP tools), so it has no use for this
// route (`account_session_required`, as export). A database template follows its database (the
// session's template rule: owners and editors see them in the app).

/** Ids one call may ask for. */
export const MAX_TITLE_IDS = 50;
const MAX_BODY = 4096;

/**
 * The ids asked for (`?1`, a JSON id list), each ranked for the caller (`?2`) by `rankOnPageSql`, the
 * rule of every read: the ACL level, the row grant, a disabled account. Measured (a v2 with the rank
 * once per distinct ACL, as previews.ts does, read more here: its temporary tables cost what the
 * repeated lookups saved). A trashed page is left out after the rank, so it costs what a visible one does.
 */
const TITLES_SQL = `
SELECT p.id, p.title, p.icon FROM pages p
WHERE p.id IN (SELECT value FROM json_each(?1)) AND ${rankOnPageSql('p', '?2')} > 0 AND p.trashed_at IS NULL`;

export const titles = new Hono<AppEnv>();

titles.post('/', async (c) => {
  const me = await requireUser(c);
  requireSession(me);
  requireJson(c);
  const { ids } = await jsonBody(c, MAX_BODY);
  if (!Array.isArray(ids) || ids.length > MAX_TITLE_IDS || ids.some((id) => typeof id !== 'string' || !UUID.test(id))) fail(400, 'invalid_request');
  const unique = [...new Set(ids as string[])];
  if (unique.length === 0) return c.json({ pages: [] });
  const { results } = await c.env.DB.prepare(TITLES_SQL).bind(JSON.stringify(unique), me.id).all<{ id: string; title: string | null; icon: string | null }>();
  return c.json({ pages: results.map((r) => ({ id: r.id, title: r.title ?? '', icon: r.icon })) });
});
