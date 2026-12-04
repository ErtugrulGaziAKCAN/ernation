import { MAINTENANCE_SQL, maintenanceApplies, maintenanceIn, restoreModeOn } from '../maintenance';
import type { Context } from 'hono';
import { bytesEqual, fromHex, sha256Hex } from '../auth/crypto';
import { fail } from '../auth/http';
import { isAgent, requireUser, type AuthUser } from '../auth/session';
import type { AppEnv } from '../env';

// The import door (Plan 8 Task 1, spec §11): the Notion import is the owner's, once (P8-R3). Its
// runs are opened, re-keyed and closed from the owner's web session only; the `tools/migrate` CLI
// then calls the data routes with an import key, a credential of its own kept by the same rules
// as access tokens: only its SHA-256 is stored, it is shown once, never logged, revocable (a new
// key revokes the older ones, close revokes them all), expires after IMPORT_KEY_DAYS and stops
// working while no enabled owner is left. A key belongs to the run, not to the owner who made it
// (P8-R75): any enabled owner may open, re-key and close the run. An import key opens nothing else
// (`requireUser` does not know it: 401 everywhere outside /api/import), and the data routes take
// nothing else (an `ern_` token, an OAuth bearer or a session is 401 import_key_invalid there).
// The key reaches only the run's own items (F7): `requireRunItems`.

export const IMPORT_KEY_PREFIX = 'eri_';
/** Days an import key lives; the owner makes a new one ("Yeni anahtar") when a load takes longer. */
export const IMPORT_KEY_DAYS = 14;
export const IMPORT_KEY_MS = IMPORT_KEY_DAYS * 86_400_000;
/** The shape of an import key: the prefix and the base64url of 32 random bytes. */
export const IMPORT_KEY = /^eri_[A-Za-z0-9_-]{43}$/;
const BEARER = /^[Bb][Ee][Aa][Rr][Ee][Rr] (eri_[A-Za-z0-9_-]{43})$/; // scheme case-insensitive (RFC 7235), key exact
/** Last use is recorded at most once a minute per key (D1 writes are a quota). */
const USED_AFTER_MS = 60_000;

/** The import key of a well-formed `Authorization: Bearer eri_…` header, or null. */
export const importBearer = (header: string | undefined): string | null => (header === undefined ? null : (BEARER.exec(header)?.[1] ?? null));

/**
 * `ownerId`: whom the key's writes are credited to: the run's opener while an enabled owner, else
 * the earliest enabled owner.
 */
export type ImportCaller = { runId: string; ownerId: string };

/**
 * The run behind the request's import key, or 401 import_key_invalid: no key (a session, an `ern_`
 * token or an OAuth bearer included), an unknown, revoked or expired key, a run that is not open,
 * or no enabled owner left. One D1 round trip; `last_used_at` moves at most once a minute. The
 * stored hash is compared once more in constant time after the lookup.
 */
export async function requireImportKey(c: Context<AppEnv>): Promise<ImportCaller> {
  const key = importBearer(c.req.header('authorization'));
  if (key === null) fail(401, 'import_key_invalid');
  const hash = await sha256Hex(key);
  const now = Date.now();
  const live = `k.key_hash = ?1 AND k.revoked_at IS NULL AND k.expires_at > ?2
    AND EXISTS (SELECT 1 FROM import_runs r WHERE r.id = k.run_id AND r.state = 'open')
    AND EXISTS (SELECT 1 FROM users u WHERE u.role = 'owner' AND u.disabled_at IS NULL)`;
  // The import's writes wait while the owner's maintenance is on (P8-R101): the flag rides in this round trip.
  const write = maintenanceApplies(c.req.method, c.req.path);
  const [, found, flag] = await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE import_keys AS k SET last_used_at = ?2 WHERE ${live} AND (k.last_used_at IS NULL OR k.last_used_at < ?3)`,
    ).bind(hash, now, now - USED_AFTER_MS),
    c.env.DB.prepare(
      `SELECT k.key_hash, k.run_id,
              COALESCE((SELECT u.id FROM import_runs r JOIN users u ON u.id = r.created_by WHERE r.id = k.run_id AND u.role = 'owner' AND u.disabled_at IS NULL),
                       (SELECT u.id FROM users u WHERE u.role = 'owner' AND u.disabled_at IS NULL ORDER BY u.created_at, u.id LIMIT 1)) AS owner
       FROM import_keys k WHERE ${live}`,
    ).bind(hash, now),
    ...(write ? [c.env.DB.prepare(MAINTENANCE_SQL)] : []),
  ]);
  const row = found?.results[0] as { key_hash: string; run_id: string; owner: string } | undefined;
  if (!row || !bytesEqual(fromHex(row.key_hash), fromHex(hash))) fail(401, 'import_key_invalid');
  if (write && (maintenanceIn(flag) || restoreModeOn(c.env))) fail(503, 'maintenance');
  return { runId: row.run_id, ownerId: row.owner };
}

/**
 * The owner's web session, or a refusal: an agent (access token or OAuth connection) 403
 * import_session_required, anyone else 403 forbidden (spec §11: "yalnız sahip").
 */
export async function requireOwnerSession(c: Context<AppEnv>): Promise<AuthUser> {
  const me = await requireUser(c);
  if (isAgent(me)) fail(403, 'import_session_required');
  if (me.role !== 'owner') fail(403, 'forbidden');
  return me;
}

/**
 * F7: every id must be an item of run `runId` (a `target_id` in its `import_items`), else 404
 * page_not_found, the answer of an unknown id: the import key never reaches anything the run did
 * not make. One D1 call; rows read: the ids and their index entries (never the run's other items).
 */
export async function requireRunItems(db: D1Database, runId: string, ids: string[]): Promise<void> {
  const wanted = [...new Set(ids)];
  if (wanted.length === 0) return;
  const row = await db.prepare(
    // `+run_id`: driven by import_items_run_kind, SQLite would read every item of the run (quota.test.ts pins it).
    `SELECT COUNT(DISTINCT target_id) AS n FROM import_items WHERE target_id IN (SELECT value FROM json_each(?1)) AND +run_id = ?2`,
  ).bind(JSON.stringify(wanted), runId).first<{ n: number }>();
  if ((row?.n ?? 0) !== wanted.length) fail(404, 'page_not_found');
}
