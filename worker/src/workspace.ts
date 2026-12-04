import { Hono, type Context } from 'hono';
import { cleanLabel, fail, jsonBody, requireJson, UUID } from './auth/http';
import { isAgent, requireUser } from './auth/session';
import { bumpRoomsEpoch, bumpSeq, changeRows } from './changes';
import type { AppEnv } from './env';
import { WORKSPACE_JSON } from './pages/tree';
import { FILES_MAX_SHARDS, FILES_TOTAL_BYTES } from './files/routes';
import { D1_DATABASE_LIMIT_BYTES, THIN_AT } from './history/thin';
import { workspace as workspaceDo } from './databases/stub';
import { ROOM_RESET } from './rooms/page-room';
import { filesStub } from './files/files-do';
import { MAINTENANCE_SQL, maintenanceIn, maintenanceOn } from './maintenance';

// Workspace name and icon (parity "Çalışma alanı genel ayarları: Ad ve simge",
// R20), kept in meta (workspace_name, workspace_icon; a missing row = not set,
// the app shows its own name). Read by everyone through /api/tree; changed only
// by the owner with a session (R12). `signup_open` (meta, '0' = closed, missing = open) lets the owner close self sign-up. Validated like a teamspace's name and icon.
// A change appends a `workspace` row under `w`, so members' sidebars refetch.
// `max_file_mb` (meta, 1–100, default 20 from 0014) is the size limit of one uploaded file (files/routes.ts).

const MAX_NAME = 100;
const MAX_ICON = 100;

const isFileLimit = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 100;

export const workspace = new Hono<AppEnv>();

workspace.patch('/', async (c) => {
  requireJson(c);
  const me = await requireUser(c);
  if (isAgent(me)) fail(403, 'workspace_session_required');
  if (me.role !== 'owner') fail(403, 'forbidden');
  const b = await jsonBody(c, 1024);
  const keys = Object.keys(b);
  if (!keys.length || keys.some((k) => !['name', 'icon', 'signup_open', 'max_file_mb'].includes(k))) fail(400, 'invalid_request');
  const name = 'name' in b ? cleanLabel(b.name, MAX_NAME) ?? fail(400, 'workspace_name_length', { params: { max: MAX_NAME } }) : undefined;
  const icon = 'icon' in b ? (b.icon === null ? null : cleanLabel(b.icon, MAX_ICON) ?? fail(400, 'invalid_icon')) : undefined;
  const open = 'signup_open' in b ? (typeof b.signup_open === 'boolean' ? b.signup_open : fail(400, 'invalid_request')) : undefined;
  const maxFile = 'max_file_mb' in b ? (isFileLimit(b.max_file_mb) ? b.max_file_mb : fail(400, 'invalid_file_limit')) : undefined;
  const db = c.env.DB;
  const set = (key: string, value: string | null) =>
    value === null
      ? db.prepare('DELETE FROM meta WHERE key = ?').bind(key)
      : db.prepare('INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value').bind(key, value);
  const stmts: D1PreparedStatement[] = [];
  if (name !== undefined) stmts.push(set('workspace_name', name));
  if (icon !== undefined) stmts.push(set('workspace_icon', icon));
  if (open !== undefined) stmts.push(set('signup_open', open ? '1' : '0'));
  if (maxFile !== undefined) stmts.push(set('max_file_mb', String(maxFile)));
  const results = await db.batch([
    ...stmts,
    changeRows(db, me, Date.now(), [['', 'workspace', 'w']]),
    bumpSeq(db),
    db.prepare(`SELECT ${WORKSPACE_JSON} AS ws`).bind(me.id),
  ]);
  return c.body(`{"workspace":${(results.at(-1)!.results[0] as { ws: string }).ws}}`, 200, { 'content-type': 'application/json; charset=UTF-8' });
});

/**
 * GET /api/workspace/usage (the owner only; F3): the D1 database's size against its 500 MB limit
 * (Ayarlar › Çalışma alanı warns above `warn_at`, where history thinning starts) and the file
 * storage against FILES_TOTAL_BYTES. One D1 call: `meta.size_after` of the files_bytes read.
 */
workspace.get('/usage', async (c) => {
  const me = await requireUser(c);
  if (me.role !== 'owner') fail(403, 'forbidden');
  const r = await c.env.DB.prepare(`SELECT CAST(value AS INTEGER) AS files FROM meta WHERE key = 'files_bytes'`).run<{ files: number }>();
  return c.json(
    {
      d1: { bytes: r.meta.size_after ?? 0, limit: D1_DATABASE_LIMIT_BYTES, warn_at: THIN_AT },
      files: { bytes: r.results[0]?.files ?? 0, limit: FILES_TOTAL_BYTES },
    },
    200,
    { 'cache-control': 'no-store' },
  );
});

