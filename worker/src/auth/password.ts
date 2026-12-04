import { bytesEqual, fromBase64url, fromHex, hmacSha256, randomToken, sha256, toBase64url, toHex } from './crypto';
import type { StatusUser } from './session';
import { ownNameSql } from '../import/users';

// The browser sends deriveClientKey(password, salt) (PBKDF2-SHA256, 600000
// rounds, 32 bytes); the server stores only SHA-256 of that key, so the server
// side is one SHA-256 and one constant-time compare (10 ms CPU budget).

/** The 32-byte client key from base64url, or null. */
export const parseKey = (v: unknown) => fromBase64url(v, 32);
/** A 16-byte salt in base64url (22 chars), or null. */
export const parseSalt = (v: unknown) => (fromBase64url(v, 16) ? (v as string) : null);

export async function hashKey(key: Uint8Array<ArrayBuffer>): Promise<string> {
  return toHex(await sha256(key));
}

const NO_HASH = new Uint8Array(32);

/** Constant-time check of a key against a stored hash; a missing hash still costs the same compare. */
export async function keyMatches(key: Uint8Array<ArrayBuffer>, storedHex: string | null | undefined): Promise<boolean> {
  const stored = storedHex && /^[0-9a-f]{64}$/.test(storedHex) ? fromHex(storedHex) : NO_HASH;
  return bytesEqual(await sha256(key), stored) && stored !== NO_HASH;
}

/**
 * The salt to derive the key with: the user's stored salt, or for an unknown
 * email (or a user without a password) a stable fake one, the first 16 bytes of
 * HMAC-SHA256(meta.salt_secret, email), so the answer does not reveal whether
 * the email has an account. One D1 round trip (two on the very first call).
 */
export async function saltFor(db: D1Database, email: string): Promise<string> {
  const [sec, user] = await db.batch<{ value?: string; pw_salt?: string | null }>([
    db.prepare("SELECT value FROM meta WHERE key = 'salt_secret'"),
    db.prepare('SELECT pw_salt FROM users WHERE email = ?').bind(email),
  ]);
  const secret = sec?.results[0]?.value ?? (await createSaltSecret(db));
  const fake = toBase64url((await hmacSha256(fromBase64url(secret, 32)!, `salt:${email}`)).slice(0, 16));
  return user?.results[0]?.pw_salt ?? fake;
}

/** Make meta.salt_secret on first need; concurrent first calls agree via INSERT OR IGNORE + re-read. */
async function createSaltSecret(db: D1Database): Promise<string> {
  const [, row] = await db.batch<{ value: string }>([
    db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('salt_secret', ?)").bind(randomToken()),
    db.prepare("SELECT value FROM meta WHERE key = 'salt_secret'"),
  ]);
  return row!.results[0]!.value;
}

// Login backoff (spec §7): 5 free misses; from the 6th counted attempt on, each
// one locks the email for 30 s, doubling per attempt up to 900 s. While locked
// an attempt is refused without checking its key and is not counted. Counts
// are forgotten after 15 quiet minutes (no attempt and no lock).
export const FREE_ATTEMPTS = 5;
const BASE_LOCK_MS = 30_000;
const MAX_LOCK_MS = 900_000;
export const QUIET_MS = 15 * 60_000;

const COUNT = `(CASE WHEN ?2 >= MAX(last_failure_at, locked_until) + ${QUIET_MS} THEN 1 ELSE failures + 1 END)`;
// The lock is set before the key is checked (a right key deletes the row), so
// parallel requests cannot slip extra guesses past it. The batch is one transaction.
const ADMIT = `UPDATE login_attempts SET failures = ${COUNT}, last_failure_at = ?2,
  locked_until = CASE WHEN ${COUNT} > ${FREE_ATTEMPTS}
    THEN ?2 + MIN(${BASE_LOCK_MS} << MIN(${COUNT} - ${FREE_ATTEMPTS + 1}, 5), ${MAX_LOCK_MS}) ELSE 0 END
  WHERE email = ?1 AND locked_until <= ?2
  RETURNING locked_until`;

type LoginRow = StatusUser & { pw_hash: string | null };
export type LoginCheck =
  | { ok: true; user: StatusUser }
  | { ok: false; retryAfter: number | null };

/**
 * Count the attempt, then check the key in constant time. Known and unknown
 * emails take the same path: one D1 batch, one SHA-256, one compare.
 */
export async function checkLogin(db: D1Database, email: string, key: Uint8Array<ArrayBuffer>, now = Date.now()): Promise<LoginCheck> {
  const [, admitted, state, found] = await db.batch<{ locked_until: number } & LoginRow>([
    db.prepare('INSERT OR IGNORE INTO login_attempts (email) VALUES (?1)').bind(email),
    db.prepare(ADMIT).bind(email, now),
    db.prepare('SELECT locked_until FROM login_attempts WHERE email = ?1').bind(email),
    db.prepare(`SELECT u.id, u.email, ${ownNameSql('u')} AS name, u.role, u.status, u.pw_hash FROM users u WHERE u.email = ?1 AND u.disabled_at IS NULL`).bind(email),
  ]);
  const wait = (until: number) => Math.max(1, Math.ceil((until - now) / 1000));
  const counted = admitted?.results[0];
  if (!counted) return { ok: false, retryAfter: wait(state?.results[0]?.locked_until ?? now) };
  const row = found?.results[0];
  const match = await keyMatches(key, row?.pw_hash);
  if (match && row) return { ok: true, user: { id: row.id, email: row.email, name: row.name, role: row.role, status: row.status } };
  return { ok: false, retryAfter: counted.locked_until > now ? wait(counted.locked_until) : null };
}

/** Forget the email's misses (after a right key or a new password). */
export const clearAttempts = (db: D1Database, email: string) =>
  db.prepare('DELETE FROM login_attempts WHERE email = ?').bind(email);
