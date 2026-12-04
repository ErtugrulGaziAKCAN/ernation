import { apiCapability } from './v1/api-capability';

// The owner's maintenance flag (Plan 8 Task 12, P8-R101): `meta.maintenance = '1'` while the owner
// rolls the workspace back (docs/TASIMA.md §7.2: maintenance on → D1 restore → room reset → rooms
// epoch → maintenance off). While it is on, every write of /api, /v1 and MCP answers 503 `maintenance`
// and reads stay open; rooms refuse connections (1013) and close theirs at their next access recheck,
// and a room's D1 copy is refused (its batch aborts), so nothing written through a room that still
// holds the post-bookmark document reaches the restored D1. The owner's maintenance, room-reset and
// file-reconcile routes and /auth stay open. Plan 9's maintenance mode extends this.

export const MAINTENANCE_KEY = 'maintenance';

/** One row: the flag. Rides in the batch a request already makes (session, token or import key), so it costs no D1 call. */
export const MAINTENANCE_SQL = `SELECT value FROM meta WHERE key = 'maintenance'`;

/** Whether a MAINTENANCE_SQL result says the flag is on. */
export const maintenanceIn = (r: D1Result | undefined): boolean => (r?.results[0] as { value?: string } | undefined)?.value === '1';

/**
 * A statement that fails while the flag is on (json('…') of a non-JSON text raises at run time):
 * first in a batch, it aborts the whole batch (a D1 batch is one transaction). A room's D1 copy
 * starts with it.
 */
export const MAINTENANCE_ABORT_SQL = `SELECT CASE WHEN EXISTS (SELECT 1 FROM meta WHERE key = 'maintenance' AND value = '1') THEN json('maintenance') END`;

/**
 * When a background writer that found the flag on looks again (the Workspace DO's alarm, P8-R105):
 * its due work waits, never runs early from a cache the restore made stale.
 */
export const MAINTENANCE_RETRY_MS = 5 * 60_000;

/** Writes the owner needs during maintenance. */
const OPEN_DURING_MAINTENANCE = new Set(['/api/workspace/maintenance', '/api/workspace/rooms/reset', '/api/workspace/files/reconcile']);

const READ_CAPABILITIES = new Set(['read_content', 'read_comments', 'read_user_info', 'read_user_email']);

/**
 * A request the flag refuses: a write of /api or /v1 (any method but GET/HEAD/OPTIONS whose row in
 * the capability table names a write, or none: the import key's routes), other than the owner's
 * maintenance routes. POST reads (search, query, rows/read, previews…) stay open.
 */
export function maintenanceApplies(method: string, path: string): boolean {
  const m = method.toUpperCase();
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return false;
  if (!path.startsWith('/api/') && !path.startsWith('/v1/')) return false;
  const p = path.replace(/\/+$/, '');
  if (OPEN_DURING_MAINTENANCE.has(p)) return false;
  const caps = apiCapability(m, p);
  return caps.length === 0 || caps.some((c) => !READ_CAPABILITIES.has(c));
}

/**
 * `RESTORE_MODE` (a Worker secret, Plan 9 Task 6) set to `on`: the workspace being restored is read-only to
 * everyone but the backup key, as under the owner's flag, and the restore routes exist (backup/restore.ts).
 */
export const restoreModeOn = (env: { RESTORE_MODE?: string }): boolean => env.RESTORE_MODE === 'on';

/** Whether writes wait: the owner's flag or a restore in progress (one D1 read; none when RESTORE_MODE is on). */
export async function isMaintenance(env: { DB: D1Database; RESTORE_MODE?: string }): Promise<boolean> {
  return restoreModeOn(env) || (await maintenanceOn(env.DB));
}

/** One D1 read of the flag (MCP write tools, the routes that read nothing else first). */
export async function maintenanceOn(db: D1Database): Promise<boolean> {
  return maintenanceIn(await db.prepare(MAINTENANCE_SQL).all());
}