/** Rooms one reset call empties at most (≤ 50 subrequests: the session, the page read, the cache drop, 40 rooms, the cursor and the end). */
export const ROOM_RESET_BATCH = 40;
/** Where the reset keeps its place between calls (Settings' retries resume there, P8-R101). */
const RESET_CURSOR_KEY = 'room_reset_cursor';
/** Where the chunk reconcile keeps its place: `{ shard, after }`. */
const RECONCILE_KEY = 'files_reconcile_cursor';
/** Rounds of one reconcile call (each: the shard's list, the D1 check, the delete: ≤ 3 subrequests). */
const RECONCILE_ROUNDS = 12;
/** File ids one round reads from a shard. */
const RECONCILE_PAGE = 500;

/** The owner's web session only (an access token or OAuth connection: 403 workspace_session_required). */
async function requireOwnerSession(c: Context<AppEnv>) {
  const me = await requireUser(c);
  if (isAgent(me)) fail(403, 'workspace_session_required');
  if (me.role !== 'owner') fail(403, 'forbidden');
  return me;
}

/**
 * GET /api/workspace/maintenance → `{ on }`; POST {on: boolean} sets it (the owner's web session only;
 * Plan 8 Task 12, P8-R101). While on, every /api, /v1 and MCP write answers 503 `maintenance`, reads
 * stay open, rooms refuse connections (1013) and close theirs at their next recheck, and a room's D1
 * copy is refused (maintenance.ts). The rollback's first and last step (docs/TASIMA.md §7.2).
 */
workspace.get('/maintenance', async (c) => {
  await requireOwnerSession(c);
  return c.json({ on: await maintenanceOn(c.env.DB) });
});
workspace.post('/maintenance', async (c) => {
  requireJson(c);
  await requireOwnerSession(c);
  const b = await jsonBody(c, 1024);
  if (typeof b.on !== 'boolean') fail(400, 'invalid_request');
  await (b.on
    ? c.env.DB.prepare(`INSERT INTO meta (key, value) VALUES ('maintenance', '1') ON CONFLICT (key) DO UPDATE SET value = '1'`)
    : c.env.DB.prepare(`DELETE FROM meta WHERE key = 'maintenance'`)
  ).run();
  return c.json({ on: b.on });
});

/**
 * POST /api/workspace/rooms/reset {restart?: boolean} (the owner's web session only; Plan 8 Task 12,
 * P8-R97/R101): the rollback step after a D1 Time Travel restore (docs/TASIMA.md §7.2). A page's
 * room keeps its own Yjs copy and seeds from D1 only while that copy is empty, so a restored D1 body
 * never reaches a room used since; nor does the Workspace DO's cache, which trusts
 * `databases.version` to only grow. The first call (no saved place, or `restart`) has the Workspace
 * DO forget its cache; every call empties the stored state of the next ROOM_RESET_BATCH pages' rooms
 * in id order (`purge` with `reset`: a room in memory ends itself and seeds from D1 when next opened;
 * its sockets close with 4410 `stale`, so devices drop their copy and reload) and keeps its place in
 * `meta.room_reset_cursor`, so a retry resumes there. The last call moves the rooms epoch to a fresh
 * random value (bumpRoomsEpoch) and forgets the place: `{ done, reset, cursor }`. Files are not
 * touched. Only while maintenance is on (409 maintenance_required, P8-R105): with it off, a device
 * whose copy carries the restored epoch could connect to a room already reset before the final bump
 * and merge the rolled-back edits back in. The import key is no session (401).
 */
