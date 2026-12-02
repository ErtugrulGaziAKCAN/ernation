import type { Context } from 'hono';
import { sha256Hex } from '../auth/crypto';
import { fail } from '../auth/http';
import type { AppEnv } from '../env';

// The import door (Plan 8 Task 1 owns this file: runs, keys, the lock). Task 2's people route needs
// only `requireImportKey`, written here to Task 1's interface so the route works before Task 1 lands;
// on merge Task 1's version replaces this one.

export const IMPORT_KEY_PREFIX = 'eri_';
const KEY = /^Bearer (eri_[A-Za-z0-9_-]{43})$/;
/** `last_used_at` moves at most once a minute. */
const TOUCH_MS = 60_000;

/**
 * The open import run of the `Authorization: Bearer eri_…` key: unknown, revoked, expired keys and
 * keys of a closed run are 401 `import_key_invalid`, as is any other credential (a session, an
 * `ern_` token, an OAuth bearer).
 */
export async function requireImportKey(c: Context<AppEnv>): Promise<{ runId: string; ownerId: string }> {
  const key = KEY.exec(c.req.header('authorization') ?? '')?.[1];
  if (!key) fail(401, 'import_key_invalid');
  const db = c.env.DB;
  const hash = await sha256Hex(key);
  const now = Date.now();
  const row = await db
    .prepare(
      `SELECT k.run_id, r.created_by, k.last_used_at FROM import_keys k JOIN import_runs r ON r.id = k.run_id
       WHERE k.key_hash = ?1 AND k.revoked_at IS NULL AND k.expires_at > ?2 AND r.state = 'open'`,
    )
    .bind(hash, now)
    .first<{ run_id: string; created_by: string; last_used_at: number | null }>();
  if (!row) fail(401, 'import_key_invalid');
  if (row.last_used_at === null || now - row.last_used_at >= TOUCH_MS) {
    await db.prepare('UPDATE import_keys SET last_used_at = ?2 WHERE key_hash = ?1').bind(hash, now).run();
  }
  return { runId: row.run_id, ownerId: row.created_by };
}
