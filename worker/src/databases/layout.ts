import { normalizeLayout, type Schema } from '@ernation/shared';
import { rankOf, rankOnPageSql, UUID } from '../acl/acl';
import { insertChangesSql } from '../changes';
import type { DbCacheStore } from './cache';
import { ok, refuse, type DbResult } from './result';
import { guardWritable } from '../import/lock';
import type { Caller } from './stub';

// The row page layout (spec §4, Plan 5 Task 9): `databases.layout`, written only by the Workspace
// DO under its lock (Workspace.setLayout). Like a view write (views.ts): one D1 batch reads the
// database with the caller's rank, the layout is normalized for its schema (shared normalizeLayout),
// and one batch writes it guarded by the same rule, moving only `views_version`, logging one
// 'schema' change and never touching `meta.seq`, `version` or `schema_version` (F7). The DO cache
// holds the layout (F18): every row page reads it with its values.

const EDIT = rankOf('edit');

function parseSchema(text: string | null): Schema {
  try {
    const s = JSON.parse(text ?? '') as Schema;
    if (Array.isArray(s.properties)) return { properties: s.properties, sub_items: s.sub_items ?? null };
  } catch {
    // Falls through.
  }
  return { properties: [], sub_items: null };
}

/**
 * PATCH /api/databases/:id/layout (Workspace.setLayout): `edit` on the database, unlocked and live.
 * A layout that is not an object is refused (400 invalid_request); an object is normalized (unknown
 * properties dropped). Answers `{ layout, views_version }` and, for the notice, the new views_version.
 */
export async function setLayout(
  d1: D1Database,
  store: DbCacheStore,
  by: Caller,
  dbId: string,
  input: unknown,
): Promise<DbResult<{ text: string; views_version: number }>> {
  if (!UUID.test(dbId)) return refuse(404, 'page_not_found');
  const [read] = await d1.batch([
    d1.prepare(
      `SELECT p.kind, p.trashed_at, p.locked, p.import_run, ${rankOnPageSql('p', '?2')} AS r, d.schema, d.views_version
       FROM pages p LEFT JOIN databases d ON d.page_id = p.id WHERE p.id = ?1`,
    ).bind(dbId, by.id),
  ]);
  type Read = { kind: string; trashed_at: number | null; locked: number; import_run: string | null; r: number; schema: string | null; views_version: number | null };
  const page = read?.results[0] as Read | undefined;
  if (!page || page.r <= 0 || page.trashed_at !== null) return refuse(404, 'page_not_found');
  if (page.kind !== 'database' || page.schema === null) return refuse(400, 'not_a_database');
  const locked = guardWritable(store, [dbId], [], [page]);
  if (locked) return locked;
  if (page.r < EDIT) return refuse(403, 'forbidden');
  if (page.locked) return refuse(409, 'page_locked');
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return refuse(400, 'invalid_request');
  const schema = parseSchema(page.schema);
  const layout = normalizeLayout(schema, input);
  const text = JSON.stringify(layout);
  const now = Date.now();
  const next = (page.views_version ?? 0) + 1;
  const guard = `EXISTS (SELECT 1 FROM pages g WHERE g.id = ?1 AND g.kind = 'database' AND g.trashed_at IS NULL AND g.locked = 0 AND ${rankOnPageSql('g', '?2')} >= ${EDIT})`;
  const out = await d1.batch([
    d1.prepare(`UPDATE databases SET layout = ?3, views_version = views_version + 1 WHERE page_id = ?1 AND ${guard}`).bind(dbId, by.id, text),
    // One change row when the update above wrote: under the DO's lock only it moves views_version
    // to the next value. meta.seq stays: a layout is not in the sidebar (F7, P4-R83 I5).
    d1.prepare(
      insertChangesSql(
        `SELECT p.id AS page_id, 'schema' AS kind, p.acl_id, ?2 AS actor_id, ?3 AS at FROM pages p
         WHERE p.id = ?1 AND EXISTS (SELECT 1 FROM databases w WHERE w.page_id = ?1 AND w.views_version = ?4)`,
        by,
      ),
    ).bind(dbId, by.id, now, next),
    d1.prepare(`SELECT views_version FROM databases WHERE page_id = ?1`).bind(dbId),
  ]);
  if ((out[0]?.meta.changes ?? 0) === 0) return refuse(409, 'page_conflict');
  const version = (out[2]?.results[0] as { views_version: number } | undefined)?.views_version ?? next;
  const cached = store.get(dbId);
  if (cached) {
    cached.layout = layout;
    cached.views_version = version;
  }
  return ok({ text: `{"layout":${text},"views_version":${version}}`, views_version: version });
}
