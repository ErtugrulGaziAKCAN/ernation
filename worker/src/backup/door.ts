import { createMiddleware } from 'hono/factory';
import { sha256Hex, textEqual } from '../auth/crypto';
import { errorBody, fail } from '../auth/http';
import type { AppEnv } from '../env';

/** A backup key: `erb_` + base64url of 32 random bytes (43 characters). Only its SHA-256 is stored, as a Worker secret. */
export const BACKUP_KEY_PREFIX = 'erb_';
const BACKUP_KEY = new RegExp(`^${BACKUP_KEY_PREFIX}[A-Za-z0-9_-]{43}$`);

/**
 * The backup door's lock, attached to each backup-key route on its own (never `use('*')`: the
 * owner's status route takes a session, F37). No D1 call. `BACKUP_KEY_SHA256` and
 * `BACKUP_KEY_SHA256_NEXT` both unset: the door does not exist, and the answer is the unknown route's
 * 404 `not_found`. A missing or wrong `Authorization: Bearer erb_…` (a session or an `ern_` token
 * included): 401 `backup_key_invalid`. The key is compared by its hash in constant time, and never logged.
 *
 * Key rotation (P9-R82, `tools/backup/scripts/new-backup-key.sh`): the new key's hash is set as
 * `BACKUP_KEY_SHA256_NEXT` first, so the door takes either key while GitHub's secret changes; then it
 * replaces `BACKUP_KEY_SHA256` and `_NEXT` is deleted.
 */
export const requireBackupKey = createMiddleware<AppEnv>(async (c, next) => {
  const wants = [c.env.BACKUP_KEY_SHA256, c.env.BACKUP_KEY_SHA256_NEXT].map((h) => h?.trim().toLowerCase() ?? '').filter((h) => h !== '');
  if (wants.length === 0) return c.json(errorBody('not_found'), 404);
  const auth = c.req.header('authorization') ?? '';
  const key = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const got = await sha256Hex(key);
  let equal = false;
  for (const want of wants) equal = (await textEqual(got, want)) || equal;
  if (!BACKUP_KEY.test(key) || !equal) fail(401, 'backup_key_invalid');
  await next();
});
