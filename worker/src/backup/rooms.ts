import { Hono } from 'hono';
import { fail, jsonBody } from '../auth/http';
import { workspace as workspaceDo } from '../databases/stub';
import type { AppEnv } from '../env';
import { roomStub } from '../rooms/page-room';
import { resetRoomsStep } from '../rooms/reset';
import { requireBackupKey } from './door';

// The backup door's room routes and the two resets of a rewind (Plan 9 Task 2, P9-R59, P9-R63).

export const backupRooms = new Hono<AppEnv>();

/** GET /rooms → `{ rooms: [{ page_id, since, reason }] }`: pages whose D1 copy lags their room (migration 0039). 1 D1 call. */
backupRooms.get('/', requireBackupKey, async (c) => {
  const rooms = (await c.env.DB.prepare('SELECT page_id, since, reason FROM room_d1_lag ORDER BY page_id').all<{ page_id: string; since: number; reason: string }>()).results;
  return c.json({ rooms }, 200, { 'cache-control': 'no-store' });
});

/**
 * POST /rooms/reset { cursor?: string } → `{ done, cursor, reset }`: the owner route's step (resetRoomsStep) for the
 * restore tool's loop (`ernation-backup reset-rooms`); no cursor is the first call, which has the Workspace DO
 * forget its transient state first (`resetAfterRewind`). It does not bump `rooms_epoch`: the restore's close
 * (or `rewind-sql`) already did. 1 D1 call, ≤ 40 room calls (+1 Workspace call on the first).
 */
backupRooms.post('/reset', requireBackupKey, async (c) => {
  const b = await jsonBody(c, 1024);
  if (b.cursor !== undefined && b.cursor !== null && typeof b.cursor !== 'string') fail(400, 'invalid_request');
  const cursor = typeof b.cursor === 'string' ? b.cursor : null;
  if (cursor === null) await workspaceDo(c.env).resetAfterRewind();
  const step = await resetRoomsStep(c.env, cursor);
  // A failed first step reached nothing: `cursor: null` would read as "start" and rerun resetAfterRewind. '' = "from the start, Workspace already reset".
  if (!step.done && step.cursor === null) return c.json({ ...step, cursor: '' }, 200, { 'cache-control': 'no-store' });
  return c.json(step, 200, { 'cache-control': 'no-store' });
});

/**
 * GET /rooms/:id/state → `application/octet-stream`: the room's stored Yjs state (`PageRoom.exportState`, served
 * without a reset, whatever its epoch). A page that is gone → 404 `file_not_found` (P9-R55). 1 D1 call, 1 room call.
 */
backupRooms.get('/:id/state', requireBackupKey, async (c) => {
  const id = c.req.param('id');
  if (!(await c.env.DB.prepare('SELECT 1 AS x FROM pages WHERE id = ?1').bind(id).first())) fail(404, 'file_not_found');
  return new Response(await roomStub(c.env, id).exportState(), { status: 200, headers: { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' } });
});

/** POST /workspace/reset → `{ cleanup, moves_dropped, databases }`: `Workspace.resetAfterRewind` (P9-R63). */
export const backupWorkspace = new Hono<AppEnv>();
backupWorkspace.post('/reset', requireBackupKey, async (c) => c.json(await workspaceDo(c.env).resetAfterRewind(), 200, { 'cache-control': 'no-store' }));
