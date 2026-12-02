import { createMiddleware } from 'hono/factory';
import { sha256Hex, textEqual } from '../auth/crypto';
import { errorBody, fail } from '../auth/http';
import type { AppEnv } from '../env';

/** A backup key: `erb_` + base64url of 32 random bytes (43 characters). Only its SHA-256 is stored, as a Worker secret. */
export const BACKUP_KEY_PREFIX = 'erb_';
const BACKUP_KEY = new RegExp(`^${BACKUP_KEY_PREFIX}[A-Za-z0-9_-]{43}$`);

/**
 * The backup door's lock, attached to each backup-key route on its own (never `use('*')`: the
 * owner's status route takes a session, F37). No D1 call. `BACKUP_KEY_SHA256` unset: the door
 * does not exist, and the answer is the unknown route's 404 `not_found`. A missing or wrong
 * `Authorization: Bearer erb_…` (a session or an `ern_` token included): 401 `backup_key_invalid`.
 * The key is compared by its hash in constant time, and never logged.
 */
export const requireBackupKey = createMiddleware<AppEnv>(async (c, next) => {
  const want = c.env.BACKUP_KEY_SHA256?.trim().toLowerCase();
  if (!want) return c.json(errorBody('not_found'), 404);
  const auth = c.req.header('authorization') ?? '';
  const key = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const equal = await textEqual(await sha256Hex(key), want);
  if (!BACKUP_KEY.test(key) || !equal) fail(401, 'backup_key_invalid');
  await next();
});
