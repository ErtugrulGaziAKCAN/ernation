// Daily caps on POST /register (OAuth dynamic client registration), checked
// before the request reaches the OAuth provider (spec §12). Each registration
// costs one KV write and the free plan allows 1,000 a day, which consent pages,
// code exchanges and refreshes also need: the caps keep 900 of them for those.
// A caller over its own cap is refused without counting toward the global one,
// so one address cannot use up everyone's registrations.

/** Registrations a day from one address. */
export const REGISTER_PER_IP = 10;
/** Registrations a day from everyone together (each is one KV write). */
export const REGISTER_PER_DAY = 100;

const dayOf = (now: number) => new Date(now).toISOString().slice(0, 10);

/** Seconds until the next UTC midnight, when the counters start over. */
const untilTomorrow = (now: number) => Math.max(1, Math.ceil((Date.UTC(...ymd(now)) + 86_400_000 - now) / 1000));
function ymd(now: number): [number, number, number] {
  const d = new Date(now);
  return [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()];
}

/**
 * Counts one registration attempt from `ip` and says whether it may go on.
 * One batched D1 call: the address's counter always moves; the global one only
 * while the address is under its cap.
 */
export async function registerAllowed(db: D1Database, ip: string, now = Date.now()): Promise<{ ok: true } | { ok: false; retryAfter: number }> {
  const day = dayOf(now);
  const key = `ip:${ip}`;
  const [, , counts] = await db.batch([
    db.prepare(`INSERT INTO register_quota (day, key, n) VALUES (?1, ?2, 1) ON CONFLICT (day, key) DO UPDATE SET n = n + 1`).bind(day, key),
    db.prepare(
      `INSERT INTO register_quota (day, key, n)
       SELECT ?1, 'all', 1 WHERE (SELECT n FROM register_quota WHERE day = ?1 AND key = ?2) <= ?3
       ON CONFLICT (day, key) DO UPDATE SET n = n + 1`,
    ).bind(day, key, REGISTER_PER_IP),
    db.prepare(
      `SELECT (SELECT n FROM register_quota WHERE day = ?1 AND key = ?2) AS mine,
              (SELECT n FROM register_quota WHERE day = ?1 AND key = 'all') AS everyone`,
    ).bind(day, key),
  ]);
  const row = counts?.results[0] as { mine: number | null; everyone: number | null } | undefined;
  const mine = row?.mine ?? 0;
  const everyone = row?.everyone ?? 0;
  if (mine > REGISTER_PER_IP || everyone > REGISTER_PER_DAY) return { ok: false, retryAfter: untilTomorrow(now) };
  return { ok: true };
}

/** RFC 7591-style refusal with Retry-After. */
export function registerRefused(retryAfter: number): Response {
  return new Response(
    JSON.stringify({ error: 'temporarily_unavailable', error_description: 'Too many client registrations today; try again tomorrow.' }),
    { status: 429, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'retry-after': String(retryAfter) } },
  );
}

/** The daily cron: counters of past days. */
export const purgeRegisterQuota = (db: D1Database, now: number) =>
  db.prepare('DELETE FROM register_quota WHERE day < ?').bind(dayOf(now)).run();
