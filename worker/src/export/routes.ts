import { Hono, type Context } from 'hono';
import { pageAccess } from '../acl/acl';
import { jsonBody, requireJson } from '../auth/http';
import { requireUser } from '../auth/session';
import type { AppEnv } from '../env';
import { EXPORT_CHUNK_BYTES, EXPORT_PAGE_IDS, EXPORT_VISIBLE_IDS, exportPlan, exportRoot, idList, pagesSql, requireSession, visibleSql } from './export';
import { workspacePlan } from './workspace';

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

/**
 * POST /api/export/pages { ids, root? } (≤ 50) → { pages: { id, title, content }[]; next } (≤ 1.5 MB of bodies a call;
 * `content`: the blocks). Only pages the caller may export (P6-R78: a guest's need `full`; template
 * content only when `root`, the export's root, is template content), as `/plan` lists them.
 */
exportRoutes.post('/pages', async (c) => {
  const me = await requireUser(c);
  requireSession(me);
  const input = await body(c);
  const ids = idList(input.ids, EXPORT_PAGE_IDS);
  const root = exportRoot(input.root);
  const row = await c.env.DB.prepare(pagesSql(me.role)).bind(JSON.stringify(ids), me.id, EXPORT_CHUNK_BYTES, root).first<{ j: string }>();
  return jsonText(c, row!.j);
});

/**
 * POST /api/export/visible { ids, root? } (≤ 1,000) → { visible, titles }: the ids the caller may export (as /pages),
 * with their titles (a body names pages by id only, P5b-R45).
 */
exportRoutes.post('/visible', async (c) => {
  const me = await requireUser(c);
  requireSession(me);
  const input = await body(c);
  const ids = idList(input.ids, EXPORT_VISIBLE_IDS);
  const root = exportRoot(input.root);
  const row = await c.env.DB.prepare(visibleSql(me.role)).bind(JSON.stringify(ids), me.id, root).first<{ j: string }>();
  return jsonText(c, row!.j);
});

/**
 * POST /api/export/workspace/plan { cursor? } → { spaces (first call only), pages: { id, parent_id,
 * kind, title, icon, space_id, bytes }[], next } (Plan 9 Task 7): the owner's web session only
 * (403 export_owner_only; an agent 403 account_session_required), ≤ 2,000 pages a call, more than
 * 50,000 → 413 export_too_large.
 */
exportRoutes.post('/workspace/plan', async (c) => {
  const me = await requireUser(c);
  requireSession(me);
  return jsonText(c, await workspacePlan(c.env.DB, me, await body(c)));
});
