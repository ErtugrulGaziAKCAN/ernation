import { betweenRandom, isPositionKey, MAX_POSITION_KEY, searchPropsText, type ErrorCode, type ErrorParams } from '@ernation/shared';
import { HTTPException } from 'hono/http-exception';
import { UUID } from '../acl/acl';
import { movePage, type Moved, type Mover, type RowMove } from '../pages/write';
import { isRow } from './cache';
import { guardWritable } from '../import/lock';
import { ok, refuse, type DbResult } from './result';
import type { RowsCtx } from './rows';

// Pages into rows and rows into pages (Plan 7 Task 4b, as Notion: dragging a page into a database
// makes it a row, dragging a row out makes it a page). The move itself is pages/write.ts'
// `movePage` (the same checks, ACL, space, under_row and change-log rules as every move), run here
// inside the Workspace DO's lock with what only the DO knows: the new row's starting values from
// its database's schema (status defaults), their search text, whether it takes a unique id, and
// its key among the rows the mover sees (a new row's key never hints at a hidden one, P5-R49 M1).
// The DO then drops a row that left from its cache, takes the left row's id out of other rows'
// relations (the purge cleanup, workspace-do.ts) and recomputes and announces both databases.

/** The move's answer: the moved page as POST /api/pages/:id/move answers it, and what relinkSubpage needs. */
export type MovedRows = { text: string; moved: Moved | null };

/** A Worker refusal thrown inside movePage, as a DO refusal (an RPC error would lose its status and code). */
async function refusalOf(e: unknown): Promise<DbResult<never>> {
  if (!(e instanceof HTTPException)) throw e;
  const body = (await e.getResponse().json()) as { code: ErrorCode; params?: ErrorParams };
  return refuse(e.status, body.code, body.params);
}

/**
 * The key of a page that becomes a row of `dbId`: among the rows that share the database's ACL
 * (rows the mover sees, since they have `edit` on the database: a row with its own permissions may
 * be hidden and is never a neighbour), at the end (`after` undefined), first (null) or right after
 * row `after`. Null when `after` is no such row; a key too long refuses as createRows does.
 */
function rowKey(ctx: RowsCtx, dbId: string, self: string, after: unknown): DbResult<string> | null {
  const db = ctx.store.get(dbId)!;
  const shared = [...db.rows.values()].filter((r) => isRow(r) && r.id !== self && r.acl_id === db.page.acl_id);
  const keys = shared.map((r) => r.position).sort();
  let prev: string | null;
  let next: string | null;
  if (after === undefined) [prev, next] = [keys.at(-1) ?? null, null];
  else if (after === null) [prev, next] = [null, keys[0] ?? null];
  else {
    const a = typeof after === 'string' && UUID.test(after) ? shared.find((r) => r.id === after) : undefined;
    if (!a) return null;
    [prev, next] = [a.position, keys.find((k) => k > a.position) ?? null];
  }
  if ((prev !== null && prev.length > MAX_POSITION_KEY) || (next !== null && next.length > MAX_POSITION_KEY)) return refuse(400, 'position_full');
  const key = betweenRandom(prev !== null && isPositionKey(prev) ? prev : null, next !== null && isPositionKey(next) ? next : null);
  return key.length > MAX_POSITION_KEY ? refuse(400, 'position_full') : ok(key);
}

/**
 * The move of page `id` (POST /api/pages/:id/move's body) into database `hint.into` and/or out of
 * database `hint.out`, inside the DO's lock. The Worker read both databases' ids; movePage checks
 * them against D1 again and refuses with 409 page_conflict when either changed meanwhile.
 */
export async function movePageRows(
  ctx: RowsCtx,
  by: Mover,
  id: string,
  body: Record<string, unknown>,
  hint: { into: string | null; out: string | null },
): Promise<DbResult<MovedRows>> {
  if (!UUID.test(id)) return refuse(404, 'page_not_found');
  const dbs = [hint.into, hint.out].filter((x): x is string => typeof x === 'string' && UUID.test(x));
  if (dbs.length === 0) return refuse(409, 'page_conflict');
  await ctx.store.ensure(dbs);
  // The import lock's DO choke point (Plan 8 F6): nothing moves into or out of a database of the
  // open import run, nor a row of one (movePage checks the pages against D1 again below).
  const locked = guardWritable(ctx.store, dbs, [id]);
  if (locked) return locked;
  const rows: RowMove = {};
  if (hint.into) {
    const db = ctx.store.get(hint.into);
    if (!db) return refuse(409, 'page_conflict');
    // A new row starts empty but for its status defaults (rows.ts createRows); its title is the page's.
    const values: Record<string, unknown> = {};
    for (const p of db.schema.properties) {
      if (p.type === 'status' && p.config.options.some((o) => o.id === p.config.default)) values[p.id] = p.config.default;
    }
    const key = rowKey(ctx, hint.into, id, body.after);
    if (key === null) return refuse(400, 'invalid_position');
    if (!key.ok) return key;
    rows.into = {
      db: hint.into,
      props: JSON.stringify(values),
      search: searchPropsText(db.schema, values) || null,
      position: key.value,
      unique: db.schema.properties.some((p) => p.type === 'unique_id'),
    };
  }
  if (hint.out) rows.out = { db: hint.out };
  let moved: Moved | null = null;
  try {
    const text = await movePage(ctx.d1, by, id, body, (m) => (moved = m), { rows });
    return ok({ text, moved });
  } catch (e) {
    return refusalOf(e);
  }
}
