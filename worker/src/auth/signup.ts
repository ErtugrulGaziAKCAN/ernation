import { BOOTSTRAP, claimInviteForNewUser } from './invites';
import { newSession } from './session';

// Self sign-up (spec §7): an email without an account or a live invite gets a
// 'pending' guest account that reaches nothing until the owner approves it.

/** Sign-ups from one address a day. */
export const SIGNUP_PER_IP = 5;
/** Pending requests at once. */
export const MAX_PENDING = 50;

const dayOf = (now: number) => new Date(now).toISOString().slice(0, 10);
const OPEN = `COALESCE((SELECT value FROM meta WHERE key = 'signup_open'), '1') = '1'`;

/** Whether sign-up is open: `meta.signup_open` missing or '1'. */
export async function signupOpen(db: D1Database): Promise<boolean> {
  const row = await db.prepare(`SELECT ${OPEN} AS open`).first<{ open: number }>();
  return row?.open === 1;
}

export type PendingInput = {
  email: string;
  name: string;
  pwSalt: string | null;
  pwHash: string | null;
  googleSub: string | null;
  via: 'password' | 'google';
};

export type PendingResult =
  /** status: 'active' when a live invite for the email was applied, else 'pending'. */
  | { ok: true; userId: string; sessionToken: string; status: 'active' | 'pending' }
  | { ok: false; reason: 'closed' | 'limited' | 'exists' | 'sub_taken' };

type Facts = { open: number; pending: number; mine: number; exists: number; inv_hash: string | null; inv_page: string | null };

/**
 * Create the account for `input.email`. A live invite (any letter case already
 * normalized by the caller) is applied through the normal single-use claim and
 * the account is active; otherwise a pending guest is created, if sign-up is
 * open and neither the per-address daily cap nor the pending cap is reached.
 * Reads in one D1 call, writes in one batch whose inserts re-check the limits.
 */
export async function createPendingUser(db: D1Database, input: PendingInput, ip: string, now = Date.now()): Promise<PendingResult> {
  const day = dayOf(now);
  const key = `signup:${ip}`;
  const facts = await db
    .prepare(
      `SELECT ${OPEN} AS open,
         (SELECT COUNT(*) FROM users WHERE status = 'pending') AS pending,
         COALESCE((SELECT n FROM register_quota WHERE day = ?2 AND key = ?3), 0) AS mine,
         EXISTS (SELECT 1 FROM users WHERE email = ?1) AS exists_,
         (SELECT token_hash FROM invites WHERE email = ?1 AND used_at IS NULL AND expires_at > ?4
            AND (created_by <> ?5 OR NOT EXISTS (SELECT 1 FROM users))
          ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'membership_admin' THEN 1 WHEN 'member' THEN 2 ELSE 3 END,
                   expires_at DESC, token_hash LIMIT 1) AS inv_hash,
         (SELECT page_id FROM invites WHERE email = ?1 AND used_at IS NULL AND expires_at > ?4
            AND (created_by <> ?5 OR NOT EXISTS (SELECT 1 FROM users))
          ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'membership_admin' THEN 1 WHEN 'member' THEN 2 ELSE 3 END,
                   expires_at DESC, token_hash LIMIT 1) AS inv_page`,
    )
    .bind(input.email, day, key, now, BOOTSTRAP)
    .first<Facts & { exists_: number }>();
  if (!facts) throw new Error('signup facts missing');
  if (facts.exists_) return { ok: false, reason: 'exists' };

  if (facts.inv_hash) {
    const r = await claimInviteForNewUser(
      db,
      { hash: facts.inv_hash, email: input.email, pageId: facts.inv_page },
      { name: input.name, pwSalt: input.pwSalt, pwHash: input.pwHash, googleSub: input.googleSub },
      now,
    );
    if (r.ok) return { ok: true, userId: r.userId, sessionToken: r.sessionToken, status: 'active' };
    if (r.reason === 'sub_taken') return { ok: false, reason: 'sub_taken' };
    if (r.reason === 'taken') return { ok: false, reason: 'exists' };
    // 'used': a racing claim took the invite; fall through to a pending request.
  }
  if (!facts.open) return { ok: false, reason: 'closed' };
  if (facts.pending >= MAX_PENDING || facts.mine >= SIGNUP_PER_IP) return { ok: false, reason: 'limited' };

  const userId = crypto.randomUUID();
  const session = await newSession(db, userId, 'web', now);
  let results: D1Result[];
  try {
    results = await db.batch([
      // The limits are checked again here, so racing sign-ups cannot pass them together.
      db
        .prepare(
          `INSERT INTO users (id, email, name, role, pw_salt, pw_hash, google_sub, created_at, status, signup_via)
           SELECT ?1, ?2, ?3, 'guest', ?4, ?5, ?6, ?7, 'pending', ?8
           WHERE ${OPEN}
             AND (SELECT COUNT(*) FROM users WHERE status = 'pending') < ?9
             AND COALESCE((SELECT n FROM register_quota WHERE day = ?10 AND key = ?11), 0) < ?12`,
        )
        .bind(userId, input.email, input.name, input.pwSalt, input.pwHash, input.googleSub, now, input.via, MAX_PENDING, day, key, SIGNUP_PER_IP),
      db
        .prepare(
          `INSERT INTO register_quota (day, key, n) SELECT ?1, ?2, 1 WHERE EXISTS (SELECT 1 FROM users WHERE id = ?3)
           ON CONFLICT (day, key) DO UPDATE SET n = n + 1`,
        )
        .bind(day, key, userId),
      db
        .prepare(
          `INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_seen_at, client)
           SELECT ?1, ?2, ?3, ?4, ?3, 'web' WHERE EXISTS (SELECT 1 FROM users WHERE id = ?2)`,
        )
        .bind(session.hash, userId, now, session.expiresAt),
    ]);
  } catch (e) {
    const msg = String(e);
    if (msg.includes('UNIQUE')) return { ok: false, reason: msg.includes('google_sub') ? 'sub_taken' : 'exists' };
    throw e;
  }
  if (results[0]?.meta.changes !== 1) return { ok: false, reason: 'limited' };
  return { ok: true, userId, sessionToken: session.token, status: 'pending' };
}