workspace.post('/rooms/reset', async (c) => {
  requireJson(c);
  await requireOwnerSession(c);
  const b = await jsonBody(c, 1024);
  if (b.restart !== undefined && typeof b.restart !== 'boolean') fail(400, 'invalid_request');
  const db = c.env.DB;
  const restart = b.restart === true;
  const from = restart ? `''` : `COALESCE((SELECT value FROM meta WHERE key = '${RESET_CURSOR_KEY}'), '')`;
  const [flag, saved, picked] = await db.batch([
    db.prepare(MAINTENANCE_SQL),
    db.prepare(`SELECT value FROM meta WHERE key = '${RESET_CURSOR_KEY}'`),
    db.prepare(`SELECT id FROM pages WHERE id > ${from} ORDER BY id LIMIT ?1`).bind(ROOM_RESET_BATCH),
  ]);
  if (!maintenanceIn(flag)) fail(409, 'maintenance_required');
  const cursor = restart ? null : ((saved?.results[0] as { value: string } | undefined)?.value ?? null);
  if (cursor === null) await workspaceDo(c.env).dropCache();
  const ids = ((picked?.results ?? []) as { id: string }[]).map((r) => r.id);
  const settled = await Promise.allSettled(
    ids.map((id) =>
      c.env.PAGE_ROOM.get(c.env.PAGE_ROOM.idFromName(id)).purge({ reset: true, stale: true }).catch((e: unknown) => {
        // A room in memory ends itself after emptying its storage: that answer means done.
        if (!String(e).includes(ROOM_RESET)) throw e;
      }),
    ),
  );
  const failed = settled.findIndex((r) => r.status === 'rejected');
  // The place after the last room emptied (before the first that failed: the next call tries it again).
  const reached = failed >= 0 ? (failed === 0 ? cursor : ids[failed - 1]!) : (ids.at(-1) ?? cursor);
  const done = failed < 0 && ids.length < ROOM_RESET_BATCH;
  if (done) {
    await db.batch([db.prepare(`DELETE FROM meta WHERE key = '${RESET_CURSOR_KEY}'`), bumpRoomsEpoch(db)]);
  } else {
    if (failed >= 0) console.error('ROOM_RESET_FAILED', ids[failed]);
    await db.prepare(`INSERT INTO meta (key, value) VALUES ('${RESET_CURSOR_KEY}', ?1) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).bind(reached ?? '').run();
  }
  return c.json({ done, reset: failed >= 0 ? failed : ids.length, cursor: done ? null : reached });
});

/**
 * POST /api/workspace/files/reconcile {restart?: boolean} (the owner's web session only, while
 * maintenance is on, else 409 maintenance_required; Plan 8 Task 12, P8-R101): after a D1 Time Travel
 * restore, chunks of files uploaded after the bookmark stay in the Files DOs with no `files` row
 * (no purge ever reaches them). Each call reads up to RECONCILE_ROUNDS × RECONCILE_PAGE file ids of
 * every shard in order (0 to FILES_MAX_SHARDS − 1, P8-R105: a shard first used after the bookmark is
 * not in the restored `file_shards`), deletes the chunks of those D1 does not hold (staged uploads have their `files`
 * row too) and keeps its place in `meta.files_reconcile_cursor`: `{ done, scanned, deleted }`.
 * Maintenance keeps uploads from racing it.
 */
workspace.post('/files/reconcile', async (c) => {
  requireJson(c);
  await requireOwnerSession(c);
  const b = await jsonBody(c, 1024);
  if (b.restart !== undefined && typeof b.restart !== 'boolean') fail(400, 'invalid_request');
  const db = c.env.DB;
  const [flag, saved] = await db.batch([
    db.prepare(MAINTENANCE_SQL),
    db.prepare(`SELECT value FROM meta WHERE key = '${RECONCILE_KEY}'`),
  ]);
  if (!maintenanceIn(flag)) fail(409, 'maintenance_required');
  const shards = Array.from({ length: FILES_MAX_SHARDS }, (_, n) => n);
  const stored = b.restart === true ? null : ((saved?.results[0] as { value: string } | undefined)?.value ?? null);
  let place = stored ? (JSON.parse(stored) as { shard: number; after: string }) : { shard: shards[0]!, after: '' };
  let scanned = 0;
  let deleted = 0;
  let done = false;
  for (let round = 0; round < RECONCILE_ROUNDS; round++) {
    const ids = await filesStub(c.env, place.shard).listFiles(place.after, RECONCILE_PAGE);
    if (ids.length === 0) {
      const next = shards.find((s) => s > place.shard);
      if (next === undefined) {
        done = true;
        break;
      }
      place = { shard: next, after: '' };
      continue;
    }
    scanned += ids.length;
    const have = new Set(((await db.prepare('SELECT id FROM files WHERE id IN (SELECT value FROM json_each(?1))').bind(JSON.stringify(ids)).all<{ id: string }>()).results).map((r) => r.id));
    const orphans = ids.filter((id) => !have.has(id));
    if (orphans.length > 0) {
      await filesStub(c.env, place.shard).deleteFiles(orphans);
      deleted += orphans.length;
    }
    place = { shard: place.shard, after: ids.at(-1)! };
  }
  await (done
    ? db.prepare(`DELETE FROM meta WHERE key = '${RECONCILE_KEY}'`)
    : db.prepare(`INSERT INTO meta (key, value) VALUES ('${RECONCILE_KEY}', ?1) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).bind(JSON.stringify(place))
  ).run();
  return c.json({ done, scanned, deleted });
});
