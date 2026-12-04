import { Hono, type Context } from 'hono';
import { pageAccess } from '../acl/acl';
import { jsonBody, requireJson } from '../auth/http';
import { requireUser } from '../auth/session';
import type { AppEnv } from '../env';
import { EXPORT_CHUNK_BYTES, EXPORT_PAGE_IDS, EXPORT_VISIBLE_IDS, exportPlan, idList, PAGES_SQL, requireSession, VISIBLE_SQL } from './export';

/** A visible call's body: up to 1,000 ids. */
const MAX_BODY = 64 * 1024;

const body = (c: Context<AppEnv>) => {
  requireJson(c);
  return jsonBody(c, MAX_BODY);
};
const jsonText = (c: Context<AppEnv>, text: string) => c.body(text, 200, { 'content-type': 'application/json; charset=UTF-8' });

/** Mounted at /api/export (export.ts). Every route needs the web session (F26). */
export const exportRoutes = new Hono<AppEnv>();

/**
 * POST /api/export/plan { root, subpages } or { roots } (≤ 1,000 rows: the pages under them) →
 * { pages: { id, parent_id, kind, title, icon }[] }.
 */
exportRoutes.post('/plan', async (c) => {
  const me = await requireUser(c);
  requireSession(me);
  const input = await body(c);
  return jsonText(
    c,
    await exportPlan(c.env.DB, me, input, async (id) => {
      const a = (await pageAccess(c.env.DB, me, id)).access;
      // A read: the level without the import cap (P8-R74).
      return a && { level: a.readLevel, trashed: a.page.trashed_at !== null };
    }),
  );
});

/** POST /api/export/pages { ids } (≤ 50) → { pages: { id, title, content }[]; next } (≤ 1.5 MB of bodies a call; `content`: the blocks). */
exportRoutes.post('/pages', async (c) => {
  const me = await requireUser(c);
  requireSession(me);
  const ids = idList((await body(c)).ids, EXPORT_PAGE_IDS);
  const row = await c.env.DB.prepare(PAGES_SQL).bind(JSON.stringify(ids), me.id, EXPORT_CHUNK_BYTES).first<{ j: string }>();
  return jsonText(c, row!.j);
});

/** POST /api/export/visible { ids } (≤ 1,000) → { visible, titles }: the ids the caller can see, with their titles (P5b-R45). */
exportRoutes.post('/visible', async (c) => {
  const me = await requireUser(c);
  requireSession(me);
  const ids = idList((await body(c)).ids, EXPORT_VISIBLE_IDS);
  const row = await c.env.DB.prepare(VISIBLE_SQL).bind(JSON.stringify(ids), me.id).first<{ j: string }>();
  return jsonText(c, row!.j);
});
