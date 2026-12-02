// Views (Plan 8 Task 7, F20): `GET /v1/views?database_id=` is used only when it exists — the first
// database that needs its views probes it; `invalid_request_url` (or a 404 that is not
// `object_not_found`) means the public API has no views endpoint.
// Otherwise the views come from the inventory (MCP view definitions the controller captured); a
// database with neither is cached as `views: null`, which the transform reports (`view:unreadable`).
import { MigrateError } from '../config';
import { cursorParam, type Walk } from './walk';

export type ExtractedViews = { database_id: string; source: 'rest' | 'mcp' | null; views: object[] | null };

export async function extractViews(w: Walk, databaseId: string): Promise<void> {
  const rest = await restViews(w, databaseId);
  const mcp = w.inventory.views?.[databaseId];
  const out: ExtractedViews = rest
    ? { database_id: databaseId, source: 'rest', views: rest }
    : mcp
      ? { database_id: databaseId, source: 'mcp', views: mcp }
      : { database_id: databaseId, source: null, views: null };
  await w.store.write('views', databaseId, out);
}

/** The database's views through REST, or null when the API has no views endpoint or none for this database. */
async function restViews(w: Walk, databaseId: string): Promise<object[] | null> {
  if (w.viewsEndpoint === false) return null;
  const views: object[] = [];
  try {
    const pages = w.client.paginate<object>((cursor) => w.client.get(`/v1/views?database_id=${databaseId}&page_size=100${cursorParam(cursor)}`));
    for await (const v of pages) views.push(v);
  } catch (e) {
    // M3: only "no such endpoint" means the API has no views; a 404 for this one database does not.
    const noEndpoint = e instanceof MigrateError && (e.notionCode === 'invalid_request_url' || (e.status === 404 && e.notionCode !== 'object_not_found'));
    if (w.viewsEndpoint === undefined && noEndpoint) {
      w.viewsEndpoint = false;
      return null;
    }
    // This database's views cannot be read: the inventory's (or none, reported by the transform).
    if (e instanceof MigrateError && e.notionCode === 'object_not_found') return null;
    throw e;
  }
  w.viewsEndpoint = true;
  return views;
}
